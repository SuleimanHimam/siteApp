'use strict';
/**
 * End-to-end suite, run inside Electron by test/run.js.
 *
 * It exercises the real product surfaces against a throwaway SITEAPP_HOME and
 * a local HTTP server, then writes screenshots to docs/screenshots/.
 * Nothing here touches the user's real SiteApp data.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { app, session, nativeImage } = require('electron');

const PROJECT = path.resolve(__dirname, '..');
const results = [];
let serverPort = 0;
let server = null;
let requestCount = 0;
let autoSubmits = 0;
/** A real PDF, produced by the suite itself, served back at /doc.pdf. */
let servedPdf = null;

/* ------------------------------------------------------------ assertions */

function check(name, condition, detail = '') {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${name}${detail && !condition ? ` -- ${detail}` : ''}`);
  return Boolean(condition);
}

function equal(name, actual, expected) {
  return check(name, Object.is(actual, expected), `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve once a webContents finishes a navigation (or time out). */
function onceLoaded(webContents, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('load timed out')), timeoutMs);
    webContents.once('did-finish-load', () => {
      clearTimeout(timer);
      // Give the renderer a frame to paint before anyone screenshots it.
      setTimeout(resolve, 220);
    });
  });
}

/* ---------------------------------------------------------- test server */

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>Test Site</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icon.png" sizes="192x192">
<style>
 body{margin:0;font:16px/1.6 'Segoe UI',system-ui,sans-serif;background:#0f1220;color:#e9ebf4;
   min-height:100vh;display:flex;align-items:center;justify-content:center}
 .box{text-align:center;padding:3rem}
 h1{margin:0 0 .5rem;font-size:2rem;background:linear-gradient(120deg,#818cf8,#c084fc);
   -webkit-background-clip:text;background-clip:text;color:transparent}
 p{opacity:.7;margin:.3rem 0}
 code{font-family:Consolas,monospace;background:#1e2233;padding:.15em .45em;border-radius:4px;font-size:.85em}
</style></head>
<body><div class="box">
  <h1>Test Site</h1>
  <p>Served by the SiteApp test harness.</p>
  <p id="detect">checking container…</p>
  <p><code id="cookie"></code></p>
</div>
<script>
  document.cookie = 'siteapp_test=1; path=/';
  document.getElementById('cookie').textContent = document.cookie || '(no cookie)';
  document.getElementById('detect').textContent =
    window.siteapp ? 'Running as site-app: ' + window.siteapp.name : 'Running in a plain browser tab';
</script></body></html>`;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      requestCount++;
      if (req.url === '/manifest.webmanifest') {
        res.writeHead(200, { 'content-type': 'application/manifest+json' });
        res.end(
          JSON.stringify({
            name: 'Test Site Web App',
            short_name: 'TestSite',
            start_url: '/',
            theme_color: '#6366f1',
            icons: [{ src: '/icon.png', sizes: '512x512', type: 'image/png' }],
          }),
        );
        return;
      }
      if (req.url.startsWith('/doc.pdf')) {
        // Serving a genuine PDF is the only way to tell whether the runtime
        // shows one or files it away in Downloads.
        if (!servedPdf) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': servedPdf.length });
        res.end(servedPdf);
        return;
      }
      if (req.url.startsWith('/signed-in')) {
        // Where the auto sign-in form posts to; counted, so the suite can see
        // that it was submitted exactly once.
        autoSubmits += 1;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>Signed in</title><p>ok');
        return;
      }
      if (req.url.startsWith('/login')) {
        // A login form to exercise saving and filling a password against.
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        res.end(`<!doctype html><meta charset="utf-8"><title>Sign in</title>
          <form id="f" action="/signed-in" method="get">
            <input id="u" type="text" name="user">
            <input id="p" type="password" name="pass">
            <button id="go" type="submit">Sign in</button>
          </form>`);
        return;
      }
      if (req.url === '/icon.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(fs.readFileSync(path.join(PROJECT, 'assets', 'icon.png')));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(PAGE);
    });
    server.listen(0, '127.0.0.1', () => {
      serverPort = server.address().port;
      resolve(serverPort);
    });
  });
}

function stopServer() {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.closeAllConnections?.();
    server.close(() => resolve());
    server = null;
  });
}

/* -------------------------------------------------------------- helpers */

async function screenshot(webContents, name) {
  try {
    const dir = path.join(PROJECT, 'docs', 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const image = await webContents.capturePage();
    if (image.isEmpty()) return null;
    const file = path.join(dir, `${name}.png`);
    fs.writeFileSync(file, image.toPNG());
    return file;
  } catch (err) {
    console.log(`   (screenshot ${name} failed: ${err.message})`);
    return null;
  }
}

/** Stack two captures into one image so a two-view window reads as one shot. */
async function screenshotStacked(topWc, bottomWc, name) {
  try {
    const [top, bottom] = await Promise.all([topWc.capturePage(), bottomWc.capturePage()]);
    if (top.isEmpty() || bottom.isEmpty()) return null;
    const ts = top.getSize();
    const bs = bottom.getSize();
    const width = Math.max(ts.width, bs.width);
    const height = ts.height + bs.height;
    const out = Buffer.alloc(width * height * 4);

    const blit = (image, size, offsetY) => {
      const src = image.toBitmap(); // BGRA, row-major
      for (let y = 0; y < size.height; y++) {
        const srcStart = y * size.width * 4;
        const dstStart = ((y + offsetY) * width) * 4;
        src.copy(out, dstStart, srcStart, srcStart + size.width * 4);
      }
    };
    blit(top, ts, 0);
    blit(bottom, bs, ts.height);

    const composed = nativeImage.createFromBitmap(out, { width, height });
    const dir = path.join(PROJECT, 'docs', 'screenshots');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}.png`);
    fs.writeFileSync(file, composed.toPNG());
    return file;
  } catch (err) {
    console.log(`   (stacked screenshot ${name} failed: ${err.message})`);
    return null;
  }
}

/* ----------------------------------------------------------------- suite */

async function run() {
  const manifestLib = require(path.join(PROJECT, 'src/main/core/manifest'));
  const registry = require(path.join(PROJECT, 'src/main/core/registry'));
  const installer = require(path.join(PROJECT, 'src/main/core/installer'));
  const profiles = require(path.join(PROJECT, 'src/main/core/profiles'));
  const siteappWin = require(path.join(PROJECT, 'src/main/windows/siteapp'));
  const launcherWin = require(path.join(PROJECT, 'src/main/windows/launcher'));
  const installDialog = require(path.join(PROJECT, 'src/main/windows/install-dialog'));
  const browserWin = require(path.join(PROJECT, 'src/main/windows/browser'));
  const { paths } = require(path.join(PROJECT, 'src/main/core/paths'));
  const stats = require(path.join(PROJECT, 'src/main/core/stats'));

  require(path.join(PROJECT, 'src/main/ipc')).register();

  await startServer();
  const base = `http://127.0.0.1:${serverPort}`;
  console.log(`\n--- test server on ${base} ---\n`);

  /* 1. Manifest validation ------------------------------------------- */
  console.log('# manifest');
  const docExample = manifestLib.validate({
    name: 'My Project Dashboard',
    short_name: 'Dashboard',
    start_url: 'https://myproject.example.com/',
    icon: './icon-512.png',
    window: { width: 1200, height: 800, resizable: true, chrome: 'none' },
    permissions: ['notifications', 'geolocation'],
    offline: 'cache-first',
    category: 'productivity',
    platforms: ['desktop', 'mobile'],
  });
  check('documented manifest example validates', docExample.ok, docExample.errors.join('; '));
  equal('  window.chrome preserved', docExample.value.window.chrome, 'none');
  equal('  offline preserved', docExample.value.offline, 'cache-first');
  check('  id is stable', manifestLib.validate(manifestLib.toPortable(docExample.value)).value.id === docExample.value.id);

  equal('chrome defaults to none - a desktop app, not a browser',
    manifestLib.validate({ start_url: 'https://x.co' }).value.window.chrome, 'none');

  // One function decides how each shell presents a window, so desktop and
  // mobile cannot drift apart.
  const deskPres = manifestLib.presentationFor({ window: { chrome: 'minimal' } }, 'desktop');
  check('desktop presentation keeps the OS frame',
    deskPres.frame === true && deskPres.fullscreen === false && deskPres.chrome === 'minimal',
    JSON.stringify(deskPres));
  const mobilePres = manifestLib.presentationFor({ window: { chrome: 'full', width: 400 } }, 'mobile');
  check('mobile presentation is frameless, fullscreen and barless',
    mobilePres.frame === false && mobilePres.fullscreen === true && mobilePres.chrome === 'none',
    JSON.stringify(mobilePres));

  const bad = manifestLib.validate({ name: 'x', start_url: 'ftp://a.b', permissions: ['lasers'] });
  check('bad manifest is rejected', !bad.ok && bad.errors.length >= 2, JSON.stringify(bad.errors));
  equal('localhost gets http, not https', manifestLib.validate({ start_url: 'localhost:3000' }).value.start_url, 'http://localhost:3000/');
  equal('bare host gets https', manifestLib.validate({ start_url: 'example.com' }).value.start_url, 'https://example.com/');

  // A numeric address never has a certificate, so assuming https there fails
  // with a TLS error the user reads as "this address is not supported".
  equal('a bare IP with a port gets http',
    manifestLib.validate({ start_url: '46.43.95.122:5080' }).value.start_url, 'http://46.43.95.122:5080/');
  equal('a bare IP gets http', manifestLib.validate({ start_url: '46.43.95.122' }).value.start_url, 'http://46.43.95.122/');
  equal('an IPv6 literal gets http', manifestLib.validate({ start_url: '[::1]:9000' }).value.start_url, 'http://[::1]:9000/');
  equal('an explicit scheme on an IP is left alone',
    manifestLib.validate({ start_url: 'https://46.43.95.122:5080' }).value.start_url, 'https://46.43.95.122:5080/');
  equal('a named host with a port still gets https',
    manifestLib.validate({ start_url: 'example.com:8443' }).value.start_url, 'https://example.com:8443/');
  // A typed deep link must survive install: the site's own web app manifest
  // may only override a bare origin.
  const discoveryLib = require(path.join(PROJECT, 'src/main/core/discovery'));
  check('a deep link is not treated as the site front door',
    !discoveryLib.isFrontDoor('http://46.43.95.122:8080/#/login') &&
    !discoveryLib.isFrontDoor('https://x.com/app') &&
    discoveryLib.isFrontDoor('https://x.com/') && discoveryLib.isFrontDoor('https://x.com'));
  equal('a fragment survives validation',
    manifestLib.validate({ start_url: '46.43.95.122:8080/#/login' }).value.start_url,
    'http://46.43.95.122:8080/#/login');

  check('bare addresses are hosts, prose is not',
    manifestLib.looksLikeHost('46.43.95.122:5080') && manifestLib.looksLikeHost('example.com') &&
    !manifestLib.looksLikeHost('how to cook rice') && !manifestLib.looksLikeHost('siteapp'));
  check('host patterns match subdomains', manifestLib.hostMatches('api.x.com', '*.x.com') && !manifestLib.hostMatches('evil.com', '*.x.com'));

  // Non-Latin names must not collapse to one shared identity: that would give
  // unrelated apps the same .desktop filename and the same taskbar group.
  const nonLatin = ['مجلس قروي عسلة', 'بلدية رام الله', '日本語アプリ', 'Работа'].map(
    (name) => manifestLib.validate({ name, start_url: `https://example.com/${encodeURIComponent(name)}` }).value,
  );
  check('non-Latin names keep a real slug', nonLatin.every((v) => v.slug && v.slug !== 'site-app'),
    JSON.stringify(nonLatin.map((v) => v.slug)));
  check('non-Latin slugs are distinct', new Set(nonLatin.map((v) => v.slug)).size === nonLatin.length);
  const asciiIds = nonLatin.map((v) => manifestLib.asciiId(v));
  check('non-Latin apps get distinct ASCII ids', new Set(asciiIds).size === asciiIds.length, JSON.stringify(asciiIds));
  check('ASCII ids are safe for AppUserModelID', asciiIds.every((s) => /^[a-z0-9-]+$/.test(s)), JSON.stringify(asciiIds));
  equal('Latin names still get a readable ascii id',
    manifestLib.asciiId(manifestLib.validate({ name: 'My Project Dashboard', start_url: 'https://x.co' }).value),
    'my-project');

  /* 2. Permission resolution ----------------------------------------- */
  console.log('\n# permissions');
  const permManifest = { permissions: ['camera', 'notifications'] };
  check('camera granted for video', profiles.resolvePermission(permManifest, 'media', { mediaTypes: ['video'] }));
  check('microphone denied (not requested)', !profiles.resolvePermission(permManifest, 'media', { mediaTypes: ['audio'] }));
  check('mixed a/v denied when only camera granted', !profiles.resolvePermission(permManifest, 'media', { mediaTypes: ['audio', 'video'] }));
  check('notifications granted', profiles.resolvePermission(permManifest, 'notifications'));
  check('geolocation denied', !profiles.resolvePermission(permManifest, 'geolocation'));
  check('fullscreen allowed without being listed', profiles.resolvePermission(permManifest, 'fullscreen'));
  check('idle-detection always denied', !profiles.resolvePermission({ permissions: ['idle-detection'] }, 'idle-detection'));

  /* 3. Install -------------------------------------------------------- */
  console.log('\n# install');
  const { record } = await installer.install({
    name: 'Test Site',
    start_url: base,
    category: 'development',
    permissions: ['notifications'],
    window: { width: 900, height: 640, chrome: 'minimal' },
  });
  check('registry has the app', Boolean(registry.get(record.id)));
  check('manifest written to disk', fs.existsSync(paths.appManifest(record.id)));
  check('icon png rendered', fs.existsSync(record.icons.png));
  // The server advertises a web app manifest pointing at /icon.png, so the
  // installer should have found real art rather than drawing a letter tile.
  check('icon was discovered from the site, not generated', record.icons.generated === false);
  check('icon ico rendered for Windows shortcuts', Boolean(record.icons.ico) && fs.existsSync(record.icons.ico));
  check('profile directory created', fs.existsSync(paths.appProfile(record.id)));
  if (process.platform === 'win32') {
    const lnk = (record.shortcuts || []).find((s) => s.kind === 'startMenu');
    check('Start Menu shortcut created', Boolean(lnk) && fs.existsSync(lnk.path), JSON.stringify(record.shortcuts));
  }
  // Installing should leave the icon where the user will look for it, without
  // a second trip through settings.
  if (process.platform === 'win32') {
    const desktopLink = (record.shortcuts || []).find((s) => s.kind === 'desktop');
    check('installing creates a desktop shortcut by default',
      Boolean(desktopLink) && fs.existsSync(desktopLink.path), JSON.stringify(record.shortcuts));
  }

  const onDisk = JSON.parse(fs.readFileSync(paths.appManifest(record.id), 'utf8'));
  check('written manifest is portable (no internal ids)', !('id' in onDisk) && !('slug' in onDisk));

  /* 4. Launch the runtime --------------------------------------------- */
  console.log('\n# site-app runtime');
  const win = siteappWin.launch(record.id);
  check('runtime window opened', Boolean(win));
  // A chromeless window has no bar to put a progress line in, so an app that
  // opens white and stays white is all the user gets. The splash covers that.
  check('a splash covers the window while the first page loads', Boolean(win.splash));
  await onceLoaded(win.content.webContents);
  await wait(700);
  check('  and it is taken away once the page has loaded', win.splash === null);
  equal('page loaded', win.content.webContents.getTitle(), 'Test Site');

  const detected = await win.content.webContents.executeJavaScript('document.getElementById("detect").textContent');
  check('page detects window.siteapp', detected.includes('Running as site-app: Test Site'), detected);

  const exposed = await win.content.webContents.executeJavaScript('JSON.stringify({p:window.siteapp.permissions,o:window.siteapp.offline})');
  check('window.siteapp reports its permissions', JSON.parse(exposed).p.includes('notifications'), exposed);

  // Sites ask matchMedia whether they are installed, and hide their splash
  // animation (and show an "install this app" banner) when the answer is
  // "browser". An installed app is standalone by every meaningful measure.
  const displayMode = JSON.parse(
    await win.content.webContents.executeJavaScript(`JSON.stringify({
      standalone: matchMedia('(display-mode: standalone)').matches,
      browser: matchMedia('(display-mode: browser)').matches,
      navigator: navigator.standalone === true,
      unrelated: typeof matchMedia('(prefers-color-scheme: dark)').matches === 'boolean',
      width: matchMedia('(min-width: 1px)').matches,
    })`),
  );
  check('an installed app reports itself as standalone, not a browser tab',
    displayMode.standalone === true && displayMode.browser === false && displayMode.navigator === true,
    JSON.stringify(displayMode));
  check('  and every other media query is left alone',
    displayMode.unrelated === true && displayMode.width === true, JSON.stringify(displayMode));

  check('launch was recorded in stats', stats.readStats(record.id).launches >= 1);
  await screenshotStacked(win.appbar.webContents, win.content.webContents, 'siteapp-window');

  /* 5. Profile isolation ---------------------------------------------- */
  console.log('\n# isolation');
  const second = await installer.install(
    { name: 'Second App', start_url: base, category: 'development' },
    { shortcuts: { desktop: false } },
  );
  const cookiesA = await profiles.forApp(registry.get(record.id)).cookies.get({ name: 'siteapp_test' });
  const cookiesB = await profiles.forApp(registry.get(second.record.id)).cookies.get({ name: 'siteapp_test' });
  check('app A stored its cookie', cookiesA.length === 1, JSON.stringify(cookiesA));
  check('app B cannot see app A cookie', cookiesB.length === 0, JSON.stringify(cookiesB));
  check('the two apps have different profile dirs', paths.appProfile(record.id) !== paths.appProfile(second.record.id));

  const browserCookies = await session.fromPartition('persist:siteapp-browser').cookies.get({ name: 'siteapp_test' });
  check('browser mode cannot see app A cookie', browserCookies.length === 0);

  /* 5b. Chromeless windows -------------------------------------------- */
  console.log('\n# desktop presentation');
  // "Second App" was installed without a window block, so it takes the default.
  // It is also flagged as drawing its own loading screen: two loading screens
  // one after the other is worse than one, so ours must stay away.
  registry.update(second.record.id, { hasOwnLoader: true });
  const plain = siteappWin.launch(second.record.id);
  check('an app with its own loading screen gets no splash from us', !plain.splash);
  registry.update(second.record.id, { hasOwnLoader: false });
  await onceLoaded(plain.content.webContents);
  check('a default app opens with no app bar', plain.showChrome === false && !plain.appbar);
  check('a default app keeps the OS frame', plain.presentation.frame === true, JSON.stringify(plain.presentation));
  const outer = plain.window.getContentBounds();
  const inner = plain.content.getBounds();
  check('the site fills the whole window', inner.y === 0 && inner.height === outer.height,
    JSON.stringify({ inner, outer }));

  // Removing the bar must not remove the ability to navigate.
  const MOD = process.platform === 'darwin' ? { meta: true } : { control: true };
  const press = (key, extra = {}) =>
    siteappWin.shortcutFor({ key, control: false, meta: false, alt: false, shift: false, ...extra });
  equal('Alt+Left goes back', press('ArrowLeft', { alt: true }), 'back');
  equal('Alt+Right goes forward', press('ArrowRight', { alt: true }), 'forward');
  equal('Alt+Home returns to start_url', press('Home', { alt: true }), 'home');
  equal('F5 reloads', press('F5'), 'reload');
  equal('Ctrl/Cmd+Shift+R reloads past the cache', press('r', { ...MOD, shift: true }), 'hard-reload');
  equal('F12 opens DevTools', press('F12'), 'devtools');
  check('ordinary typing is left to the page', press('a') === null && press('r') === null && press('Home') === null);
  plain.close();

  /* 6. Network restriction -------------------------------------------- */
  console.log('\n# network restriction');
  const restricted = { network: { restrict: true, allow: ['127.0.0.1'] } };
  check('allowed host passes', profiles.isNavigationAllowed(restricted, `${base}/page`));
  check('other host is blocked', !profiles.isNavigationAllowed(restricted, 'https://evil.example.com/'));
  check('non-network schemes pass through', profiles.isNavigationAllowed(restricted, 'data:text/html,hi'));

  /* 6b. Links that belong to another program ---------------------------- */
  console.log('\n# app links');
  const links = require('../src/main/core/external-links');
  // The bug this exists for: a WhatsApp button is a whatsapp: link, and
  // navigating to one shows an error card instead of opening WhatsApp.
  check('whatsapp: goes to the OS', links.isAppLink('whatsapp://send?phone=970000000'));
  check('mailto: goes to the OS', links.isAppLink('mailto:someone@example.com'));
  check('tel: goes to the OS', links.isAppLink('tel:+970000000'));
  check('msteams: goes to the OS', links.isAppLink('msteams://l/chat'));
  check('http stays in the app', !links.isAppLink('https://example.com/a'));
  check('data: stays in the renderer', !links.isAppLink('data:text/html,hi'));
  check('about:blank stays in the renderer', !links.isAppLink('about:blank'));
  // Handlers that take a command line, not an address. A page must never
  // reach one of these, whatever it links to.
  check('file: is refused', !links.isAppLink('file:///C:/Windows/System32/cmd.exe'));
  check('ms-msdt: is refused', !links.isAppLink('ms-msdt:/id PCWDiagnostic'));
  check('search-ms: is refused', !links.isAppLink('search-ms:query=x'));
  check('javascript: is refused', !links.isAppLink('javascript:alert(1)'));
  check('nonsense is not a link', !links.isAppLink('not a url'));

  /* 6c. Saved passwords -------------------------------------------------- */
  console.log('\n# saved passwords');
  const creds = require('../src/main/core/credentials');
  const site = 'https://intranet.example.com:8443';
  if (!creds.available()) {
    check('the OS key store is available', false, 'safeStorage says encryption is unavailable');
  } else {
    check('a password is saved', creds.save(record.id, { url: `${site}/login`, username: 'sam', password: 'hunter2' }));
    const found = creds.find(record.id, `${site}/dashboard`);
    // Filed by origin, so any page of the same site is offered the same login.
    check('it comes back for another page of the same site', found && found.password === 'hunter2');
    check('the username comes back with it', found && found.username === 'sam');
    check('another origin gets nothing', creds.find(record.id, 'https://evil.example.com/login') === null);
    check('a different port is a different origin',
      creds.find(record.id, 'https://intranet.example.com:9000/login') === null);
    // Nothing readable may sit on disk.
    const raw = fs.readFileSync(path.join(paths.appDir(record.id), 'credentials.json'), 'utf8');
    check('the password is not stored in the clear', !raw.includes('hunter2'));
    check('the origin is stored, so it can be listed and forgotten', raw.includes('intranet.example.com'));

    check('signing in as someone else adds an account', creds.save(record.id, {
      url: `${site}/login`, username: 'alex', password: 'correct-horse',
    }));
    check('both accounts are listed', creds.list(record.id).length === 2);
    check('the most recent account is the one offered',
      creds.find(record.id, `${site}/login`).username === 'alex');

    check('an empty password is refused', !creds.save(record.id, { url: site, username: 'x', password: '' }));
    check('a non-web origin is refused',
      !creds.save(record.id, { url: 'file:///c:/passwords.txt', username: 'x', password: 'y' }));

    creds.never(record.id, `${site}/login`);
    check('"never for this site" is remembered', creds.isNever(record.id, site));
    check('"never" also removes what was saved for it', creds.list(record.id).length === 0);

    creds.save(record.id, { url: 'https://other.example.com/', username: 'sam', password: 'hunter2' });
    creds.forget(record.id);
    check('forgetting clears every account', creds.list(record.id).length === 0);
  }

  /* 6d. Passwords, end to end -------------------------------------------- */
  console.log('\n# passwords, end to end');
  if (creds.available()) {
    const { dialog: electronDialog } = require('electron');
    const realShowMessageBox = electronDialog.showMessageBox;
    // The save prompt is a modal dialog; standing in for it is what lets the
    // path behind it - preload, IPC, origin check, store - be tested at all.
    electronDialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
    try {
      // Reuse the window section 4 opened - later sections still screenshot
      // it, so this borrows it and puts it back rather than opening its own.
      const loginWin = siteappWin.getOpen(record.id) || siteappWin.launch(record.id);
      const wc = loginWin.content.webContents;
      wc.loadURL(`${base}/login`);
      await onceLoaded(wc);

      // Type a password and submit it, the way a person would.
      await wc.executeJavaScript(`
        document.getElementById('u').value = 'sam';
        document.getElementById('p').value = 's3cret-pass';
        document.getElementById('f').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        true;
      `);
      await wait(600);
      const stored = creds.find(record.id, base);
      check('a submitted login is offered and saved', Boolean(stored) && stored.password === 's3cret-pass');
      check('the username is saved with it', Boolean(stored) && stored.username === 'sam');
      // The origin must come from the window, not from the page.
      check('it is filed under the page origin', creds.list(record.id).some((e) => e.origin === base));

      // And back again: a fresh load of the same form should be filled in.
      wc.loadURL(`${base}/login?again`);
      await onceLoaded(wc);
      await wait(900);
      const filled = await wc.executeJavaScript(`
        ({ user: document.getElementById('u').value, pass: document.getElementById('p').value })
      `);
      check('the saved password is filled in on the next visit', filled.pass === 's3cret-pass', JSON.stringify(filled));
      check('the username is filled in too', filled.user === 'sam', JSON.stringify(filled));

      // Sign-in details set up front - from the install dialog or the
      // launcher - mean "get me in", not just "fill the boxes".
      autoSubmits = 0;
      creds.save(record.id, {
        url: `${base}/login`,
        username: 'auto',
        password: 'auto-pass',
        autoSubmit: true,
      });
      check('a set-up login is marked to sign in by itself', creds.find(record.id, base).autoSubmit === true);
      wc.loadURL(`${base}/login?auto`);
      await onceLoaded(wc);
      await wait(1500);
      check('it signs in without being asked', autoSubmits === 1, `submits: ${autoSubmits}`);
      check('it lands on the page behind the login', wc.getURL().includes('/signed-in'));

      // A stale password must not be resubmitted on every redraw of the login
      // screen; that is how an account gets locked out.
      wc.loadURL(`${base}/login?again`);
      await onceLoaded(wc);
      await wait(1500);
      check('signing in happens once per page load, not in a loop', autoSubmits === 2, `submits: ${autoSubmits}`);

      // Changing the username should not mean typing the password again.
      creds.update(record.id, { url: base, username: 'renamed', autoSubmit: false });
      const changed = creds.find(record.id, base);
      check('the username can be changed on its own', changed.username === 'renamed');
      check('the password survives that change', changed.password === 'auto-pass');
      check('automatic sign-in can be turned off', changed.autoSubmit === false);
      creds.forget(record.id);
      creds.save(record.id, { url: `${base}/login`, username: 'sam', password: 's3cret-pass' });
      check('a password merely observed does not sign in by itself',
        creds.find(record.id, base).autoSubmit === false);

      // Browsing has its own store: a password typed in a tab must not turn
      // up inside an installed app for the same site, or the other way round.
      creds.save('browser', { url: `${base}/login`, username: 'browsing', password: 'tab-only' });
      const appSide = creds.find(record.id, `${base}/login`);
      check('a browsing password stays out of the app', appSide.username === 'sam');
      check('the app password stays out of browsing', creds.find('browser', `${base}/login`).username === 'browsing');
      creds.forget('browser');

      creds.forget(record.id);
      // Put the window back where the rest of the suite expects it.
      wc.loadURL(base);
      await onceLoaded(wc);
    } finally {
      electronDialog.showMessageBox = realShowMessageBox;
    }
  }

  /* 6e. Printing and file preview ---------------------------------------- */
  console.log('\n# printing');
  const printing = require('../src/main/core/printing');
  equal('a page title becomes a usable filename',
    printing.safeName('Invoice 2026/07 <draft>'), 'Invoice 2026 07 draft');
  equal('an empty title still names the file', printing.safeName('   '), 'Document');

  {
    const printWin = siteappWin.getOpen(record.id) || siteappWin.launch(record.id);
    const wc = printWin.content.webContents;
    // Chromium's PDF viewer is what turns "download the invoice" into
    // "read the invoice"; without plugins it is not compiled into the view.
    const pdf = await wc.printToPDF({ printBackground: true, pageSize: 'A4' });
    check('the page renders to a real PDF', Buffer.isBuffer(pdf) && pdf.length > 1000, `${pdf.length} bytes`);
    check('and it is a PDF, not an error page', pdf.subarray(0, 5).toString('latin1') === '%PDF-');

    const pdfFile = path.join(paths.appDir(record.id), 'printed.pdf');
    fs.writeFileSync(pdfFile, pdf);
    check('it can be written to disk and read back', fs.statSync(pdfFile).size === pdf.length);
    fs.rmSync(pdfFile, { force: true });

    // And the other direction: a PDF the site serves must be shown, not
    // dropped in Downloads for the user to go hunting for.
    servedPdf = pdf;
    wc.loadURL(`${base}/doc.pdf`);
    await onceLoaded(wc);
    await wait(500);
    const viewer = await wc.executeJavaScript(`
      ({ type: document.contentType, url: location.href,
         embedded: Boolean(document.querySelector('embed, object')) })
    `);
    check('a PDF opens in the app instead of downloading',
      viewer.type === 'application/pdf', JSON.stringify(viewer));
    check('and the address stays on the document', viewer.url.endsWith('/doc.pdf'), viewer.url);

    // A PDF already on the machine - emailed, downloaded, shared from a phone -
    // opens the same way, which is what Ctrl+O in browser mode does.
    const localPdf = path.join(paths.appDir(record.id), 'local.pdf');
    fs.writeFileSync(localPdf, pdf);
    const { pathToFileURL } = require('url');
    wc.loadURL(pathToFileURL(localPdf).toString());
    await onceLoaded(wc);
    await wait(400);
    const localType = await wc.executeJavaScript('document.contentType');
    check('a PDF from this machine opens too', localType === 'application/pdf', String(localType));
    fs.rmSync(localPdf, { force: true });

    wc.loadURL(base);
    await onceLoaded(wc);
  }

  /* 7. Offline cache --------------------------------------------------- */
  console.log('\n# offline cache-first');
  const offlineApp = await installer.install(
    {
      name: 'Offline App',
      start_url: base,
      offline: 'cache-first',
      category: 'development',
    },
    // No desktop icon: this suite runs against the real desktop folder, and
    // one transient test shortcut is enough to prove the default works.
    { shortcuts: { desktop: false } },
  );
  const offlineWin = siteappWin.launch(offlineApp.record.id);
  await onceLoaded(offlineWin.content.webContents);
  equal('offline app loaded from network first', offlineWin.content.webContents.getTitle(), 'Test Site');
  const cacheDir = paths.appCache(offlineApp.record.id);
  check('response was written to the offline cache', fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).length > 0,
    fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).join(',') : 'no cache dir');

  await stopServer();
  await wait(300);
  offlineWin.content.webContents.reload();
  await onceLoaded(offlineWin.content.webContents);
  equal('page still loads with the server down', offlineWin.content.webContents.getTitle(), 'Test Site');
  offlineWin.close();

  /* 8. UI screenshots -------------------------------------------------- */
  console.log('\n# interface');
  const launcher = launcherWin.open();
  await onceLoaded(launcher.webContents);
  await wait(600); // let the list finish its async load
  const shot = await screenshot(launcher.webContents, 'launcher');
  check('launcher rendered', Boolean(shot));
  const cards = await launcher.webContents.executeJavaScript('document.querySelectorAll(".card").length');
  check('launcher lists installed apps', cards >= 3, `found ${cards} cards`);

  const dialogPromise = installDialog.open(
    { name: 'Test Site', start_url: base, icons: [], category: 'development', permissions: ['notifications'] },
    { mode: 'install' },
  );
  await wait(1100);
  const dialogSession = installDialog.get(String(1)) || null;
  const dialogWindow = require('electron').BrowserWindow.getAllWindows().find((w) => w.getTitle() === 'Install as App');
  if (dialogWindow) {
    await screenshot(dialogWindow.webContents, 'install-dialog');
    const nameValue = await dialogWindow.webContents.executeJavaScript('document.getElementById("name").value');
    equal('install dialog prefilled the name', nameValue, 'Test Site');
    const permChecked = await dialogWindow.webContents.executeJavaScript(
      'document.querySelectorAll(".perm input:checked").length',
    );
    check('install dialog prefilled permissions', permChecked === 1, `checked=${permChecked}`);

    // The Shortcuts tab is where an app's desktop icon, Start Menu entry and
    // sign-in behaviour are set, so it has to actually render.
    const shortcutPanel = await dialogWindow.webContents.executeJavaScript(`
      (() => {
        document.querySelector('[data-panel="shortcuts"]').click();
        const panel = document.getElementById('panel-shortcuts');
        return JSON.stringify({
          active: panel.classList.contains('active'),
          boxes: panel.querySelectorAll('input[type=checkbox]').length,
          startMenu: document.getElementById('sc-start-menu').checked,
          desktop: document.getElementById('sc-desktop').checked,
        });
      })()
    `);
    const panelState = JSON.parse(shortcutPanel);
    check('shortcuts tab renders, with a desktop icon ticked for a new install',
      panelState.active && panelState.boxes >= 3 && panelState.startMenu === true && panelState.desktop === true,
      shortcutPanel);
    await wait(400); // let the tab switch paint before capturing it
    await screenshot(dialogWindow.webContents, 'install-shortcuts');

    dialogWindow.close();
  } else {
    check('install dialog opened', false, 'window not found');
  }
  await dialogPromise;

  const browser = browserWin.open();
  await wait(1400);
  // No screenshot here. Browser mode runs with a hidden title bar so its tabs
  // can sit in the caption area, and such a window exposes no capturable
  // surface to capturePage. docs/screenshots/browser.png is captured from the
  // real window instead - which is the better image anyway, since the window
  // buttons beside the tabs are painted by the OS, not by us.
  browser.window.focus();
  await wait(400);
  check('browser mode opened a tab', browser.tabs.length === 1);
  const newTabApps = await browser.activeTab.view.webContents.executeJavaScript(
    'document.querySelectorAll(".app").length',
  );
  check('new tab page lists installed apps', newTabApps >= 3, `found ${newTabApps}`);
  browser.window.close();
  launcher.close();

  /* 7b. Shortcuts ------------------------------------------------------- */
  console.log('\n# shortcuts');
  const shortcutsLib = require(path.join(PROJECT, 'src/main/core/shortcuts'));
  const scRecord = registry.get(record.id);

  // The omnibox and the installer must agree about what counts as an address.
  equal('the omnibox navigates to a bare IP rather than searching for it',
    browserWin.BrowserWindow.resolveInput('46.43.95.122:5080'), 'http://46.43.95.122:5080');
  check('the omnibox still searches for words',
    browserWin.BrowserWindow.resolveInput('how to cook rice').startsWith('https://duckduckgo.com/'));

  const withDesktop = shortcutsLib.sync(scRecord, { desktop: true });
  const desktopEntry = withDesktop.find((entry) => entry.kind === 'desktop');
  check('a desktop shortcut can be added after install',
    Boolean(desktopEntry) && fs.existsSync(desktopEntry.path), JSON.stringify(withDesktop));

  // A shortcut the record has forgotten - left by an older version, or made by
  // hand - must still be seen, or "remove the desktop icon" leaves it sitting
  // there.
  check('a shortcut missing from the record is still detected',
    shortcutsLib.state({ ...scRecord, shortcuts: [] }).desktop === true);

  scRecord.shortcuts = withDesktop;
  const renamed = shortcutsLib.sync(scRecord, { desktop: true, label: 'Renamed Shortcut' });
  const renamedEntry = renamed.find((entry) => entry.kind === 'desktop');
  check('renaming a shortcut moves the file rather than leaving two',
    Boolean(renamedEntry) && fs.existsSync(renamedEntry.path) && !fs.existsSync(desktopEntry.path),
    JSON.stringify(renamed));

  scRecord.shortcuts = renamed;
  const withoutDesktop = shortcutsLib.sync(scRecord, { desktop: false });
  check('a desktop shortcut can be taken away again',
    !withoutDesktop.some((entry) => entry.kind === 'desktop') && !fs.existsSync(renamedEntry.path));
  check('the Start Menu entry survives that', withoutDesktop.some((entry) => entry.kind === 'startMenu' || entry.kind === 'applications'));

  scRecord.shortcuts = withoutDesktop;
  const state = shortcutsLib.state(scRecord);
  check('reported state matches what is on disk', state.startMenu === true && state.desktop === false,
    JSON.stringify(state));
  registry.put(scRecord);

  /* 8b. Migration ------------------------------------------------------ */
  console.log('\n# migration');
  // Apps installed under the old default carry "minimal" written into their
  // manifest, so changing the default in code is not enough on its own.
  const migrate = require(path.join(PROJECT, 'src/main/core/migrate'));
  const stale = registry.get(second.record.id);
  stale.manifest.window.chrome = 'minimal';
  registry.put(stale);
  registry.setVersion(1);
  registry.invalidate();

  const migrated = migrate.run();
  equal('migration runs from the old schema version', migrated.from, 1);
  equal('  the stale app bar is removed', registry.get(second.record.id).manifest.window.chrome, 'none');
  equal('  the on-disk manifest is rewritten too',
    JSON.parse(fs.readFileSync(paths.appManifest(second.record.id), 'utf8')).window.chrome, 'none');
  equal('  and it does not run a second time', migrate.run().changed, 0);

  /* 8c. Seeded (single-site) build --------------------------------------- */
  console.log('\n# seeded build');
  const seed = require(path.join(PROJECT, 'src/main/core/seed'));
  const bundler = require(path.join(PROJECT, 'build/bundle'));

  const seedFixture = path.join(paths.root, 'seed-fixture');
  fs.mkdirSync(path.join(seedFixture, 'bundled'), { recursive: true });
  fs.writeFileSync(
    path.join(seedFixture, 'siteapp.config.json'),
    JSON.stringify({ name: 'Bundled System', start_url: base, category: 'bundled' }, null, 2),
  );
  fs.writeFileSync(path.join(seedFixture, 'bundled', 'agent-setup.exe'), 'not really an installer');
  process.env.SITEAPP_SEED_DIR = seedFixture;

  check('a build that ships a manifest knows it is one app', seed.isSeeded());
  const seeded = await seed.ensureInstalled();
  check('the seeded app installs itself on first run',
    Boolean(seeded) && Boolean(registry.get(seeded.id)), JSON.stringify(seeded));
  // The setup already made a shortcut; a second one would be a duplicate icon.
  check('  without creating shortcuts of its own', (seeded.shortcuts || []).length === 0,
    JSON.stringify(seeded.shortcuts));
  const seededAgain = await seed.ensureInstalled();
  check('  and it is not reinstalled on later runs',
    seededAgain.id === seeded.id && seededAgain.installedAt === seeded.installedAt);
  equal('bundled installers are found for the setup to run',
    seed.bundledInstallers().map((f) => path.basename(f)).join(','), 'agent-setup.exe');

  // The NSIS fragment is what actually makes it one setup rather than two.
  const nsh = bundler.writeNsisInclude(['agent-setup.exe']);
  const nshText = fs.readFileSync(nsh, 'utf8');
  check('the setup is told to run the bundled installer',
    nshText.includes('!macro customInstall') && nshText.includes('ExecWait') &&
    nshText.includes('agent-setup.exe'), nshText);
  check('no bundled installer means no fragment at all', bundler.writeNsisInclude([]) === null);
  equal('bundle names become safe file names', bundler.slugify('الديوان Archive System'), 'archive-system');

  await installer.uninstall(seeded.id);
  delete process.env.SITEAPP_SEED_DIR;

  /* 9. Uninstall ------------------------------------------------------- */
  console.log('\n# uninstall');
  win.close();
  await wait(400);
  const appDir = paths.appDir(record.id);
  const shortcutPaths = (registry.get(record.id).shortcuts || []).map((s) => s.path);
  const removal = await installer.uninstall(record.id);
  check('uninstall reported success', removal.removed);
  check('registry entry gone', !registry.get(record.id));
  check('shortcuts deleted', shortcutPaths.every((p) => !fs.existsSync(p)), shortcutPaths.join(', '));

  // Chromium holds parts of a profile open until the process exits, so the
  // guarantee is: gone now, or recorded so the next start finishes the job.
  const pending = require(path.join(PROJECT, 'src/main/core/pending'));
  if (!fs.existsSync(appDir)) {
    check('app directory deleted', true);
  } else {
    check('locked app directory was scheduled for sweep', pending.list().includes(appDir),
      `pending=${JSON.stringify(pending.list())}`);
  }

  // The sweep itself must work once nothing holds the files open.
  const sweepProbe = path.join(paths.root, 'sweep-probe');
  fs.mkdirSync(path.join(sweepProbe, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(sweepProbe, 'nested', 'file.txt'), 'x');
  pending.schedule(sweepProbe, 'test');
  const swept = pending.sweep();
  check('sweep deletes scheduled directories', !fs.existsSync(sweepProbe) && swept.removed.includes(sweepProbe),
    JSON.stringify(swept));

  await installer.uninstall(second.record.id);
  await installer.uninstall(offlineApp.record.id);
  check('registry is empty again', registry.list().length === 0, JSON.stringify(registry.list().map((a) => a.name)));
}

/* ------------------------------------------------------------------ boot */

// The suite opens and closes windows constantly; it must not inherit the
// product's quit-on-last-window policy.
app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  let fatal = null;
  try {
    await run();
  } catch (err) {
    fatal = err;
    console.error('\nFATAL:', err && err.stack ? err.stack : err);
  }
  await stopServer();

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${'='.repeat(56)}`);
  console.log(`${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('\nFailures:');
    for (const f of failed) console.log(`  - ${f.name}${f.detail ? ` (${f.detail})` : ''}`);
  }
  if (fatal) console.log(`\nSuite aborted: ${fatal.message}`);
  console.log('='.repeat(56));

  app.exit(failed.length || fatal ? 1 : 0);
});
