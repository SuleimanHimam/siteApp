'use strict';
/**
 * siteapp.config.json - parsing, validation and normalisation.
 *
 * Kept Electron-free on purpose so the CLI can validate a manifest without
 * booting the app. Everything a site-app *is* is described here; the runtime
 * reads nothing else.
 */
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

/** Permission tokens a manifest may request, in SiteApp vocabulary. */
const PERMISSIONS = [
  'camera',
  'microphone',
  'notifications',
  'geolocation',
  'clipboard',
  'filesystem',
  'midi',
  'fullscreen',
  'pointer-lock',
  'display-capture',
  'downloads',
  'open-external',
  'usb',
  'serial',
  'hid',
];

/** Friendlier spellings people actually write. */
const PERMISSION_ALIASES = {
  mic: 'microphone',
  audio: 'microphone',
  video: 'camera',
  webcam: 'camera',
  location: 'geolocation',
  geo: 'geolocation',
  notification: 'notifications',
  push: 'notifications',
  'file-access': 'filesystem',
  files: 'filesystem',
  fs: 'filesystem',
  screen: 'display-capture',
  'screen-capture': 'display-capture',
  external: 'open-external',
};

/** Human labels used by the install dialog and launcher. */
const PERMISSION_LABELS = {
  camera: 'Camera',
  microphone: 'Microphone',
  notifications: 'Notifications',
  geolocation: 'Location',
  clipboard: 'Clipboard',
  filesystem: 'File access',
  midi: 'MIDI devices',
  fullscreen: 'Fullscreen',
  'pointer-lock': 'Pointer lock',
  'display-capture': 'Screen capture',
  downloads: 'Downloads',
  'open-external': 'Open external links',
  usb: 'USB devices',
  serial: 'Serial ports',
  hid: 'HID devices',
};

const OFFLINE_STRATEGIES = ['none', 'cache-first', 'stale-while-revalidate'];
const CHROME_MODES = ['none', 'minimal', 'full'];
const PLATFORMS = ['desktop', 'mobile'];

const DEFAULTS = {
  window: { width: 1200, height: 800, resizable: true, chrome: 'none' },
  offline: 'none',
  category: 'uncategorised',
  platforms: ['desktop'],
  permissions: [],
  network: { restrict: false, allow: [] },
  tray: false,
  singleInstance: true,
};

/**
 * Stable id for an app, derived from start_url + name, so that reinstalling
 * the same manifest lands on the same profile instead of orphaning its storage.
 */
function deriveId(manifest) {
  const seed = `${String(manifest.start_url || '').toLowerCase()}|${String(manifest.name || '').toLowerCase()}`;
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
}

/** Trim to `max` characters without slicing through the middle of a word. */
function shortenAtWord(str, max) {
  const s = String(str || '').trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max);
  const lastSpace = cut.lastIndexOf(' ');
  // Only honour the word boundary if it leaves something substantial behind.
  return (lastSpace >= Math.floor(max / 2) ? cut.slice(0, lastSpace) : cut).trim();
}

/**
 * A readable identifier for an app.
 *
 * Unicode-aware on purpose: stripping to `[a-z0-9]` collapses every
 * Arabic, Hebrew, CJK or Cyrillic name to the same fallback, which would give
 * unrelated apps a shared identity (one .desktop filename, one taskbar group).
 * Letters and digits from any script are kept; only separators are folded.
 */
function slugify(str, fallback = 'site-app') {
  const slug = String(str || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || fallback;
}

/**
 * An ASCII-only identifier, for the places an OS insists on one
 * (AppUserModelID, StartupWMClass). Falls back to the app id, which is a hex
 * hash and therefore always safe and always unique.
 */
function asciiId(manifestOrRecord) {
  const slug = String(manifestOrRecord.slug || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return slug || manifestOrRecord.id || 'siteapp';
}

function normalisePermissions(input, errors) {
  if (input == null) return [];
  if (!Array.isArray(input)) {
    errors.push('permissions must be an array of strings');
    return [];
  }
  const out = new Set();
  for (const raw of input) {
    if (typeof raw !== 'string') {
      errors.push(`permission ${JSON.stringify(raw)} is not a string`);
      continue;
    }
    const token = raw.trim().toLowerCase();
    const resolved = PERMISSION_ALIASES[token] || token;
    if (!PERMISSIONS.includes(resolved)) {
      errors.push(`unknown permission "${raw}" (known: ${PERMISSIONS.join(', ')})`);
      continue;
    }
    out.add(resolved);
  }
  return [...out];
}

/** An IPv4 literal, or a bracketed IPv6 one, with an optional port. */
const IP_LITERAL = /^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#]|$)/i;
/** The loopback interface, by any of its names. */
const LOOPBACK = /^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)/i;
/** Something.tld, with an optional port or path after it. */
const DOMAIN_LIKE = /^[^\s/?#]*\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i;

/**
 * The scheme to assume when someone types a bare host.
 *
 * https everywhere except where https is almost certainly wrong: the loopback
 * interface, and bare IP addresses. Nobody buys a certificate for a numeric
 * address, so a box reached as `46.43.95.122:5080` is plain http - and guessing
 * https there fails with a TLS error rather than a 404, which reads to the user
 * as "this address is not supported".
 */
function defaultScheme(host) {
  return LOOPBACK.test(host) || IP_LITERAL.test(host) ? 'http' : 'https';
}

/**
 * Is this text a host to navigate to, rather than words to search for?
 * A bare IP counts: `46.43.95.122:5080` has no dotted TLD but is plainly an
 * address, and searching for it instead is never what was meant.
 */
function looksLikeHost(text) {
  const raw = String(text || '').trim();
  if (!raw || /\s/.test(raw)) return false;
  return IP_LITERAL.test(raw) || LOOPBACK.test(raw) || DOMAIN_LIKE.test(raw);
}

function normaliseUrl(value, errors, field = 'start_url') {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${field} is required`);
    return null;
  }
  let raw = value.trim();
  // Only treat this as already-absolute when there is a real "scheme://" (or a
  // file: URL). Otherwise "localhost:3000" would parse as scheme "localhost".
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^file:/i.test(raw)) {
    raw = `${defaultScheme(raw)}://${raw}`;
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    errors.push(`${field} "${value}" is not a valid URL`);
    return null;
  }
  if (!['http:', 'https:', 'file:'].includes(url.protocol)) {
    errors.push(`${field} must be http, https or file (got ${url.protocol})`);
    return null;
  }
  return url.toString();
}

function normaliseWindow(input, errors) {
  const win = { ...DEFAULTS.window };
  if (input == null) return win;
  if (typeof input !== 'object' || Array.isArray(input)) {
    errors.push('window must be an object');
    return win;
  }
  const num = (key, min, max) => {
    if (input[key] == null) return;
    const n = Number(input[key]);
    if (!Number.isFinite(n)) {
      errors.push(`window.${key} must be a number`);
      return;
    }
    win[key] = Math.min(max, Math.max(min, Math.round(n)));
  };
  num('width', 240, 10000);
  num('height', 180, 10000);
  num('minWidth', 100, 10000);
  num('minHeight', 100, 10000);
  if (input.resizable != null) win.resizable = Boolean(input.resizable);
  if (input.fullscreen != null) win.fullscreen = Boolean(input.fullscreen);
  if (input.alwaysOnTop != null) win.alwaysOnTop = Boolean(input.alwaysOnTop);
  if (input.chrome != null) {
    const chrome = String(input.chrome).toLowerCase();
    if (!CHROME_MODES.includes(chrome)) {
      errors.push(`window.chrome must be one of ${CHROME_MODES.join(', ')}`);
    } else {
      win.chrome = chrome;
    }
  }
  return win;
}

function normaliseNetwork(input, errors) {
  const net = { restrict: false, allow: [] };
  if (input == null) return net;
  if (typeof input !== 'object' || Array.isArray(input)) {
    errors.push('network must be an object');
    return net;
  }
  net.restrict = Boolean(input.restrict);
  if (input.allow != null) {
    if (!Array.isArray(input.allow)) {
      errors.push('network.allow must be an array of host patterns');
    } else {
      net.allow = input.allow
        .filter((h) => typeof h === 'string' && h.trim())
        .map((h) => h.trim().toLowerCase());
    }
  }
  return net;
}

function normalisePlatforms(input, errors) {
  if (input == null) return [...DEFAULTS.platforms];
  if (!Array.isArray(input)) {
    errors.push('platforms must be an array');
    return [...DEFAULTS.platforms];
  }
  const out = input
    .map((p) => String(p).toLowerCase().trim())
    .filter((p) => {
      if (PLATFORMS.includes(p)) return true;
      errors.push(`unknown platform "${p}" (known: ${PLATFORMS.join(', ')})`);
      return false;
    });
  return out.length ? [...new Set(out)] : [...DEFAULTS.platforms];
}

/** True when `host` is covered by an allow-list pattern ("example.com" or "*.example.com"). */
function hostMatches(host, pattern) {
  if (!host || !pattern) return false;
  host = host.toLowerCase();
  pattern = pattern.toLowerCase();
  if (pattern === '*') return true;
  if (pattern.startsWith('*.')) {
    const bare = pattern.slice(2);
    return host === bare || host.endsWith(`.${bare}`);
  }
  return host === pattern;
}

/**
 * Validate and fill in a manifest.
 * @returns {{ok: boolean, errors: string[], warnings: string[], value: object|null}}
 */
function validate(input) {
  const errors = [];
  const warnings = [];
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['manifest must be a JSON object'], warnings, value: null };
  }

  const start_url = normaliseUrl(input.start_url ?? input.url, errors);

  let name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name && start_url) {
    try {
      name = new URL(start_url).hostname.replace(/^www\./, '');
      warnings.push(`name missing - derived "${name}" from start_url`);
    } catch {
      /* start_url problem already reported */
    }
  }
  if (!name) errors.push('name is required');
  if (name.length > 120) {
    warnings.push('name truncated to 120 characters');
    name = name.slice(0, 120);
  }

  let short_name = typeof input.short_name === 'string' ? input.short_name.trim() : '';
  if (!short_name) short_name = shortenAtWord(name, 18);

  let offline = DEFAULTS.offline;
  if (input.offline != null) {
    const strategy = String(input.offline).toLowerCase();
    if (!OFFLINE_STRATEGIES.includes(strategy)) {
      errors.push(`offline must be one of ${OFFLINE_STRATEGIES.join(', ')}`);
    } else {
      offline = strategy;
    }
  }

  const value = {
    id: typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null,
    name,
    short_name,
    start_url,
    icon: typeof input.icon === 'string' && input.icon.trim() ? input.icon.trim() : null,
    window: normaliseWindow(input.window, errors),
    permissions: normalisePermissions(input.permissions, errors),
    offline,
    category:
      typeof input.category === 'string' && input.category.trim()
        ? input.category.trim().toLowerCase()
        : DEFAULTS.category,
    platforms: normalisePlatforms(input.platforms, errors),
    network: normaliseNetwork(input.network, errors),
    tray: input.tray == null ? DEFAULTS.tray : Boolean(input.tray),
    singleInstance:
      input.singleInstance == null ? DEFAULTS.singleInstance : Boolean(input.singleInstance),
    userAgent: typeof input.userAgent === 'string' ? input.userAgent.trim() : null,
    // Optional Content-Security-Policy applied to every document the app loads
    // (section 8). Overrides whatever the server sends.
    csp: typeof input.csp === 'string' && input.csp.trim() ? input.csp.trim() : null,
    // Project Mode extras (section 4.4)
    dev:
      input.dev && typeof input.dev === 'object' && !Array.isArray(input.dev)
        ? {
            liveReload: Boolean(input.dev.liveReload),
            watch: Array.isArray(input.dev.watch)
              ? input.dev.watch.filter((p) => typeof p === 'string')
              : typeof input.dev.watch === 'string'
                ? [input.dev.watch]
                : [],
            openDevTools: Boolean(input.dev.openDevTools),
          }
        : null,
  };

  if (!value.id && start_url) value.id = deriveId(value);
  value.slug = slugify(value.short_name || value.name);

  // A restricted app that never lists its own origin cannot load itself.
  if (value.network.restrict && start_url) {
    try {
      const host = new URL(start_url).hostname.toLowerCase();
      if (!value.network.allow.some((p) => hostMatches(host, p))) {
        value.network.allow.unshift(host);
        warnings.push(`network.restrict is on - added own host "${host}" to the allow list`);
      }
    } catch {
      /* handled above */
    }
  }

  if (value.offline !== 'none' && start_url && start_url.startsWith('file:')) {
    warnings.push('offline caching has no effect on file:// apps');
  }

  return { ok: errors.length === 0, errors, warnings, value: errors.length ? null : value };
}

/** Read + validate a manifest file from disk. A relative `icon` resolves against the file. */
function readFile(file) {
  const abs = path.resolve(file);
  let text;
  try {
    text = fs.readFileSync(abs, 'utf8');
  } catch (err) {
    return { ok: false, errors: [`cannot read ${abs}: ${err.message}`], warnings: [], value: null };
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      errors: [`${abs} is not valid JSON: ${err.message}`],
      warnings: [],
      value: null,
    };
  }
  const result = validate(json);
  if (result.ok) {
    const dir = path.dirname(abs);
    // Relative paths in a committed manifest are relative to the manifest,
    // not to whatever directory the install happened to run from.
    if (result.value.icon && !/^[a-z][a-z0-9+.-]*:/i.test(result.value.icon)) {
      result.value.icon = path.resolve(dir, result.value.icon);
    }
    if (result.value.dev && result.value.dev.watch.length) {
      result.value.dev.watch = result.value.dev.watch.map((p) => path.resolve(dir, p));
    }
    result.value.sourceFile = abs;
  }
  return result;
}

/** Strip runtime-only fields so a manifest can be committed to a repo (section 5). */
function toPortable(manifest) {
  const out = {
    name: manifest.name,
    short_name: manifest.short_name,
    start_url: manifest.start_url,
    icon: manifest.icon || undefined,
    window: manifest.window,
    permissions: manifest.permissions,
    offline: manifest.offline,
    category: manifest.category,
    platforms: manifest.platforms,
  };
  if (manifest.network && manifest.network.restrict) out.network = manifest.network;
  if (manifest.tray) out.tray = true;
  // Only when it differs from the default, so portable manifests stay short.
  if (manifest.singleInstance === false) out.singleInstance = false;
  if (manifest.userAgent) out.userAgent = manifest.userAgent;
  if (manifest.csp) out.csp = manifest.csp;
  if (manifest.dev) out.dev = manifest.dev;
  return JSON.parse(JSON.stringify(out));
}

/**
 * How a site-app is presented on a given platform.
 *
 * Desktop windows are desktop applications: the operating system's own frame,
 * title bar and window buttons, with the site filling everything beneath. A
 * phone has no window manager to borrow a frame from, so a mobile app is
 * frameless and fullscreen — the site owns the entire screen.
 *
 * Both shells read this one function, so the two cannot drift apart.
 */
function presentationFor(manifest, platform = 'desktop') {
  const win = (manifest && manifest.window) || {};
  if (platform === 'mobile') {
    return { chrome: 'none', frame: false, fullscreen: true };
  }
  return {
    chrome: CHROME_MODES.includes(win.chrome) ? win.chrome : DEFAULTS.window.chrome,
    frame: true,
    fullscreen: Boolean(win.fullscreen),
  };
}

module.exports = {
  validate,
  readFile,
  presentationFor,
  defaultScheme,
  looksLikeHost,
  toPortable,
  deriveId,
  slugify,
  asciiId,
  hostMatches,
  shortenAtWord,
  PERMISSIONS,
  PERMISSION_ALIASES,
  PERMISSION_LABELS,
  OFFLINE_STRATEGIES,
  CHROME_MODES,
  PLATFORMS,
  DEFAULTS,
};
