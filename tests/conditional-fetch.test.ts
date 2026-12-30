import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { createEdgeClient } from '../src/index.js';
import type { ConfigStore, StoredConfig } from '../src/index.js';
import { FakeCache, FakeCtx, asCache, callsTo, deferred, fakeFetch, flagsPayload, headersOf, jsonResponse, settle } from './fakes.js';

const KEY = 'sdk_server_k';
const T0 = new Date('2026-10-20T12:00:00.000Z').getTime();
const FLAGS = '/v1/sdk/flags';

let warn: MockInstance<typeof console.warn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubGlobal('caches', { default: asCache(new FakeCache()) });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function tagged(version: number, etag: string): Response {
  const response = jsonResponse(flagsPayload(version));
  response.headers.set('etag', etag);
  return response;
}

/** An origin holding one version, which answers a matching `If-None-Match` with 304. */
function origin(version = 1) {
  const state = { version };
  const fetch = fakeFetch({
    flags: async (_input, init) => {
      const etag = `W/"v${state.version}"`;
      return headersOf(init)['if-none-match'] === etag
        ? new Response(null, { status: 304, headers: { etag } })
        : tagged(state.version, etag);
    },
  });
  const sentTags = () => callsTo(fetch, FLAGS).map(([, init]) => headersOf(init)['if-none-match']);
  return { state, fetch, sentTags };
}

async function loadAndSettle(client: ReturnType<typeof createEdgeClient>) {
  const ctx = new FakeCtx();
  const snapshot = await client.load(ctx);
  await settle(ctx);
  return snapshot;
}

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

describe('conditional config fetch (#7251)', () => {
  it('sends the tag back, and a 304 renews the copy in memory and in the store', async () => {
    const { fetch, sentTags } = origin();
    const { state, store } = heldStore();
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);
    expect(state.held?.etag).toBe('W/"v1"');

    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    expect(sentTags()).toEqual([undefined, 'W/"v1"']);
    expect(state.held).toEqual({ data: flagsPayload(1), fetchedAt: T0 + 61_000, etag: 'W/"v1"' });

    // Renewed: no refresh until a full TTL after the 304.
    vi.setSystemTime(T0 + 121_000);
    const snapshot = await loadAndSettle(client);
    expect(snapshot.version).toBe(1);
    expect(snapshot.boolVariation('on-flag', { userId: 'u' }, false)).toBe(true);
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a changed config is downloaded and its new tag used from then on', async () => {
    const { state, fetch, sentTags } = origin();
    const client = createEdgeClient({ sdkKey: KEY, fetch });
    await loadAndSettle(client);
    state.version = 2;
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    expect((await loadAndSettle(client)).version).toBe(2);
    vi.setSystemTime(T0 + 122_000);
    await loadAndSettle(client);
    expect(sentTags()).toEqual([undefined, 'W/"v1"', 'W/"v2"']);
  });

  it('the tag reaches other isolates through the Cache API', async () => {
    const { fetch, sentTags } = origin();
    await loadAndSettle(createEdgeClient({ sdkKey: KEY, fetch }));
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(createEdgeClient({ sdkKey: KEY, fetch }));
    expect(sentTags()).toEqual([undefined, 'W/"v1"']);
  });

  it('a copy past maxStaleSeconds is served again once a 304 confirms it', async () => {
    const { fetch } = origin();
    const client = createEdgeClient({ sdkKey: KEY, fetch, maxStaleSeconds: 600 });
    await loadAndSettle(client);
    vi.setSystemTime(T0 + 600_001);
    const snapshot = await loadAndSettle(client);
    expect(snapshot.ready).toBe(true);
    expect(snapshot.version).toBe(1);
  });

  it('without an ETag from the API, fetches stay unconditional', async () => {
    const fetch = fakeFetch({ flags: async () => jsonResponse(flagsPayload(1)) });
    const { state, store } = heldStore();
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);
    vi.setSystemTime(T0 + 61_000);
    await loadAndSettle(client);
    const headers = callsTo(fetch, FLAGS).map(([, init]) => headersOf(init));
    expect(headers).toHaveLength(2);
    expect(headers.some((h) => 'if-none-match' in h)).toBe(false);
    expect(state.held).toEqual({ data: flagsPayload(1), fetchedAt: T0 + 61_000 });
  });

  it.each([42, '', 'W/"a"\r\nx: y', null])('ignores an unusable tag from a custom store: %j', async (etag) => {
    const fetch = fakeFetch({ flags: async () => jsonResponse(flagsPayload(2)) });
    const { store } = heldStore({ data: flagsPayload(1), fetchedAt: T0 - 61_000, etag: etag as string });
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    await loadAndSettle(client);
    expect((await loadAndSettle(client)).version).toBe(2);
    expect('if-none-match' in headersOf(callsTo(fetch, FLAGS)[0][1])).toBe(false);
  });

  it('a value the caller mutated is not kept alive, or shared, by a 304', async () => {
    const payload = flagsPayload(1);
    const flag = payload.flags.find((f) => f.key === 'on-flag')!;
    for (const variation of flag.variations) variation.value = { names: ['original'] };
    const fetch = fakeFetch({
      flags: async (_input, init) => {
        if (headersOf(init)['if-none-match']) return new Response(null, { status: 304 });
        const response = jsonResponse(payload);
        response.headers.set('etag', 'W/"v1"');
        return response;
      },
    });
    const { state, store } = heldStore();
    const client = createEdgeClient({ sdkKey: KEY, fetch, store });
    const read = async () =>
      (await loadAndSettle(client)).jsonVariation<{ names: string[] }>('on-flag', { userId: 'u' }, { names: [] });

    (await read()).names.push('from one request');
    expect(JSON.stringify(state.held)).not.toContain('from one request');
    vi.setSystemTime(T0 + 61_000);
    await read();
    expect(callsTo(fetch, FLAGS)).toHaveLength(2);

    expect((await read()).names).toEqual(['original']);
    expect(state.held?.fetchedAt).toBe(T0 + 61_000);
    expect(JSON.stringify(state.held)).not.toContain('from one request');

    // The same through another client, which adopts the stored copy.
    const other = createEdgeClient({ sdkKey: KEY, fetch, store });
    const readOther = async () =>
      (await loadAndSettle(other)).jsonVariation<{ names: string[] }>('on-flag', { userId: 'u' }, { names: [] });
    (await readOther()).names.push('from one request');
    vi.setSystemTime(T0 + 122_000);
    await readOther();
    expect((await readOther()).names).toEqual(['original']);
    expect(JSON.stringify(state.held)).not.toContain('from one request');
  });

  it('a late 304 to an abandoned fetch does not hold off the newer config', async () => {
    const late = deferred<Response>();
    const newer = deferred<Response>();
    const answers = [Promise.resolve(tagged(1, 'W/"v1"')), late.promise, newer.promise];
    const fetch = fakeFetch({ flags: () => answers.shift()! });
    const client = createEdgeClient({ sdkKey: KEY, fetch });
    await loadAndSettle(client);
    const first = new FakeCtx();
    vi.setSystemTime(T0 + 61_000);
    await client.load(first);
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(T0 + 92_000);
    await client.load(new FakeCtx()); // abandons it and backs off
    vi.setSystemTime(T0 + 108_000);
    const second = new FakeCtx();
    await client.load(second);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo(fetch, FLAGS)).toHaveLength(3);

    vi.setSystemTime(T0 + 109_000);
    late.resolve(new Response(null, { status: 304 }));
    await settle(first);
    newer.resolve(tagged(2, 'W/"v2"'));
    await settle(second);
    expect((await client.load(new FakeCtx())).version).toBe(2);
  });

  it('a 304 nobody asked for is a failed refresh, not an empty config', async () => {
    const fetch = fakeFetch({ flags: async () => new Response(null, { status: 304 }) });
    const snapshot = await loadAndSettle(createEdgeClient({ sdkKey: KEY, fetch }));
    expect(snapshot.ready).toBe(false);
    expect(warn.mock.calls.flat().join(' ')).toContain('responded 304');
  });
});
