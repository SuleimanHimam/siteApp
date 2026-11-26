'use strict';
/**
 * One-off upgrades to already-installed data.
 *
 * Validation writes every default into the manifest it stores, so an app
 * installed before a default changed keeps the old value forever. Changing the
 * default in code therefore leaves existing apps behind; these steps bring them
 * forward. Each is keyed to the registry schema version and runs exactly once.
 *
 * Electron-free, so the CLI runs the same upgrades as the app.
 */
const fs = require('fs');
const registry = require('./registry');
const { paths } = require('./paths');
const log = require('./logger');

/**
 * Steps in order. `to` is the schema version the step produces; a step is run
 * when the stored version is below it. Each returns the number of records it
 * changed.
 */
const STEPS = [
  {
    to: 2,
    describe: 'site-apps default to no app bar',
    apply(record) {
      // Before this version the default chrome was "minimal", so a bar was
      // written into apps whose owner never asked for one. The default is now
      // "none" - the site fills the window under the OS frame, like any other
      // desktop program. Anyone who wants the bar back can set it in Edit.
      const win = record.manifest && record.manifest.window;
      if (!win || win.chrome !== 'minimal') return false;
      win.chrome = 'none';
      return true;
    },
  },
];

/** Rewrite an installed app's on-disk manifest to match its registry record. */
function writeManifest(id, manifest) {
  const file = paths.appManifest(id);
  if (!fs.existsSync(file)) return;
  try {
    const portable = require('./manifest').toPortable(manifest);
    fs.writeFileSync(file, `${JSON.stringify(portable, null, 2)}\n`, 'utf8');
  } catch (err) {
    log.warn(`migrate: could not rewrite manifest for ${id}: ${err.message}`);
  }
}

/**
 * Bring installed data up to the current schema version.
 * @returns {{from: number, to: number, changed: number}}
 */
function run() {
  const data = registry.load({ fresh: true });
  const from = Number(data.version) || 1;
  const to = registry.SCHEMA_VERSION;
  if (from >= to) return { from, to, changed: 0 };

  let changed = 0;
  for (const step of STEPS) {
    if (from >= step.to) continue;
    const touched = [];
    for (const record of Object.values(data.apps)) {
      if (step.apply(record)) touched.push(record.id);
    }
    if (touched.length) {
      log.info(`migrate: ${step.describe} (${touched.length} app${touched.length === 1 ? '' : 's'})`);
      changed += touched.length;
    }
    for (const id of touched) writeManifest(id, data.apps[id].manifest);
  }

  // Always stamp the new version, even with nothing to change, so the steps
  // are not reconsidered on every launch.
  registry.setVersion(to);
  return { from, to, changed };
}

module.exports = { run, STEPS };
