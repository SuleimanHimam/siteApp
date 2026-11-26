'use strict';
/**
 * Every channel the renderers can reach, in one place.
 *
 * Two rules hold throughout:
 *   1. Privileged channels verify the sender is one of our own bundled pages,
 *      never a loaded website (assertTrusted).
 *   2. Renderers send intents ("install the active tab"), never instructions
 *      the main process executes verbatim.
 */
const path = require('path');
const fs = require('fs');
const { ipcMain, dialog, shell, app } = require('electron');

const registry = require('./core/registry');
const installer = require('./core/installer');
const manifestLib = require('./core/manifest');
const discovery = require('./core/discovery');
const icons = require('./core/icons');
const shortcutsLib = require('./core/shortcuts');
const shellTweaks = require('./core/shell-tweaks');
const stats = require('./core/stats');
const offline = require('./core/offline');
const browserState = require('./core/browserstate');
const credentials = require('./core/credentials');
const devbridge = require('./core/devbridge');
const { paths } = require('./core/paths');
const log = require('./core/logger');

const browser = require('./windows/browser');
const launcher = require('./windows/launcher');
const siteapp = require('./windows/siteapp');
const installDialog = require('./windows/install-dialog');

const RENDERER_ROOT = path.join(__dirname, '..', 'renderer');

/** True when the message came from a page we ship, not from a loaded site. */
function isTrusted(event) {
  const url = (event.senderFrame && event.senderFrame.url) || event.sender.getURL() || '';
  if (!url.startsWith('file://')) return false;
  try {
    const file = path.normalize(decodeURIComponent(new URL(url).pathname).replace(/^\/([a-z]:)/i, '$1'));
    return file.toLowerCase().startsWith(RENDERER_ROOT.toLowerCase());
  } catch {
    return false;
  }
}

function assertTrusted(event, channel) {
  if (isTrusted(event)) return true;
  const url = (event.senderFrame && event.senderFrame.url) || '(unknown)';
  log.warn(`ipc: rejected "${channel}" from untrusted sender ${url}`);
  return false;
}

/** Wrap a handler so untrusted senders get nothing and errors are reported. */
function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!assertTrusted(event, channel)) throw new Error('Not permitted.');
    try {
      return await fn(event, ...args);
    } catch (err) {
      log.error(`ipc: ${channel} failed:`, err);
      throw err;
    }
  });
}

function on(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (!assertTrusted(event, channel)) return;
    try {
      fn(event, ...args);
    } catch (err) {
      log.error(`ipc: ${channel} failed:`, err);
    }
  });
}

/** Shape a registry record for the UI, with its icon inlined. */
function toListItem(record) {
  return {
    id: record.id,
    name: record.name,
    slug: record.slug,
    manifest: record.manifest,
    icon: icons.dataUrl(record.id, 128),
    installedAt: record.installedAt,
    updatedAt: record.updatedAt,
    source: record.source,
    shortcuts: record.shortcuts || [],
    running: Boolean(siteapp.getOpen(record.id)),
    stats: stats.readStats(record.id),
  };
}

function register() {
  registerBrowser();
  registerAppbar();
  registerNewTab();
  registerLauncher();
  registerInstallDialog();
  registerPasswords();
  log.info('ipc: channels registered');
}

/* -------------------------------------------------------------- passwords */

/**
 * The one channel a website's own page can reach, through our preload.
 *
 * It is registered by hand because assertTrusted() would reject it: the sender
 * really is a loaded site, and that is the point. The protection is different
 * in kind - the message carries no instruction and no address. Only two
 * strings are read from it, the window is identified by its webContents, and
 * the origin the password is filed under comes from that window's own URL. A
 * page can offer a password for itself and nothing else, and there is no
 * channel in the other direction for it to ask what is stored.
 */
function registerPasswords() {
  /** Only the two strings are read; everything else comes from the window. */
  const login = (payload) => ({
    username: typeof payload.username === 'string' ? payload.username.slice(0, 256) : '',
    password: typeof payload.password === 'string' ? payload.password.slice(0, 512) : '',
  });

  ipcMain.on('siteapp:credential-offer', (event, payload) => {
    const win = siteapp.fromWebContents(event.sender);
    if (!win || !payload || typeof payload !== 'object') return;
    try {
      win.offerToSavePassword(login(payload));
    } catch (err) {
      log.error('ipc: siteapp:credential-offer failed:', err);
    }
  });

  ipcMain.on('browser:credential-offer', (event, payload) => {
    // fromWebContents finds the window that owns the *chrome*; a tab belongs
    // to whichever window has it, so it is looked up by tab instead.
    const win = browser.all().find((candidate) => candidate.tabs.some((tab) => tab.view.webContents === event.sender));
    if (!win || !payload || typeof payload !== 'object') return;
    try {
      win.offerToSavePassword(event.sender, login(payload));
    } catch (err) {
      log.error('ipc: browser:credential-offer failed:', err);
    }
  });
}

/* ---------------------------------------------------------------- browser */

function registerBrowser() {
  on('browser:command', (event, { type, payload }) => {
    const win = browser.fromWebContents(event.sender);
    if (win) win.command(type, payload);
  });

  handle('browser:history', (_event, query) => browserState.history(query || '', 60));
  handle('browser:bookmarks', () => browserState.bookmarks());
  handle('browser:clear-history', () => {
    browserState.clearHistory();
    return true;
  });

  handle('browser:install-active-tab', async (event) => {
    const win = browser.fromWebContents(event.sender);
    const tab = win && win.activeTab;
    if (!tab) return null;

    const draft = await discovery.inspect(tab.view.webContents);
    return runInstallFlow(draft, { parent: win.window, mode: 'install' });
  });
}

/**
 * Shared by every entry point into the installer: show the dialog, install
 * what comes back, and refresh anything showing the app list.
 */
async function runInstallFlow(draft, opts) {
  const result = await installDialog.open(draft, {
    ...opts,
    iconSuggestions: (draft.icons || []).slice(0, 6).map((i) => i.src),
  });
  if (!result) return null;
  launcher.refresh();
  return result;
}

/* ----------------------------------------------------------------- appbar */

function registerAppbar() {
  on('appbar:nav', (event, action) => {
    for (const id of siteapp.listOpen()) {
      const win = siteapp.getOpen(id);
      if (win && win.appbar && win.appbar.webContents.id === event.sender.id) {
        win.handleNav(action);
        return;
      }
    }
  });
}

/* ---------------------------------------------------------------- new tab */

function registerNewTab() {
  handle('newtab:apps', () => registry.list().map(toListItem));

  handle('newtab:launch', (_event, id) => {
    const win = siteapp.launch(id);
    return Boolean(win);
  });

  on('newtab:navigate', (event, url) => {
    const win = browser.fromWebContents(event.sender);
    if (win) win.navigate(url);
  });

  handle('launcher:open', () => {
    launcher.open();
    return true;
  });
}

/* --------------------------------------------------------------- launcher */

function registerLauncher() {
  handle('launcher:list', () => registry.list().map(toListItem));
  handle('launcher:categories', () => registry.categories());

  handle('launcher:usage', (_event, id) => ({
    disk: stats.diskUsage(id),
    stats: stats.readStats(id),
  }));

  handle('launcher:launch', (_event, id) => Boolean(siteapp.launch(id)));

  handle('launcher:passwords', (_event, id) => credentials.list(id));
  handle('launcher:forgetPasswords', async (_event, id) => {
    const record = registry.get(id);
    const saved = credentials.list(id);
    if (!record || !saved.length) return { forgotten: 0 };
    const { response } = await dialog.showMessageBox(launcher.current(), {
      type: 'warning',
      buttons: ['Forget', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      message: `Forget ${saved.length === 1 ? 'the saved password' : `all ${saved.length} saved passwords`} for ${record.name}?`,
      detail: 'You will have to type it again next time. The site itself is unaffected.',
    });
    if (response !== 0) return { forgotten: 0 };
    credentials.forget(id);
    return { forgotten: saved.length };
  });

  handle('launcher:uninstall', async (_event, id) => {
    const record = registry.get(id);
    if (!record) return { removed: false };

    const { response } = await dialog.showMessageBox(launcher.current(), {
      type: 'warning',
      buttons: ['Uninstall', 'Cancel'],
      defaultId: 1,
      cancelId: 1,
      title: 'Uninstall app',
      message: `Uninstall ${record.name}?`,
      detail:
        'This removes its shortcuts and permanently deletes its data - cookies, ' +
        'logins, offline cache and local storage. The website itself is unaffected.',
    });
    if (response !== 0) return { removed: false, cancelled: true };

    const openWindow = siteapp.getOpen(id);
    if (openWindow) openWindow.close();

    const result = await installer.uninstall(id);
    launcher.refresh();
    return result;
  });

  handle('launcher:edit', async (_event, id) => {
    const record = registry.get(id);
    if (!record) return null;
    const draft = {
      ...manifestLib.toPortable(record.manifest),
      id: record.id,
      icon: icons.dataUrl(record.id, 256),
      mode: 'edit',
      shortcuts: shortcutsLib.state(record),
      // The username and whether it signs in by itself, so the dialog can show
      // what is set. The password itself is never sent to a renderer.
      signIn: (() => {
        const saved = credentials
          .list(record.id)
          .find((entry) => entry.origin === credentials.originOf(record.manifest.start_url));
        return saved
          ? { username: saved.username, autoSubmit: saved.autoSubmit, hasPassword: true }
          : { username: '', autoSubmit: true, hasPassword: false };
      })(),
    };
    const result = await installDialog.open(draft, {
      parent: launcher.current(),
      mode: 'edit',
    });
    if (result) launcher.refresh();
    return result;
  });

  handle('launcher:resync-icon', async (_event, id) => {
    const record = await installer.resyncIcon(id);
    launcher.refresh();
    return toListItem(record);
  });

  handle('launcher:clear-cache', (_event, id) => {
    const freed = offline.clear(id);
    return { freed, formatted: stats.formatBytes(freed) };
  });

  handle('launcher:reveal', (_event, id) => {
    const record = registry.get(id);
    if (!record) return false;
    shell.showItemInFolder(paths.appManifest(id));
    return true;
  });

  handle('launcher:open-browser', (_event, url) => {
    browser.open(url ? { url } : {});
    return true;
  });

  handle('launcher:new-app', async (_event, presetUrl) => {
    const draft = { name: '', start_url: presetUrl || '', icons: [], source: 'manual' };
    return runInstallFlow(draft, { parent: launcher.current(), mode: 'install' });
  });

  handle('launcher:import-manifest', async () => {
    const { canceled, filePaths } = await dialog.showOpenDialog(launcher.current(), {
      title: 'Install from siteapp.config.json',
      properties: ['openFile'],
      filters: [
        { name: 'SiteApp manifest', extensions: ['json'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (canceled || !filePaths.length) return null;

    try {
      const { record, warnings } = await installer.installFromFile(filePaths[0]);
      launcher.refresh();
      return { record: toListItem(record), warnings };
    } catch (err) {
      await dialog.showMessageBox(launcher.current(), {
        type: 'error',
        title: 'Install failed',
        message: err.message,
        detail: (err.details || []).join('\n'),
      });
      return null;
    }
  });

  handle('launcher:export-manifest', async (_event, id) => {
    const record = registry.get(id);
    if (!record) return null;
    const { canceled, filePath } = await dialog.showSaveDialog(launcher.current(), {
      title: 'Export siteapp.config.json',
      defaultPath: 'siteapp.config.json',
      filters: [{ name: 'SiteApp manifest', extensions: ['json'] }],
    });
    if (canceled || !filePath) return null;

    // Export the icon next to the manifest so the pair is self-contained.
    const portable = manifestLib.toPortable(record.manifest);
    const iconSource = icons.iconFor(id, { format: 'png' });
    if (iconSource) {
      const iconName = `${record.slug || 'icon'}-512.png`;
      try {
        fs.copyFileSync(iconSource, path.join(path.dirname(filePath), iconName));
        portable.icon = `./${iconName}`;
      } catch (err) {
        log.warn(`export: could not copy icon: ${err.message}`);
        delete portable.icon;
      }
    }
    fs.writeFileSync(filePath, `${JSON.stringify(portable, null, 2)}\n`, 'utf8');
    return filePath;
  });

  handle('launcher:toggle-watch', (_event, id) => devbridge.toggle(id));
  handle('launcher:watch-status', (_event, id) => devbridge.status(id));

  handle('launcher:meta', () => ({
    version: app.getVersion(),
    root: paths.root,
    logFile: log.file,
    platform: process.platform,
    electron: process.versions.electron,
    chrome: process.versions.chrome,
  }));
}

/* -------------------------------------------------------- install dialog */

function registerInstallDialog() {
  handle('install:draft', (_event, token) => {
    const session = installDialog.get(token);
    return session ? session.draft : null;
  });

  handle('install:validate', (_event, input) => {
    const result = manifestLib.validate(input);
    return { ok: result.ok, errors: result.errors, warnings: result.warnings };
  });

  handle('install:submit', async (_event, token, input, opts = {}) => {
    const session = installDialog.get(token);
    if (!session) throw new Error('This dialog is no longer open.');

    try {
      const isEdit = session.draft.mode === 'edit';
      const outcome = isEdit
        ? await installer.update(session.draft.id, input, {
            iconSource: opts.iconSource,
            shortcuts: opts.shortcuts,
          })
        : await installer.install(input, {
            iconSource: opts.iconSource,
            shortcuts: opts.shortcuts,
            source: session.draft.source === 'manual' ? 'manual' : 'browser',
          });

      // Sign-in details, if the person filled them in. Saved against the
      // app's start URL, so the first launch already knows how to get in.
      const signIn = opts.signIn || {};
      const startUrl = outcome.record.manifest.start_url;
      const username = typeof signIn.username === 'string' ? signIn.username.slice(0, 256) : '';
      if (typeof signIn.password === 'string' && signIn.password !== '') {
        const saved = credentials.save(outcome.record.id, {
          url: startUrl,
          username,
          password: signIn.password.slice(0, 512),
          autoSubmit: signIn.autoSubmit !== false,
        });
        if (!saved) log.warn(`ipc: sign-in details for ${outcome.record.name} could not be encrypted`);
      } else if (isEdit) {
        // Blank means "leave the password alone", not "clear it" - but the
        // username and the automatic sign-in are still the dialog's to change.
        credentials.update(outcome.record.id, { url: startUrl, username, autoSubmit: signIn.autoSubmit !== false });
      }

      const item = toListItem(outcome.record);
      installDialog.settle(token, item);

      if (!isEdit && opts.launchNow !== false) siteapp.launch(outcome.record.id);
      return item;
    } catch (err) {
      // Keep the dialog open so the user can fix the problem.
      return { error: err.message, details: err.details || [] };
    }
  });

  handle('install:cancel', (_event, token) => {
    installDialog.settle(token, null);
    return true;
  });

  handle('install:pick-icon', async (event) => {
    const { BrowserWindow } = require('electron');
    const parent = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
      title: 'Choose an icon',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'ico', 'bmp', 'webp'] }],
    });
    if (canceled || !filePaths.length) return null;

    const image = await icons.toNativeImage(filePaths[0]);
    if (!image) throw new Error('That file could not be read as an image.');
    return {
      path: filePaths[0],
      preview: image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL(),
    };
  });

  handle('install:preview-icon', async (_event, source) => {
    const image = await icons.toNativeImage(source);
    if (!image) return null;
    return image.resize({ width: 128, height: 128, quality: 'best' }).toDataURL();
  });

  handle('install:pick-folder', async (event) => {
    const { BrowserWindow } = require('electron');
    const parent = BrowserWindow.fromWebContents(event.sender);
    const { canceled, filePaths } = await dialog.showOpenDialog(parent, {
      title: 'Choose your project folder',
      properties: ['openDirectory'],
    });
    return canceled || !filePaths.length ? null : filePaths[0];
  });

  handle('install:permission-labels', () => manifestLib.PERMISSION_LABELS);

  // Windows shell settings. Deliberately explicit: these change the whole
  // machine, not one app, so nothing here runs unless the user asks for it.
  handle('shell:link-arrow', () => shellTweaks.get());
  handle('shell:set-link-arrow', (_event, hidden) => {
    const result = shellTweaks.set(Boolean(hidden));
    if (result.changed) shellTweaks.refreshIcons();
    return result;
  });
  handle('shell:restart-explorer', () => shellTweaks.restartExplorer());
}

module.exports = { register, toListItem, isTrusted };
