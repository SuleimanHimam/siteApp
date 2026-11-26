'use strict';
/**
 * Install / update / uninstall a site-app.
 *
 * Installing is: validate the manifest -> lay out apps/<id>/ -> render icons ->
 * write the manifest -> create OS shortcuts -> record it in the registry.
 * Uninstalling reverses every one of those steps, including the app's storage
 * (section 8: "uninstall must fully remove the app's storage, cache and
 * OS shortcuts").
 */
const fs = require('fs');
const path = require('path');
const manifestLib = require('./manifest');
const registry = require('./registry');
const icons = require('./icons');
const shortcuts = require('./shortcuts');
const profiles = require('./profiles');
const offline = require('./offline');
const stats = require('./stats');
const pending = require('./pending');
const { paths, ensureAppDirs, ensureRoot } = require('./paths');
const log = require('./logger');

class InstallError extends Error {
  constructor(message, details = []) {
    super(message);
    this.name = 'InstallError';
    this.details = details;
  }
}

/**
 * Which shortcuts an app should end up with.
 *
 * Anything the caller does not mention keeps whatever the app already has, so
 * editing an app's name never silently removes its desktop icon.
 */
function wantedShortcuts(existing, opts = {}) {
  const current = existing ? shortcuts.state(existing) : null;
  const given = opts.shortcuts || {};
  const pick = (key, fallback) => {
    if (given[key] !== undefined) return Boolean(given[key]);
    if (current) return Boolean(current[key]);
    return fallback;
  };
  return {
    startMenu: pick('startMenu', true),
    // Installing puts the icon where the user will look for it, without being
    // asked twice: a new app gets a desktop shortcut unless it is turned off.
    // An existing app keeps whatever it has, so re-saving never adds one back.
    desktop:
      given.desktop !== undefined
        ? Boolean(given.desktop)
        : opts.desktopShortcut !== undefined
          ? Boolean(opts.desktopShortcut)
          : pick('desktop', true),
    startup: pick('startup', false),
    label: given.label !== undefined ? String(given.label).trim() : (existing && existing.shortcutLabel) || '',
  };
}

/**
 * Install (or reinstall) a site-app.
 *
 * @param {object} input raw manifest object
 * @param {object} [opts]
 * @param {string|Buffer} [opts.iconSource] art to use instead of manifest.icon
 * @param {boolean} [opts.desktopShortcut] also drop a shortcut on the desktop
 * @param {boolean} [opts.createShortcuts=true]
 * @returns {Promise<object>} the registry record
 */
async function install(input, opts = {}) {
  // desktopShortcut is deliberately not defaulted here: "not mentioned" has to
  // stay distinct from "explicitly off" for wantedShortcuts to apply its own
  // default.
  const { createShortcuts = true, iconSource = null } = opts;

  const result = manifestLib.validate(input);
  if (!result.ok) throw new InstallError('This manifest is not valid.', result.errors);
  const manifest = result.value;

  ensureRoot();
  ensureAppDirs(manifest.id);

  const existing = registry.get(manifest.id);
  log.info(`install: ${existing ? 'updating' : 'installing'} ${manifest.name} (${manifest.id})`);

  // Icons first: shortcut creation needs the .ico path. When nothing supplied
  // art (the CLI's `siteapp install <url>` form), go and look for the site's
  // own icon before falling back to a generated lettermark.
  let art = iconSource || manifest.icon;
  if (!art && /^https?:/i.test(manifest.start_url)) {
    try {
      const found = await require('./discovery').inspectUrl(manifest.start_url);
      if (found.icon) {
        art = found.icon;
        log.info(`install: found an icon for ${manifest.name} at ${found.icon}`);
      }
    } catch (err) {
      log.info(`install: icon lookup failed for ${manifest.start_url}: ${err.message}`);
    }
  }

  const iconResult = await icons.materialise(manifest.id, {
    source: art,
    name: manifest.name,
  });

  // The installed manifest points at the icon we actually rendered, so the
  // app no longer depends on the original URL or file being reachable.
  const stored = { ...manifest, icon: iconResult.png };
  fs.writeFileSync(
    paths.appManifest(manifest.id),
    `${JSON.stringify(manifestLib.toPortable(stored), null, 2)}\n`,
    'utf8',
  );

  const record = {
    id: manifest.id,
    slug: manifest.slug,
    name: manifest.name,
    manifest: stored,
    icons: { png: iconResult.png, ico: iconResult.ico, generated: iconResult.generated },
    dir: paths.appDir(manifest.id),
    installedAt: existing?.installedAt || Date.now(),
    shortcuts: existing?.shortcuts || [],
    source: opts.source || (existing ? existing.source : 'browser'),
  };

  if (createShortcuts) {
    const wanted = wantedShortcuts(existing, opts);
    record.shortcutLabel = wanted.label;
    // sync() adds what is missing and removes what is not wanted, so a rename
    // never leaves a stale entry behind.
    record.shortcuts = shortcuts.sync(record, wanted);
  }

  const saved = registry.put(record);
  log.info(
    `install: ${manifest.name} ready (${record.shortcuts.length} shortcut(s), icon ${
      iconResult.generated ? 'generated' : 'from site'
    })`,
  );
  return { record: saved, warnings: result.warnings };
}

/**
 * Apply a partial manifest change to an installed app.
 * Re-renders the icon and rebuilds shortcuts only when they are affected.
 */
async function update(id, patch, opts = {}) {
  const existing = registry.get(id);
  if (!existing) throw new InstallError(`No installed app with id ${id}.`);

  const merged = { ...manifestLib.toPortable(existing.manifest), ...patch, id };
  const result = manifestLib.validate(merged);
  if (!result.ok) throw new InstallError('Those settings are not valid.', result.errors);
  const manifest = result.value;

  const iconChanged = Boolean(opts.iconSource) || patch.icon !== undefined;
  let iconResult = existing.icons;
  if (iconChanged) {
    const materialised = await icons.materialise(id, {
      source: opts.iconSource || patch.icon || manifest.icon,
      name: manifest.name,
    });
    iconResult = { png: materialised.png, ico: materialised.ico, generated: materialised.generated };
  }

  const stored = { ...manifest, id, icon: iconResult.png };
  fs.writeFileSync(
    paths.appManifest(id),
    `${JSON.stringify(manifestLib.toPortable(stored), null, 2)}\n`,
    'utf8',
  );

  const record = { ...existing, name: manifest.name, slug: manifest.slug, manifest: stored, icons: iconResult };

  // Shortcuts are reconciled on every edit: the name or icon may have changed,
  // and the settings dialog can add or remove entries outright.
  const wanted = wantedShortcuts(existing, opts);
  record.shortcutLabel = wanted.label;
  record.shortcuts = shortcuts.sync(record, wanted);

  // Session-level settings (permissions, network, offline, CSP) are bound when
  // the session is created, so drop it and let the next launch rebuild it.
  await profiles.release(id);

  const saved = registry.put(record);
  log.info(`update: ${manifest.name} (${id}) saved`);
  return { record: saved, warnings: result.warnings };
}

/**
 * Remove an app and everything it left on the machine.
 * @returns {Promise<{removed:boolean, freedBytes:number, shortcuts:string[]}>}
 */
async function uninstall(id) {
  const record = registry.get(id);
  if (!record) return { removed: false, freedBytes: 0, shortcuts: [] };

  log.info(`uninstall: removing ${record.name} (${id})`);
  const usage = stats.diskUsage(id);

  // 1. Tear down the live session and wipe its storage.
  await profiles.purge(id);
  // 2. Drop the offline cache.
  offline.clear(id);
  // 3. Remove OS shortcuts.
  const removedShortcuts = shortcuts.remove(record);
  // 4. Delete the whole app directory (profile, icons, manifest, stats).
  //    Chromium may still hold parts of the profile open until the process
  //    exits, so anything left behind is swept on the next start.
  const appDir = paths.appDir(id);
  const deleted = await pending.removeWithRetry(appDir);
  if (!deleted) {
    pending.schedule(appDir, `uninstall of ${record.name}`);
    log.info(`uninstall: ${record.name} data is locked; scheduled for removal on next start`);
  }

  // 5. Forget it.
  registry.remove(id);

  return {
    removed: true,
    freedBytes: usage.total,
    shortcuts: removedShortcuts,
    deferred: !deleted,
  };
}

/** Re-render an app's icon from its original site (section 4.3 "re-sync icon"). */
async function resyncIcon(id, source) {
  const record = registry.get(id);
  if (!record) throw new InstallError(`No installed app with id ${id}.`);
  const materialised = await icons.materialise(id, {
    source: source || record.manifest.start_url,
    name: record.manifest.name,
  });
  const iconInfo = { png: materialised.png, ico: materialised.ico, generated: materialised.generated };
  const updated = { ...record, icons: iconInfo };
  updated.shortcuts = shortcuts.sync(updated, wantedShortcuts(record));
  return registry.put(updated);
}

/** Install straight from a siteapp.config.json on disk (section 5 / the CLI). */
async function installFromFile(file, opts = {}) {
  const result = manifestLib.readFile(file);
  if (!result.ok) throw new InstallError(`Cannot install from ${file}`, result.errors);
  return install(manifestLib.toPortable(result.value), {
    ...opts,
    source: 'manifest-file',
    iconSource: opts.iconSource || result.value.icon,
  });
}

module.exports = { install, update, uninstall, resyncIcon, installFromFile, InstallError };
