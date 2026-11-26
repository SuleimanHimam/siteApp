'use strict';
/**
 * Per-app sandboxed profiles (sections 4.5 and 8).
 *
 * Each site-app gets its own Chromium session rooted at apps/<id>/profile, so
 * cookies, localStorage, IndexedDB and cache are physically separate from every
 * other app and from browser mode. On top of that session we hang:
 *
 *   - a permission gate driven entirely by the manifest
 *   - an optional network allow-list (manifest.network.restrict)
 *   - an optional Content-Security-Policy override (manifest.csp)
 *   - the offline strategy (manifest.offline)
 */
const { session } = require('electron');
const { paths, ensureAppDirs } = require('./paths');
const { hostMatches } = require('./manifest');
const offline = require('./offline');
const log = require('./logger');

/**
 * Electron permission name -> manifest permission token.
 * `media` is special-cased because it carries mediaTypes (audio vs video).
 */
const PERMISSION_MAP = {
  notifications: 'notifications',
  geolocation: 'geolocation',
  midi: 'midi',
  midiSysex: 'midi',
  pointerLock: 'pointer-lock',
  fullscreen: 'fullscreen',
  'display-capture': 'display-capture',
  openExternal: 'open-external',
  'clipboard-read': 'clipboard',
  'clipboard-sanitized-write': 'clipboard',
  'deprecated-sync-clipboard-read': 'clipboard',
  usb: 'usb',
  serial: 'serial',
  hid: 'hid',
};

/**
 * Granted without a manifest entry: these cannot exfiltrate anything, and
 * denying them silently breaks ordinary pages (video players, games, DRM).
 */
const LOW_RISK = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'mediaKeySystem']);

/** Never granted: no site-app has a legitimate need, and they are fingerprinting vectors. */
const ALWAYS_DENY = new Set(['idle-detection', 'window-management', 'unknown']);

/** Live sessions by app id, so repeat launches reuse one configured session. */
const active = new Map();

/**
 * Decide a permission request against a manifest.
 * @returns {boolean}
 */
function resolvePermission(manifest, permission, details = {}) {
  const granted = new Set(manifest.permissions || []);

  if (ALWAYS_DENY.has(permission)) return false;

  if (permission === 'media') {
    // Grant only if every media type asked for is in the manifest.
    const types = details.mediaTypes && details.mediaTypes.length ? details.mediaTypes : ['video'];
    return types.every((type) =>
      type === 'audio' ? granted.has('microphone') : type === 'video' ? granted.has('camera') : false,
    );
  }

  // An explicit grant wins; otherwise the low-risk set is allowed anyway.
  // Order matters: `fullscreen` appears in both, and must stay permitted even
  // when a manifest does not list it.
  const token = PERMISSION_MAP[permission];
  if (token && granted.has(token)) return true;
  return LOW_RISK.has(permission);
}

/** True when a URL is allowed by the manifest's network restriction. */
function isNavigationAllowed(manifest, url) {
  if (!manifest.network || !manifest.network.restrict) return true;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  // Non-network schemes are internal to the renderer and always fine.
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsed.protocol)) return true;
  return (manifest.network.allow || []).some((pattern) => hostMatches(parsed.hostname, pattern));
}

function applyNetworkRestriction(ses, manifest, id) {
  if (!manifest.network || !manifest.network.restrict) return;
  ses.webRequest.onBeforeRequest((details, callback) => {
    if (isNavigationAllowed(manifest, details.url)) return callback({ cancel: false });
    log.info(`network: blocked ${details.url} for ${id} (not in allow list)`);
    callback({ cancel: true });
  });
}

function applyCsp(ses, manifest) {
  if (!manifest.csp) return;
  ses.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...details.responseHeaders };
    // Drop whatever the server sent so ours is the only policy in force.
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === 'content-security-policy') delete headers[key];
    }
    headers['Content-Security-Policy'] = [manifest.csp];
    callback({ responseHeaders: headers });
  });
}

function applyPermissions(ses, manifest, id) {
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const allowed = resolvePermission(manifest, permission, details || {});
    log.info(`permission: ${id} requested "${permission}" -> ${allowed ? 'granted' : 'denied'}`);
    callback(allowed);
  });

  ses.setPermissionCheckHandler((_webContents, permission, _origin, details) =>
    resolvePermission(manifest, permission, details || {}),
  );

  // USB / serial / HID device pickers ride on top of the same tokens.
  ses.setDevicePermissionHandler((details) => {
    const token = PERMISSION_MAP[details.deviceType];
    return token ? (manifest.permissions || []).includes(token) : false;
  });

  // Block downloads unless the manifest asked for them.
  ses.on('will-download', (event, item) => {
    if (!(manifest.permissions || []).includes('downloads')) {
      log.info(`downloads: blocked "${item.getFilename()}" for ${id} (no downloads permission)`);
      event.preventDefault();
    }
  });
}

/**
 * Get (creating on first use) the configured session for an app.
 * @param {object} record registry record {id, manifest}
 */
function forApp(record) {
  const { id, manifest } = record;
  if (active.has(id)) return active.get(id).session;

  ensureAppDirs(id);

  let ses;
  if (typeof session.fromPath === 'function') {
    // Puts the profile exactly where section 6 says it lives.
    ses = session.fromPath(paths.appProfile(id), { cache: true });
  } else {
    ses = session.fromPartition(`persist:siteapp-${id}`, { cache: true });
  }

  if (manifest.userAgent) ses.setUserAgent(manifest.userAgent);

  applyPermissions(ses, manifest, id);
  applyNetworkRestriction(ses, manifest, id);
  applyCsp(ses, manifest);
  const teardownOffline = offline.install(ses, id, manifest.offline);

  active.set(id, { session: ses, teardownOffline });
  log.info(`profile: session ready for ${id} (${manifest.name})`);
  return ses;
}

/** Forget an app's session wiring; used before uninstalling. */
async function release(id) {
  const entry = active.get(id);
  if (!entry) return;
  try {
    entry.teardownOffline();
  } catch {
    /* already torn down */
  }
  try {
    // Flush anything still buffered so the directory can be deleted cleanly.
    await entry.session.closeAllConnections();
    await entry.session.clearCache();
  } catch (err) {
    log.warn(`profile: could not fully release ${id}: ${err.message}`);
  }
  active.delete(id);
}

/** Wipe every trace of an app's browsing data (section 8: uninstall). */
async function purge(id) {
  const entry = active.get(id);
  const ses = entry ? entry.session : null;
  if (ses) {
    try {
      await ses.clearStorageData();
      await ses.clearCache();
      await ses.clearAuthCache();
    } catch (err) {
      log.warn(`profile: purge of ${id} hit an error: ${err.message}`);
    }
  }
  await release(id);
}

module.exports = {
  forApp,
  release,
  purge,
  resolvePermission,
  isNavigationAllowed,
  PERMISSION_MAP,
  LOW_RISK,
  ALWAYS_DENY,
};
