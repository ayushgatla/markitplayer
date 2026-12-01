import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CACHE_BLOCK_SIZE,
  MAX_CHUNK_SIZE,
  createMetricsStore,
  createWorkerHandler,
  mintPlaybackToken,
  parseRangeHeader,
} from '../cloudflare-worker.js';

const TEST_SECRET = 'test-hmac-secret-do-not-use-in-prod-32bytes';
const VALID_VIDEO_ID = '1T9vbRAaXsiSs4Cp3gA1ek0EACkgoM44h';
const OTHER_VIDEO_ID = '2U8wcSBbYtjTt5Dq4hB2fl1FBDlhpN55i';
const VALID_ROOM_ID = '550e8400-e29b-41d4-a716-446655440000';
const ALLOWED_ORIGIN = 'https://www.blasync.in';

const BASE_ENV = {
  PLAYBACK_TOKEN_SECRET: TEST_SECRET,
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_ANON_KEY: 'public-anon-key',
  ALLOWED_ORIGINS: `${ALLOWED_ORIGIN},http://localhost:3000`,
};

/**
 * Simulates Cloudflare Workers `caches.default` constraints:
 * - Rejects cache.put() for status !== 200 (e.g. 206 Partial Content)
 * - Rejects Vary: *
 * - Stores exact body bytes so subsequent cache.match() returns fresh streams
 */
function createMockCloudflareCache() {
  const store = new Map();
  return {
    store,
    async match(request) {
      const key = typeof request === 'string' ? request : request.url;
      const entry = store.get(key);
      if (!entry) return undefined;
      return new Response(entry.body, {
        status: entry.status,
        headers: new Headers(entry.headers),
      });
    },
    async put(request, response) {
      if (response.status === 206 || response.status !== 200) {
        throw new TypeError(`Cannot cache response with status ${response.status}`);
      }
      const vary = response.headers.get('Vary');
      if (vary && vary.trim() === '*') {
        throw new TypeError('Cannot cache response with Vary: *');
      }
      const key = typeof request === 'string' ? request : request.url;
      const body = new Uint8Array(await response.arrayBuffer());
      store.set(key, {
        status: response.status,
        headers: Array.from(response.headers.entries()),
        body,
      });
    },
  };
}

function makePatternBytes(length, startOffset = 0) {
  const buf = new Uint8Array(length);
  for (let i = 0; i < length; i++) {
    buf[i] = (startOffset + i) % 251;
  }
  return buf;
}

function makeMockCtx() {
  const pending = [];
  return {
    waitUntil(p) {
      pending.push(Promise.resolve(p));
    },
    async flush() {
      await Promise.all(pending);
    },
  };
}

function createDriveRangeResponder(totalSize, { contentType = 'video/mp4', chunkedDelayMs = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : input.url;
    const headers = new Headers(init.headers || {});
    const rangeHeader = headers.get('Range');
    calls.push({ url: urlStr, range: rangeHeader, method: init.method || 'GET' });

    if (!rangeHeader) {
      throw new Error('Test assertion failed: unbounded request sent to origin without Range header!');
    }

    const parsed = parseRangeHeader(rangeHeader);
    let start = 0;
    let end = totalSize - 1;

    if (parsed.kind === 'open') {
      start = parsed.start;
      end = totalSize - 1;
    } else if (parsed.kind === 'explicit') {
      start = parsed.start;
      end = Math.min(parsed.end, totalSize - 1);
    } else if (parsed.kind === 'suffix') {
      start = Math.max(0, totalSize - parsed.suffixLength);
      end = totalSize - 1;
    } else {
      return new Response('Invalid range', { status: 416 });
    }

    if (start >= totalSize) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': `bytes */${totalSize}` },
      });
    }

    const len = end - start + 1;
    const payload = makePatternBytes(len, start);

    const stream = new ReadableStream({
      async start(controller) {
        if (chunkedDelayMs > 0) {
          await new Promise((r) => setTimeout(r, chunkedDelayMs));
        }
        const half = Math.floor(payload.length / 2);
        if (half > 0) controller.enqueue(payload.subarray(0, half));
        if (chunkedDelayMs > 0) {
          await new Promise((r) => setTimeout(r, chunkedDelayMs));
        }
        controller.enqueue(payload.subarray(half));
        controller.close();
      },
    });

    return new Response(stream, {
      status: 206,
      headers: {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${totalSize}`,
        'Content-Length': String(len),
      },
    });
  };

  return { fetchImpl, calls };
}

async function authToken(videoId = VALID_VIDEO_ID, ttlSeconds = 3600) {
  const { token } = await mintPlaybackToken({
    videoId,
    roomId: VALID_ROOM_ID,
    ttlSeconds,
    secret: TEST_SECRET,
  });
  return token;
}

// ============================================================================
// Tests 1-8: HTTP Methods & Range Handling
// ============================================================================

test('1. Normal GET request (no Range) on small file returns 200 and sends bounded Range to origin', async () => {
  const totalSize = 4096;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 200);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].range, `bytes=0-${MAX_CHUNK_SIZE - 1}`);
  assert.equal(res.headers.get('Content-Type'), 'video/mp4');
  assert.equal(res.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(res.headers.get('Content-Length'), String(totalSize));
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  const body = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(body, makePatternBytes(totalSize, 0));
});

test('1b. Normal GET request (no Range) on large file (>10 MiB) returns 206 bounded to 10 MiB', async () => {
  const totalSize = 25 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(calls[0].range, `bytes=0-${MAX_CHUNK_SIZE - 1}`);
  assert.equal(res.headers.get('Content-Range'), `bytes 0-${MAX_CHUNK_SIZE - 1}/${totalSize}`);
  assert.equal(res.headers.get('Content-Length'), String(MAX_CHUNK_SIZE));
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal(body.byteLength, MAX_CHUNK_SIZE);
});

test('2. HEAD request returns consistent media metadata without body', async () => {
  const totalSize = 15 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const token = await authToken();

  const headRes = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      method: 'HEAD',
      headers: { Origin: ALLOWED_ORIGIN },
    }),
    BASE_ENV,
    makeMockCtx()
  );

  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('Content-Type'), 'video/mp4');
  assert.equal(headRes.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(headRes.headers.get('Content-Length'), String(totalSize));
  assert.equal(calls[0].range, 'bytes=0-0');
  assert.equal((await headRes.arrayBuffer()).byteLength, 0);

  // HEAD with Range
  const headRangeRes = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      method: 'HEAD',
      headers: { Range: 'bytes=1000-2000' },
    }),
    BASE_ENV,
    makeMockCtx()
  );
  assert.equal(headRangeRes.status, 206);
  assert.equal(headRangeRes.headers.get('Content-Range'), `bytes 1000-2000/${totalSize}`);
  assert.equal(headRangeRes.headers.get('Content-Length'), '1001');
  assert.equal((await headRangeRes.arrayBuffer()).byteLength, 0);
});

test('3. OPTIONS preflight validates allowed vs disallowed origins', async () => {
  const worker = createWorkerHandler({ fetchImpl: async () => new Response(), getCache: () => null });

  const okRes = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}`, {
      method: 'OPTIONS',
      headers: {
        Origin: ALLOWED_ORIGIN,
        'Access-Control-Request-Headers': 'Range, Authorization',
      },
    }),
    BASE_ENV,
    makeMockCtx()
  );
  assert.equal(okRes.status, 204);
  assert.equal(okRes.headers.get('Access-Control-Allow-Origin'), ALLOWED_ORIGIN);
  assert.equal(okRes.headers.get('Access-Control-Allow-Credentials'), 'true');
  assert.equal(okRes.headers.get('Vary'), 'Origin');

  const badRes = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.attacker.example' },
    }),
    BASE_ENV,
    makeMockCtx()
  );
  assert.equal(badRes.status, 403);
});

test('4. Open-ended Range requests (bytes=0- and bytes=10485760-)', async () => {
  const totalSize = 25 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const r1 = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=0-' },
    }),
    BASE_ENV,
    ctx
  );
  assert.equal(r1.status, 206);
  assert.equal(r1.headers.get('Content-Range'), `bytes 0-${MAX_CHUNK_SIZE - 1}/${totalSize}`);
  assert.equal(calls[0].range, `bytes=0-${MAX_CHUNK_SIZE - 1}`);
  await r1.arrayBuffer();

  const r2 = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=10485760-' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();
  assert.equal(r2.status, 206);
  assert.equal(
    r2.headers.get('Content-Range'),
    `bytes 10485760-${2 * MAX_CHUNK_SIZE - 1}/${totalSize}`
  );
  assert.equal(calls[1].range, `bytes=10485760-${2 * MAX_CHUNK_SIZE - 1}`);
  const b2 = new Uint8Array(await r2.arrayBuffer());
  assert.equal(b2.byteLength, MAX_CHUNK_SIZE);
  assert.equal(b2[0], (10485760) % 251);
});

test('5. Explicit Range request (bytes=1000-2000)', async () => {
  const totalSize = 100000;
  const { fetchImpl } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=1000-2000' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), `bytes 1000-2000/${totalSize}`);
  assert.equal(res.headers.get('Content-Length'), '1001');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(body, makePatternBytes(1001, 1000));
});

test('6. Suffix Range request (bytes=-500)', async () => {
  const totalSize = 50000;
  const { fetchImpl } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=-500' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), `bytes 49500-49999/${totalSize}`);
  assert.equal(res.headers.get('Content-Length'), '500');
  const body = new Uint8Array(await res.arrayBuffer());
  assert.deepEqual(body, makePatternBytes(500, 49500));
});

test('7. Oversized Range request is clamped to 10 MiB and Content-Range is truthful', async () => {
  const totalSize = 40 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=0-31457280' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(calls[0].range, `bytes=0-${MAX_CHUNK_SIZE - 1}`);
  assert.equal(res.headers.get('Content-Range'), `bytes 0-${MAX_CHUNK_SIZE - 1}/${totalSize}`);
  assert.equal(res.headers.get('Content-Length'), String(MAX_CHUNK_SIZE));
  const body = new Uint8Array(await res.arrayBuffer());
  assert.equal(body.byteLength, MAX_CHUNK_SIZE);
});

test('8. Invalid and multi-range headers return 416 without touching origin', async () => {
  const { fetchImpl, calls } = createDriveRangeResponder(10000);
  const worker = createWorkerHandler({ fetchImpl, getCache: () => createMockCloudflareCache() });
  const token = await authToken();

  const badRanges = [
    'bytes=0-10, 20-30',
    'bytes=500-100',
    'bytes=abc-def',
    'items=0-10',
    'bytes=-0',
    'bytes=-',
  ];

  for (const bad of badRanges) {
    const res = await worker.fetch(
      new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
        headers: { Range: bad },
      }),
      BASE_ENV,
      makeMockCtx()
    );
    assert.equal(res.status, 416, `Expected 416 for Range: ${bad}`);
    assert.ok(res.headers.get('Content-Range')?.startsWith('bytes */'));
  }
  assert.equal(calls.length, 0);

  // Out-of-bounds range past EOF
  const oob = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=20000-25000' },
    }),
    BASE_ENV,
    makeMockCtx()
  );
  assert.equal(oob.status, 416);
  assert.equal(oob.headers.get('Content-Range'), 'bytes */10000');
});

// ============================================================================
// Tests 9-13: Google Drive Origin Validation
// ============================================================================

test('9. Google Drive HTML confirmation page extracts uuid/confirm and retries safely', async () => {
  const totalSize = 8192;
  const payload = makePatternBytes(totalSize, 0);
  const calledUrls = [];

  const fetchImpl = async (url, init = {}) => {
    const u = typeof url === 'string' ? url : url.url;
    calledUrls.push(u);
    if (!u.includes('uuid=test-uuid-999')) {
      const html = `<html><form action="https://drive.usercontent.google.com/download" method="get">
        <input type="hidden" name="confirm" value="tok_abc">
        <input type="hidden" name="uuid" value="test-uuid-999">
      </form></html>`;
      return new Response(html, {
        status: 200,
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      });
    }
    assert.equal(new Headers(init.headers).get('Range'), `bytes=0-${MAX_CHUNK_SIZE - 1}`);
    return new Response(payload, {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes 0-${totalSize - 1}/${totalSize}`,
        'Content-Length': String(totalSize),
      },
    });
  };

  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=0-' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(calledUrls.length, 2);
  assert.ok(calledUrls[1].includes('confirm=tok_abc'));
  assert.ok(calledUrls[1].includes('uuid=test-uuid-999'));
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), payload);
});

test('9b. Untrusted confirmation form action URL is blocked (SSRF protection)', async () => {
  const fetchImpl = async () =>
    new Response(
      `<html><form action="https://evil.internal.net/steal"><input name="uuid" value="x"></form></html>`,
      { status: 200, headers: { 'Content-Type': 'text/html' } }
    );
  const worker = createWorkerHandler({ fetchImpl, getCache: () => createMockCloudflareCache() });
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`),
    BASE_ENV,
    makeMockCtx()
  );
  assert.equal(res.status, 502);
  const json = await res.json();
  assert.equal(json.error, 'invalid_confirmation_redirect');
});

test('10. Google Drive quota exceeded response returns 503 JSON and is never cached', async () => {
  const cache = createMockCloudflareCache();
  const fetchImpl = async () =>
    new Response('<html><body>Quota exceeded. Too many users have viewed or downloaded this file recently.</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 503);
  assert.ok(res.headers.get('Content-Type')?.includes('application/json'));
  assert.ok(res.headers.get('Cache-Control')?.includes('no-store'));
  const body = await res.json();
  assert.equal(body.error, 'quota_exceeded');
  assert.equal(cache.store.size, 0);
  assert.equal(worker.metrics.quotaErrors, 1);
});

test('11. Google Drive permission-denied response returns 403 JSON and is never cached', async () => {
  const cache = createMockCloudflareCache();
  const fetchImpl = async () =>
    new Response('<html><body>You need access. Request access from owner.</body></html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html' },
    });
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 403);
  assert.ok(res.headers.get('Content-Type')?.includes('application/json'));
  const body = await res.json();
  assert.equal(body.error, 'permission_denied');
  assert.equal(cache.store.size, 0);
});

test('12. Google returning HTML instead of video returns 502 JSON, never video/mp4, never cached', async () => {
  const cache = createMockCloudflareCache();
  const fetchImpl = async () =>
    new Response('<html><body>Something unexpected happened</body></html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    });
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 502);
  assert.notEqual(res.headers.get('Content-Type'), 'video/mp4');
  assert.ok(res.headers.get('Content-Type')?.includes('application/json'));
  assert.equal(cache.store.size, 0);
});

test('13. Google ignoring Range header and returning HTTP 200 is cancelled and returns 502', async () => {
  let streamCancelled = false;
  const cache = createMockCloudflareCache();
  const fetchImpl = async () => {
    const body = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        streamCancelled = true;
      },
    });
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Length': String(200 * 1024 * 1024),
      },
    });
  };

  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=1000-2000' },
    }),
    BASE_ENV,
    ctx
  );
  await ctx.flush();

  assert.equal(res.status, 502);
  assert.equal(streamCancelled, true);
  assert.equal(cache.store.size, 0);
  const body = await res.json();
  assert.equal(body.error, 'origin_range_ignored');
});

// ============================================================================
// Tests 14-17: Caching, Multi-Range Separation & Singleflight Concurrency
// ============================================================================

test('14 & 15. Cache miss followed by origin fetch stores 200 OK block, then cache hit serves 0 origin requests', async () => {
  const totalSize = 10000;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  // First request: MISS
  const res1 = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=0-999' },
    }),
    BASE_ENV,
    ctx
  );
  assert.equal(res1.status, 206);
  assert.equal(res1.headers.get('X-Cache'), 'MISS');
  assert.deepEqual(new Uint8Array(await res1.arrayBuffer()), makePatternBytes(1000, 0));
  await ctx.flush();

  assert.equal(calls.length, 1);
  assert.equal(cache.store.size, 1);
  assert.equal(worker.metrics.cacheMisses, 1);
  assert.equal(worker.metrics.cacheHits, 0);

  // Second request for a different sub-range inside Block 0: HIT
  const res2 = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=2000-2999' },
    }),
    BASE_ENV,
    ctx
  );
  assert.equal(res2.status, 206);
  assert.equal(res2.headers.get('X-Cache'), 'HIT');
  assert.deepEqual(new Uint8Array(await res2.arrayBuffer()), makePatternBytes(1000, 2000));
  assert.equal(calls.length, 1);
  assert.equal(worker.metrics.cacheHits, 1);
});

test('16. Two different ranges of the same video never serve one range as another', async () => {
  const totalSize = 25 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const resA = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=100-199' },
    }),
    BASE_ENV,
    ctx
  );
  const bytesA = new Uint8Array(await resA.arrayBuffer());
  await ctx.flush();

  const resB = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: `bytes=${CACHE_BLOCK_SIZE + 100}-${CACHE_BLOCK_SIZE + 199}` },
    }),
    BASE_ENV,
    ctx
  );
  const bytesB = new Uint8Array(await resB.arrayBuffer());
  await ctx.flush();

  assert.equal(calls.length, 2);
  assert.equal(cache.store.size, 2);
  assert.deepEqual(bytesA, makePatternBytes(100, 100));
  assert.deepEqual(bytesB, makePatternBytes(100, CACHE_BLOCK_SIZE + 100));
  assert.notDeepEqual(bytesA, bytesB);
});

test('17. Concurrent requests for the same uncached chunk coalesce into 1 origin request', async () => {
  const totalSize = 10000;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize, { chunkedDelayMs: 25 });
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const req1 = worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=0-499' },
    }),
    BASE_ENV,
    ctx
  );
  const req2 = worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: 'bytes=1000-1499' },
    }),
    BASE_ENV,
    ctx
  );

  const [res1, res2] = await Promise.all([req1, req2]);
  const [b1, b2] = await Promise.all([res1.arrayBuffer(), res2.arrayBuffer()]);
  await ctx.flush();

  assert.equal(calls.length, 1);
  assert.equal(worker.metrics.originRequests, 1);
  assert.deepEqual(new Uint8Array(b1), makePatternBytes(500, 0));
  assert.deepEqual(new Uint8Array(b2), makePatternBytes(500, 1000));
});

// ============================================================================
// Tests 18-19: Security, Room Integration & Expired Tokens
// ============================================================================

test('18. Unauthorised video access, invalid IDs, and cross-tenant tokens are blocked before cache/origin', async () => {
  const { fetchImpl: driveFetch, calls } = createDriveRangeResponder(4096);
  const cache = createMockCloudflareCache();

  // Mock Supabase + Drive fetch
  const fetchImpl = async (url, init) => {
    const u = typeof url === 'string' ? url : url.url;
    if (u.startsWith('https://example.supabase.co/rest/v1/rooms')) {
      if (u.includes(VALID_ROOM_ID)) {
        return new Response(
          JSON.stringify([
            {
              id: VALID_ROOM_ID,
              video_url: `https://drive.google.com/file/d/${VALID_VIDEO_ID}/view`,
            },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }
    return driveFetch(url, init);
  };

  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();

  // Missing auth entirely -> 401
  const noAuth = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}`),
    BASE_ENV,
    ctx
  );
  assert.equal(noAuth.status, 401);

  // Invalid video ID -> 400
  const badId = await worker.fetch(
    new Request(`https://worker.example/api/video/bad!id`),
    BASE_ENV,
    ctx
  );
  assert.equal(badId.status, 400);

  // Cross-tenant token: token minted for VALID_VIDEO_ID used on OTHER_VIDEO_ID -> 403
  const tokenForA = await authToken(VALID_VIDEO_ID);
  const crossTenant = await worker.fetch(
    new Request(`https://worker.example/api/video/${OTHER_VIDEO_ID}?token=${tokenForA}`),
    BASE_ENV,
    ctx
  );
  assert.equal(crossTenant.status, 403);

  // Cross-tenant roomId: VALID_ROOM_ID contains VALID_VIDEO_ID, not OTHER_VIDEO_ID -> 403
  const wrongRoomVideo = await worker.fetch(
    new Request(`https://worker.example/api/video/${OTHER_VIDEO_ID}?roomId=${VALID_ROOM_ID}`),
    BASE_ENV,
    ctx
  );
  assert.equal(wrongRoomVideo.status, 403);
  assert.equal(calls.length, 0);

  // Legitimate guest access via /api/playback-token + roomId works
  const mintRes = await worker.fetch(
    new Request(
      `https://worker.example/api/playback-token?roomId=${VALID_ROOM_ID}&videoId=${VALID_VIDEO_ID}`,
      { headers: { Origin: ALLOWED_ORIGIN } }
    ),
    BASE_ENV,
    ctx
  );
  assert.equal(mintRes.status, 200);
  const { token: guestToken } = await mintRes.json();
  assert.ok(guestToken);

  const okRes = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${guestToken}`),
    BASE_ENV,
    ctx
  );
  assert.equal(okRes.status, 200);
  await okRes.arrayBuffer();
  await ctx.flush();
  assert.equal(calls.length, 1);
});

test('19. Expired playback token is rejected with 401 token_expired', async () => {
  const { fetchImpl, calls } = createDriveRangeResponder(4096);
  const worker = createWorkerHandler({ fetchImpl, getCache: () => createMockCloudflareCache() });
  const { token: expiredToken } = await mintPlaybackToken({
    videoId: VALID_VIDEO_ID,
    roomId: VALID_ROOM_ID,
    ttlSeconds: 60,
    nowSeconds: Math.floor(Date.now() / 1000) - 120,
    secret: TEST_SECRET,
  });

  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${expiredToken}`),
    BASE_ENV,
    makeMockCtx()
  );

  assert.equal(res.status, 401);
  const body = await res.json();
  assert.equal(body.error, 'token_expired');
  assert.equal(calls.length, 0);
});

test('20. Cross-block Range request streams seamlessly across two 10 MiB cached blocks', async () => {
  const totalSize = 25 * 1024 * 1024;
  const { fetchImpl, calls } = createDriveRangeResponder(totalSize);
  const cache = createMockCloudflareCache();
  const worker = createWorkerHandler({ fetchImpl, getCache: () => cache });
  const ctx = makeMockCtx();
  const token = await authToken();

  const start = CACHE_BLOCK_SIZE - 500;
  const end = CACHE_BLOCK_SIZE + 499;
  const res = await worker.fetch(
    new Request(`https://worker.example/api/video/${VALID_VIDEO_ID}?token=${token}`, {
      headers: { Range: `bytes=${start}-${end}` },
    }),
    BASE_ENV,
    ctx
  );
  const body = new Uint8Array(await res.arrayBuffer());
  await ctx.flush();

  assert.equal(res.status, 206);
  assert.equal(res.headers.get('Content-Range'), `bytes ${start}-${end}/${totalSize}`);
  assert.equal(res.headers.get('Content-Length'), '1000');
  assert.deepEqual(body, makePatternBytes(1000, start));
  assert.equal(calls.length, 2);
  assert.equal(cache.store.size, 2);
});

