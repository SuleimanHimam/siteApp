'use strict';
/**
 * Offline behaviour for a site-app (manifest field `offline`).
 *
 *   none                   - no interception at all, plain network
 *   cache-first            - serve the stored copy when we have one, else fetch
 *                            and store; fall back to a stale copy when offline
 *   stale-while-revalidate - serve the stored copy immediately and refresh it
 *                            in the background
 *
 * Implemented as an http/https handler installed on the app's own session, so
 * one app's cache is inside its own profile directory and invisible to others.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { net } = require('electron');
const { paths, ensureDir } = require('./paths');
const log = require('./logger');

/** Response types worth storing. Anything else streams straight through. */
const CACHEABLE_TYPES = [
  'text/html',
  'text/css',
  'text/plain',
  'application/javascript',
  'text/javascript',
  'application/json',
  'image/',
  'font/',
  'application/font',
  'application/manifest+json',
  'image/svg+xml',
];

const MAX_ENTRY_BYTES = 12 * 1024 * 1024;
const MAX_CACHE_BYTES = 250 * 1024 * 1024;
/** Headers that must never be written to disk or replayed from it. */
const STRIPPED_HEADERS = ['set-cookie', 'set-cookie2', 'authorization', 'proxy-authenticate'];

function keyFor(url) {
  const stripped = url.split('#')[0];
  return crypto.createHash('sha256').update(stripped).digest('hex');
}

function entryPaths(id, key) {
  const dir = paths.appCache(id);
  return { body: path.join(dir, `${key}.body`), meta: path.join(dir, `${key}.json`) };
}

function readEntry(id, url) {
  const { body, meta } = entryPaths(id, keyFor(url));
  try {
    const info = JSON.parse(fs.readFileSync(meta, 'utf8'));
    const bytes = fs.readFileSync(body);
    return { info, bytes };
  } catch {
    return null;
  }
}

function isCacheable(contentType) {
  if (!contentType) return false;
  const type = contentType.toLowerCase();
  return CACHEABLE_TYPES.some((t) => type.startsWith(t) || type.includes(t));
}

function writeEntry(id, url, status, headers, bytes) {
  if (bytes.length > MAX_ENTRY_BYTES) return;
  try {
    ensureDir(paths.appCache(id));
    const { body, meta } = entryPaths(id, keyFor(url));
    const safeHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (!STRIPPED_HEADERS.includes(k.toLowerCase())) safeHeaders[k] = v;
    }
    fs.writeFileSync(body, bytes);
    fs.writeFileSync(
      meta,
      JSON.stringify({ url, status, headers: safeHeaders, storedAt: Date.now(), size: bytes.length }),
      'utf8',
    );
  } catch (err) {
    log.warn(`offline: could not cache ${url}: ${err.message}`);
  }
}

/** Evict least-recently-stored entries once the app's cache exceeds the cap. */
function enforceQuota(id) {
  const dir = paths.appCache(id);
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.body'));
  } catch {
    return;
  }
  const entries = files
    .map((f) => {
      const full = path.join(dir, f);
      try {
        const stat = fs.statSync(full);
        return { full, key: f.slice(0, -5), size: stat.size, mtime: stat.mtimeMs };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  let total = entries.reduce((sum, e) => sum + e.size, 0);
  if (total <= MAX_CACHE_BYTES) return;
  entries.sort((a, b) => a.mtime - b.mtime);
  for (const entry of entries) {
    if (total <= MAX_CACHE_BYTES * 0.8) break;
    try {
      fs.unlinkSync(entry.full);
      fs.unlinkSync(path.join(dir, `${entry.key}.json`));
      total -= entry.size;
    } catch {
      /* already gone */
    }
  }
}

function toResponse(entry, { fromCache }) {
  const headers = new Headers(entry.info.headers || {});
  headers.set('x-siteapp-cache', fromCache ? 'hit' : 'miss');
  return new Response(entry.bytes, { status: entry.info.status || 200, headers });
}

/** Fetch from the network, storing the result when it is worth storing. */
async function fetchAndStore(id, request) {
  const response = await net.fetch(request, { bypassCustomProtocolHandlers: true });
  const contentType = response.headers.get('content-type') || '';
  const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();

  const storable =
    request.method === 'GET' &&
    response.status === 200 &&
    isCacheable(contentType) &&
    !cacheControl.includes('no-store') &&
    !cacheControl.includes('private');

  if (!storable) return response;

  // Buffer it so the same bytes can go to disk and to the renderer.
  const bytes = Buffer.from(await response.arrayBuffer());
  const headers = {};
  response.headers.forEach((value, key) => {
    headers[key] = value;
  });
  writeEntry(id, request.url, response.status, headers, bytes);
  enforceQuota(id);

  const outHeaders = new Headers(response.headers);
  for (const h of STRIPPED_HEADERS) {
    // Cookies still need to reach the renderer on the live response.
    if (h !== 'set-cookie' && h !== 'set-cookie2') outHeaders.delete(h);
  }
  outHeaders.set('x-siteapp-cache', 'miss');
  return new Response(bytes, { status: response.status, statusText: response.statusText, headers: outHeaders });
}

/**
 * Install the offline strategy on a session.
 * @returns {function} teardown
 */
function install(session, id, strategy) {
  if (!strategy || strategy === 'none') return () => {};

  const handler = async (request) => {
    // Only plain GETs participate; everything else goes straight to the network.
    if (request.method !== 'GET' || request.headers.get('range')) {
      return net.fetch(request, { bypassCustomProtocolHandlers: true });
    }

    const cached = readEntry(id, request.url);

    if (strategy === 'stale-while-revalidate' && cached) {
      // Serve the stored copy now, refresh it behind the user's back.
      fetchAndStore(id, request).catch((err) =>
        log.debug(`offline: revalidate failed for ${request.url}: ${err.message}`),
      );
      return toResponse(cached, { fromCache: true });
    }

    if (strategy === 'cache-first' && cached) {
      return toResponse(cached, { fromCache: true });
    }

    try {
      return await fetchAndStore(id, request);
    } catch (err) {
      if (cached) {
        log.info(`offline: network failed for ${request.url}, serving stale copy`);
        return toResponse(cached, { fromCache: true });
      }
      throw err;
    }
  };

  const guarded = async (request) => {
    try {
      return await handler(request);
    } catch (err) {
      log.warn(`offline: request failed ${request.url}: ${err.message}`);
      return new Response(`SiteApp could not load this resource.\n\n${err.message}`, {
        status: 504,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
  };

  const schemes = ['http', 'https'];
  for (const scheme of schemes) {
    try {
      session.protocol.handle(scheme, guarded);
    } catch (err) {
      log.warn(`offline: could not intercept ${scheme} for ${id}: ${err.message}`);
    }
  }
  log.info(`offline: ${strategy} enabled for ${id}`);

  return () => {
    for (const scheme of schemes) {
      try {
        session.protocol.unhandle(scheme);
      } catch {
        /* session may already be gone */
      }
    }
  };
}

/** Delete an app's offline cache. Returns bytes reclaimed. */
function clear(id) {
  const dir = paths.appCache(id);
  let freed = 0;
  try {
    for (const file of fs.readdirSync(dir)) {
      const full = path.join(dir, file);
      try {
        freed += fs.statSync(full).size;
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* no cache dir */
  }
  return freed;
}

module.exports = { install, clear, keyFor, isCacheable, MAX_CACHE_BYTES, MAX_ENTRY_BYTES };
