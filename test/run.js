'use strict';
/**
 * Test runner: boots Electron with test/main.js against a throwaway
 * SITEAPP_HOME so the suite never touches real installed apps.
 *
 *   npm test
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'siteapp-test-'));
const electron = require('electron');

const env = { ...process.env, SITEAPP_HOME: home, SITEAPP_LOG_LEVEL: 'warn' };
// Electron must run as Electron, not as plain Node.
delete env.ELECTRON_RUN_AS_NODE;

console.log(`SiteApp test suite\nSITEAPP_HOME=${home}\n`);

const child = spawn(electron, [path.join(__dirname, 'main.js')], { env, stdio: 'inherit' });

child.on('exit', (code) => {
  try {
    fs.rmSync(home, { recursive: true, force: true });
  } catch (err) {
    console.warn(`could not clean ${home}: ${err.message}`);
  }
  process.exit(code ?? 1);
});

child.on('error', (err) => {
  console.error('could not start Electron:', err.message);
  process.exit(1);
});
