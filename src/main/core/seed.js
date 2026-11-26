'use strict';
/**
 * Seeded builds: one installer that is *a* site-app, not the SiteApp launcher.
 *
 * `build/bundle.js` packages a manifest and its icon into `resources/seed/`.
 * When that is present, this build stops being a general-purpose tool: on first
 * run it installs the app the seed describes, and every launch opens it
 * directly. The launcher and browser are still reachable by flag, but nobody
 * has to know they exist.
 *
 * Shortcuts are left to the installer itself. NSIS already creates one pointing
 * at the executable, with the app's own name and icon, so creating a second
 * from inside the app would put two icons on the desktop.
 */
const fs = require('fs');
const path = require('path');
const log = require('./logger');

/** Where a packaged build keeps its seed. Overridable so tests can exercise it. */
function seedDir() {
  if (process.env.SITEAPP_SEED_DIR) return process.env.SITEAPP_SEED_DIR;
  if (!process.resourcesPath) return null;
  return path.join(process.resourcesPath, 'seed');
}

/** The manifest this build is built around, or null for an ordinary build. */
function read() {
  const dir = seedDir();
  if (!dir) return null;
  const file = path.join(dir, 'siteapp.config.json');
  if (!fs.existsSync(file)) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    // The icon travels beside the manifest, so its path is relative to the seed.
    if (manifest.icon && !path.isAbsolute(manifest.icon)) {
      const resolved = path.join(dir, manifest.icon);
      if (fs.existsSync(resolved)) manifest.icon = resolved;
    }
    return manifest;
  } catch (err) {
    log.warn(`seed: ${file} is not readable JSON: ${err.message}`);
    return null;
  }
}

const isSeeded = () => read() !== null;

/**
 * Install the seeded app if it is not installed already.
 * @returns {Promise<object|null>} the registry record for the seeded app
 */
async function ensureInstalled() {
  const manifest = read();
  if (!manifest) return null;

  const manifestLib = require('./manifest');
  const registry = require('./registry');
  const result = manifestLib.validate(manifest);
  if (!result.ok) {
    log.error(`seed: the bundled manifest is not valid: ${result.errors.join('; ')}`);
    return null;
  }

  const existing = registry.get(result.value.id);
  if (existing) return existing;

  log.info(`seed: first run - installing ${result.value.name}`);
  try {
    const installer = require('./installer');
    // No shortcuts of ours: the setup created one already.
    const { record } = await installer.install(manifest, { createShortcuts: false, source: 'bundled' });
    return record;
  } catch (err) {
    log.error(`seed: could not install the bundled app: ${err.message}`);
    return null;
  }
}

/** Installers shipped alongside the seed, to be run by the setup, not by us. */
function bundledInstallers() {
  const dir = seedDir();
  if (!dir) return [];
  const bundled = path.join(dir, 'bundled');
  if (!fs.existsSync(bundled)) return [];
  return fs
    .readdirSync(bundled)
    .filter((name) => /\.(exe|msi)$/i.test(name))
    .map((name) => path.join(bundled, name));
}

module.exports = { read, isSeeded, ensureInstalled, bundledInstallers, seedDir };
