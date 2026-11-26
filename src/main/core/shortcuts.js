'use strict';
/**
 * OS-level shortcuts (section 6): Start Menu / Desktop / Startup entries on
 * Windows, .desktop files on Linux, and a thin .app bundle on macOS.
 *
 * Every shortcut launches the SiteApp executable with `--siteapp=<id>`; the
 * main process routes that straight to the site-app runtime window.
 *
 * Shortcuts are not fixed at install time. `sync()` makes the OS match whatever
 * the app's settings now say, so a desktop icon can be added or taken away
 * later without reinstalling.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { app, shell } = require('electron');
const { asciiId } = require('./manifest');
const log = require('./logger');

/** The kinds of shortcut an app can have, per platform. */
const KINDS = {
  win32: ['startMenu', 'desktop', 'startup'],
  darwin: ['applications'],
  linux: ['applications', 'desktop', 'startup'],
};

function kindsFor(platform = process.platform) {
  return KINDS[platform] || KINDS.linux;
}

/**
 * Windows groups taskbar buttons and attributes notifications by
 * AppUserModelID, so every app needs its own. It must be ASCII, which a
 * non-Latin app name is not - asciiId falls back to the app's hash id.
 */
function appUserModelId(record) {
  return `com.siteapp.${asciiId({ slug: record.manifest.slug, id: record.id })}`;
}

/**
 * How to invoke this app's runtime.
 * Packaged: SiteApp.exe --siteapp=<id>
 * Dev:      electron.exe <project dir> --siteapp=<id>
 */
function launchCommand(id) {
  const exe = process.execPath;
  const args = app.isPackaged ? [`--siteapp=${id}`] : [app.getAppPath(), `--siteapp=${id}`];
  return { exe, args };
}

function quoteWinArg(arg) {
  return /[\s"]/.test(arg) ? `"${arg.replace(/(\\*)"/g, '$1$1\\"')}"` : arg;
}

/** The label a shortcut carries, which may differ from the app's own name. */
function labelFor(record, override) {
  const label = String(override || record.shortcutLabel || record.manifest.name || '').trim();
  return label || record.manifest.name || 'SiteApp';
}

function homeDir() {
  try {
    return app.getPath('home');
  } catch {
    return os.homedir();
  }
}

function desktopDir() {
  try {
    return app.getPath('desktop');
  } catch {
    return path.join(homeDir(), 'Desktop');
  }
}

function windowsDirs() {
  const appData = process.env.APPDATA || path.join(homeDir(), 'AppData', 'Roaming');
  const programs = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  return {
    startMenu: path.join(programs, 'SiteApp'),
    desktop: desktopDir(),
    startup: path.join(programs, 'Startup'),
  };
}

function linuxDirs() {
  const dataHome = process.env.XDG_DATA_HOME || path.join(homeDir(), '.local', 'share');
  const configHome = process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
  return {
    applications: path.join(dataHome, 'applications'),
    desktop: desktopDir(),
    startup: path.join(configHome, 'autostart'),
  };
}

/* -------------------------------------------------------------- windows */

function windowsFile(record, kind, label) {
  const dirs = windowsDirs();
  return path.join(dirs[kind], `${sanitiseFilename(label)}.lnk`);
}

function createWindowsShortcut(record, kind, label) {
  const dirs = windowsDirs();
  const { exe, args } = launchCommand(record.id);
  const icon = record.icons && record.icons.ico ? record.icons.ico : exe;
  const file = windowsFile(record, kind, label);

  fs.mkdirSync(dirs[kind], { recursive: true });
  const ok = shell.writeShortcutLink(file, 'create', {
    target: exe,
    args: args.map(quoteWinArg).join(' '),
    cwd: path.dirname(exe),
    icon,
    iconIndex: 0,
    description: `${label} - installed with SiteApp`,
    appUserModelId: appUserModelId(record),
  });
  if (!ok) throw new Error('writeShortcutLink returned false');
  return file;
}

/* ---------------------------------------------------------------- linux */

function linuxFileName(record) {
  return `siteapp-${asciiId({ slug: record.manifest.slug, id: record.id })}.desktop`;
}

function createLinuxShortcut(record, kind, label) {
  const dirs = linuxDirs();
  const { exe, args } = launchCommand(record.id);
  const iconPath = record.icons && record.icons.png ? record.icons.png : '';
  const execLine = [exe, ...args].map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ');
  const contents = [
    '[Desktop Entry]',
    'Type=Application',
    `Name=${label}`,
    `Comment=${label} - installed with SiteApp`,
    `Exec=${execLine} %U`,
    iconPath ? `Icon=${iconPath}` : null,
    'Terminal=false',
    `Categories=Network;${titleCase(record.manifest.category)};`,
    `StartupWMClass=siteapp-${asciiId({ slug: record.manifest.slug, id: record.id })}`,
    `X-SiteApp-Id=${record.id}`,
    // Autostart entries are the same file with one extra hint.
    kind === 'startup' ? 'X-GNOME-Autostart-enabled=true' : null,
    '',
  ]
    .filter(Boolean)
    .join('\n');

  fs.mkdirSync(dirs[kind], { recursive: true });
  const file = path.join(dirs[kind], linuxFileName(record));
  fs.writeFileSync(file, contents, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}

/* ----------------------------------------------------------------- mac */

function createMacBundle(record, label) {
  const { exe, args } = launchCommand(record.id);
  const bundle = path.join(homeDir(), 'Applications', `${sanitiseFilename(label)}.app`);
  const macOsDir = path.join(bundle, 'Contents', 'MacOS');
  const resourcesDir = path.join(bundle, 'Contents', 'Resources');
  const binName = asciiId({ slug: record.manifest.slug, id: record.id });

  fs.mkdirSync(macOsDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const quoted = [exe, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
  const binPath = path.join(macOsDir, binName);
  fs.writeFileSync(binPath, `#!/bin/sh\nexec ${quoted} "$@"\n`, 'utf8');
  fs.chmodSync(binPath, 0o755);

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${escapeXml(label)}</string>
  <key>CFBundleDisplayName</key><string>${escapeXml(label)}</string>
  <key>CFBundleExecutable</key><string>${escapeXml(binName)}</string>
  <key>CFBundleIdentifier</key><string>${escapeXml(appUserModelId(record))}</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), plist, 'utf8');

  // Copy the PNG in for reference. macOS wants .icns for a real Dock icon;
  // without one the bundle falls back to the generic application icon.
  if (record.icons && record.icons.png && fs.existsSync(record.icons.png)) {
    fs.copyFileSync(record.icons.png, path.join(resourcesDir, 'icon.png'));
  }
  return bundle;
}

/* -------------------------------------------------------------- generic */

/**
 * Where a shortcut of this kind would live, given a label.
 *
 * Used to find entries the record does not know about - one left by an older
 * version, or created outside the app - so they can be reported and removed
 * rather than quietly duplicated.
 */
function expectedPath(record, kind, label) {
  const name = labelFor(record, label);
  switch (process.platform) {
    case 'win32':
      return windowsFile(record, kind, name);
    case 'darwin':
      return path.join(homeDir(), 'Applications', `${sanitiseFilename(name)}.app`);
    default:
      return path.join(linuxDirs()[kind], linuxFileName(record));
  }
}

/** Every path a shortcut of this kind might currently occupy. */
function candidatePaths(record, kind) {
  const paths = new Set();
  const recorded = (record.shortcuts || []).find((entry) => entry.kind === kind);
  if (recorded) paths.add(recorded.path);
  paths.add(expectedPath(record, kind, ''));
  if (record.shortcutLabel) paths.add(expectedPath(record, kind, record.shortcutLabel));
  return [...paths];
}

/** Create one shortcut of the given kind. Returns its path, or null on failure. */
function createOne(record, kind, label) {
  try {
    switch (process.platform) {
      case 'win32':
        return createWindowsShortcut(record, kind, label);
      case 'darwin':
        return createMacBundle(record, label);
      default:
        return createLinuxShortcut(record, kind, label);
    }
  } catch (err) {
    log.warn(`shortcuts: ${kind} shortcut failed for ${record.id}: ${err.message}`);
    return null;
  }
}

function removePath(target) {
  try {
    if (!fs.existsSync(target)) return true;
    const stat = fs.statSync(target);
    if (stat.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
    else fs.unlinkSync(target);
    return true;
  } catch (err) {
    log.warn(`shortcuts: could not remove ${target}: ${err.message}`);
    return false;
  }
}

/**
 * Which shortcuts an app should have. Defaults match what installing has always
 * done: an entry in the Start Menu (or Applications), and nothing else.
 */
function normaliseWanted(input = {}) {
  const wanted = {
    startMenu: input.startMenu !== false,
    applications: input.applications !== false,
    desktop: Boolean(input.desktop),
    startup: Boolean(input.startup),
    label: typeof input.label === 'string' ? input.label.trim() : '',
  };
  // The two names for "the place the OS lists installed programs".
  if (process.platform === 'win32') wanted.applications = false;
  else wanted.startMenu = false;
  return wanted;
}

/**
 * Make the OS match `wanted`: create what is missing, remove what is not
 * wanted, and rename anything whose label changed.
 *
 * @param {object} record             the installed app, with its current `shortcuts`
 * @param {object} wanted             {startMenu, desktop, startup, label}
 * @returns {Array<{kind:string, path:string}>} the shortcuts that now exist
 */
function sync(record, wanted = {}) {
  const want = normaliseWanted(wanted);
  const label = labelFor(record, want.label);
  const existing = record.shortcuts || [];
  const result = [];

  for (const kind of kindsFor()) {
    const current = existing.find((entry) => entry.kind === kind);
    const shouldExist = Boolean(want[kind]);
    // Includes files the record never knew about, so "remove the desktop icon"
    // removes the one actually sitting there.
    const candidates = candidatePaths(record, kind);

    if (!shouldExist) {
      for (const candidate of candidates) removePath(candidate);
      continue;
    }

    // A renamed shortcut is a different file, so the old one has to go.
    const created = createOne(record, kind, label);
    if (!created) {
      if (current) result.push(current);
      continue;
    }
    for (const candidate of candidates) {
      if (path.normalize(candidate) !== path.normalize(created)) removePath(candidate);
    }
    result.push({ kind, path: created });
  }

  // Anything recorded for a kind this platform does not have is stale.
  for (const entry of existing) {
    if (!kindsFor().includes(entry.kind)) removePath(entry.path);
  }

  tidyStartMenu();
  return result;
}

/**
 * Create shortcuts for a freshly installed app.
 * @returns {Array<{kind:string, path:string}>}
 */
function create(record, opts = {}) {
  return sync(record, { desktop: Boolean(opts.desktop), startup: Boolean(opts.startup), label: opts.label });
}

/**
 * Which shortcuts an app currently has, as flags the UI can bind to.
 *
 * Read from the filesystem, not just the record: what the user sees on their
 * desktop is the truth, whoever put it there.
 */
function state(record) {
  const kinds = new Set();
  for (const kind of kindsFor()) {
    if (candidatePaths(record, kind).some((candidate) => fs.existsSync(candidate))) kinds.add(kind);
  }
  return {
    startMenu: kinds.has('startMenu') || kinds.has('applications'),
    desktop: kinds.has('desktop'),
    startup: kinds.has('startup'),
    label: record.shortcutLabel || '',
    supported: kindsFor(),
  };
}

/** Remove shortcuts recorded at install time (section 8: uninstall). */
function remove(record) {
  const removed = [];
  for (const entry of record.shortcuts || []) {
    if (removePath(entry.path)) removed.push(entry.path);
  }
  tidyStartMenu();
  return removed;
}

/** Drop the Start Menu folder once the last app in it is gone. */
function tidyStartMenu() {
  if (process.platform !== 'win32') return;
  try {
    const { startMenu } = windowsDirs();
    if (fs.existsSync(startMenu) && fs.readdirSync(startMenu).length === 0) fs.rmdirSync(startMenu);
  } catch {
    /* not important */
  }
}

function sanitiseFilename(name) {
  return (
    String(name)
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
      .replace(/\.+$/, '')
      .trim()
      .slice(0, 100) || 'SiteApp'
  );
}

function escapeXml(str) {
  return String(str).replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
}

function titleCase(str) {
  return String(str || 'Utility').replace(/(^|\s)\w/g, (m) => m.toUpperCase());
}

module.exports = {
  create,
  sync,
  state,
  remove,
  appUserModelId,
  launchCommand,
  sanitiseFilename,
  kindsFor,
};
