import { EventProcessor, EventSendError } from '../../js-sdk/src/core/events.js';
import { buildIdentity } from '../../js-sdk/src/core/identity.js';
import { buildEvaluationEvent } from '../../js-sdk/src/core/shared-core.js';
import type { GetFlagsResponse, RecordEventsRequest } from '../../js-sdk/src/core/types.js';
import { resolveEdgeConfig } from './config.js';
import type { EdgeConfig, ResolvedEdgeConfig } from './config.js';
import { EdgeSnapshot } from './snapshot.js';
import type { EvaluationRecorder } from './snapshot.js';
import { createLogger, redactError } from './log.js';
import type { Logger } from './log.js';
import { configCacheKey, createCacheApiStore } from './store.js';
import type { ConfigStore } from './store.js';

/** The part of a Workers `ExecutionContext` the client uses. */
export interface WaitUntilContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface EdgeClient {
  /**
   * The snapshot to evaluate this request against. Never rejects: with no usable
   * config it resolves to a snapshot that serves defaults (`ready === false`).
   *
   * Pass the request's `ctx` so the background refresh and the event flush run
   * in `waitUntil`. As it resolves, `load(ctx)` hands `waitUntil` a flush that
   * runs once the handler's code following `await load(ctx)` yields. That flush
   * sends only when a batch is full or 10 s have passed since the last send, so
   * events from busy traffic go out together rather than one POST per request.
   * Events are best effort: anything still queued when the isolate is evicted
   * is lost.
   */
  load(ctx?: WaitUntilContext): Promise<EdgeSnapshot>;
  /**
   * Sends queued evaluation events now, up to 5 batches. Never rejects. Await it
   * when there is no `ctx`. Within 30 s of a failed send it resolves without
   * sending, and the events stay queued. A send already in flight is waited on
   * until it is 30 s old at most, then abandoned and its events requeued.
   */
  flush(): Promise<void>;
}

const PREFIX = '[featureflip-edge]';

/**
 * How long an in-flight config fetch, or the store read before it, is joined
 * before it is presumed abandoned.
 * In Workers, a fetch begun by a request that has since ended can be cancelled
 * without ever settling; joining it forever would stop this isolate refreshing.
 * 30s is the most `waitUntil` extends a request past its response.
 */
const STALLED_FETCH_MS = 30_000;

/**
 * After a background store read stalls, refreshes go straight to the origin for
 * this long. A custom store that hangs would otherwise stall every refresh in
 * turn, and the origin would never be asked.
 */
const STALLED_STORE_SKIP_MS = 300_000;

/**
 * After a config fetch fails (any error or non-2xx, a malformed body, a stall,
 * or a cold load timing out on it), no new origin fetch starts for this long,
 * and a load with no copy resolves to defaults at once instead of waiting
 * `loadTimeoutMs`. Same value as the landing middleware's FAILURE_BACKOFF_MS
 * (#4067). A success clears it.
 */
const FAILURE_BACKOFF_MS = 15_000;

/**
 * Each isolate refreshes a copy at a random point in the last 10% of
 * `ttlSeconds`. Isolates sharing one copy would otherwise all expire together,
 * and under steady traffic each would find the store still stale and call the
 * origin. Spread out, the first one to refresh does it for the rest. Early, not
 * late, so a config is never older than it would be without the spread.
 */
const REFRESH_SPREAD = 0.1;

/**
 * A per-request flush sends only when a batch is full or this long has passed
 * since the last send attempt. The Evaluation API's `sdk-events` limit (about
 * 80/s per environment) is sized for SDKs that flush every 30 s, and a Worker
 * flushing on every request would exceed it from ~100 requests a second.
 */
const EVENT_FLUSH_INTERVAL_MS = 10_000;

/**
 * After a retryable send failure (429, 5xx, a network error), no flush sends
 * for this long, explicit ones included. Without it a 429 is retried on the
 * very next request, which keeps the endpoint saturated. Also passed to the
 * core EventProcessor as its flush interval, where it only feeds bookkeeping
 * for the full-batch trigger this client turns off.
 */
const EVENT_RETRY_BACKOFF_MS = 30_000;

/**
 * POSTs one flush may make. A Free-plan Worker gets 50 subrequests per
 * invocation, and draining a queue built up during an outage (up to 10,000
 * events) would take 100. What is left waits for a later flush.
 */
const MAX_BATCHES_PER_FLUSH = 5;

/**
 * How long an events POST is waited on before it is abandoned. Same reasoning as
 * STALLED_FETCH_MS: a POST begun by a request that has since ended can be
 * cancelled without settling, and the processor joins its flush forever.
 */
const STALLED_SEND_MS = 30_000;

interface MemoryCopy {
  /**
   * The config as JSON text. Evaluation hands callers live references into the
   * parsed config, so a caller that mutates a served object alters `snapshot`.
   * Renewing or storing that would keep one request's change alive for as long
   * as 304s arrive, and share it with other isolates. Both parse this instead.
   */
  body: string;
  /** Epoch ms at which `body` was fetched, or last confirmed by a 304. */
  fetchedAt: number;
  /** Epoch ms at which the request behind `fetchedAt` was sent, for ordering. */
  requestedAt: number;
  /** Epoch ms after which a load refreshes this copy (see REFRESH_SPREAD). */
  refreshAt: number;
  /** The API's entity tag for `body`, sent as `If-None-Match` on the next fetch. */
  etag: string | undefined;
  snapshot: EdgeSnapshot;
}

/** The events POST in flight, which a later flush may abandon (see STALLED_SEND_MS). */
interface PendingSend {
  startedAt: number;
  /** Rejects the processor's await so it requeues the batch and lets go. */
  abandon(): void;
}

interface InFlightFetch {
  /** Epoch ms at which the current step (the store read, then the fetch) began. */
  startedAt: number;
  /** Whether it is still reading the store, with no origin request made yet. */
  readingStore: boolean;
  /** Settles once memory holds the result, or the fetch failed (never rejects). */
  loaded: Promise<void>;
  /** Settles once the result has also been written to the store (never rejects). */
  settled: Promise<void>;
  /** Whether a cold load has already warned that it timed out on this fetch. */
  timeoutWarned: boolean;
}

/**
 * A Featureflip client for Cloudflare Workers. Construct it at module scope: it
 * does no I/O until the first `load`.
 *
 * @throws {Error} only when `sdkKey` is missing.
 */
export function createEdgeClient(config: EdgeConfig): EdgeClient {
  return new Client(resolveEdgeConfig(config));
}

/**
 * A well-formed entity tag, else undefined. A stored tag can come from a custom
 * store, and a value `fetch` refuses as a header would fail every refresh.
 */
function parseETag(value: unknown): string | undefined {
  return typeof value === 'string' && /^(W\/)?"[\x21\x23-\x7e]*"$/.test(value) ? value : undefined;
}

/** Thrown inside a fetch for a 401/403, so it is warned as a key problem, not an outage. */
class KeyRejectedError extends Error {
  constructor(readonly status: number) {
    super(`SDK key rejected (${status})`);
    this.name = 'KeyRejectedError';
  }
}

class Client implements EdgeClient {
  /** The per-client memory copy. Keyed implicitly by this client's own config. */
  private memory: MemoryCopy | undefined;
  private storePromise: Promise<ConfigStore | undefined> | undefined;
  private inflight: InFlightFetch | undefined;
  /** Epoch ms before which no new config fetch starts (see FAILURE_BACKOFF_MS). */
  private backoffUntil = 0;
  /** Epoch ms before which a refresh does not read the store (see STALLED_STORE_SKIP_MS). */
  private skipStoreUntil = 0;
  private warnedNoWaitUntil = false;
  /** Epoch ms of the last events POST started (see EVENT_FLUSH_INTERVAL_MS). */
  private lastSendAttemptAt = 0;
  /** Epoch ms before which no events POST starts (see EVENT_RETRY_BACKOFF_MS). */
  private eventBackoffUntil = 0;
  private pendingSend: PendingSend | undefined;
  /** The processor flush this client last started or joined. */
  private eventFlush: Promise<void> = Promise.resolve();

  private readonly log: Logger;
  private readonly identity: string;
  private readonly events: EventProcessor;
  private readonly record: EvaluationRecorder;
  private readonly emptySnapshot: EdgeSnapshot;

  constructor(private readonly config: ResolvedEdgeConfig) {
    this.log = createLogger(config.sdkKey);
    this.identity = buildIdentity([`featureflip-edge/${__SDK_VERSION__}`, ...config.wrappers]);
    this.events = new EventProcessor(
      { sendEvents: (request) => this.sendEvents(request) },
      EVENT_RETRY_BACKOFF_MS,
      config.flushBatchSize,
      undefined,
      // A send the processor starts on its own belongs to no waitUntil, so it
      // can be cut off mid-flight with its batch already taken off the queue.
      { flushOnFullBatch: false, maxBatchesPerFlush: MAX_BATCHES_PER_FLUSH },
    );
    // Same event as SharedFeatureflipCore builds. A JS caller can pass a null
    // context; that is an anonymous read, not an error.
    this.record = (flagKey, context, detail) => {
      this.events.enqueue(buildEvaluationEvent(flagKey, context ?? {}, detail));
    };
    this.emptySnapshot = EdgeSnapshot.empty(this.record, this.log);
  }

  async load(ctx?: WaitUntilContext): Promise<EdgeSnapshot> {
    if (!ctx && !this.warnedNoWaitUntil) {
      this.warnedNoWaitUntil = true;
      this.log.warn(
        `${PREFIX} running without waitUntil; background refresh may be cut off. ` +
          'Pass the request ctx to load(), or await flush() before responding.',
      );
    }

    let snapshot: EdgeSnapshot;
    try {
      snapshot = await this.resolveSnapshot(ctx);
    } catch (err) {
      this.log.warn(`${PREFIX} load failed; serving the last good config or defaults:`, err);
      snapshot = this.usableCopy()?.snapshot ?? this.emptySnapshot;
    }
    // Scheduled only now, after every await above, so its timer is queued behind
    // the handler's continuation rather than firing during this load's own I/O.
    if (ctx) this.scheduleFlush(ctx);
    return snapshot;
  }

  flush(): Promise<void> {
    return this.flushEvents(false);
  }

  /**
   * Every send goes through here. `scheduled` is the per-request flush from
   * `load`, which also waits for a full batch or EVENT_FLUSH_INTERVAL_MS. Both
   * kinds respect the retry backoff and the stall guard.
   */
  private async flushEvents(scheduled: boolean): Promise<void> {
    try {
      await this.abandonStalledSend();
      // Returning here, not in the processor, keeps `eventFlush` on the flush
      // that owns any POST in flight: the processor would hand back an
      // already-settled promise for an empty queue.
      if (this.events.size === 0) return;
      const now = Date.now();
      if (now < this.eventBackoffUntil) return;
      if (
        scheduled &&
        this.events.size < this.config.flushBatchSize &&
        now - this.lastSendAttemptAt < EVENT_FLUSH_INTERVAL_MS
      ) {
        return;
      }
      this.eventFlush = this.events.flush();
      await this.awaitEventFlush();
    } catch (err) {
      this.log.warn(`${PREFIX} event flush failed:`, err);
    }
  }

  /**
   * Abandon an events POST that has run past STALLED_SEND_MS, then wait for the
   * processor to put its batch back and release the flush. Checked when a flush
   * starts rather than on a timer, because a timer set by a request that has
   * ended is no more certain to fire than the POST is to settle.
   */
  private async abandonStalledSend(): Promise<void> {
    const send = this.pendingSend;
    if (!send || Date.now() - send.startedAt <= STALLED_SEND_MS) return;
    send.abandon();
    await this.eventFlush.catch(() => {});
  }

  /**
   * Wait for `eventFlush`, but abandon any POST it is on once that POST is
   * STALLED_SEND_MS old. A flush can join a POST that an earlier request
   * started, and without this it would wait until some later flush abandons it,
   * which for a handler with no `ctx` awaiting `flush()` means until other
   * traffic arrives. The timer belongs to the request doing the waiting, so it
   * is as live as that request.
   */
  private async awaitEventFlush(): Promise<void> {
    const flushing = this.eventFlush;
    let done = false;
    const finished = flushing.then(
      () => {
        done = true;
      },
      () => {
        done = true;
      },
    );
    while (!done) {
      const send = this.pendingSend;
      // With no POST pending the processor is between batches, about to start
      // the next one, so look again on the next turn.
      const wait = send ? send.startedAt + STALLED_SEND_MS + 1 - Date.now() : 0;
      let expire!: () => void;
      const expired = new Promise<void>((resolve) => {
        expire = resolve;
      });
      const timer = setTimeout(() => expire(), Math.max(0, wait));
      await Promise.race([finished, expired]);
      clearTimeout(timer);
      if (send && this.pendingSend === send && Date.now() - send.startedAt > STALLED_SEND_MS) {
        send.abandon();
      }
    }
    await flushing;
  }

  private async resolveSnapshot(ctx: WaitUntilContext | undefined): Promise<EdgeSnapshot> {
    let copy = this.usableCopy();
    // A load that has just read the store has no reason to read it again.
    const checkStore = copy !== undefined;
    if (!copy) {
      await this.promoteStoredCopy((at) => this.isUsable(at));
      copy = this.usableCopy();
    }
    if (copy) {
      if (Date.now() > copy.refreshAt) this.refresh(ctx, checkStore);
      return copy.snapshot;
    }
    return this.coldLoad(ctx);
  }

  /** The memory copy, if it is within `maxStaleSeconds`. */
  private usableCopy(): MemoryCopy | undefined {
    const copy = this.memory;
    if (!copy) return undefined;
    return this.isUsable(copy.fetchedAt) ? copy : undefined;
  }

  /** Throws when `body` is not a usable config. */
  private memoryCopy(
    body: string,
    fetchedAt: number,
    requestedAt: number,
    etag: string | undefined,
  ): MemoryCopy {
    const snapshot = EdgeSnapshot.fromResponse(
      JSON.parse(body) as GetFlagsResponse,
      this.record,
      this.log,
    );
    const ttlMs = this.config.ttlSeconds * 1000;
    const refreshAt = fetchedAt + ttlMs * (1 - Math.random() * REFRESH_SPREAD);
    return { body, fetchedAt, requestedAt, refreshAt, etag, snapshot };
  }

  private isUsable(fetchedAt: number): boolean {
    return Date.now() - fetchedAt <= this.config.maxStaleSeconds * 1000;
  }

  /**
   * Younger than `ttlSeconds`. A copy dated in the future is not fresh: adopted,
   * it would hold off every refresh until the clock caught up with it.
   */
  private isFresh(fetchedAt: number): boolean {
    const age = Date.now() - fetchedAt;
    return age >= 0 && age <= this.config.ttlSeconds * 1000;
  }

  /**
   * Read the store and, when it holds a copy newer than memory whose `fetchedAt`
   * passes `accept`, adopt it. The copy keeps its own `fetchedAt`, so being
   * passed between isolates never makes a config look newer than it is.
   */
  private async promoteStoredCopy(accept: (fetchedAt: number) => boolean): Promise<void> {
    const store = await this.store();
    if (!store) return;
    let stored;
    try {
      stored = await store.get();
    } catch (err) {
      this.log.warn(`${PREFIX} config store read failed:`, err);
      return;
    }
    if (!stored) return;
    if (!accept(stored.fetchedAt)) return;
    // A concurrent fetch may have filled memory while the store was being read.
    if (this.memory && this.memory.fetchedAt >= stored.fetchedAt) return;
    try {
      const { data, fetchedAt, etag } = stored;
      this.memory = this.memoryCopy(JSON.stringify(data), fetchedAt, fetchedAt, parseETag(etag));
    } catch (err) {
      this.log.warn(`${PREFIX} ignoring unusable stored config:`, err);
    }
  }

  private async coldLoad(ctx: WaitUntilContext | undefined): Promise<EdgeSnapshot> {
    // The store was read on the way here and had nothing usable.
    const fetching = this.refresh(ctx, false);
    // Backing off: whether or not a fetch is still in flight, don't make the
    // request wait on an origin that just failed.
    if (!fetching || this.inBackoff()) return this.usableCopy()?.snapshot ?? this.emptySnapshot;

    let expire!: (value: true) => void;
    const timedOut = new Promise<true>((resolve) => {
      expire = resolve;
    });
    // Cleared as soon as the fetch wins.
    const timer = setTimeout(() => expire(true), this.config.loadTimeoutMs);
    const outcome = await Promise.race([fetching.loaded.then(() => false as const), timedOut]);
    clearTimeout(timer);
    if (outcome === true) {
      this.backOff();
      if (!fetching.timeoutWarned) {
        fetching.timeoutWarned = true;
        this.log.warn(
          `${PREFIX} no config within ${this.config.loadTimeoutMs}ms; serving defaults while the fetch completes in the background.`,
        );
      }
    }
    return this.usableCopy()?.snapshot ?? this.emptySnapshot;
  }

  private inBackoff(): boolean {
    return Date.now() < this.backoffUntil;
  }

  private backOff(): void {
    this.backoffUntil = Date.now() + FAILURE_BACKOFF_MS;
  }

  /**
   * Join the config fetch in flight, or start one unless backing off, and hand
   * it to `ctx`. Undefined when there is no fetch to wait on. With `checkStore`
   * the store is read first, and a fresh copy there replaces the origin fetch.
   */
  private refresh(ctx: WaitUntilContext | undefined, checkStore: boolean): InFlightFetch | undefined {
    const now = Date.now();
    let fetching = this.inflight;
    if (fetching && now - fetching.startedAt > STALLED_FETCH_MS) {
      // Abandoned, and warned once, here. A stalled fetch counts as a failed one
      // and backs off. A stalled store read says nothing about the origin, so
      // this load goes on to ask it.
      const step = fetching.readingStore ? 'config store read' : 'GET /v1/sdk/flags';
      if (fetching.readingStore) this.skipStoreUntil = now + STALLED_STORE_SKIP_MS;
      else this.backOff();
      this.inflight = fetching = undefined;
      this.log.warn(
        `${PREFIX} config refresh failed:`,
        new Error(`${step} did not settle within ${STALLED_FETCH_MS}ms; abandoned`),
      );
    }
    if (!fetching) {
      if (this.inBackoff()) return undefined;
      fetching = this.startFetch(now, checkStore && now >= this.skipStoreUntil);
      this.inflight = fetching;
    }
    if (ctx) this.handOff(ctx, fetching.settled);
    return fetching;
  }

  private startFetch(startedAt: number, checkStore: boolean): InFlightFetch {
    let persisted: Promise<void> = Promise.resolve();
    const entry: InFlightFetch = {
      startedAt,
      readingStore: checkStore,
      loaded: Promise.resolve(),
      settled: Promise.resolve(),
      timeoutWarned: false,
    };
    entry.loaded = (async () => {
      try {
        if (checkStore) {
          // Another isolate here may have refreshed already (#7251).
          const held = this.memory;
          await this.promoteStoredCopy((at) => this.isFresh(at));
          // Abandoned while the store was being read: a later load owns the refresh.
          if (this.inflight !== entry) return;
          if (this.memory !== held) return;
          entry.readingStore = false;
          entry.startedAt = Date.now();
        }
        const copy = await this.fetchConfig(this.memory);
        this.backoffUntil = 0;
        // A fetch abandoned as stalled can still finish late; never let it
        // overwrite a copy requested after it was.
        if (this.memory && this.memory.requestedAt > copy.requestedAt) return;
        this.memory = copy;
        persisted = this.persist(copy);
      } catch (err) {
        // An abandoned fetch was already warned about and backed off for.
        if (this.inflight !== entry) return;
        this.backOff();
        if (err instanceof KeyRejectedError) {
          // Distinct from an outage: a revoked or wrong key will not fix itself.
          this.log.warn(`${PREFIX} SDK key rejected (${err.status})`);
        } else {
          this.log.warn(`${PREFIX} config refresh failed:`, err);
        }
      }
    })();
    entry.settled = entry.loaded.then(() => persisted);
    const clear = () => {
      if (this.inflight === entry) this.inflight = undefined;
    };
    entry.settled.then(clear, clear);
    return entry;
  }

  /**
   * `GET /v1/sdk/flags`, conditional on `held` when that copy has a tag. A 304
   * confirms `held` is current, so it is renewed as if just downloaded, even
   * past `maxStaleSeconds`. Throws for any failure, `KeyRejectedError` for
   * 401/403.
   */
  private async fetchConfig(held: MemoryCopy | undefined): Promise<MemoryCopy> {
    const requestedAt = Date.now();
    const headers = this.headers();
    if (held?.etag) headers['If-None-Match'] = held.etag;
    const response = await this.fetch(`${this.config.baseUrl}/v1/sdk/flags`, {
      method: 'GET',
      headers,
    });
    if (response.status === 304 && held?.etag) {
      discardBody(response);
      return this.memoryCopy(held.body, Date.now(), requestedAt, held.etag);
    }
    if (response.status === 401 || response.status === 403) {
      discardBody(response);
      throw new KeyRejectedError(response.status);
    }
    if (!response.ok) {
      discardBody(response);
      throw new Error(`GET /v1/sdk/flags responded ${response.status}`);
    }
    const etag = parseETag(response.headers.get('etag'));
    const body = await response.text();
    return this.memoryCopy(body, Date.now(), requestedAt, etag);
  }

  private async persist(copy: MemoryCopy): Promise<void> {
    const store = await this.store();
    if (!store) return;
    try {
      const { fetchedAt, etag } = copy;
      const data = JSON.parse(copy.body) as GetFlagsResponse;
      await store.put(etag ? { data, fetchedAt, etag } : { data, fetchedAt }, this.config.maxStaleSeconds);
    } catch (err) {
      this.log.warn(`${PREFIX} config store write failed:`, err);
    }
  }

  /**
   * The config store, resolved once. The Cache API key is a hash of this
   * client's base URL and SDK key, which is the only tenant isolation in a cache
   * namespace shared across hostnames. When it cannot be derived (no
   * `crypto.subtle`), the client runs memory-only rather than fall back to any
   * other key.
   */
  private store(): Promise<ConfigStore | undefined> {
    this.storePromise ??= (async () => {
      if (this.config.store) return this.config.store;
      try {
        return createCacheApiStore(
          await configCacheKey(this.config.baseUrl, this.config.sdkKey),
          undefined,
          this.log,
        );
      } catch (err) {
        this.log.warn(`${PREFIX} cannot derive the config cache key; running memory-only:`, err);
        return undefined;
      }
    })();
    return this.storePromise;
  }

  /**
   * Hand the request's event flush to `waitUntil`. Called by `load` as it
   * returns, and deferred by one macrotask: the handler's continuation after
   * `await load(ctx)` runs as microtasks first, so the variation calls it makes
   * before its next `await` are in the batch.
   */
  private scheduleFlush(ctx: WaitUntilContext): void {
    const flushed = new Promise<void>((resolve) => setTimeout(resolve, 0)).then(() =>
      this.flushEvents(true),
    );
    this.handOff(ctx, flushed);
  }

  private handOff(ctx: WaitUntilContext, promise: Promise<unknown>): void {
    try {
      ctx.waitUntil(promise);
    } catch (err) {
      this.log.warn(`${PREFIX} ctx.waitUntil threw; background work may be cut off:`, err);
    }
  }

  /**
   * The processor's sender. Settles with the POST, or with an abandonment error
   * once a later flush finds it stalled. The processor requeues the batch on
   * either failure. A POST that settles after being abandoned is ignored: its
   * batch is already back in the queue, so acting on it would requeue it twice.
   */
  private sendEvents(request: RecordEventsRequest): Promise<void> {
    const startedAt = Date.now();
    this.lastSendAttemptAt = startedAt;
    return new Promise<void>((resolve, reject) => {
      const send: PendingSend = {
        startedAt,
        abandon: () => {
          if (this.pendingSend === send) this.pendingSend = undefined;
          // Not backed off: the stall already kept this client from sending for
          // longer than EVENT_RETRY_BACKOFF_MS.
          const err = new Error(
            `POST /v1/sdk/events did not settle within ${STALLED_SEND_MS}ms; abandoned`,
          );
          this.log.warn(
            `${PREFIX} failed to send ${request.events.length} analytics event(s); they stay queued for the next flush:`,
            err,
          );
          reject(err);
        },
      };
      this.pendingSend = send;
      this.postEvents(request).then(
        () => {
          if (this.pendingSend !== send) return;
          this.pendingSend = undefined;
          resolve();
        },
        (err: unknown) => {
          if (this.pendingSend !== send) return;
          this.pendingSend = undefined;
          // The processor re-queues a retryable failure silently and warns itself
          // on a permanent one, so only the retryable case needs saying here.
          if (!(err instanceof EventSendError) || err.retryable) {
            this.eventBackoffUntil = Date.now() + EVENT_RETRY_BACKOFF_MS;
            this.log.warn(
              `${PREFIX} failed to send ${request.events.length} analytics event(s); they stay queued and are retried in ${EVENT_RETRY_BACKOFF_MS / 1000}s:`,
              err,
            );
          }
          reject(err);
        },
      );
    });
  }

  /** `POST /v1/sdk/events`. Throws `EventSendError` for a non-2xx. */
  private async postEvents(request: RecordEventsRequest): Promise<void> {
    const response = await this.fetch(`${this.config.baseUrl}/v1/sdk/events`, {
      method: 'POST',
      headers: { ...this.headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    });
    // The body is never read. Cancelling it releases the connection now rather
    // than whenever the runtime collects it.
    discardBody(response);
    if (!response.ok) throw new EventSendError(response.status);
  }

  /**
   * The caller's `fetch`, with the key stripped from anything it throws. The
   * error travels on to the js-sdk event processor, which logs it itself.
   */
  private async fetch(input: string, init: RequestInit): Promise<Response> {
    try {
      return await this.config.fetch(input, init);
    } catch (err) {
      throw redactError(err, this.config.sdkKey);
    }
  }

  private headers(): Record<string, string> {
    return {
      Authorization: this.config.sdkKey,
      'X-Featureflip-SDK': this.identity,
    };
  }
}

/** Cancel a response body that will not be read. Never throws. */
function discardBody(response: Response): void {
  try {
    response.body?.cancel().catch(() => {});
  } catch {
    // A body already used or locked has nothing left to release.
  }
}
