'use strict';
/**
 * Keeps the process alive across work that briefly has no visible window.
 *
 * Electron quits when the last window closes. Some of our work opens and
 * closes a window of its own - rendering a fallback icon uses an offscreen
 * renderer - and during an install triggered from the CLI or the launcher
 * that can be the only window in existence. Without a hold, the app would
 * quit halfway through the install.
 *
 *   const release = keepalive.acquire('install');
 *   try { ...work... } finally { release(); }
 */
const log = require('./logger');

const holds = new Map();
let nextId = 1;

/**
 * Take a hold. Call the returned function to release it.
 * @param {string} reason shown in logs when something forgets to release
 */
function acquire(reason = 'work') {
  const id = nextId++;
  holds.set(id, reason);
  return () => {
    if (holds.delete(id)) log.debug(`keepalive: released "${reason}" (${holds.size} left)`);
  };
}

/** True while any hold is outstanding, i.e. do not quit yet. */
function isHeld() {
  return holds.size > 0;
}

const reasons = () => [...holds.values()];

module.exports = { acquire, isHeld, reasons };
