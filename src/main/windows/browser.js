'use strict';
/**
 * Browser mode (section 4.1): a normal tabbed browser, and the place where
 * "Install as App" starts.
 *
 * Layout: a BaseWindow whose chrome (tab strip + toolbar) is our own
 * WebContentsView, with one WebContentsView per tab stacked underneath. Tabs
 * are real separate web contents, so a hung page never freezes the chrome.
 */
const path = require('path');
const { pathToFileURL } = require('url');
const { BaseWindow, WebContentsView, Menu, session, shell, dialog, nativeImage, nativeTheme } = require('electron');
const browserState = require('./../core/browserstate');
const credentials = require('./../core/credentials');
const printing = require('./../core/printing');
const manifestLib = require('./../core/manifest');
const log = require('./../core/logger');

/** Browsing's own password store, kept apart from every installed app. */
const PASSWORD_STORE = 'browser';

const CHROME_HEIGHT = 78;
/** Height of the tab strip, which doubles as the title bar. */
const TABSTRIP_HEIGHT = 36;
// pathToFileURL rather than string concatenation: the install directory can
// contain spaces and non-ASCII characters, which must be percent-encoded.
const NEW_TAB_URL = pathToFileURL(
  path.join(__dirname, '..', '..', 'renderer', 'newtab', 'index.html'),
).href;

/** All open browser windows, so IPC can find the one that sent a command. */
const windows = new Set();
let nextTabId = 1;

class BrowserWindow {
  constructor(opts = {}) {
    this.tabs = [];
    this.activeTabId = null;
    this.private = Boolean(opts.private);

    this.window = new BaseWindow({
      width: 1280,
      height: 860,
      minWidth: 520,
      minHeight: 380,
      title: this.private ? 'SiteApp - Private' : 'SiteApp',
      backgroundColor: '#f5f6fa',
      icon: appIcon(),
      show: false,
      // Tabs live in the title bar, as in Chrome and Edge. The OS still draws
      // the minimise/maximise/close buttons, overlaid on our tab strip, so we
      // keep native snapping, resizing and Aero behaviours for free.
      titleBarStyle: 'hidden',
      titleBarOverlay: overlayStyle(),
    });

    // Keep the native buttons legible when the OS theme flips.
    this.onThemeChange = () => {
      if (this.window.isDestroyed()) return;
      try {
        this.window.setTitleBarOverlay(overlayStyle());
      } catch {
        /* not supported on this platform */
      }
    };
    nativeTheme.on('updated', this.onThemeChange);

    // Browser mode has its own profile, entirely separate from every site-app.
    this.session = this.private
      ? session.fromPartition(`siteapp-private-${Date.now()}`)
      : session.fromPartition('persist:siteapp-browser');

    this.chrome = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '..', '..', 'preload', 'chrome.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });
    this.window.contentView.addChildView(this.chrome);
    this.chrome.webContents.loadFile(
      path.join(__dirname, '..', '..', 'renderer', 'browser', 'index.html'),
    );

    this.chrome.webContents.once('did-finish-load', () => {
      this.newTab({ url: opts.url || NEW_TAB_URL, activate: true });
      this.pushState();
    });

    this.window.on('resize', () => this.layout());
    // See windows/siteapp.js: the content area can change without a resize.
    this.window.contentView.on('bounds-changed', () => this.layout());
    this.window.on('closed', () => {
      windows.delete(this);
      nativeTheme.off('updated', this.onThemeChange);
      browserState.save({ immediate: true });
    });
    this.window.show();
    windows.add(this);
    log.info(`browser: window opened${this.private ? ' (private)' : ''}`);
  }

  get activeTab() {
    return this.tabs.find((t) => t.id === this.activeTabId) || null;
  }

  layout() {
    const { width, height } = this.window.getContentBounds();
    this.chrome.setBounds({ x: 0, y: 0, width, height: CHROME_HEIGHT });
    const body = { x: 0, y: CHROME_HEIGHT, width, height: Math.max(0, height - CHROME_HEIGHT) };
    const active = this.activeTab;
    for (const tab of this.tabs) {
      // Only the visible tab gets real bounds; the rest are parked at zero size
      // so they keep their state without painting.
      tab.view.setBounds(tab.id === active?.id ? body : { x: 0, y: CHROME_HEIGHT, width: 0, height: 0 });
    }
  }

  newTab({ url = NEW_TAB_URL, activate = true } = {}) {
    const view = new WebContentsView({
      webPreferences: {
        session: this.session,
        preload: path.join(__dirname, '..', '..', 'preload', 'newtab.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        // Chromium's own PDF viewer, so a PDF opens in the tab with a preview
        // and a print button instead of landing in the downloads folder.
        plugins: true,
      },
    });

    const tab = { id: nextTabId++, view, title: 'New tab', url, favicon: null, loading: false };
    this.tabs.push(tab);
    this.window.contentView.addChildView(view);
    this.wireTab(tab);

    view.webContents.loadURL(url);
    if (activate) this.activateTab(tab.id);
    else this.layout();
    this.pushState();
    return tab;
  }

  /* ------------------------------------------------------------ passwords */

  /**
   * A login one of this window's tabs saw being typed.
   *
   * Browsing keeps its own store, [PASSWORD_STORE], separate from every
   * installed app - the same separation its cookies already have. The origin
   * is read from the tab, never from the message; see the same reasoning in
   * src/main/windows/siteapp.js.
   */
  offerToSavePassword(webContents, { username, password }) {
    if (this.private) return;
    if (typeof password !== 'string' || password === '') return;
    const url = webContents.getURL();
    const origin = credentials.originOf(url);
    if (!origin || credentials.isNever(PASSWORD_STORE, origin)) return;
    const existing = credentials.find(PASSWORD_STORE, origin);
    if (existing && existing.password === password && existing.username === (username || '')) return;
    if (this.askingToSave) return;
    this.askingToSave = true;

    dialog
      .showMessageBox(this.window, {
        type: 'question',
        buttons: ['Save', 'Not now', 'Never for this site'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        message: existing
          ? `Update the saved password${username ? ` for ${username}` : ''}?`
          : `Save this password${username ? ` for ${username}` : ''}?`,
        detail: `${origin}

It is encrypted by the operating system. Saved while browsing, not inside any installed app.`,
      })
      .then(({ response }) => {
        this.askingToSave = false;
        if (response === 2) credentials.never(PASSWORD_STORE, origin);
        else if (response === 0) credentials.save(PASSWORD_STORE, { url, username, password });
      })
      .catch((err) => {
        this.askingToSave = false;
        log.warn(`browser: could not ask about a password: ${err.message}`);
      });
  }

  fillSavedPassword(tab) {
    if (this.private) return;
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const found = credentials.find(PASSWORD_STORE, wc.getURL());
    if (found) wc.send('browser:credential-fill', found);
  }

  wireTab(tab) {
    const wc = tab.view.webContents;

    const sync = () => {
      tab.url = wc.getURL();
      tab.title = wc.getTitle() || 'Untitled';
      tab.loading = wc.isLoading();
      if (tab.id === this.activeTabId) {
        this.window.setTitle(`${tab.title} - SiteApp${this.private ? ' (Private)' : ''}`);
      }
      this.pushState();
    };

    // A saved login goes back into the form the moment the page exists.
    // Never in a private window: nothing typed there is meant to outlive it.
    wc.on('did-finish-load', () => this.fillSavedPassword(tab));
    wc.on('did-navigate-in-page', () => this.fillSavedPassword(tab));

    wc.on('did-start-loading', sync);
    wc.on('did-stop-loading', sync);
    wc.on('did-navigate', sync);
    wc.on('did-navigate-in-page', sync);
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      if (!this.private) browserState.recordVisit(wc.getURL(), title);
      sync();
    });
    wc.on('page-favicon-updated', (_e, favicons) => {
      tab.favicon = favicons && favicons.length ? favicons[0] : null;
      this.pushState();
    });
    wc.on('did-fail-load', (_e, code, description, failedUrl, isMainFrame) => {
      if (!isMainFrame || code === -3) return;
      this.showTabError(tab, failedUrl, description, code);
    });

    // With no application menu there is nothing to own the standard browser
    // accelerators, and the chrome's own keydown handler only sees keys while
    // the toolbar has focus. Catch them here so they work while the user is
    // typing in the page too.
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const mod = process.platform === 'darwin' ? input.meta : input.control;
      const key = (input.key || '').toLowerCase();
      let handled = true;

      if (mod && !input.shift && key === 't') this.newTab({});
      else if (mod && !input.shift && key === 'w') this.closeTab(this.activeTabId);
      else if (mod && !input.shift && key === 'n') open({});
      else if (mod && input.shift && key === 'n') open({ private: true });
      else if (mod && key === 'l') this.focusAddressBar();
      else if (mod && key === 'r') this.command('reload');
      else if (input.key === 'F5') this.command('reload');
      else if (input.key === 'F12') this.command('devtools');
      else if (mod && key === 'd') this.command('bookmark');
      else if (mod && key === 'p') this.command(input.shift ? 'print-pdf' : 'print');
      else if (mod && key === 'o') this.command('open-file');
      else if (input.alt && input.key === 'ArrowLeft') this.command('back');
      else if (input.alt && input.key === 'ArrowRight') this.command('forward');
      else if (mod && /^[1-9]$/.test(input.key)) {
        const index = Number(input.key) - 1;
        const target = index === 8 ? this.tabs[this.tabs.length - 1] : this.tabs[index];
        if (target) this.activateTab(target.id);
      } else handled = false;

      if (handled) event.preventDefault();
    });

    // Target=_blank and window.open become new tabs, as in any browser.
    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (disposition === 'save-to-disk') return { action: 'deny' };
      if (/^https?:/i.test(url)) {
        this.newTab({ url, activate: disposition !== 'background-tab' });
      } else if (/^mailto:|^tel:/i.test(url)) {
        shell.openExternal(url).catch(() => {});
      }
      return { action: 'deny' };
    });
  }

  showTabError(tab, url, description, code) {
    const html = `<!doctype html><meta charset="utf-8"><title>Cannot reach site</title>
<style>
 :root{color-scheme:light dark}
 body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
   font:15px/1.6 'Segoe UI',system-ui,sans-serif;background:#f5f6fa;color:#171a26}
 @media(prefers-color-scheme:dark){body{background:#12141c;color:#e9ebf4}}
 .card{max-width:30rem;padding:2rem;text-align:center}
 h1{font-size:1.3rem;margin:0 0 .5rem}
 p{opacity:.7;margin:.35rem 0}
 code{font-family:ui-monospace,Consolas,monospace;font-size:.85em;opacity:.55;word-break:break-all}
</style>
<div class="card"><h1>Cannot reach this site</h1>
<p>${escapeHtml(description)} (${code})</p><p><code>${escapeHtml(url)}</code></p></div>`;
    tab.view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }

  /** Move focus to the omnibox and select what is there (Ctrl+L). */
  focusAddressBar() {
    if (this.chrome.webContents.isDestroyed()) return;
    this.chrome.webContents.focus();
    this.chrome.webContents.send('browser:focus-address');
  }

  activateTab(id) {
    if (!this.tabs.some((t) => t.id === id)) return;
    this.activeTabId = id;
    this.layout();
    const tab = this.activeTab;
    if (tab) {
      tab.view.webContents.focus();
      this.window.setTitle(`${tab.title} - SiteApp${this.private ? ' (Private)' : ''}`);
    }
    this.pushState();
  }

  closeTab(id) {
    const index = this.tabs.findIndex((t) => t.id === id);
    if (index < 0) return;
    const [tab] = this.tabs.splice(index, 1);
    this.window.contentView.removeChildView(tab.view);
    tab.view.webContents.close();

    if (!this.tabs.length) {
      this.window.close();
      return;
    }
    if (this.activeTabId === id) {
      const next = this.tabs[Math.min(index, this.tabs.length - 1)];
      this.activateTab(next.id);
    } else {
      this.layout();
      this.pushState();
    }
  }

  /** Turn whatever the user typed into a URL, or a web search if it is not one. */
  static resolveInput(input) {
    const text = String(input || '').trim();
    if (!text) return null;
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|data|file):/i.test(text)) return text;
    // A hostname, a bare IP, or loopback - all get navigated to. Everything
    // else is a search. core/manifest.js owns both rules so the omnibox and the
    // installer never disagree about what an address is.
    if (manifestLib.looksLikeHost(text)) {
      return `${manifestLib.defaultScheme(text)}://${text}`;
    }
    return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
  }

  navigate(input) {
    const url = BrowserWindow.resolveInput(input);
    if (!url) return;
    const tab = this.activeTab || this.newTab({ activate: true });
    tab.view.webContents.loadURL(url);
  }

  /**
   * Open a document that is already on this machine - a PDF somebody emailed,
   * a report that was saved earlier. The PDF viewer renders it in the tab, with
   * the same print button as one served from a website.
   */
  async openLocalFile() {
    const { canceled, filePaths } = await dialog.showOpenDialog(this.window, {
      title: 'Open file',
      properties: ['openFile'],
      filters: [
        { name: 'Documents and pages', extensions: ['pdf', 'html', 'htm', 'txt', 'md', 'svg'] },
        { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif'] },
        { name: 'All files', extensions: ['*'] },
      ],
    });
    if (canceled || !filePaths.length) return;
    this.newTab({ url: pathToFileURL(filePaths[0]).toString(), activate: true });
  }

  /**
   * One toolbar button, two things people mean by "print": onto paper, or into
   * a file. A native menu rather than chrome of our own - it is two items, and
   * the OS already draws that better than we would.
   */
  showPrintMenu() {
    const tab = this.activeTab;
    if (!tab) return;
    Menu.buildFromTemplate([
      { label: 'Print…	Ctrl+P', click: () => this.command('print') },
      { label: 'Save as PDF…	Ctrl+Shift+P', click: () => this.command('print-pdf') },
    ]).popup({ window: this.window });
  }

  command(type, payload) {
    const tab = this.activeTab;
    const wc = tab ? tab.view.webContents : null;
    switch (type) {
      case 'navigate':
        this.navigate(payload);
        break;
      case 'back':
        if (wc && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        if (wc) wc.reload();
        break;
      case 'stop':
        if (wc) wc.stop();
        break;
      case 'home':
        this.navigate(NEW_TAB_URL);
        break;
      case 'new-tab':
        this.newTab({ url: payload || NEW_TAB_URL });
        break;
      case 'close-tab':
        this.closeTab(payload ?? this.activeTabId);
        break;
      case 'activate-tab':
        this.activateTab(payload);
        break;
      case 'devtools':
        if (wc) wc.toggleDevTools();
        break;
      case 'print':
        if (wc) printing.print(wc);
        break;
      case 'print-pdf':
        if (wc) {
          printing
            .saveAsPdf(wc, { parent: this.window, name: wc.getTitle() })
            .then((file) => printing.reveal(file));
        }
        break;
      case 'print-menu':
        this.showPrintMenu();
        break;
      case 'open-file':
        this.openLocalFile();
        break;
      case 'bookmark':
        if (wc) browserState.toggleBookmark(wc.getURL(), wc.getTitle());
        this.pushState();
        break;
      case 'new-window':
        open({ private: Boolean(payload && payload.private) });
        break;
      default:
        log.warn(`browser: unknown command "${type}"`);
    }
    this.pushState();
  }

  pushState() {
    if (this.chrome.webContents.isDestroyed()) return;
    const active = this.activeTab;
    const wc = active ? active.view.webContents : null;
    const url = wc ? wc.getURL() : '';
    this.chrome.webContents.send('browser:state', {
      tabs: this.tabs.map((t) => ({
        id: t.id,
        title: t.title,
        url: t.url,
        favicon: t.favicon,
        loading: t.loading,
        active: t.id === this.activeTabId,
      })),
      url: url.startsWith('file://') && url.includes('/newtab/') ? '' : url,
      canGoBack: wc ? wc.navigationHistory.canGoBack() : false,
      canGoForward: wc ? wc.navigationHistory.canGoForward() : false,
      loading: wc ? wc.isLoading() : false,
      bookmarked: wc ? browserState.isBookmarked(wc.getURL()) : false,
      private: this.private,
      platform: process.platform,
      canInstall: Boolean(wc && /^https?:/i.test(url)),
    });
  }
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * Colours for the native window-control buttons drawn over the tab strip.
 * These must track --bg-sunken / --text-muted in renderer/shared/theme.css,
 * or the buttons will sit on a mismatched patch of colour.
 */
function overlayStyle() {
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    color: dark ? '#0d0f16' : '#eceef5',
    symbolColor: dark ? '#9aa2b8' : '#5c6478',
    height: TABSTRIP_HEIGHT,
  };
}

function appIcon() {
  try {
    const file = path.join(__dirname, '..', '..', '..', 'assets', 'icon.png');
    const image = nativeImage.createFromPath(file);
    return image.isEmpty() ? undefined : image;
  } catch {
    return undefined;
  }
}

function open(opts = {}) {
  return new BrowserWindow(opts);
}

/** Find the browser window that owns a given chrome webContents. */
function fromWebContents(webContents) {
  for (const win of windows) {
    if (win.chrome.webContents.id === webContents.id) return win;
    if (win.tabs.some((t) => t.view.webContents.id === webContents.id)) return win;
  }
  return null;
}

const all = () => [...windows];

module.exports = { BrowserWindow, open, fromWebContents, all, CHROME_HEIGHT, NEW_TAB_URL };
