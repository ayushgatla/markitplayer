/**
 * MarkitPlayer - Production Cloudflare Video Proxy Worker
 *
 * Architecture:
 * - Storage: Google Drive (`drive.usercontent.google.com/download`)
 * - Edge Delivery & Caching: Cloudflare Workers + Cache API (`caches.default`)
 *   Because Cloudflare's Cache API rejects 206 Partial Content in `cache.put()`,
 *   the Worker fetches and caches fixed-size 10 MiB aligned blocks as internal
 *   `200 OK` entries and streams exact byte slices for any valid Range request.
 * - Security: Enforces playback authorization via HMAC-SHA256 signed playback
 *   tokens (`?token=...`) and/or Supabase room verification (`?roomId=...`),
 *   strict video ID validation, origin-allowlisted CORS, and SSRF-safe Drive
 *   confirmation URL validation.
 */

export const MAX_CHUNK_SIZE = 10 * 1024 * 1024; // Exactly 10 MiB
export const CACHE_BLOCK_SIZE = MAX_CHUNK_SIZE;
const DEFAULT_CACHE_TTL_SECONDS = 86400; // 24 hours for validated immutable media blocks
const DEFAULT_TOKEN_TTL_SECONDS = 4 * 3600; // 4 hours
const ROOM_VERIFY_TTL_MS = 60 * 1000; // 60 seconds per-isolate cache
const MAX_HTML_INSPECT_BYTES = 512 * 1024; // 512 KiB safety cap for Drive HTML error/confirm pages
const MAX_URL_LENGTH = 2048;

const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{10,128}$/;
const ROOM_ID_REGEX = /^[a-zA-Z0-9_-]{4,128}$/;

const DEFAULT_ALLOWED_ORIGINS = [
  'https://www.blasync.in',
  'https://blasync.in',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

const DRIVE_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const ALLOWED_DRIVE_HOSTS = new Set([
  'drive.usercontent.google.com',
  'drive.google.com',
  'docs.google.com',
]);

// ============================================================================
// Structured Observability & Metrics
// ============================================================================

export function createMetricsStore() {
  return {
    cacheHits: 0,
    cacheMisses: 0,
    originRequests: 0,
    originBytesFetched: 0,
    clientBytesDelivered: 0,
    rangeFailures: 0,
    quotaErrors: 0,
    invalidRequests: 0,
    authFailures: 0,
    originErrorsByStatus: {},
  };
}

function recordOriginStatus(metrics, status) {
  const key = String(status);
  metrics.originErrorsByStatus[key] = (metrics.originErrorsByStatus[key] || 0) + 1;
}

function emitLog(level, event, fields) {
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  };
  const line = JSON.stringify(payload);
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

// ============================================================================
// CORS & Security Helpers
// ============================================================================

function getAllowedOrigins(env) {
  const configured = env?.ALLOWED_ORIGINS;
  if (typeof configured === 'string' && configured.trim()) {
    return configured
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return DEFAULT_ALLOWED_ORIGINS;
}

export function isOriginAllowed(origin, env) {
  if (!origin) return false;
  const allowlist = getAllowedOrigins(env);
  return allowlist.includes(origin);
}

function buildCorsHeaders(request, env, { allowCredentials = false } = {}) {
  const origin = request.headers.get('Origin');
  const headers = new Headers();

  if (origin && isOriginAllowed(origin, env)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Vary', 'Origin');
    if (allowCredentials) {
      headers.set('Access-Control-Allow-Credentials', 'true');
    }
  } else if (!origin) {
    // Non-browser / same-origin direct request; never combine '*' with credentials
    if (!allowCredentials) {
      headers.set('Access-Control-Allow-Origin', '*');
    }
  }

  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Range, Content-Type, Accept, Cache-Control, Pragma, Authorization'
  );
  headers.set(
    'Access-Control-Expose-Headers',
    'Content-Range, Content-Length, Accept-Ranges, X-Cache, X-Markit-Request-Id'
  );
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  return headers;
}

function jsonErrorResponse(request, env, status, code, message, extraHeaders = {}, requestId = '') {
  const headers = buildCorsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  if (requestId) headers.set('X-Markit-Request-Id', requestId);

  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) {
      headers.set(k, String(v));
    }
  }

  return new Response(
    JSON.stringify({
      error: code,
      message,
      requestId: requestId || undefined,
    }),
    { status, headers }
  );
}

// ============================================================================
// Base64URL & HMAC-SHA256 Playback Token Helpers
// ============================================================================

function toBase64Url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(str) {
  if (typeof str !== 'string' || !/^[A-Za-z0-9_-]+$/.test(str)) {
    return null;
  }
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function importHmacKey(secret, usages) {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    usages
  );
}

export async function mintPlaybackToken({ videoId, roomId = null, ttlSeconds = DEFAULT_TOKEN_TTL_SECONDS, secret, nowSeconds = Math.floor(Date.now() / 1000) }) {
  if (!secret) throw new Error('PLAYBACK_TOKEN_SECRET is not configured');
  const payloadObj = {
    vid: videoId,
    rid: roomId || undefined,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  };
  const payloadBytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const payloadB64 = toBase64Url(payloadBytes);
  const key = await importHmacKey(secret, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sigBuf));
  return {
    token: `${payloadB64}.${sigB64}`,
    expiresAt: payloadObj.exp,
  };
}

export async function verifyPlaybackToken(token, expectedVideoId, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret || typeof token !== 'string') {
    return { valid: false, status: 401, code: 'missing_or_unconfigured_token' };
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    return { valid: false, status: 401, code: 'malformed_token' };
  }
  const [payloadB64, sigB64] = parts;
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) {
    return { valid: false, status: 401, code: 'malformed_token' };
  }

  const key = await importHmacKey(secret, ['verify']);
  const sigOk = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    new TextEncoder().encode(payloadB64)
  );
  if (!sigOk) {
    return { valid: false, status: 401, code: 'invalid_token_signature' };
  }

  let payload;
  try {
    payload = JSON.parse(new TextDecoder().decode(payloadBytes));
  } catch {
    return { valid: false, status: 401, code: 'malformed_token_payload' };
  }

  if (typeof payload.exp !== 'number' || payload.exp <= nowSeconds) {
    return { valid: false, status: 401, code: 'token_expired' };
  }

  if (payload.vid !== expectedVideoId) {
    return { valid: false, status: 403, code: 'token_video_mismatch' };
  }

  return { valid: true, payload };
}

// ============================================================================
// MarkitPlayer Room Authorization (Supabase integration)
// ============================================================================

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function roomContainsDriveVideoId(rawVideoUrl, videoId) {
  if (typeof rawVideoUrl !== 'string' || !rawVideoUrl) return false;
  // Match exact Drive ID token boundaries inside plain URLs or JSON version payloads
  const pattern = new RegExp(`(^|[^a-zA-Z0-9_-])${escapeRegExp(videoId)}([^a-zA-Z0-9_-]|$)`);
  return pattern.test(rawVideoUrl);
}

async function verifyRoomVideoAccess({ roomId, videoId, authHeader, env, fetchImpl, roomVerifyCache }) {
  if (!ROOM_ID_REGEX.test(roomId)) {
    return { authorized: false, status: 400, code: 'invalid_room_id' };
  }

  const supabaseUrl = env?.SUPABASE_URL;
  const supabaseAnonKey = env?.SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    return { authorized: false, status: 401, code: 'auth_required' };
  }

  const authFingerprint = authHeader ? await hashShort(authHeader) : 'anon';
  const cacheKey = `${roomId}:${videoId}:${authFingerprint}`;
  const cached = roomVerifyCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.result;
  }

  const restUrl = `${supabaseUrl.replace(/\/+$/, '')}/rest/v1/rooms?id=eq.${encodeURIComponent(roomId)}&select=id,video_url`;
  const headers = new Headers();
  headers.set('apikey', supabaseAnonKey);
  headers.set(
    'Authorization',
    authHeader && authHeader.startsWith('Bearer ') ? authHeader : `Bearer ${supabaseAnonKey}`
  );
  headers.set('Accept', 'application/json');

  let resp;
  try {
    resp = await fetchImpl(restUrl, { method: 'GET', headers });
  } catch {
    return { authorized: false, status: 503, code: 'auth_backend_unavailable' };
  }

  if (!resp.ok) {
    const result = {
      authorized: false,
      status: resp.status === 401 || resp.status === 403 ? resp.status : 403,
      code: 'room_access_denied',
    };
    return result;
  }

  let rows;
  try {
    rows = await resp.json();
  } catch {
    return { authorized: false, status: 502, code: 'auth_backend_invalid_response' };
  }

  if (!Array.isArray(rows) || rows.length === 0) {
    return { authorized: false, status: 403, code: 'room_not_found_or_denied' };
  }

  const room = rows[0];
  if (!roomContainsDriveVideoId(room.video_url, videoId)) {
    return { authorized: false, status: 403, code: 'video_not_in_room' };
  }

  const okResult = { authorized: true, roomId: room.id, scope: `room:${room.id}` };
  roomVerifyCache.set(cacheKey, {
    expiresAt: Date.now() + ROOM_VERIFY_TTL_MS,
    result: okResult,
  });
  return okResult;
}

async function hashShort(input) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return toBase64Url(new Uint8Array(buf)).slice(0, 16);
}

async function authorizePlayback({ request, url, videoId, env, fetchImpl, roomVerifyCache }) {
  const queryToken = url.searchParams.get('token');
  const authHeader = request.headers.get('Authorization');
  const bearerToken =
    authHeader && authHeader.toLowerCase().startsWith('bearer ')
      ? authHeader.slice(7).trim()
      : null;

  const token = queryToken || (bearerToken && bearerToken.split('.').length === 2 ? bearerToken : null);

  if (token) {
    if (!env?.PLAYBACK_TOKEN_SECRET) {
      return { authorized: false, status: 401, code: 'playback_tokens_not_configured' };
    }
    const check = await verifyPlaybackToken(token, videoId, env.PLAYBACK_TOKEN_SECRET);
    if (!check.valid) {
      return { authorized: false, status: check.status, code: check.code };
    }
    return {
      authorized: true,
      mode: 'token',
      roomId: check.payload.rid || null,
    };
  }

  const roomId = url.searchParams.get('roomId');
  if (roomId) {
    const roomCheck = await verifyRoomVideoAccess({
      roomId,
      videoId,
      authHeader,
      env,
      fetchImpl,
      roomVerifyCache,
    });
    if (!roomCheck.authorized) {
      return roomCheck;
    }
    return {
      authorized: true,
      mode: 'room',
      roomId: roomCheck.roomId,
    };
  }

  // Explicitly disallow bare unauthenticated /api/video/:id access
  return { authorized: false, status: 401, code: 'playback_authorization_required' };
}

// ============================================================================
// HTTP Range Parsing & Validation
// ============================================================================

export function parseRangeHeader(rawRange) {
  if (rawRange === null || rawRange === undefined || rawRange === '') {
    return { kind: 'none' };
  }

  if (typeof rawRange !== 'string' || rawRange.length > 128) {
    return { kind: 'invalid', reason: 'malformed_range' };
  }

  const trimmed = rawRange.trim();
  if (!/^bytes=/i.test(trimmed)) {
    return { kind: 'invalid', reason: 'unsupported_range_unit' };
  }

  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) {
    return { kind: 'invalid', reason: spec.includes(',') ? 'multi_range_unsupported' : 'empty_range' };
  }

  const match = spec.match(/^(\d*)-(\d*)$/);
  if (!match) {
    return { kind: 'invalid', reason: 'malformed_range' };
  }

  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    return { kind: 'invalid', reason: 'empty_range' };
  }

  if (startStr === '') {
    const suffixLength = Number(endStr);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) {
      return { kind: 'invalid', reason: 'invalid_suffix_range' };
    }
    return { kind: 'suffix', suffixLength };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0) {
    return { kind: 'invalid', reason: 'invalid_range_start' };
  }

  if (endStr === '') {
    return { kind: 'open', start };
  }

  const end = Number(endStr);
  if (!Number.isSafeInteger(end) || end < start) {
    return { kind: 'invalid', reason: 'invalid_range_bounds' };
  }

  return { kind: 'explicit', start, end };
}

export function parseContentRangeHeader(headerValue) {
  if (!headerValue || typeof headerValue !== 'string') return null;
  const m = headerValue.trim().match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === '*' ? null : Number(m[3]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
    return null;
  }
  if (total !== null && (!Number.isSafeInteger(total) || end >= total)) {
    return null;
  }
  return { start, end, total };
}

function rangeUnsatisfiableResponse(request, env, totalSize, requestId) {
  const headers = buildCorsHeaders(request, env);
  headers.set('Content-Range', `bytes */${totalSize !== null && totalSize !== undefined ? totalSize : '*'}`);
  headers.set('Cache-Control', 'no-store');
  headers.set('X-Markit-Request-Id', requestId);
  return new Response(
    JSON.stringify({
      error: 'range_not_satisfiable',
      message: 'The requested Range cannot be satisfied.',
      requestId,
    }),
    {
      status: 416,
      headers: (() => {
        headers.set('Content-Type', 'application/json; charset=utf-8');
        return headers;
      })(),
    }
  );
}

// ============================================================================
// Google Drive Origin Fetching & Validation
// ============================================================================

function validateDriveActionUrl(actionRaw) {
  try {
    const u = new URL(actionRaw, 'https://drive.usercontent.google.com');
    if (u.protocol !== 'https:' || !ALLOWED_DRIVE_HOSTS.has(u.hostname)) {
      return null;
    }
    return u;
  } catch {
    return null;
  }
}

function classifyHtmlDriveError(htmlText, httpStatus) {
  const lower = htmlText.toLowerCase();
  if (
    httpStatus === 429 ||
    lower.includes('quota exceeded') ||
    lower.includes('too many users have viewed or downloaded') ||
    lower.includes('download quota')
  ) {
    return {
      status: 503,
      code: 'quota_exceeded',
      message: 'Google Drive download quota exceeded for this file.',
    };
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('you need access') ||
    lower.includes('request access') ||
    lower.includes('accounts.google.com') ||
    lower.includes('servicelogin') ||
    lower.includes('permission')
  ) {
    return {
      status: 403,
      code: 'permission_denied',
      message: 'Google Drive denied access to this file.',
    };
  }

  if (
    httpStatus === 404 ||
    lower.includes('file you have requested does not exist') ||
    lower.includes('not found')
  ) {
    return {
      status: 404,
      code: 'not_found',
      message: 'Google Drive file was not found.',
    };
  }

  return {
    status: 502,
    code: 'drive_blocked',
    message: 'Google Drive returned an unexpected HTML response instead of media.',
  };
}

async function readBoundedText(response, maxBytes = MAX_HTML_INSPECT_BYTES) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        const remaining = maxBytes - total;
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          break;
        }
        if (value.byteLength > remaining) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder().decode(combined);
}

async function cancelBodySafely(response) {
  try {
    if (response?.body) {
      await response.body.cancel();
    }
  } catch {
    // Ignore stream cancel errors
  }
}

function isMediaContentType(contentType) {
  if (!contentType) return true; // Normalized later if omitted
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (
    mime.startsWith('text/') ||
    mime === 'application/xhtml+xml' ||
    mime === 'application/json' ||
    mime === 'application/xml'
  ) {
    return false;
  }
  return true;
}

function normalizeMediaContentType(contentType) {
  if (!contentType) return 'video/mp4';
  const mime = contentType.split(';')[0].trim().toLowerCase();
  if (!mime || mime === 'application/octet-stream') {
    return 'video/mp4';
  }
  return mime;
}

async function fetchDriveRange({ videoId, rangeHeader, fetchImpl, metrics }) {
  const reqHeaders = new Headers();
  reqHeaders.set('Range', rangeHeader);
  reqHeaders.set('User-Agent', DRIVE_BROWSER_UA);

  const primaryUrl = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(videoId)}&export=download&confirm=t`;
  metrics.originRequests += 1;
  let driveRes = await fetchImpl(primaryUrl, {
    method: 'GET',
    headers: reqHeaders,
    redirect: 'follow',
  });

  let contentType = driveRes.headers.get('content-type') || '';

  // Handle Google Drive HTML confirmation form / error page
  if (contentType.toLowerCase().includes('text/html') || contentType.toLowerCase().includes('application/xhtml+xml')) {
    const htmlText = await readBoundedText(driveRes);

    const uuidMatch = htmlText.match(/name=["']uuid["'][^>]*value=["']([^"']+)["']/i) ||
                      htmlText.match(/value=["']([^"']+)["'][^>]*name=["']uuid["']/i);
    const confirmMatch =
      htmlText.match(/name=["']confirm["'][^>]*value=["']([^"']+)["']/i) ||
      htmlText.match(/confirm=([0-9A-Za-z_-]+)/i);

    if (uuidMatch && uuidMatch[1]) {
      const confirmToken = (confirmMatch && confirmMatch[1]) || 't';
      const actionMatch = htmlText.match(/<form[^>]*action=["']([^"']+)["']/i);
      const baseAction = actionMatch
        ? validateDriveActionUrl(actionMatch[1])
        : new URL('https://drive.usercontent.google.com/download');

      if (!baseAction) {
        recordOriginStatus(metrics, driveRes.status);
        return {
          ok: false,
          status: 502,
          code: 'invalid_confirmation_redirect',
          message: 'Google Drive returned an untrusted confirmation form target.',
        };
      }

      baseAction.searchParams.set('id', videoId);
      baseAction.searchParams.set('export', 'download');
      baseAction.searchParams.set('confirm', confirmToken);
      baseAction.searchParams.set('uuid', uuidMatch[1]);

      metrics.originRequests += 1;
      driveRes = await fetchImpl(baseAction.toString(), {
        method: 'GET',
        headers: reqHeaders,
        redirect: 'follow',
      });
      contentType = driveRes.headers.get('content-type') || '';

      if (contentType.toLowerCase().includes('text/html') || contentType.toLowerCase().includes('application/xhtml+xml')) {
        const retryHtml = await readBoundedText(driveRes);
        const classified = classifyHtmlDriveError(retryHtml, driveRes.status);
        if (classified.code === 'quota_exceeded') metrics.quotaErrors += 1;
        recordOriginStatus(metrics, driveRes.status);
        return { ok: false, ...classified, originStatus: driveRes.status };
      }
    } else {
      const classified = classifyHtmlDriveError(htmlText, driveRes.status);
      if (classified.code === 'quota_exceeded') metrics.quotaErrors += 1;
      recordOriginStatus(metrics, driveRes.status);
      return { ok: false, ...classified, originStatus: driveRes.status };
    }
  }

  if (driveRes.status === 416) {
    await cancelBodySafely(driveRes);
    const crHeader = driveRes.headers.get('content-range');
    const totalMatch = crHeader && crHeader.match(/bytes\s+\*\/(\d+)/i);
    return {
      ok: false,
      status: 416,
      code: 'range_not_satisfiable',
      message: 'Requested byte range is outside the media file bounds.',
      totalSize: totalMatch ? Number(totalMatch[1]) : null,
      originStatus: 416,
    };
  }

  if (driveRes.status === 401 || driveRes.status === 403) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 403,
      code: 'permission_denied',
      message: 'Google Drive denied access to this file.',
      originStatus: driveRes.status,
    };
  }

  if (driveRes.status === 404) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 404,
      code: 'not_found',
      message: 'Google Drive file was not found.',
      originStatus: 404,
    };
  }

  if (driveRes.status === 429) {
    await cancelBodySafely(driveRes);
    metrics.quotaErrors += 1;
    recordOriginStatus(metrics, 429);
    return {
      ok: false,
      status: 503,
      code: 'quota_exceeded',
      message: 'Google Drive rate or download quota exceeded.',
      originStatus: 429,
    };
  }

  // Never allow HTTP 200 when a bounded Range request was sent (origin ignored Range)
  if (driveRes.status === 200) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, 200);
    return {
      ok: false,
      status: 502,
      code: 'origin_range_ignored',
      message: 'Origin ignored the Range request and returned HTTP 200.',
      originStatus: 200,
    };
  }

  if (driveRes.status !== 206) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 502,
      code: 'unexpected_origin_status',
      message: `Unexpected Google Drive response status: ${driveRes.status}`,
      originStatus: driveRes.status,
    };
  }

  if (!isMediaContentType(contentType)) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 502,
      code: 'invalid_origin_content_type',
      message: `Origin returned non-media Content-Type: ${contentType}`,
      originStatus: driveRes.status,
    };
  }

  const parsedCR = parseContentRangeHeader(driveRes.headers.get('content-range'));
  if (!parsedCR) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 502,
      code: 'invalid_origin_content_range',
      message: 'Origin returned HTTP 206 with missing or malformed Content-Range header.',
      originStatus: driveRes.status,
    };
  }

  const returnedLen = parsedCR.end - parsedCR.start + 1;
  if (returnedLen > CACHE_BLOCK_SIZE) {
    await cancelBodySafely(driveRes);
    recordOriginStatus(metrics, driveRes.status);
    return {
      ok: false,
      status: 502,
      code: 'oversized_origin_chunk',
      message: 'Origin returned a chunk exceeding the maximum 10 MiB limit.',
      originStatus: driveRes.status,
    };
  }

  return {
    ok: true,
    response: driveRes,
    contentType: normalizeMediaContentType(contentType),
    start: parsedCR.start,
    end: parsedCR.end,
    totalSize: parsedCR.total,
    originStatus: 206,
  };
}

// ============================================================================
// Cache API (200 OK Fixed Block Storage) & Singleflight Coalescing
// ============================================================================

function buildBlockCacheRequest(videoId, blockIndex) {
  return new Request(
    `https://cache.markitplayer.internal/v1/drive/${encodeURIComponent(videoId)}/block/${blockIndex}?bs=${CACHE_BLOCK_SIZE}`,
    { method: 'GET' }
  );
}

function concatUint8Arrays(chunks, totalLen) {
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Streams a byte sub-range [sliceStart, sliceEnd] (inclusive) from a ReadableStream
 * whose byte 0 corresponds to block byte 0, without buffering the whole block.
 */
function createSlicedByteStream(sourceStream, sliceStart, sliceEnd, onBytesDelivered) {
  const reader = sourceStream.getReader();
  let streamPos = 0;
  let finished = false;

  return new ReadableStream({
    async pull(controller) {
      while (!finished) {
        const { done, value } = await reader.read();
        if (done) {
          finished = true;
          controller.close();
          reader.releaseLock();
          return;
        }
        if (!value || value.byteLength === 0) continue;

        const chunkStart = streamPos;
        const chunkEnd = streamPos + value.byteLength - 1;
        streamPos += value.byteLength;

        if (chunkEnd < sliceStart) {
          continue;
        }

        const localStart = Math.max(0, sliceStart - chunkStart);
        const localEnd = Math.min(value.byteLength - 1, sliceEnd - chunkStart);
        if (localEnd >= localStart) {
          const slice = value.subarray(localStart, localEnd + 1);
          if (onBytesDelivered) onBytesDelivered(slice.byteLength);
          controller.enqueue(slice);
        }

        if (chunkEnd >= sliceEnd) {
          finished = true;
          controller.close();
          await reader.cancel().catch(() => {});
          reader.releaseLock();
          return;
        }
      }
    },
    async cancel(reason) {
      finished = true;
      await reader.cancel(reason).catch(() => {});
      reader.releaseLock();
    },
  });
}

function concatenateStreams(streams) {
  let index = 0;
  let activeReader = null;

  return new ReadableStream({
    async pull(controller) {
      while (index < streams.length) {
        if (!activeReader) {
          activeReader = streams[index].getReader();
        }
        const { done, value } = await activeReader.read();
        if (done) {
          activeReader.releaseLock();
          activeReader = null;
          index += 1;
          continue;
        }
        if (value && value.byteLength > 0) {
          controller.enqueue(value);
          return;
        }
      }
      controller.close();
    },
    async cancel(reason) {
      if (activeReader) {
        await activeReader.cancel(reason).catch(() => {});
        activeReader.releaseLock();
        activeReader = null;
      }
      for (let i = index; i < streams.length; i++) {
        await streams[i].cancel(reason).catch(() => {});
      }
    },
  });
}

async function getBlock({
  videoId,
  blockIndex,
  cache,
  ctx,
  fetchImpl,
  inFlightFetches,
  metrics,
  cacheTtlSeconds,
}) {
  const cacheReq = buildBlockCacheRequest(videoId, blockIndex);
  if (cache) {
    try {
      const cachedRes = await cache.match(cacheReq);
      if (cachedRes && cachedRes.status === 200) {
        const blockStart = Number(cachedRes.headers.get('X-Markit-Block-Start'));
        const blockLength = Number(cachedRes.headers.get('Content-Length'));
        const totalSizeHeader = cachedRes.headers.get('X-Markit-Total-Size');
        const totalSize = totalSizeHeader && totalSizeHeader !== 'unknown' ? Number(totalSizeHeader) : null;
        const contentType = cachedRes.headers.get('Content-Type') || 'video/mp4';

        if (Number.isSafeInteger(blockStart) && Number.isSafeInteger(blockLength) && blockLength > 0) {
          metrics.cacheHits += 1;
          return {
            ok: true,
            cacheStatus: 'HIT',
            blockStart,
            blockLength,
            totalSize,
            contentType,
            originStatus: null,
            getStream: () => cachedRes.body,
          };
        }
      }
    } catch {
      // Cache match failure falls back cleanly to origin
    }
  }

  metrics.cacheMisses += 1;
  const flightKey = `${videoId}:${blockIndex}`;
  let flight = inFlightFetches.get(flightKey);

  if (!flight) {
    flight = startSingleflightBlockFetch({
      videoId,
      blockIndex,
      cache,
      cacheReq,
      ctx,
      fetchImpl,
      inFlightFetches,
      flightKey,
      metrics,
      cacheTtlSeconds,
    });
    inFlightFetches.set(flightKey, flight);
  }

  const meta = await flight.headerPromise;
  if (!meta.ok) {
    return meta;
  }

  // Subscribe to the singleflight stream (receives already-arrived chunks + live chunks)
  const subStream = flight.subscribe();
  return {
    ok: true,
    cacheStatus: 'MISS',
    blockStart: meta.blockStart,
    blockLength: meta.blockLength,
    totalSize: meta.totalSize,
    contentType: meta.contentType,
    originStatus: meta.originStatus,
    getStream: () => subStream,
  };
}

function startSingleflightBlockFetch({
  videoId,
  blockIndex,
  cache,
  cacheReq,
  ctx,
  fetchImpl,
  inFlightFetches,
  flightKey,
  metrics,
  cacheTtlSeconds,
}) {
  const blockStart = blockIndex * CACHE_BLOCK_SIZE;
  const blockEnd = blockStart + CACHE_BLOCK_SIZE - 1;
  const subscribers = new Set();
  const bufferedChunks = [];
  let bufferedBytes = 0;
  let streamCompleted = false;
  let streamError = null;

  const subscribe = () => {
    let sentChunks = 0;
    let mySub = null;
    return new ReadableStream({
      start(controller) {
        // Replay chunks received so far while preserving stream order
        for (; sentChunks < bufferedChunks.length; sentChunks++) {
          controller.enqueue(bufferedChunks[sentChunks]);
        }
        if (streamError) {
          controller.error(streamError);
          return;
        }
        if (streamCompleted) {
          controller.close();
          return;
        }
        mySub = { controller, closed: false };
        subscribers.add(mySub);
      },
      cancel() {
        if (mySub && !mySub.closed) {
          mySub.closed = true;
          subscribers.delete(mySub);
        }
      },
    });
  };

  const headerPromise = (async () => {
    try {
      const origin = await fetchDriveRange({
        videoId,
        rangeHeader: `bytes=${blockStart}-${blockEnd}`,
        fetchImpl,
        metrics,
      });

      if (!origin.ok) {
        inFlightFetches.delete(flightKey);
        return origin;
      }

      if (origin.start !== blockStart) {
        await cancelBodySafely(origin.response);
        inFlightFetches.delete(flightKey);
        return {
          ok: false,
          status: 502,
          code: 'origin_range_mismatch',
          message: `Origin returned start offset ${origin.start} instead of requested ${blockStart}.`,
          originStatus: origin.originStatus,
        };
      }

      const expectedLen = origin.end - origin.start + 1;
      const meta = {
        ok: true,
        blockStart: origin.start,
        blockLength: expectedLen,
        totalSize: origin.totalSize,
        contentType: origin.contentType,
        originStatus: origin.originStatus,
      };

      // Pump origin body to all live subscribers & cache as a 200 OK block
      const pumpPromise = (async () => {
        const reader = origin.response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;

            // Enforce hard 10 MiB bound even if origin sends more than declared
            if (bufferedBytes + value.byteLength > CACHE_BLOCK_SIZE) {
              throw new Error('Origin chunk exceeded 10 MiB limit during streaming');
            }

            metrics.originBytesFetched += value.byteLength;
            bufferedChunks.push(value);
            bufferedBytes += value.byteLength;

            for (const sub of subscribers) {
              if (!sub.closed) {
                try {
                  sub.controller.enqueue(value);
                } catch {
                  sub.closed = true;
                  subscribers.delete(sub);
                }
              }
            }
          }

          streamCompleted = true;
          for (const sub of subscribers) {
            if (!sub.closed) {
              sub.closed = true;
              try {
                sub.controller.close();
              } catch {
                // Ignore closed controller
              }
            }
          }
          subscribers.clear();

          // Store complete validated block in Cache API as 200 OK (never 206)
          if (cache && bufferedBytes > 0 && bufferedBytes === expectedLen) {
            const fullBlockBytes = concatUint8Arrays(bufferedChunks, bufferedBytes);
            const cacheHeaders = new Headers();
            cacheHeaders.set('Content-Type', meta.contentType);
            cacheHeaders.set('Content-Length', String(bufferedBytes));
            cacheHeaders.set('Cache-Control', `public, max-age=${cacheTtlSeconds}`);
            cacheHeaders.set('X-Markit-Block-Start', String(meta.blockStart));
            cacheHeaders.set(
              'X-Markit-Total-Size',
              meta.totalSize !== null ? String(meta.totalSize) : 'unknown'
            );

            const cacheResponse = new Response(fullBlockBytes, {
              status: 200,
              headers: cacheHeaders,
            });
            try {
              await cache.put(cacheReq, cacheResponse);
            } catch {
              // Cache write errors must never fail active playback
            }
          }
        } catch (err) {
          streamError = err;
          for (const sub of subscribers) {
            if (!sub.closed) {
              sub.closed = true;
              try {
                sub.controller.error(err);
              } catch {
                // Ignore errored controller
              }
            }
          }
          subscribers.clear();
        } finally {
          reader.releaseLock();
          inFlightFetches.delete(flightKey);
        }
      })();

      if (ctx && typeof ctx.waitUntil === 'function') {
        ctx.waitUntil(pumpPromise);
      }

      return meta;
    } catch (err) {
      inFlightFetches.delete(flightKey);
      return {
        ok: false,
        status: 502,
        code: 'origin_fetch_failed',
        message: err?.message || 'Failed to fetch from Google Drive.',
      };
    }
  })();

  return { headerPromise, subscribe };
}

// ============================================================================
// Metadata Probe for HEAD / Suffix Ranges
// ============================================================================

async function probeFileMetadata({ videoId, cache, fetchImpl, metrics }) {
  // Check cached Block 0 first for zero-origin metadata lookup
  if (cache) {
    try {
      const cached0 = await cache.match(buildBlockCacheRequest(videoId, 0));
      if (cached0 && cached0.status === 200) {
        const totalHdr = cached0.headers.get('X-Markit-Total-Size');
        const totalSize = totalHdr && totalHdr !== 'unknown' ? Number(totalHdr) : null;
        return {
          ok: true,
          cacheStatus: 'HIT',
          totalSize,
          contentType: cached0.headers.get('Content-Type') || 'video/mp4',
        };
      }
    } catch {
      // Fallback to 1-byte origin probe
    }
  }

  metrics.cacheMisses += 1;
  const probe = await fetchDriveRange({
    videoId,
    rangeHeader: 'bytes=0-0',
    fetchImpl,
    metrics,
  });

  if (!probe.ok) {
    return probe;
  }

  await cancelBodySafely(probe.response);
  metrics.originBytesFetched += 1;

  return {
    ok: true,
    cacheStatus: 'MISS',
    totalSize: probe.totalSize,
    contentType: probe.contentType,
    originStatus: probe.originStatus,
  };
}

// ============================================================================
// Worker Entrypoint Factory
// ============================================================================

export function createWorkerHandler({
  fetchImpl = (...args) => globalThis.fetch(...args),
  getCache = () => (typeof caches !== 'undefined' ? caches.default : null),
  metrics = createMetricsStore(),
} = {}) {
  const inFlightFetches = new Map();
  const roomVerifyCache = new Map();

  return {
    metrics,
    async fetch(request, env = {}, ctx = { waitUntil: () => {} }) {
      const startedAt = Date.now();
      const requestId =
        typeof crypto?.randomUUID === 'function'
          ? crypto.randomUUID().slice(0, 12)
          : Math.random().toString(36).slice(2, 14);

      if (!request.url || request.url.length > MAX_URL_LENGTH) {
        metrics.invalidRequests += 1;
        return jsonErrorResponse(request, env, 414, 'uri_too_long', 'Request URL is too long.', {}, requestId);
      }

      let url;
      try {
        url = new URL(request.url);
      } catch {
        metrics.invalidRequests += 1;
        return jsonErrorResponse(request, env, 400, 'invalid_url', 'Malformed request URL.', {}, requestId);
      }

      // 1. CORS Preflight
      if (request.method === 'OPTIONS') {
        const origin = request.headers.get('Origin');
        const allowCreds = Boolean(request.headers.get('Access-Control-Request-Headers')?.toLowerCase().includes('authorization'));
        if (origin && !isOriginAllowed(origin, env)) {
          metrics.authFailures += 1;
          return jsonErrorResponse(request, env, 403, 'origin_not_allowed', 'CORS origin is not permitted.', {}, requestId);
        }
        const headers = buildCorsHeaders(request, env, { allowCredentials: allowCreds });
        headers.set('Access-Control-Max-Age', '86400');
        headers.set('X-Markit-Request-Id', requestId);
        return new Response(null, { status: 204, headers });
      }

      // 2. Playback Token Minting Endpoint: GET/POST /api/playback-token?roomId=...&videoId=...
      if (url.pathname === '/api/playback-token') {
        if (request.method !== 'GET' && request.method !== 'POST') {
          return jsonErrorResponse(
            request,
            env,
            405,
            'method_not_allowed',
            'Method not allowed.',
            { Allow: 'GET, POST, OPTIONS' },
            requestId
          );
        }

        const roomId = url.searchParams.get('roomId') || '';
        const videoId = url.searchParams.get('videoId') || '';

        if (!VIDEO_ID_REGEX.test(videoId) || !ROOM_ID_REGEX.test(roomId)) {
          metrics.invalidRequests += 1;
          return jsonErrorResponse(
            request,
            env,
            400,
            'invalid_parameters',
            'Valid roomId and videoId are required.',
            {},
            requestId
          );
        }

        if (!env?.PLAYBACK_TOKEN_SECRET) {
          return jsonErrorResponse(
            request,
            env,
            501,
            'playback_tokens_unavailable',
            'Playback token signing is not configured.',
            {},
            requestId
          );
        }

        const authHeader = request.headers.get('Authorization');
        const roomCheck = await verifyRoomVideoAccess({
          roomId,
          videoId,
          authHeader,
          env,
          fetchImpl,
          roomVerifyCache,
        });

        if (!roomCheck.authorized) {
          metrics.authFailures += 1;
          emitLog('warn', 'playback_token_denied', {
            requestId,
            videoId,
            roomId,
            code: roomCheck.code,
          });
          return jsonErrorResponse(
            request,
            env,
            roomCheck.status,
            roomCheck.code,
            'Not authorized to access this room video.',
            {},
            requestId
          );
        }

        const ttl = Number(env?.PLAYBACK_TOKEN_TTL_SECONDS) || DEFAULT_TOKEN_TTL_SECONDS;
        const { token, expiresAt } = await mintPlaybackToken({
          videoId,
          roomId: roomCheck.roomId,
          ttlSeconds: ttl,
          secret: env.PLAYBACK_TOKEN_SECRET,
        });

        const headers = buildCorsHeaders(request, env, { allowCredentials: Boolean(authHeader) });
        headers.set('Content-Type', 'application/json; charset=utf-8');
        headers.set('Cache-Control', 'no-store');
        headers.set('X-Markit-Request-Id', requestId);
        return new Response(JSON.stringify({ token, expiresAt }), { status: 200, headers });
      }

      // 3. Healthcheck endpoint
      if (url.pathname === '/health') {
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', 'text/plain; charset=utf-8');
        headers.set('Cache-Control', 'no-store');
        return new Response('OK', { status: 200, headers });
      }

      // 4. Only GET and HEAD allowed on /api/video/:id
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        metrics.invalidRequests += 1;
        return jsonErrorResponse(
          request,
          env,
          405,
          'method_not_allowed',
          'Only GET, HEAD, and OPTIONS are supported.',
          { Allow: 'GET, HEAD, OPTIONS' },
          requestId
        );
      }

      // 5. Strict path & Video ID validation
      const pathMatch = url.pathname.match(/^\/api\/video\/([^/]+)$/);
      if (!pathMatch) {
        metrics.invalidRequests += 1;
        return jsonErrorResponse(request, env, 404, 'not_found', 'Invalid video endpoint.', {}, requestId);
      }

      const videoId = pathMatch[1];
      if (!VIDEO_ID_REGEX.test(videoId)) {
        metrics.invalidRequests += 1;
        emitLog('warn', 'invalid_video_id', { requestId, status: 400 });
        return jsonErrorResponse(request, env, 400, 'invalid_video_id', 'Invalid Google Drive video ID.', {}, requestId);
      }

      // 6. Authorization Gate (BEFORE cache lookup or Google Drive request)
      const authResult = await authorizePlayback({
        request,
        url,
        videoId,
        env,
        fetchImpl,
        roomVerifyCache,
      });

      if (!authResult.authorized) {
        metrics.authFailures += 1;
        emitLog('warn', 'playback_auth_failed', {
          requestId,
          method: request.method,
          videoId,
          status: authResult.status,
          code: authResult.code,
        });
        return jsonErrorResponse(
          request,
          env,
          authResult.status,
          authResult.code,
          'Unauthorized video playback request.',
          {},
          requestId
        );
      }

      // 7. Parse & validate incoming Range header
      const rawRange = request.headers.get('range');
      const parsedRange = parseRangeHeader(rawRange);
      if (parsedRange.kind === 'invalid') {
        metrics.rangeFailures += 1;
        metrics.invalidRequests += 1;
        emitLog('warn', 'invalid_range_header', {
          requestId,
          method: request.method,
          videoId,
          reason: parsedRange.reason,
        });
        return rangeUnsatisfiableResponse(request, env, null, requestId);
      }

      const cache = getCache();
      const cacheTtlSeconds = Number(env?.CACHE_TTL_SECONDS) || DEFAULT_CACHE_TTL_SECONDS;

      // 8. Handle HEAD requests without transferring video body
      if (request.method === 'HEAD') {
        const meta = await probeFileMetadata({ videoId, cache, fetchImpl, metrics });
        if (!meta.ok) {
          emitLog('warn', 'head_origin_error', {
            requestId,
            videoId,
            status: meta.status,
            code: meta.code,
          });
          return jsonErrorResponse(request, env, meta.status, meta.code, meta.message, {}, requestId);
        }

        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', meta.contentType);
        headers.set('Accept-Ranges', 'bytes');
        headers.set('Cache-Control', `public, max-age=${cacheTtlSeconds}`);
        headers.set('X-Cache', meta.cacheStatus);
        headers.set('X-Markit-Request-Id', requestId);

        if (parsedRange.kind === 'none') {
          if (meta.totalSize !== null) {
            headers.set('Content-Length', String(meta.totalSize));
          }
          emitLog('info', 'video_head', {
            requestId,
            videoId,
            status: 200,
            cacheStatus: meta.cacheStatus,
            durationMs: Date.now() - startedAt,
          });
          return new Response(null, { status: 200, headers });
        }

        // Range on HEAD
        if (meta.totalSize === 0) {
          metrics.rangeFailures += 1;
          return rangeUnsatisfiableResponse(request, env, 0, requestId);
        }

        let rStart;
        let rEnd;
        if (parsedRange.kind === 'suffix') {
          if (meta.totalSize === null) {
            metrics.rangeFailures += 1;
            return rangeUnsatisfiableResponse(request, env, null, requestId);
          }
          const clampedSuffix = Math.min(parsedRange.suffixLength, MAX_CHUNK_SIZE);
          rStart = Math.max(0, meta.totalSize - clampedSuffix);
          rEnd = meta.totalSize - 1;
        } else if (parsedRange.kind === 'open') {
          rStart = parsedRange.start;
          rEnd = rStart + MAX_CHUNK_SIZE - 1;
        } else {
          rStart = parsedRange.start;
          rEnd = Math.min(parsedRange.end, rStart + MAX_CHUNK_SIZE - 1);
        }

        if (meta.totalSize !== null) {
          if (rStart >= meta.totalSize) {
            metrics.rangeFailures += 1;
            return rangeUnsatisfiableResponse(request, env, meta.totalSize, requestId);
          }
          rEnd = Math.min(rEnd, meta.totalSize - 1);
        }

        headers.set('Content-Range', `bytes ${rStart}-${rEnd}/${meta.totalSize ?? '*'}`);
        headers.set('Content-Length', String(rEnd - rStart + 1));
        emitLog('info', 'video_head_range', {
          requestId,
          videoId,
          status: 206,
          range: `${rStart}-${rEnd}`,
          cacheStatus: meta.cacheStatus,
          durationMs: Date.now() - startedAt,
        });
        return new Response(null, { status: 206, headers });
      }

      // 9. Resolve target byte bounds [reqStart, reqEnd] (capped at MAX_CHUNK_SIZE = 10 MiB)
      let reqStart = 0;
      let reqEnd = MAX_CHUNK_SIZE - 1;
      let directSuffixFallback = null;

      if (parsedRange.kind === 'open') {
        reqStart = parsedRange.start;
        reqEnd = parsedRange.start + MAX_CHUNK_SIZE - 1;
      } else if (parsedRange.kind === 'explicit') {
        reqStart = parsedRange.start;
        reqEnd = Math.min(parsedRange.end, parsedRange.start + MAX_CHUNK_SIZE - 1);
      } else if (parsedRange.kind === 'suffix') {
        const meta = await probeFileMetadata({ videoId, cache, fetchImpl, metrics });
        if (!meta.ok) {
          return jsonErrorResponse(request, env, meta.status, meta.code, meta.message, {}, requestId);
        }
        if (meta.totalSize === 0) {
          metrics.rangeFailures += 1;
          return rangeUnsatisfiableResponse(request, env, 0, requestId);
        }
        if (meta.totalSize !== null) {
          const clampedSuffix = Math.min(parsedRange.suffixLength, MAX_CHUNK_SIZE);
          reqStart = Math.max(0, meta.totalSize - clampedSuffix);
          reqEnd = meta.totalSize - 1;
        } else if (parsedRange.suffixLength <= MAX_CHUNK_SIZE) {
          directSuffixFallback = parsedRange.suffixLength;
        } else {
          metrics.rangeFailures += 1;
          return rangeUnsatisfiableResponse(request, env, null, requestId);
        }
      }

      // Special case: suffix range when origin doesn't report totalSize in Content-Range
      if (directSuffixFallback !== null) {
        const suffixOrigin = await fetchDriveRange({
          videoId,
          rangeHeader: `bytes=-${directSuffixFallback}`,
          fetchImpl,
          metrics,
        });
        if (!suffixOrigin.ok) {
          if (suffixOrigin.status === 416) {
            metrics.rangeFailures += 1;
            return rangeUnsatisfiableResponse(request, env, suffixOrigin.totalSize ?? null, requestId);
          }
          return jsonErrorResponse(request, env, suffixOrigin.status, suffixOrigin.code, suffixOrigin.message, {}, requestId);
        }
        const len = suffixOrigin.end - suffixOrigin.start + 1;
        metrics.originBytesFetched += len;
        metrics.clientBytesDelivered += len;
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', suffixOrigin.contentType);
        headers.set('Accept-Ranges', 'bytes');
        headers.set('Content-Range', `bytes ${suffixOrigin.start}-${suffixOrigin.end}/${suffixOrigin.totalSize ?? '*'}`);
        headers.set('Content-Length', String(len));
        headers.set('Cache-Control', `public, max-age=${cacheTtlSeconds}`);
        headers.set('X-Cache', 'MISS');
        headers.set('X-Markit-Request-Id', requestId);
        return new Response(suffixOrigin.response.body, { status: 206, headers });
      }

      // 10. Fetch/serve aligned 10 MiB block(s) covering [reqStart, reqEnd]
      const firstBlockIdx = Math.floor(reqStart / CACHE_BLOCK_SIZE);
      const lastBlockIdx = Math.floor(reqEnd / CACHE_BLOCK_SIZE);

      const block0 = await getBlock({
        videoId,
        blockIndex: firstBlockIdx,
        cache,
        ctx,
        fetchImpl,
        inFlightFetches,
        metrics,
        cacheTtlSeconds,
      });

      if (!block0.ok) {
        if (block0.status === 416) {
          metrics.rangeFailures += 1;
          return rangeUnsatisfiableResponse(request, env, block0.totalSize ?? null, requestId);
        }
        emitLog('warn', 'video_origin_error', {
          requestId,
          videoId,
          status: block0.status,
          code: block0.code,
          originStatus: block0.originStatus,
        });
        return jsonErrorResponse(request, env, block0.status, block0.code, block0.message, {}, requestId);
      }

      const block0EndByte = block0.blockStart + block0.blockLength - 1;
      if (reqStart > block0EndByte || (block0.totalSize !== null && reqStart >= block0.totalSize)) {
        // Cancel unused stream before returning 416
        await cancelBodySafely({ body: block0.getStream() });
        metrics.rangeFailures += 1;
        return rangeUnsatisfiableResponse(request, env, block0.totalSize ?? null, requestId);
      }

      let actualEnd = Math.min(reqEnd, block0.totalSize !== null ? block0.totalSize - 1 : reqEnd);
      let cacheStatus = block0.cacheStatus;
      let responseStream;

      // Single-block fast path (all aligned chunks & sub-ranges inside one 10 MiB block)
      if (lastBlockIdx === firstBlockIdx || actualEnd <= block0EndByte) {
        actualEnd = Math.min(actualEnd, block0EndByte);
        const sliceStart = reqStart - block0.blockStart;
        const sliceEnd = actualEnd - block0.blockStart;
        responseStream = createSlicedByteStream(block0.getStream(), sliceStart, sliceEnd, (n) => {
          metrics.clientBytesDelivered += n;
        });
      } else {
        // Cross-boundary range (at most 2 blocks since reqEnd - reqStart + 1 <= 10 MiB)
        const block1 = await getBlock({
          videoId,
          blockIndex: firstBlockIdx + 1,
          cache,
          ctx,
          fetchImpl,
          inFlightFetches,
          metrics,
          cacheTtlSeconds,
        });

        if (!block1.ok) {
          if (block1.status === 416) {
            // EOF fell exactly at block0EndByte
            actualEnd = block0EndByte;
            const sliceStart = reqStart - block0.blockStart;
            const sliceEnd = actualEnd - block0.blockStart;
            responseStream = createSlicedByteStream(block0.getStream(), sliceStart, sliceEnd, (n) => {
              metrics.clientBytesDelivered += n;
            });
          } else {
            await cancelBodySafely({ body: block0.getStream() });
            return jsonErrorResponse(request, env, block1.status, block1.code, block1.message, {}, requestId);
          }
        } else {
          const block1EndByte = block1.blockStart + block1.blockLength - 1;
          actualEnd = Math.min(actualEnd, block1EndByte);
          if (block1.cacheStatus === 'MISS') cacheStatus = 'MISS';

          const stream0 = createSlicedByteStream(
            block0.getStream(),
            reqStart - block0.blockStart,
            block0EndByte - block0.blockStart,
            (n) => {
              metrics.clientBytesDelivered += n;
            }
          );
          const stream1 = createSlicedByteStream(
            block1.getStream(),
            0,
            actualEnd - block1.blockStart,
            (n) => {
              metrics.clientBytesDelivered += n;
            }
          );
          responseStream = concatenateStreams([stream0, stream1]);
        }
      }

      const contentLength = actualEnd - reqStart + 1;
      const totalSize = block0.totalSize;

      // Return 200 OK only when client sent NO Range header AND the entire file fits inside this response
      const isCompleteFileNoRange =
        parsedRange.kind === 'none' &&
        reqStart === 0 &&
        totalSize !== null &&
        actualEnd === totalSize - 1;

      const status = isCompleteFileNoRange ? 200 : 206;

      const headers = buildCorsHeaders(request, env);
      headers.set('Content-Type', block0.contentType);
      headers.set('Accept-Ranges', 'bytes');
      headers.set('Content-Length', String(contentLength));
      if (status === 206) {
        headers.set('Content-Range', `bytes ${reqStart}-${actualEnd}/${totalSize !== null ? totalSize : '*'}`);
      }
      headers.set('Cache-Control', `public, max-age=${cacheTtlSeconds}, immutable`);
      headers.set('X-Cache', cacheStatus);
      headers.set('X-Markit-Request-Id', requestId);

      emitLog('info', 'video_stream', {
        requestId,
        method: request.method,
        videoId,
        status,
        cacheStatus,
        originStatus: block0.originStatus ?? null,
        range: `${reqStart}-${actualEnd}`,
        totalSize,
        contentLength,
        authMode: authResult.mode,
        durationMs: Date.now() - startedAt,
      });

      return new Response(responseStream, { status, headers });
    },
  };
}

export default createWorkerHandler();
