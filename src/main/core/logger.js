'use strict';
/**
 * Tiny leveled logger. Writes to stdout and to a rolling file under the
 * SiteApp data dir, so a packaged build (which has no console) still leaves a
 * trail when a site-app misbehaves.
 */
const fs = require('fs');
const path = require('path');
const { paths, ensureDir } = require('./paths');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const MAX_BYTES = 2 * 1024 * 1024;

let threshold = LEVELS[process.env.SITEAPP_LOG_LEVEL] ?? LEVELS.info;
let stream = null;
let logFile = null;

function open() {
  if (stream) return stream;
  try {
    ensureDir(paths.logs);
    logFile = path.join(paths.logs, 'siteapp.log');
    // Roll the file once it gets large rather than growing without bound.
    try {
      if (fs.statSync(logFile).size > MAX_BYTES) {
        fs.renameSync(logFile, path.join(paths.logs, 'siteapp.previous.log'));
      }
    } catch {
      /* first run */
    }
    stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.on('error', () => {
      stream = null;
    });
  } catch {
    stream = null;
  }
  return stream;
}

function write(level, args) {
  if (LEVELS[level] < threshold) return;
  const line = args
    .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.stack || a.message : JSON.stringify(a)))
    .join(' ');
  const stamped = `${new Date().toISOString()} [${level}] ${line}`;
  if (level === 'error' || level === 'warn') console.error(stamped);
  else console.log(stamped);
  const out = open();
  if (out) out.write(`${stamped}\n`);
}

module.exports = {
  debug: (...a) => write('debug', a),
  info: (...a) => write('info', a),
  warn: (...a) => write('warn', a),
  error: (...a) => write('error', a),
  setLevel: (level) => {
    if (LEVELS[level] != null) threshold = LEVELS[level];
  },
  get file() {
    open();
    return logFile;
  },
  LEVELS,
};
