'use strict';
/**
 * SiteApp - main process entry.
 *
 * One executable, three ways to start:
 *
 *   siteapp                     browser mode (tabs, address bar)
 *   siteapp --launcher          the Program Launcher dashboard
 *   siteapp --siteapp=<id>      the runtime for one installed site-app
 *
 * OS shortcuts created at install time use the third form, which is what makes
 * an installed site-app feel like its own program rather than a browser tab.
 */
const path = require('path');
const { app, dialog, Menu } = require('electron');

const log = require('./core/logger');
const { ensureRoot } = require('./core/paths');
const registry = require('./core/registry');

/** Parse the argv forms above out of a raw argument list. */
function parseArgs(argv) {
  const args = {
    siteappId: null,
    launcher: false,
    dev: false,
    url: null,
    install: null,
    uninstall: null,
    // undefined means "not asked", which the installer reads as its default.
    desktopShortcut: undefined,
  };
  for (const raw of argv.slice(1)) {
    if (raw.startsWith('--siteapp=')) args.siteappId = raw.slice('--siteapp='.length);
    else if (raw === '--launcher') args.launcher = true;
    else if (raw === '--dev') args.dev = true;
    else if (raw.startsWith('--install=')) args.install = raw.slice('--install='.length);
    else if (raw.startsWith('--uninstall=')) args.uninstall = raw.slice('--uninstall='.length);
    else if (raw === '--desktop-shortcut') args.desktopShortcut = true;
    else if (raw === '--no-desktop-shortcut') args.desktopShortcut = false;
    else if (raw.startsWith('--url=')) args.url = raw.slice('--url='.length);
    else if (/^https?:\/\//i.test(raw)) args.url = raw;
  }
  return args;
}

const startArgs = parseArgs(process.argv);
if (startArgs.dev) log.setLevel('debug');

// A single process owns every window; a second launch is routed into it below.
if (!app.requestSingleInstanceLock()) {
  log.info('another SiteApp instance owns this session - handing over and exiting');
  app.exit(0);
} else {
  app.on('second-instance', (_event, argv) => {
    try {
      route(parseArgs(argv));
    } catch (err) {
      log.error('failed to handle second instance:', err);
    }
  });
  start();
}

/** Open whatever the arguments asked for. */
function route(args) {
  const browser = require('./windows/browser');
  const launcher = require('./windows/launcher');
  const siteapp = require('./windows/siteapp');

  // A seeded build *is* one app (see core/seed.js): opening it with no
  // arguments opens that app, not a launcher full of other people's apps.
  if (!args.siteappId && !args.launcher && !args.url && args.seededId) {
    siteapp.launch(args.seededId);
    return;
  }

  if (args.siteappId) {
    const record = registry.get(args.siteappId) || registry.find(args.siteappId);
    if (!record) {
      dialog.showErrorBox(
        'App not found',
        `SiteApp has no installed app with the id "${args.siteappId}".\n\n` +
          'It may have been uninstalled. Open the Program Launcher to see what is installed.',
      );
      launcher.open();
      return;
    }
    siteapp.launch(record.id, args.url ? { url: args.url } : {});
    return;
  }

  if (args.launcher) {
    launcher.open();
    return;
  }

  browser.open(args.url ? { url: args.url } : {});
}

function start() {
  app.whenReady().then(async () => {
    ensureRoot();

    // No native menu bar. Browser mode puts its tab strip in the title bar the
    // way Chrome and Edge do, and a File/Edit/View menu above that would look
    // wrong. Every shortcut the default menu provided is handled explicitly in
    // windows/browser.js and windows/siteapp.js instead.
    Menu.setApplicationMenu(null);
    // Remove anything a previous run could not delete while its profile was
    // still open (see core/pending.js).
    require('./core/pending').sweep();
    // Bring apps installed under older defaults up to date (see core/migrate.js).
    require('./core/migrate').run();

    // On Windows the AppUserModelID decides taskbar grouping and how
    // notifications are attributed. When we were launched *as* a site-app,
    // adopt that app's identity so it looks like its own program.
    if (startArgs.siteappId) {
      const record = registry.get(startArgs.siteappId) || registry.find(startArgs.siteappId);
      if (record) require('./windows/siteapp').adoptIdentity(record);
    } else if (process.platform === 'win32') {
      app.setAppUserModelId('com.siteapp.browser');
    }

    require('./ipc').register();

    // A build that ships a manifest installs it once, on first run, then
    // behaves as that app from then on.
    const seed = require('./core/seed');
    if (seed.isSeeded()) {
      const record = await seed.ensureInstalled();
      if (record) {
        startArgs.seededId = record.id;
        require('./windows/siteapp').adoptIdentity(record);
      }
    }

    // --uninstall=<id> is a headless CLI path: no window is ever shown.
    if (startArgs.uninstall) {
      const installer = require('./core/installer');
      const release = require('./core/keepalive').acquire('cli uninstall');
      let code = 0;
      try {
        const record = registry.find(startArgs.uninstall);
        if (!record) {
          console.error(`No installed app matches "${startArgs.uninstall}".`);
          code = 1;
        } else {
          const result = await installer.uninstall(record.id);
          console.log(
            `Uninstalled ${record.name}.${result.deferred ? ' Some data is locked and will be removed on next start.' : ''}`,
          );
        }
      } catch (err) {
        console.error(`Uninstall failed: ${err.message}`);
        code = 1;
      } finally {
        release();
      }
      app.exit(code);
      return;
    }

    // --install=<file> is the CLI's path. It runs headless and exits so the
    // shell prompt comes back; `siteapp launcher` opens the dashboard.
    if (startArgs.install) {
      const installer = require('./core/installer');
      // Hold the process open: at this point there is no window at all.
      const release = require('./core/keepalive').acquire('cli install');
      let code = 0;
      try {
        const { record, warnings } = await installer.installFromFile(startArgs.install, {
          desktopShortcut: startArgs.desktopShortcut,
        });
        for (const warning of warnings) console.log(`note: ${warning}`);
        console.log(`Installed ${record.name}.`);
        console.log(`  id:        ${record.id}`);
        console.log(`  shortcuts: ${(record.shortcuts || []).map((s) => s.kind).join(', ') || 'none'}`);
        console.log(`  launch:    siteapp launch ${record.slug}`);
      } catch (err) {
        console.error(`Install failed: ${err.message}`);
        for (const detail of err.details || []) console.error(`  ${detail}`);
        code = 1;
      } finally {
        release();
      }
      app.exit(code);
      return;
    }

    route(startArgs);

    app.on('activate', () => {
      // macOS: clicking the dock icon with no windows open reopens the browser.
      const { BaseWindow } = require('electron');
      if (BaseWindow.getAllWindows().length === 0) route(startArgs);
    });
  });

  app.on('window-all-closed', () => {
    // Work that briefly owns the only window (rendering a fallback icon during
    // an install) holds the app open until it finishes.
    if (require('./core/keepalive').isHeld()) return;
    // Site-apps that live in the tray keep the process alive deliberately.
    const siteapp = require('./windows/siteapp');
    if (siteapp.listOpen().length > 0) return;
    if (process.platform !== 'darwin') app.quit();
  });

  // A renderer crash should not take the whole product down silently.
  app.on('render-process-gone', (_event, _webContents, details) => {
    log.error(`renderer gone: ${details.reason} (exit ${details.exitCode})`);
  });

  app.on('child-process-gone', (_event, details) => {
    log.error(`child process gone: ${details.type} ${details.reason}`);
  });
}

process.on('uncaughtException', (err) => {
  log.error('uncaught exception:', err);
  if (app.isReady()) {
    dialog.showErrorBox('SiteApp hit an unexpected error', String(err && err.stack ? err.stack : err));
  }
});

process.on('unhandledRejection', (reason) => {
  log.error('unhandled rejection:', reason instanceof Error ? reason : String(reason));
});

module.exports = { parseArgs };
