'use strict';
/**
 * The Site-App Runtime: one window per installed app, running on that app's
 * isolated session.
 *
 * Layout is a BaseWindow holding up to two WebContentsViews:
 *
 *   window.chrome = "none"     [ site content                    ]   <- default
 *   window.chrome = "minimal"  [ slim app bar (back/fwd/reload)  ]
 *                              [ site content                    ]
 *   window.chrome = "full"     same as minimal plus a URL readout
 *
 * The default is "none": a desktop app is the OS frame with the site filling
 * everything under it, and nothing that looks like a browser. The bar modes
 * are opt-in for sites that need visible navigation. Whichever mode is in use,
 * the keyboard shortcuts below always work, so removing the bar never removes
 * the ability to go back or reload.
 *
 * The app bar is our own renderer page, never the site's, so a page cannot
 * draw fake browser UI over it.
 */
const path = require('path');
const { BaseWindow, WebContentsView, Menu, Tray, shell, dialog, nativeImage, nativeTheme, app } = require('electron');
const manifestLib = require('./../core/manifest');
const profiles = require('./../core/profiles');
const registry = require('./../core/registry');
const stats = require('./../core/stats');
const icons = require('./../core/icons');
const shortcutsLib = require('./../core/shortcuts');
const { isNavigationAllowed } = require('./../core/profiles');
const externalLinks = require('./../core/external-links');
const credentials = require('./../core/credentials');
const printing = require('./../core/printing');
const log = require('./../core/logger');

const APPBAR_HEIGHT = 38;
/** id -> SiteAppWindow, so relaunching a single-instance app just focuses it. */
const open = new Map();

class SiteAppWindow {
  constructor(record, opts = {}) {
    this.record = record;
    this.id = record.id;
    this.manifest = record.manifest;
    this.startedAt = Date.now();
    this.tray = null;
    this.quitting = false;

    const win = this.manifest.window || {};
    this.presentation = manifestLib.presentationFor(this.manifest, runtimePlatform());
    this.showChrome = this.presentation.chrome !== 'none';

    const iconPath = icons.iconFor(this.id, { format: process.platform === 'win32' ? 'ico' : 'png' });

    this.window = new BaseWindow({
      width: win.width || 1200,
      height: win.height || 800,
      minWidth: win.minWidth || 320,
      minHeight: win.minHeight || 240,
      resizable: win.resizable !== false,
      // Desktop keeps the OS frame - that frame is what makes it read as a
      // desktop application rather than a web page. A phone has no frame to
      // keep, so a mobile app is frameless and owns the whole screen.
      frame: this.presentation.frame,
      fullscreen: this.presentation.fullscreen,
      alwaysOnTop: Boolean(win.alwaysOnTop),
      title: this.manifest.name,
      icon: iconPath ? nativeImage.createFromPath(iconPath) : undefined,
      backgroundColor: '#ffffff',
      show: false,
      // When we draw an app bar, that bar *is* the title bar - otherwise the
      // window carries two stacked bars both showing the app's name. The OS
      // still paints the window buttons over it, so snapping and resizing
      // remain native. A "chrome: none" app has no bar of ours to drag, so it
      // keeps the real title bar.
      ...(this.showChrome ? { titleBarStyle: 'hidden', titleBarOverlay: overlayStyle() } : {}),
    });

    if (this.showChrome) {
      this.onThemeChange = () => {
        if (this.window.isDestroyed()) return;
        try {
          this.window.setTitleBarOverlay(overlayStyle());
        } catch {
          /* not supported on this platform */
        }
      };
      nativeTheme.on('updated', this.onThemeChange);
    }

    const session = profiles.forApp(record);

    this.content = new WebContentsView({
      webPreferences: {
        session,
        // The site is untrusted content: no node, no remote module, strict isolation.
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        // Chromium's own PDF viewer. Without this a link to an invoice
        // downloads the file and leaves the user to find it; with it, the PDF
        // opens in the app with a preview, page controls and a print button.
        plugins: true,
        preload: path.join(__dirname, '..', '..', 'preload', 'siteapp.js'),
        // Read-only facts the page may use to detect it is running installed.
        additionalArguments: [
          `--siteapp-info=${encodeURIComponent(
            JSON.stringify({
              id: this.id,
              name: this.manifest.name,
              short_name: this.manifest.short_name,
              category: this.manifest.category,
              permissions: this.manifest.permissions,
              offline: this.manifest.offline,
              dev: Boolean(this.manifest.dev),
              version: app.getVersion(),
            }),
          )}`,
        ],
      },
    });
    this.window.contentView.addChildView(this.content);

    if (this.showChrome) {
      this.appbar = new WebContentsView({
        webPreferences: {
          preload: path.join(__dirname, '..', '..', 'preload', 'appbar.js'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });
      this.window.contentView.addChildView(this.appbar);
      this.appbar.webContents.loadFile(
        path.join(__dirname, '..', '..', 'renderer', 'appbar', 'index.html'),
      );
      this.appbar.webContents.once('did-finish-load', () => this.pushState());
    }

    // A window that opens white and stays white while a site boots looks
    // broken, and a chromeless app has no bar to put a progress line in - so
    // the app's own icon stands in until the page paints.
    //
    // Unless the site draws a loading screen of its own. Two loading screens
    // one after the other is worse than one, and the site's is the one its
    // author designed, so once we have seen it ours stays out of the way.
    if (!record.hasOwnLoader) this.createSplash();

    this.wireContent();
    this.wireWindow();

    this.layout();
    this.window.show();
    this.content.webContents.loadURL(opts.url || this.manifest.start_url);

    if (this.manifest.dev && this.manifest.dev.openDevTools) {
      this.content.webContents.openDevTools({ mode: 'detach' });
    }
    if (this.manifest.tray) this.createTray();

    stats.recordLaunch(this.id);
    open.set(this.id, this);
    log.info(`runtime: opened ${this.manifest.name} (${this.id})`);
  }

  layout() {
    const { width, height } = this.window.getContentBounds();
    if (this.splash) this.splash.setBounds({ x: 0, y: 0, width, height });
    if (this.showChrome) {
      this.appbar.setBounds({ x: 0, y: 0, width, height: APPBAR_HEIGHT });
      this.content.setBounds({ x: 0, y: APPBAR_HEIGHT, width, height: Math.max(0, height - APPBAR_HEIGHT) });
    } else {
      this.content.setBounds({ x: 0, y: 0, width, height });
    }
  }

  wireWindow() {
    this.window.on('resize', () => this.layout());
    // Windows only accounts for the caption once the window is realised, so a
    // framed window's content area shrinks shortly after show() - silently,
    // with no resize event. Without this the bottom of the page is clipped.
    this.window.contentView.on('bounds-changed', () => this.layout());
    this.window.on('close', (event) => {
      // A tray app hides instead of quitting, like a real desktop program.
      if (this.manifest.tray && !this.quitting) {
        event.preventDefault();
        this.window.hide();
        return;
      }
      stats.recordSession(this.id, this.startedAt);
    });
    this.window.on('closed', () => {
      clearTimeout(this.splashTimer);
      this.splash = null;
      open.delete(this.id);
      if (this.onThemeChange) nativeTheme.off('updated', this.onThemeChange);
      if (this.tray) {
        this.tray.destroy();
        this.tray = null;
      }
      log.info(`runtime: closed ${this.manifest.name} (${this.id})`);
    });
  }

  wireContent() {
    const wc = this.content.webContents;

    // A window with no bar of its own still has to behave like an app backed by
    // a browser engine. These are the keys people reach for when there is
    // nothing on screen to click.
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const action = shortcutFor(input);
      if (!action) return;
      event.preventDefault();
      this.handleNav(action);
    });

    // Step aside the moment the site paints something of its own. A site with
    // its own loading screen has drawn it by then, and that is what should be
    // on screen - not ours sitting on top of it.
    wc.once('dom-ready', () => {
      this.dismissSplashOnFirstPaint();
      this.detectOwnLoader();
    });
    // A page that draws nothing at all still stops loading eventually.
    wc.once('did-stop-loading', () => setTimeout(() => this.dismissSplash(), 1200));

    // The page's own print button needs nothing from us: Electron maps
    // window.print() onto webContents.print(), so a site's "Print invoice"
    // link already opens the system dialog. Ctrl+P below is for the pages
    // that never thought to offer one.

    // Offer a saved login as soon as the page exists, and again for a
    // single-page app that swaps in its login screen without navigating.
    wc.on('did-finish-load', () => this.fillSavedPassword());
    wc.on('did-navigate-in-page', () => this.fillSavedPassword());

    const push = () => this.pushState();
    wc.on('did-navigate', push);
    wc.on('did-navigate-in-page', push);
    wc.on('did-start-loading', push);
    wc.on('did-stop-loading', push);
    wc.on('page-title-updated', (_event, title) => {
      // Keep the OS window title tied to the app, not to whatever the page
      // says. Sites that title every page after themselves would otherwise
      // produce "Name - Name" in the taskbar.
      const name = this.manifest.name;
      const clean = (title || '').trim();
      const same = clean.toLowerCase() === name.toLowerCase();
      this.window.setTitle(clean && !same ? `${clean} - ${name}` : name);
      push();
    });

    wc.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return; // -3 is a user-cancelled load
      log.warn(`runtime: ${this.id} failed to load ${url}: ${description} (${code})`);
      this.dismissSplash();
      this.showError(url, description, code);
    });

    // Navigation guard: keep restricted apps inside their allow-list, and hand
    // links that belong to another program - whatsapp:, mailto:, tel: - to the
    // OS. Navigating to one of those would just fail: the renderer has no idea
    // what to do with it, and the user sees an error card where they expected
    // WhatsApp.
    wc.on('will-navigate', (event, url) => {
      if (externalLinks.isAppLink(url)) {
        event.preventDefault();
        this.openExternally(url);
        return;
      }
      if (isNavigationAllowed(this.manifest, url)) return;
      event.preventDefault();
      log.info(`runtime: ${this.id} blocked navigation to ${url}`);
      this.openExternally(url);
    });

    // window.open: same-app URLs get a real second window (section 6,
    // "multi-window"); anything else goes to the user's real browser.
    wc.setWindowOpenHandler(({ url, disposition }) => {
      if (disposition === 'save-to-disk') return { action: 'deny' };
      // A "share on WhatsApp" button is usually window.open, not a link.
      if (externalLinks.isAppLink(url)) {
        this.openExternally(url);
        return { action: 'deny' };
      }
      if (isNavigationAllowed(this.manifest, url)) {
        // Reuse this app's session and chrome for the child window.
        new SiteAppWindow(this.record, { url });
        return { action: 'deny' };
      }
      this.openExternally(url);
      return { action: 'deny' };
    });
  }

  /** Show the app's icon while the first page loads. */
  createSplash() {
    const art = icons.dataUrl(this.id, 256) || icons.dataUrl(this.id, 128);
    this.splash = new WebContentsView({
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    this.window.contentView.addChildView(this.splash);
    const html = splashHtml(this.manifest.name, art);
    this.splash.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    // Never leave it up forever: a site that never finishes loading should show
    // its own half-drawn self, not our icon.
    this.splashTimer = setTimeout(() => this.dismissSplash(), 20000);
  }

  /**
   * Uncover the page as soon as the site has drawn something of its own.
   *
   * Most sites worth installing are single-page apps: their HTML is an empty
   * shell and their loading screen is drawn by JavaScript a moment later. Wait
   * for that, and the user sees the site's own loading animation. Uncover any
   * earlier and they get a blank white page instead.
   *
   * Paint timing is no use here - Chromium reports no first-contentful-paint
   * at all when the window is not visibly painting, which is exactly the case
   * for a window that is still behind our splash.
   */
  dismissSplashOnFirstPaint() {
    // Runs even with no splash to dismiss: this is also how we notice that a
    // site has started (or stopped) drawing a loading screen of its own.
    const wc = this.content.webContents;
    if (wc.isDestroyed()) return;
    wc
      .executeJavaScript(
        `new Promise((resolve) => {
           let settled = false;
           let timer;
           let observer;
           const drawn = () => {
             const body = document.body;
             if (!body) return false;
             if ((body.innerText || '').trim().length > 0) return true;
             return Boolean(body.querySelector('img, svg, canvas, video'));
           };
           const finish = () => {
             if (settled) return;
             settled = true;
             try { if (observer) observer.disconnect(); } catch (err) { /* gone */ }
             clearTimeout(timer);
             resolve(true);
           };
           const check = () => { if (drawn()) finish(); };
           try {
             observer = new MutationObserver(check);
             observer.observe(document.documentElement, {
               childList: true, subtree: true, characterData: true,
             });
           } catch (err) { /* no observer: the timeout still applies */ }
           timer = setTimeout(finish, 6000);
           check();
         })`,
      )
      .then(() => this.dismissSplash())
      .catch(() => this.dismissSplash());
  }

  /**
   * Watch for the site drawing a loading screen of its own.
   *
   * From out here that looks like one thing: an opaque, fixed-position element
   * covering the viewport, put there before the content arrives. Sampled over
   * several seconds rather than checked once, because a loading screen that
   * lasts two seconds is easy to miss with a single glance.
   */
  detectOwnLoader() {
    const wc = this.content.webContents;
    if (wc.isDestroyed()) return;
    wc
      .executeJavaScript(
        `new Promise((resolve) => {
           const covering = () => {
             try {
               for (const node of document.body.querySelectorAll('*')) {
                 const style = getComputedStyle(node);
                 if (style.position !== 'fixed' || style.display === 'none') continue;
                 if (style.visibility === 'hidden') continue;
                 if (parseFloat(style.opacity || '1') < 0.5) continue;
                 const box = node.getBoundingClientRect();
                 if (box.width >= innerWidth * 0.85 && box.height >= innerHeight * 0.85) return true;
               }
             } catch (err) { /* nothing readable yet */ }
             return false;
           };
           let elapsed = 0;
           const tick = () => {
             if (covering()) return resolve(true);
             elapsed += 200;
             if (elapsed >= 6000) return resolve(false);
             setTimeout(tick, 200);
           };
           tick();
         })`,
      )
      .then((ownLoader) => this.rememberOwnLoader(Boolean(ownLoader)))
      .catch(() => {});
  }

  /**
   * Record whether this site draws its own loading screen, so the next launch
   * can leave it to do so. Kept on the registry record rather than the
   * manifest: it is something observed about the site, not something its
   * author declared.
   */
  rememberOwnLoader(ownLoader) {
    if (Boolean(this.record.hasOwnLoader) === ownLoader) return;
    this.record.hasOwnLoader = ownLoader;
    registry.update(this.id, { hasOwnLoader: ownLoader });
    log.info(`runtime: ${this.manifest.name} ${ownLoader ? 'draws' : 'does not draw'} its own loading screen`);
  }

  /** Take the splash away and give the page the keyboard. */
  dismissSplash() {
    if (!this.splash) return;
    clearTimeout(this.splashTimer);
    const view = this.splash;
    this.splash = null;
    try {
      this.window.contentView.removeChildView(view);
      view.webContents.close();
    } catch (err) {
      log.warn(`runtime: could not remove the splash: ${err.message}`);
    }
    if (!this.content.webContents.isDestroyed()) this.content.webContents.focus();
  }

  /**
   * Hand a URL to whatever program owns it - the browser for a web address,
   * WhatsApp for `whatsapp:`, the mail client for `mailto:`.
   *
   * Web links are gated on the `open-external` permission, as they always
   * were. A link to another program is not: it cannot be displayed anywhere,
   * so refusing it silently means a button that does nothing at all, and most
   * apps were installed long before anyone thought about the permission. It is
   * asked about instead, once, the way a browser asks.
   */
  openExternally(url) {
    const permitted = (this.manifest.permissions || []).includes('open-external');
    // Anything that is neither a web address nor another program's link has no
    // business reaching the shell; see src/main/core/external-links.js.
    const appLink = externalLinks.isAppLink(url);
    if (!/^https?:/i.test(url) && !appLink) {
      log.info(`runtime: ${this.id} refused to hand ${url} to the shell`);
      return false;
    }
    if (!permitted && !appLink) {
      log.info(`runtime: ${this.id} wanted to open ${url} externally but lacks "open-external"`);
      return false;
    }
    if (permitted) {
      shell.openExternal(url).catch((err) => log.warn(`runtime: openExternal failed: ${err.message}`));
      return true;
    }
    this.confirmExternal(url);
    return true;
  }

  /* ------------------------------------------------------------ passwords */

  /**
   * A login the preload saw being typed.
   *
   * The payload is untrusted - it came through a page - so only the two
   * strings are taken from it. The origin comes from the window's own URL,
   * never from the message, or a page could offer to "save" a password
   * against somebody else's site.
   */
  offerToSavePassword({ username, password }) {
    if (typeof password !== 'string' || password === '') return;
    if (this.record.savePasswords === false) return;
    const url = this.content.webContents.getURL();
    const origin = credentials.originOf(url);
    if (!origin) return;
    if (credentials.isNever(this.id, origin)) return;

    const existing = credentials.find(this.id, origin);
    if (existing && existing.password === password && existing.username === (username || '')) return;
    if (this.askingToSave) return;
    this.askingToSave = true;

    const name = username ? ` for ${username}` : '';
    dialog
      .showMessageBox(this.window, {
        type: 'question',
        buttons: ['Save', 'Not now', 'Never for this site'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        message: existing ? `Update the saved password${name}?` : `Save this password${name}?`,
        detail: `${origin}\n\nIt is encrypted by the operating system and kept inside ${this.manifest.name}'s own folder.`,
      })
      .then(({ response }) => {
        this.askingToSave = false;
        if (response === 2) {
          credentials.never(this.id, origin);
          return;
        }
        if (response !== 0) return;
        if (!credentials.save(this.id, { url, username, password })) {
          dialog.showMessageBox(this.window, {
            type: 'warning',
            message: 'This password could not be saved.',
            detail: 'The operating system would not encrypt it, and storing it unprotected is not something this app will do.',
          });
        }
      })
      .catch((err) => {
        this.askingToSave = false;
        log.warn(`runtime: could not ask about a password: ${err.message}`);
      });
  }

  /** Hand a saved login to the page, if this origin has one. */
  fillSavedPassword() {
    if (this.record.savePasswords === false) return;
    const wc = this.content.webContents;
    if (wc.isDestroyed()) return;
    const found = credentials.find(this.id, wc.getURL());
    if (!found) return;
    wc.send('siteapp:credential-fill', found);
  }

  /**
   * "Open this in WhatsApp?" - the prompt a browser shows before handing a
   * link to another program, with the option never to be asked again, which
   * is what the `open-external` permission means.
   */
  confirmExternal(url) {
    const program = (externalLinks.protocolOf(url) || '').replace(':', '');
    dialog
      .showMessageBox(this.window, {
        type: 'question',
        buttons: ['Open', 'Cancel'],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
        message: `Open this link in ${program}?`,
        detail: url,
        checkboxLabel: `Always let ${this.manifest.name} open links in other programs`,
      })
      .then(({ response, checkboxChecked }) => {
        if (response !== 0) return;
        if (checkboxChecked) this.grantExternal();
        shell.openExternal(url).catch((err) => log.warn(`runtime: openExternal failed: ${err.message}`));
      })
      .catch((err) => log.warn(`runtime: could not ask about ${url}: ${err.message}`));
  }

  /** Remember the answer, so the question is asked once and not every time. */
  grantExternal() {
    const permissions = [...(this.manifest.permissions || [])];
    if (permissions.includes('open-external')) return;
    permissions.push('open-external');
    this.manifest.permissions = permissions;
    this.record.manifest = { ...this.record.manifest, permissions };
    registry.update(this.id, { manifest: this.record.manifest });
    log.info(`runtime: ${this.manifest.name} may now open links in other programs`);
  }

  showError(url, description, code) {
    const html = `<!doctype html><meta charset="utf-8"><title>${escapeHtml(this.manifest.name)}</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font:15px/1.6 'Segoe UI',system-ui,-apple-system,sans-serif;background:#f6f7fb;color:#1f2330}
  @media (prefers-color-scheme:dark){body{background:#14161d;color:#e8eaf2}}
  .card{max-width:32rem;padding:2.5rem;text-align:center}
  h1{font-size:1.35rem;margin:0 0 .5rem;font-weight:600}
  p{margin:.4rem 0;opacity:.75}
  code{font-family:ui-monospace,Consolas,monospace;font-size:.85em;opacity:.6;word-break:break-all}
  button{margin-top:1.5rem;padding:.6rem 1.4rem;font:inherit;font-weight:500;border:0;border-radius:8px;
    background:#6366f1;color:#fff;cursor:pointer}
  button:hover{background:#4f46e5}
</style>
<div class="card">
  <h1>${escapeHtml(this.manifest.name)} could not load</h1>
  <p>${escapeHtml(description)}</p>
  <p><code>${escapeHtml(url)}</code></p>
  <button onclick="location.replace(${JSON.stringify(url)})">Try again</button>
</div>`;
    this.content.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  }

  /** Send the current navigation state to the app bar. */
  pushState() {
    if (!this.showChrome || !this.appbar || this.appbar.webContents.isDestroyed()) return;
    const wc = this.content.webContents;
    this.appbar.webContents.send('appbar:state', {
      name: this.manifest.name,
      url: wc.getURL(),
      title: wc.getTitle(),
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      loading: wc.isLoading(),
      chrome: this.manifest.window.chrome,
      platform: process.platform,
      dev: Boolean(this.manifest.dev),
      canOpenExternal: (this.manifest.permissions || []).includes('open-external'),
    });
  }

  handleNav(action) {
    const wc = this.content.webContents;
    switch (action) {
      case 'back':
        if (wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
        break;
      case 'forward':
        if (wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
        break;
      case 'reload':
        wc.reload();
        break;
      case 'hard-reload':
        wc.reloadIgnoringCache();
        break;
      case 'stop':
        wc.stop();
        break;
      case 'home':
        wc.loadURL(this.manifest.start_url);
        break;
      case 'open-external':
        this.openExternally(wc.getURL());
        break;
      case 'devtools':
        wc.toggleDevTools();
        break;
      case 'print':
        printing.print(wc);
        break;
      case 'print-pdf':
        printing
          .saveAsPdf(wc, { parent: this.window, name: wc.getTitle() || this.manifest.name })
          .then((file) => printing.reveal(file));
        break;
      default:
        log.warn(`runtime: unknown nav action "${action}"`);
    }
    this.pushState();
  }

  createTray() {
    const iconPath = icons.iconFor(this.id, { format: process.platform === 'win32' ? 'ico' : 'png' });
    if (!iconPath) return;
    try {
      const image = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
      this.tray = new Tray(image);
      this.tray.setToolTip(this.manifest.name);
      this.tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: `Open ${this.manifest.name}`, click: () => this.focus() },
          { label: 'Reload', click: () => this.content.webContents.reload() },
          { type: 'separator' },
          {
            label: 'Quit',
            click: () => {
              this.quitting = true;
              this.window.close();
            },
          },
        ]),
      );
      this.tray.on('click', () => this.focus());
    } catch (err) {
      log.warn(`runtime: tray unavailable for ${this.id}: ${err.message}`);
    }
  }

  focus() {
    if (this.window.isDestroyed()) return;
    if (!this.window.isVisible()) this.window.show();
    if (this.window.isMinimized()) this.window.restore();
    this.window.focus();
  }

  /** Reload the page - used by Project Mode live reload. */
  reload() {
    if (!this.content.webContents.isDestroyed()) this.content.webContents.reloadIgnoringCache();
  }

  close() {
    this.quitting = true;
    if (!this.window.isDestroyed()) this.window.close();
  }
}

/**
 * The platform this runtime is presenting for. Electron only ever runs on a
 * desktop, but the mobile presentation can be previewed - and tested - here.
 */
function runtimePlatform() {
  return process.env.SITEAPP_PLATFORM === 'mobile' ? 'mobile' : 'desktop';
}

/**
 * Map a key press to a navigation action, or null to leave the key to the page.
 * Only combinations a browser would claim anyway are taken, so nothing a site
 * legitimately listens for is swallowed.
 */
function shortcutFor(input) {
  const mod = process.platform === 'darwin' ? input.meta : input.control;
  const key = String(input.key || '').toLowerCase();

  if (key === 'f5') return input.shift ? 'hard-reload' : 'reload';
  if (key === 'f12') return 'devtools';

  if (input.alt && !mod) {
    if (key === 'arrowleft') return 'back';
    if (key === 'arrowright') return 'forward';
    if (key === 'home') return 'home';
  }

  if (!mod) return null;
  // Ctrl+P prints, Ctrl+Shift+P writes a PDF - the two things an app full of
  // invoices is asked to do, neither of which it has a menu bar to offer.
  if (key === 'p') return input.shift ? 'print-pdf' : 'print';
  if (key === 'r') return input.shift ? 'hard-reload' : 'reload';
  if (key === '[') return 'back';
  if (key === ']') return 'forward';
  if (key === 'i' && input.shift) return 'devtools';
  return null;
}

/**
 * The splash: the app's icon, its name, and a quiet spinner. Deliberately plain
 * - it is on screen for under a second on a healthy site, and it must not look
 * like a web page.
 */
function splashHtml(name, art) {
  const dark = nativeTheme.shouldUseDarkColors;
  const bg = dark ? '#14161d' : '#f6f7fb';
  const fg = dark ? '#e8eaf2' : '#1f2330';
  const ring = dark ? 'rgba(232,234,242,0.18)' : 'rgba(31,35,48,0.14)';
  const accent = '#6366f1';
  const icon = art
    ? `<img src="${art}" alt="" width="96" height="96">`
    : `<div class="tile">${escapeHtml((name || '?').trim().charAt(0).toUpperCase())}</div>`;
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(name)}</title>
<style>
  html,body{height:100%;margin:0}
  body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:18px;
    background:${bg};color:${fg};font:14px/1.5 'Segoe UI',system-ui,-apple-system,sans-serif;
    -webkit-user-select:none;user-select:none}
  img,.tile{border-radius:20px;display:block}
  .tile{width:96px;height:96px;display:grid;place-items:center;font-size:44px;font-weight:600;
    background:${accent};color:#fff}
  .name{font-weight:600;font-size:15px;opacity:.9;max-width:80vw;overflow:hidden;
    text-overflow:ellipsis;white-space:nowrap}
  .spin{width:22px;height:22px;border-radius:50%;border:2px solid ${ring};
    border-top-color:${accent};animation:spin .8s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
  @media (prefers-reduced-motion:reduce){.spin{animation-duration:2.4s}}
</style>
${icon}
<div class="name">${escapeHtml(name)}</div>
<div class="spin"></div>`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

/**
 * Colours for the native window buttons painted over the app bar. These track
 * --bg-raised / --text-muted in renderer/shared/theme.css, which is what the
 * app bar itself is painted with.
 */
function overlayStyle() {
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    color: dark ? '#1b1e28' : '#ffffff',
    symbolColor: dark ? '#9aa2b8' : '#5c6478',
    height: APPBAR_HEIGHT,
  };
}

/**
 * Launch an installed app by id. Honours manifest.singleInstance by focusing
 * an already-open window instead of opening a second one.
 */
function launch(id, opts = {}) {
  const record = registry.get(id);
  if (!record) {
    log.error(`runtime: no installed app with id ${id}`);
    return null;
  }
  const existing = open.get(id);
  if (existing && record.manifest.singleInstance !== false && !existing.window.isDestroyed()) {
    existing.focus();
    if (opts.url) existing.content.webContents.loadURL(opts.url);
    return existing;
  }
  return new SiteAppWindow(record, opts);
}

/** Windows shows notifications and taskbar identity per AppUserModelID. */
function adoptIdentity(record) {
  if (process.platform !== 'win32') return;
  try {
    app.setAppUserModelId(shortcutsLib.appUserModelId(record));
  } catch (err) {
    log.warn(`runtime: could not set AppUserModelID: ${err.message}`);
  }
}

const getOpen = (id) => open.get(id) || null;
const listOpen = () => [...open.keys()];

/** The site-app whose content sent this message, if it was one of ours. */
function fromWebContents(webContents) {
  for (const win of open.values()) {
    if (win.content && win.content.webContents === webContents) return win;
  }
  return null;
}

module.exports = {
  SiteAppWindow,
  launch,
  getOpen,
  listOpen,
  fromWebContents,
  adoptIdentity,
  shortcutFor,
  runtimePlatform,
  APPBAR_HEIGHT,
};
