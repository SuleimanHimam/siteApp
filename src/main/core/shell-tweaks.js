'use strict';
/**
 * Windows shell settings SiteApp can change on the user's behalf.
 *
 * Right now that is one thing: the little arrow Explorer paints over every
 * shortcut icon. An installed site-app is meant to look like a program, and the
 * arrow announces "this is a link to something else".
 *
 * Two honest caveats, both surfaced in the UI:
 *   - It is a **Windows-wide** setting. There is no per-shortcut switch; the
 *     overlay is chosen once, in HKLM, for every shortcut on the machine.
 *   - Explorer only reads it at startup, so it takes a restart of Explorer (or
 *     a sign-out) to show up.
 *
 * It is reversible: `set(false)` puts back exactly what Windows had, which is
 * recorded before anything is written. Nothing restores it automatically -
 * unticking the box is the only thing that changes it back.
 */
const fs = require('fs');
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { paths, ensureRoot } = require('./paths');
const log = require('./logger');

const KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\Shell Icons';
/** 29 is the shell icon index for "link overlay". */
const VALUE = '29';
/** Where the blank icon lives. Kept inside SiteApp's data so uninstall gets it. */
const BLANK_ICO = () => path.join(paths.root, 'shell', 'no-arrow.ico');
/** A marker so we only ever undo a change we made. */
const BACKUP = () => path.join(paths.root, 'shell', 'link-overlay.json');

const supported = () => process.platform === 'win32';

function readValue() {
  try {
    const out = execFileSync('reg', ['query', KEY, '/v', VALUE], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = out.match(/^\s*29\s+REG_\w+\s+(.*)$/m);
    return match ? match[1].trim() : null;
  } catch {
    // A missing value is the normal state: Windows draws its default arrow.
    return null;
  }
}

/**
 * Write the blank icon the overlay points at: fully transparent, at the sizes
 * Explorer asks for. Encoded directly rather than through nativeImage, which
 * has nothing to hand back for an image with no opaque pixels.
 */
function writeBlankIcon() {
  const icons = require('./icons');
  const png = require('./png');
  const file = BLANK_ICO();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buffers = [16, 32, 48].map((size) => png.encode(Buffer.alloc(size * size * 4), size, size));
  fs.writeFileSync(file, icons.packIco(buffers));
  return file;
}

/** Is the arrow currently hidden, and did we do it? */
function get() {
  if (!supported()) return { supported: false, hidden: false, ours: false };
  const current = readValue();
  const blank = BLANK_ICO();
  const hidden = Boolean(current) && current.toLowerCase().startsWith(blank.toLowerCase());
  return { supported: true, hidden, ours: hidden, value: current };
}

/**
 * Hide or restore the shortcut arrow.
 * @param {boolean} hidden
 * @returns {{ok: boolean, changed: boolean, needsRestart: boolean, error?: string}}
 */
function set(hidden) {
  if (!supported()) return { ok: false, changed: false, needsRestart: false, error: 'Windows only' };
  const before = get();
  if (before.hidden === Boolean(hidden)) {
    return { ok: true, changed: false, needsRestart: false };
  }

  try {
    ensureRoot();
    fs.mkdirSync(path.dirname(BACKUP()), { recursive: true });

    if (hidden) {
      // Remember whatever was there so restoring is exact, not a guess.
      fs.writeFileSync(BACKUP(), JSON.stringify({ previous: before.value ?? null }, null, 2), 'utf8');
      const icon = writeBlankIcon();
      execFileSync('reg', ['add', KEY, '/v', VALUE, '/t', 'REG_SZ', '/d', `${icon},0`, '/f'], {
        windowsHide: true,
        stdio: 'ignore',
      });
    } else {
      let previous = null;
      try {
        previous = JSON.parse(fs.readFileSync(BACKUP(), 'utf8')).previous;
      } catch {
        /* no record; treat as "Windows default" */
      }
      if (previous) {
        execFileSync('reg', ['add', KEY, '/v', VALUE, '/t', 'REG_SZ', '/d', previous, '/f'], {
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        execFileSync('reg', ['delete', KEY, '/v', VALUE, '/f'], { windowsHide: true, stdio: 'ignore' });
      }
      fs.rmSync(BACKUP(), { force: true });
      fs.rmSync(BLANK_ICO(), { force: true });
    }
    log.info(`shell: shortcut arrow ${hidden ? 'hidden' : 'restored'}`);
    return { ok: true, changed: true, needsRestart: true };
  } catch (err) {
    // Writing HKLM needs administrator rights; say so rather than failing mutely.
    const denied = /Access is denied/i.test(err.message || '');
    const message = denied
      ? 'Windows would not let SiteApp change this. Run SiteApp as administrator and try again.'
      : err.message;
    log.warn(`shell: could not change the shortcut arrow: ${err.message}`);
    return { ok: false, changed: false, needsRestart: false, error: message };
  }
}

/** Put everything back. Called on uninstall so nothing of ours is left behind. */
function restore() {
  if (!supported()) return;
  if (get().hidden) set(false);
}

/**
 * Restart Explorer so the change shows. This closes open File Explorer windows,
 * so it is never done without the user asking.
 */
function restartExplorer() {
  if (!supported()) return false;
  try {
    execFileSync('taskkill', ['/f', '/im', 'explorer.exe'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    /* not running is fine */
  }
  try {
    const child = spawn(path.join(process.env.WINDIR || 'C:\\Windows', 'explorer.exe'), [], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return true;
  } catch (err) {
    log.warn(`shell: could not restart Explorer: ${err.message}`);
    return false;
  }
}

/** Ask Explorer to re-read icons without a restart. Best effort. */
function refreshIcons() {
  if (!supported()) return;
  execFile('ie4uinit.exe', ['-show'], { windowsHide: true }, () => {});
}

module.exports = { supported, get, set, restore, restartExplorer, refreshIcons };
