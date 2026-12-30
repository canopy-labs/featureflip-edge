import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { createEdgeClient } from '../src/index.js';
import type { ConfigStore, StoredConfig } from '../src/index.js';
import { FakeCache, FakeCtx, asCache, callsTo, deferred, fakeFetch, flagsPayload, jsonResponse, settle } from './fakes.js';

const KEY = 'sdk_server_k';
const T0 = new Date('2026-10-20T12:00:00.000Z').getTime();
const FLAGS = '/v1/sdk/flags';

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal('caches', { default: asCache(new FakeCache()) });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  // No early-refresh spread: a copy expires at exactly ttlSeconds.
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const serving = (version: number) =>
  fakeFetch({ flags: async () => jsonResponse(flagsPayload(version)) });

/** One load, with everything it handed to `waitUntil` finished. */
async function loadAndSettle(client: ReturnType<typeof createEdgeClient>) {
  const ctx = new FakeCtx();
  const snapshot = await client.load(ctx);
  await settle(ctx);
  return snapshot;
}

/** A custom store holding whatever `held` is set to. */
function heldStore(initial?: StoredConfig) {
  const state = { held: initial };
  const store: ConfigStore = {
    get: async () => state.held,
    put: async (config) => {
      state.held = config;
    },
  };
  return { state, store };
}

describe('background refresh from the shared store (#7251)', () => {
  it('adopts a fresh copy another isolate stored instead of calling the origin', async () => {
    const fetchA = serving(1);
    const isolateA = createEdgeClient({ sdkKey: KEY, fetch: fetchA });
    await loadAndSettle(isolateA);

    // B starts with nothing in memory, so it fills up from the shared cache,
    // finds that copy expired, and refreshes it at T0 + 61 s.
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(createEdgeClient({ sdkKey: KEY, fetch: serving(2) }));

    vi.setSystemTime(T0 + 62_000);
    expect((await loadAndSettle(isolateA)).version).toBe(1);
    expect((await loadAndSettle(isolateA)).version).toBe(2);
    expect(callsTo(fetchA, FLAGS)).toHaveLength(1);
  });

  it('an adopted copy keeps the age it had at the origin', async () => {
    const { state, store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    state.held = { data: flagsPayload(2), fetchedAt: T0 + 50_000 };
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(1);

    // 60 s after the origin fetch, not 60 s after the adoption.
    vi.setSystemTime(T0 + 110_001);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
  });

  it('calls the origin when the stored copy has expired too', async () => {
    const { state, store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    state.held = { data: flagsPayload(2), fetchedAt: T0 + 1_000 };
    vi.setSystemTime(T0 + 61_001);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
  });

  it('calls the origin when the stored copy claims a time in the future', async () => {
    const { state, store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    // Adopted, it would look fresh until the clock caught up with it.
    state.held = { data: flagsPayload(2), fetchedAt: T0 + 3_600_000 };
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
  });

  it('calls the origin, and warns, when the store read fails', async () => {
    const { store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    store.get = async () => {
      throw new Error('store down');
    };
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
    expect(warn.mock.calls.flat().join(' ')).toContain('store down');
  });

  it('a slow store read does not delay the request, and concurrent loads share it', async () => {
    const { store } = heldStore();
    const client = createEdgeClient({ sdkKey: KEY, fetch: serving(1), store });
    await loadAndSettle(client);

    const read = deferred<StoredConfig | undefined>();
    const get = vi.fn(() => read.promise);
    store.get = get;
    vi.setSystemTime(T0 + 61_000);
    const ctx = new FakeCtx();
    const snapshots = await Promise.all([client.load(ctx), client.load(ctx), client.load(ctx)]);
    expect(snapshots.map((s) => s.version)).toEqual([1, 1, 1]);
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);

    read.resolve({ data: flagsPayload(2), fetchedAt: T0 + 60_500 });
    await settle(ctx);
    expect((await client.load(new FakeCtx())).version).toBe(2);
  });

  it('isolates sharing a copy spread their refreshes, so one fetch serves them all', async () => {
    const { store } = heldStore();
    const fetch = serving(1);
    // Each isolate draws its own point in the last tenth of the TTL: 54 s to 60 s.
    const random = vi.spyOn(Math, 'random');
    const isolates = [];
    for (let i = 0; i < 10; i++) {
      random.mockReturnValueOnce(0.95 - i / 10);
      const client = createEdgeClient({ sdkKey: KEY, fetch, store });
      await loadAndSettle(client);
      isolates.push(client);
    }
    expect(callsTo(fetch, FLAGS)).toHaveLength(1);

    // Steady traffic to every isolate until the first copy has fully expired.
    for (let t = 50_000; t <= 61_000; t += 100) {
      vi.setSystemTime(T0 + t);
      await Promise.all(isolates.map(loadAndSettle));
    }
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
  });

  it('never refreshes before the last tenth of the TTL', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999999);
    const { store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);
    vi.setSystemTime(T0 + 54_000);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(1);
    vi.setSystemTime(T0 + 54_001);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
  });

  it('a store read that never settles does not stop refreshes', async () => {
    const { store } = heldStore();
    const fetch = serving(1);
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    const get = vi.fn(() => new Promise<StoredConfig | undefined>(() => {}));
    store.get = get;
    vi.setSystemTime(T0 + 61_000);
    await client.load(new FakeCtx());
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(1);

    // Past the stall limit the next load goes straight to the healthy origin.
    vi.setSystemTime(T0 + 91_001);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
    const logged = warn.mock.calls.flat().join(' ');
    expect(logged).toContain('config store read did not settle');
    expect(logged).not.toContain('GET /v1/sdk/flags did not settle');

    // The next refresh skips the store too, then it is tried again later.
    vi.setSystemTime(T0 + 152_000);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(3);
    expect(get).toHaveBeenCalledTimes(1);
    vi.setSystemTime(T0 + 91_001 + 300_001);
    await client.load(new FakeCtx());
    await vi.advanceTimersByTimeAsync(0);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('an abandoned store read that settles late starts no fetch of its own', async () => {
    const { store } = heldStore();
    let version = 1;
    const fetch = fakeFetch({ flags: async () => jsonResponse(flagsPayload(version++)) });
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    const read = deferred<StoredConfig | undefined>();
    store.get = () => read.promise;
    vi.setSystemTime(T0 + 61_000);
    const abandoned = new FakeCtx();
    await client.load(abandoned);
    vi.setSystemTime(T0 + 91_001);
    await loadAndSettle(client);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);

    read.resolve({ data: flagsPayload(1), fetchedAt: T0 });
    await settle(abandoned);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
    expect((await client.load(new FakeCtx())).version).toBe(2);
  });

  it('a slow store read does not count against the origin fetch', async () => {
    const { store } = heldStore();
    const origin = deferred<Response>();
    let n = 0;
    const fetch = fakeFetch({
      flags: async () => (n++ === 0 ? jsonResponse(flagsPayload(1)) : origin.promise),
    });
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);

    const read = deferred<StoredConfig | undefined>();
    store.get = () => read.promise;
    vi.setSystemTime(T0 + 61_000);
    const ctx = new FakeCtx();
    await client.load(ctx);
    vi.setSystemTime(T0 + 81_000);
    read.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);

    // 40 s after the refresh began, 20 s after its fetch did.
    vi.setSystemTime(T0 + 101_000);
    await client.load(ctx);
    expect(warn).not.toHaveBeenCalled();
    origin.resolve(jsonResponse(flagsPayload(2)));
    await settle(ctx);
    expect((await client.load(new FakeCtx())).version).toBe(2);
  });

  it('a cold load reads the store once', async () => {
    const { store } = heldStore();
    const get = vi.spyOn(store, 'get');
    await loadAndSettle(createEdgeClient({ sdkKey: KEY, fetch: serving(1), store }));
    expect(get).toHaveBeenCalledTimes(1);
  });
});
