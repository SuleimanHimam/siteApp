# SiteApp

**A browser that turns any website into an installable program** — its own icon,
its own window, its own Start Menu entry, its own isolated storage, and no
browser chrome.

This implements the *SiteApp Browser* specification; § references throughout
this README and in code comments point at that document's sections. It covers
the desktop product end to end: browser mode, "Install as App", the Program
Launcher, per-app sandboxing, offline strategies, Project Mode and a CLI.
See [Scope](#what-is-and-is-not-built) for what is deliberately not here.

```
Website / local project  ──▶  manifest + icons + isolated profile  ──▶  installed program
```

---

## Screenshots

| Browser mode | Program Launcher |
|---|---|
| ![Browser mode](docs/screenshots/browser.png) | ![Program Launcher](docs/screenshots/launcher.png) |

| Install as App | An installed site-app, `chrome: "minimal"` |
|---|---|
| ![Install dialog](docs/screenshots/install-dialog.png) | ![Site-app window](docs/screenshots/siteapp-window.png) |

*The launcher, install dialog and site-app shots are captured automatically by
the test suite. The browser shot is a real window capture, because the window
controls beside the tabs are drawn by the OS and never appear in a `capturePage`.*

---

## Quick start

```sh
npm install
npm start            # browser mode
npm run launcher     # the Program Launcher
npm test             # 103-check end-to-end suite
```

Requires Node 18+. The only dependencies are Electron and electron-builder,
both dev-only — the app itself ships no runtime dependencies.

### Install your first app

1. `npm start`
2. Browse to a site you use often.
3. Click **Install as App**.
4. Adjust the name, icon, window and permissions, then **Install**.

It appears in your Start Menu and in the Program Launcher, and opens in its own
window with its own cookie jar.

Or skip the UI entirely:

```sh
node cli/siteapp.js install https://mail.example.com
node cli/siteapp.js launch mail-example-com
```

---

## The three ways it runs

One executable, three modes — this is what makes an installed site-app feel
like a real program rather than a bookmark.

| Command | Mode |
|---|---|
| `siteapp` | **Browser mode** — tabs, address bar, history, bookmarks |
| `siteapp --launcher` | **Program Launcher** — the dashboard of installed apps |
| `siteapp --siteapp=<id>` | **Site-App Runtime** — one installed app's window |

Every shortcut created at install time uses the third form. On Windows each app
also gets its own AppUserModelID, so it groups separately on the taskbar and
its notifications are attributed to it rather than to the browser.

---

## What it does

### Browser mode
Tabs sit in the title bar the way Chrome and Edge do: no menu bar, no separate
caption strip, and the OS still draws the minimise/maximise/close buttons over
the right-hand end of the strip, so snapping and resizing stay native. Tabs are
real separate web contents, so a hung page never freezes the UI. Plus an omnibox
with history and bookmark suggestions, private windows, and a new-tab page that
doubles as a quick launcher for your installed apps.

### Installed apps
An installed site-app opens as a desktop application, not a browser. By default
(`chrome: "none"`) there is no app bar at all: the OS frame at the top, the site
filling everything under it, and nothing on screen that says "web page". The
native frame is what moves, snaps, resizes and closes the window.

Navigation does not disappear with the bar - `Alt` `←`/`→`, `F5`, `Ctrl` `R`,
`Alt` `Home` and `F12` work in every mode. Sites that need visible controls can
still ask for `chrome: "minimal"` or `"full"`; that bar then *is* the title bar,
one row holding back/forward/reload, the app's name and the OS window buttons,
rather than a second strip stacked under a native caption. Change it any time
from **Edit** in the launcher.

On a phone there is no frame to keep, so a mobile site-app is frameless and
fullscreen - the site owns the whole screen. Both shells read one function,
`presentationFor()` in `src/main/core/manifest.js`, so the desktop and mobile
presentations cannot drift apart; the mobile shell itself is not built (see
[Scope](#what-is-and-is-not-built)). To preview the phone presentation on a
desktop, launch with `SITEAPP_PLATFORM=mobile`.

Apps installed before 0.3.0 were given a `minimal` bar by the old default; they
are migrated to `none` once, on first launch (`src/main/core/migrate.js`).

### Install as App
Reads the site's own Web App Manifest, then its `<link>` icons, then
`/favicon.ico`, to prefill the name, icon and theme. Five tabs cover the window
(size, minimum size, chrome level — none by default — fullscreen, always on top,
one-window-only, tray), shortcuts, permissions, offline behaviour and category.
The result is a real OS shortcut plus an entry in the launcher.

Addresses are completed the way you would expect: `example.com` becomes https,
while `localhost:3000` and `46.43.95.122:5080` become http, because a numeric
address never has a certificate. Write the scheme yourself to override it.

### One setup per site
`npm run bundle` turns a website into a Windows program in its own right — its
own name, icon, entry in Add/Remove Programs and desktop shortcut. Nothing on
screen says SiteApp; there is no launcher and no "add a URL" step, because the
site is baked in.

```sh
npm run bundle -- --url http://10.0.0.5:8080/#/login   --name "الديوان الإلكتروني"   --with "C:\Downloads\scan-agent.exe"   --version 1.0.0
```

`--with` bundles another installer inside the same setup and runs it during the
install, so a system that needs both a web front end and a local agent ships as
**one file**. Repeat it for more. The site is installed on first run by
[`src/main/core/seed.js`](src/main/core/seed.js), which also stops that build
creating a second shortcut — the setup already made one.

### One loading screen, not two
An app opens on its own icon, name and a spinner while the site is on its way,
and hands over the moment the site paints something of its own.

Sites that draw their **own** loading screen get it to themselves. The runtime
notices one — an opaque fixed element covering the viewport, sampled over the
first few seconds — records it on the app, and skips its own splash from then
on. Two loading screens in a row is worse than one, and the site's is the one
its author designed. If the site later stops drawing one, the flag clears
itself and the splash comes back.

### Sites can tell they are installed
`matchMedia('(display-mode: standalone)')` reports **true** inside a site-app,
and `(display-mode: browser)` reports false. Chromium only says "standalone"
for windows its own PWA machinery opened, so without this a site treats an
installed app as a browser tab: it skips the splash animation it wrote for
installed users, and shows an "install this app" banner *inside* the installed
app. Only display-mode is answered this way; every other media query goes
straight to the real implementation. Both runtimes do it —
[`src/preload/siteapp.js`](src/preload/siteapp.js) and `claimStandalone()` on
Android.

### Shortcuts
An app's shortcuts are settings, not one-time choices — **Edit** in the launcher
reconciles them whenever you save:

- a **Start Menu entry** (Applications on macOS, `.desktop` on Linux),
- a **desktop shortcut**, created by default on install, addable and removable
  at any time afterwards,
- **Open when I sign in**, which puts it in the Startup folder (`~/.config/autostart` on Linux),
- a **shortcut name** separate from the app's own name.

Renaming moves the file rather than leaving a second one behind.

On Windows there is also **Hide the arrow on shortcut icons**, which makes an
installed app look like a program instead of a link. Windows has no
per-shortcut setting for this, so it is machine-wide, needs administrator
rights, and takes effect when Explorer next starts — all three stated in the
dialog. Unticking it restores exactly what was there before, which is recorded
before anything is written.

### Program Launcher
Search, category filters, per-app disk usage broken down by profile/cache/icons,
launch counts and last-opened times, a live dot on running apps, and per-app
actions: launch, settings, re-sync icon, clear offline cache, export manifest,
show files, uninstall.

### Isolated profiles
Every app gets its own Chromium session rooted at `apps/<id>/profile`. Cookies,
localStorage, IndexedDB and cache are physically separate from every other app
and from browser mode. The test suite proves it: a cookie set by one app is
invisible to another app on the same origin, and to browser mode.

### Per-app permissions
Permissions come from the manifest, not from prompts. Unlisted permissions are
denied without ever asking the site. Camera and microphone are distinguished
properly, so an app granted `camera` still cannot open your microphone.

### Printing and file preview
An installed app is where the invoices and reports live, so printing is not a
browser nicety — it is the page's whole purpose. **Ctrl+P** opens the system
print dialog with its preview, page range and printer picker; **Ctrl+Shift+P**
writes an A4 PDF straight to a file and shows it in Explorer. A site's own
`window.print()` button already worked and still does. Browser mode has the
same two on a toolbar button.

**Ctrl+O** opens a PDF that is already on the machine — one that was emailed,
downloaded, or shared over from a phone — in a browser tab, with the same print
button as one served from a website.

PDFs are **shown, not downloaded**. Chromium's own PDF viewer is enabled in
both the runtime and browser tabs, so a link to an invoice opens in the app —
preview, page controls, print — instead of landing in Downloads for someone to
go hunting for.

### Saved passwords
An installed app has no browser around it, so there is no browser password
manager to fall back on — signing in every single time is the whole complaint.
The runtime watches login forms itself: submit one and it offers to remember
the password, and the next visit to that origin fills it back in.

You can also set it up front rather than waiting to be asked. The install
dialog has **Username**, **Password** and *Sign in automatically when the app
opens*, so a shortcut you hand to somebody signs itself in the first time they
launch it. **Edit** on an installed app shows the same fields — the username
comes back, the password field stays empty and says *Saved — leave blank to
keep it*, so changing a username never means retyping a password.

Automatic sign-in fills the form and clicks the site's own submit button, once
per page load and never more. A saved password that has gone stale would
otherwise be resubmitted every time the login screen reappeared, which is how
an account gets locked out.

The password is encrypted with the OS key store through Electron's
`safeStorage` — DPAPI on Windows, Keychain on macOS — and kept inside the app's
own folder, so uninstalling takes it with it. If the OS will not encrypt,
saving is **refused** rather than downgraded; a plaintext password file is worse
than no feature.

Two rules hold throughout. The page never asks: capture and fill run in the
preload's isolated world, and there is no channel a site can call to be filled
or to read what is stored. And nothing crosses an origin: an entry is keyed by
`scheme://host:port` and only ever offered back to that exact origin — the
origin taken from the window's own URL, never from the message. Browsing mode
has its own store, separate from every installed app, and private windows save
nothing. The launcher's app panel shows how many are saved and forgets them.

### Links to other programs
A page can link to another program on the machine — `whatsapp:`, `mailto:`,
`tel:`, `msteams:`. None of those can be displayed in a window, so navigating to
one shows an error card where the user expected WhatsApp. They are handed to the
OS instead, from one rule in `src/main/core/external-links.js`, with a deny-list
for the Windows handlers that take a command line rather than an address
(`file:`, `ms-msdt:`, `search-ms:`, `ms-officecmd:`).

Web links out of the app still need the `open-external` permission. A link to
another program does not: it cannot be shown anywhere, so refusing it silently
is a dead button. The app asks instead — Open, or Cancel, with *always let this
app open links in other programs* writing the permission back to its record.
Android does the same thing, in `ExternalLinks.kt`.

### Offline
`cache-first` and `stale-while-revalidate` are implemented as a real response
cache inside the app's own directory, installed as an http/https handler on that
app's session. The suite verifies a `cache-first` app still loads with the
server stopped.

### Project Mode
Point an app at `localhost:3000`, commit a `siteapp.config.json` to your repo,
and every teammate gets the identical packaged app with
`siteapp install ./siteapp.config.json`. Live reload watches the folders you
list and reloads the window when they change.

---

## CLI

```
siteapp install <manifest|url>   Install from a siteapp.config.json or a URL
    --desktop                    also create a desktop shortcut
    --name <name>                override the name (URL form)
siteapp init [dir]               Scaffold a siteapp.config.json
siteapp validate <manifest>      Check a manifest and print what it resolves to
siteapp list [--json]            List installed apps
siteapp launch <id|slug>         Launch an installed app
siteapp uninstall <id|slug> --yes  Remove an app, its data and its shortcuts
siteapp open [url]               Browser mode
siteapp launcher                 Program Launcher
siteapp where                    Print data locations and disk usage
```

`install` and `uninstall` run headless and return to your prompt. Commands that
only read JSON (`list`, `validate`, `init`, `where`) never start Electron at all.

Run it as `node cli/siteapp.js <command>`, or `npm link` once to get a global
`siteapp` on your PATH.

---

## Manifest

Full reference: **[docs/manifest.md](docs/manifest.md)**.
Working example: **[siteapp.config.example.json](siteapp.config.example.json)**.

```json
{
  "name": "My Project Dashboard",
  "short_name": "Dashboard",
  "start_url": "http://localhost:3000",
  "icon": "./assets/icon-512.png",
  "window": { "width": 1200, "height": 800, "chrome": "none" },
  "permissions": ["notifications", "clipboard"],
  "offline": "stale-while-revalidate",
  "category": "development",
  "network": { "restrict": true, "allow": ["localhost", "api.example.com"] }
}
```

An app's id is derived from `start_url` + `name`, so reinstalling the same
manifest updates the app and keeps its logins rather than creating a duplicate.

---

## Architecture

```
src/main/                  main process
  main.js                  entry, argument routing, single-instance lock
  ipc.js                   every renderer-facing channel, sender-verified
  core/
    manifest.js            schema, validation, normalisation   (Electron-free)
    registry.js            installed-app store, atomic writes  (Electron-free)
    paths.js               platform data locations             (Electron-free)
    installer.js           install / update / uninstall
    profiles.js            per-app session, permissions, network limits, CSP
    offline.js             cache-first & stale-while-revalidate
    icons.js               fetch, SVG rasterise, lettermark, PNG + .ico
    discovery.js           read a site's manifest/icons/metadata
    shortcuts.js           .lnk / .desktop / .app
    devbridge.js           Project Mode file watching
    pending.js             deferred deletion of locked profile data
    stats.js, png.js, browserstate.js, keepalive.js, logger.js
  windows/
    browser.js             tabbed browser window
    siteapp.js             the site-app runtime window
    launcher.js            the dashboard
    install-dialog.js      the install / settings modal
src/preload/               one narrow bridge per surface
src/renderer/              vanilla HTML/CSS/JS, no build step
cli/siteapp.js             the command line
test/                      end-to-end suite
```

The `core/` modules that matter most — manifest, registry, paths — carry no
Electron import, which is why the CLI can validate and list without booting a
browser, and why they are directly unit-testable.

### Why Electron, not Tauri

The documentation recommends Tauri and names Electron as the fallback where
Chromium-specific features are needed. This build uses Electron for two reasons:

1. **The features the spec asks for are Chromium-level.** Per-app session
   isolation (`session.fromPath`), a per-session permission gate, protocol
   interception for the offline strategies, and offscreen rendering for icon
   generation are all things the shared-engine design in §3 depends on.
2. **Tauri needs a Rust toolchain** (and MSVC build tools on Windows) that is a
   multi-gigabyte prerequisite; Electron builds here with `npm install` alone.

The cost is honest and measured: a packaged build is ~325 MB unpacked, because
Electron bundles Chromium, against the few megabytes §3.1 cites for Tauri. The
trade is recorded here rather than buried — §3.1's size argument for Tauri is real, and
a future port would keep `core/` almost unchanged, since the parts that define
the product are deliberately engine-agnostic.

---

## Security model

- **Site content is untrusted.** Every page runs with `contextIsolation`,
  `sandbox`, and no Node integration. Sites get a frozen, read-only
  `window.siteapp` object and nothing else.
- **Preloads are per-surface and narrow.** Each exposes a fixed verb list, never
  raw `ipcRenderer`. The browser-tab preload exposes its privileged API *only*
  when the document is our own bundled new-tab page.
- **IPC verifies senders.** Privileged channels reject any message that did not
  come from a bundled renderer file, independently of the preload check.
- **Permissions are manifest-driven**, per app, deny-by-default.
- **Uninstall is complete.** Shortcuts, profile, cache, icons and manifest are
  all removed. Where Windows holds a profile file open until the process exits,
  the path is recorded and swept on next start rather than silently abandoned.

---

## Tests

```sh
npm test
```

Boots the real app against a throwaway `SITEAPP_HOME` and a local server, then
runs 153 checks over manifest validation, permission resolution, install, the
runtime window and its presentation, profile isolation, network restriction,
links that belong to another program, saved passwords (including a real
login form submitted in a real window, filled back in, and signed into by
itself exactly once), printing and PDF preview (a real PDF, rendered by the
suite and served back to the runtime), the offline cache, the UI surfaces,
shortcut reconciliation, data migration, and uninstall. It also writes the screenshots above.

```
103/103 checks passed
```

The suite has caught real bugs during development — an offscreen icon-render
window quitting the app mid-install, a `[hidden]` attribute losing to author CSS
so the launcher drawer never hid, low-risk permissions being denied because an
explicit map shadowed the allowlist, and framed windows clipping the bottom of
every page because Windows shrinks the content area after `show()` without
firing a resize event.

---

## What is and is not built

| Spec area | Status |
|---|---|
| §4.1 Browser mode | Built — tabs, omnibox, history, bookmarks, private windows |
| §4.2 Install as App | Built — discovery, full config dialog, OS shortcuts |
| §4.3 Program Launcher | Built — search, filters, stats, all per-app actions |
| §4.4 Project Mode | Built — localhost, committed manifest, live reload |
| §4.5 Isolated profiles & permissions | Built — verified by tests |
| §4.6 Cross-device sync | **Not built** — needs an account system and a server |
| §4.7 Notifications | Built — native, per-app identity on Windows |
| §4.8 Auto-update | **Not built** — app content updates live; shell updater absent |
| §5 Manifest | Built — plus `network`, `csp`, `tray`, `dev` extensions |
| §6 Desktop details | Built — install locations, shortcuts, chrome modes, tray |
| §7 Mobile | **Built for Android** — APK, unrun; iOS not built |
| §8 Security & privacy | Built — sandboxing, per-app permissions, CSP, full uninstall |

**Mobile (§7, Phase 2) is built for Android**, as a native Kotlin shell rather
than the Capacitor wrapper the spec suggests — Capacitor bundles one web app,
where a site-app runtime has to host many, each isolated from the others. See
[mobile/README.md](mobile/README.md).

```sh
npm run apk          # dist/SiteApp-<version>-release.apk
npm run apk:serve    # serve it to a phone over the LAN, with a QR code
```

On the phone it is also a browser: an address bar that takes an address or a
search, and one button that turns the page you are looking at into an app. It
registers for `VIEW` on http and https, so it can be the phone's default
browser. There are no tabs, on purpose — the sites you keep going back to are
meant to end up on the home screen instead.

It installs a site by URL or from the page you are on, stores its icon, pins it
to the home screen, and runs it frameless and fullscreen in its own OS process — which is what makes each
app's cookies and storage genuinely separate. The manifest is the same document
as on the desktop: `SiteManifestTest` asserts the Kotlin id derivation produces
byte-identical ids to `src/main/core/manifest.js`, so the two cannot drift.

**It has not been run on a device.** Virtualisation is disabled in this
machine's firmware, so no emulator can start here and no phone is attached. It
compiles, is signed, declares the right entry point and processes, and its
shared logic passes 14 unit tests — but the UI has not been seen running. The
limits, including a fixed ceiling of eight installed apps, are listed in
[mobile/README.md](mobile/README.md).

**iOS is not built.** It needs Xcode and a Mac.

**Sync (§4.6)** is likewise absent: it requires a backend service and an account
model that no local build can stand in for. `siteapp export-manifest` and
`siteapp install ./siteapp.config.json` cover the team-sharing case in the
meantime, which is what §5 describes.

### Other known limitations

- On Windows, a site-app's notification identity is taken from the app the
  process was *launched* for. Launching an app from an already-running browser
  window shares the browser's identity, because AppUserModelID is process-wide.
- macOS `.app` bundles are created without an `.icns`, so they fall back to the
  generic application icon. Everything else about them works.
- Building signed installers (`npm run dist`) needs the platform's signing
  toolchain; `npm run dist:dir` produces an unsigned directory build.

---

## Building installers

```sh
npm run dist:dir     # unpacked build in dist/
npm run dist         # nsis + portable (Windows), dmg (macOS), AppImage + deb (Linux)
```

---

## Regenerating the app icon

The icon is drawn procedurally — no binary art in the repository.

```sh
npm run icons
```

---

## License

MIT
