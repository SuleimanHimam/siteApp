# `siteapp.config.json` reference

A manifest is the complete description of a site-app. Everything the runtime
does — window size, permissions, offline behaviour, network limits — comes from
this file and nothing else. It is plain JSON, safe to commit to a repository,
and portable between machines.

Validate one at any time:

```sh
siteapp validate ./siteapp.config.json
```

---

## Minimal manifest

Only `start_url` is truly required; `name` is derived from the host if omitted.

```json
{ "start_url": "https://mail.example.com" }
```

## Full example

See [`siteapp.config.example.json`](../siteapp.config.example.json) in the
repository root.

---

## Fields

### `name` — string

The app's display name: window title, shortcut label, launcher card. Derived
from the hostname when omitted. Truncated at 120 characters.

### `short_name` — string

Shown under the icon where space is tight. Derived from `name` when omitted,
trimmed at a word boundary rather than mid-word.

### `start_url` — string *(required)*

The page the app opens on. Accepts `http:`, `https:` and `file:`.

Bare input is completed for you, and the scheme is chosen sensibly: https for
named hosts, http for anything numeric. Nobody buys a certificate for an IP
address, so assuming https for one fails with a TLS error rather than a 404 —
which reads as "that address is not supported".

| You write | You get |
|---|---|
| `example.com` | `https://example.com/` |
| `example.com:8443` | `https://example.com:8443/` |
| `localhost:3000` | `http://localhost:3000/` |
| `127.0.0.1:8080` | `http://127.0.0.1:8080/` |
| `46.43.95.122:5080` | `http://46.43.95.122:5080/` |
| `[::1]:9000` | `http://[::1]:9000/` |

Write the scheme yourself to override any of this — `https://46.43.95.122:5080`
is left exactly as typed. The browser's address bar uses the same rule, so a
bare IP is navigated to rather than searched for.

### `icon` — string

Path or URL to the app's art. Relative paths resolve **against the manifest
file**, not the working directory, so a committed manifest works on any machine.

Accepts PNG, JPEG, ICO, BMP, WebP and **SVG** (rasterised through the renderer).
If it is missing, unreadable, or smaller than 48px, SiteApp looks for the site's
own icon (web app manifest → `apple-touch-icon` → `favicon.ico`) and finally
draws a lettermark tile from the app's initials.

At install time the icon is rendered to PNGs at 16–512px plus a Windows `.ico`,
and the installed manifest is rewritten to point at those files — so the app
never depends on the original source staying reachable.

### `window` — object

| Key | Type | Default | Meaning |
|---|---|---|---|
| `width` | number | `1200` | Initial width (clamped 240–10000) |
| `height` | number | `800` | Initial height (clamped 180–10000) |
| `minWidth` / `minHeight` | number | — | Lower bounds when resizing |
| `resizable` | boolean | `true` | Allow resizing |
| `fullscreen` | boolean | `false` | Start fullscreen |
| `alwaysOnTop` | boolean | `false` | Float above other windows |
| `chrome` | `none` \| `minimal` \| `full` | `none` | How much browser UI to show |

**`chrome` modes**

- `none` — **the default.** Just the site, filling the window beneath the
  ordinary OS title bar. Nothing on screen suggests a browser: it looks and
  behaves like any other desktop program, and the native frame is what moves,
  snaps, resizes and closes it.
- `minimal` — a slim bar with back, forward, reload, home, and the app's name,
  for sites that need visible navigation. This bar *replaces* the title bar
  rather than sitting beneath it: the OS paints its window buttons over the
  right-hand end, so the window keeps native snapping and resizing while
  showing only one row of chrome.
- `full` — the same bar, plus the current address.

Removing the bar never removes navigation. These keys work in every mode, even
with nothing on screen to click:

| Keys | Does |
|---|---|
| `Alt` `←` / `→`, `Ctrl` `[` / `]` | Back / forward |
| `F5`, `Ctrl` `R` | Reload (add `Shift` to bypass the cache) |
| `Alt` `Home` | Back to `start_url` |
| `F12`, `Ctrl` `Shift` `I` | DevTools |

On macOS use `Cmd` in place of `Ctrl`.

**On a phone** none of this applies: there is no window manager to borrow a
frame from, so a mobile site-app is always frameless and fullscreen — the site
owns the whole screen. `window.chrome`, `width` and `height` are ignored there.
Both shells derive this from one function, `presentationFor()` in
`src/main/core/manifest.js`, mirrored by `SiteManifest.isFullscreenFrameless()`
on Android; see [mobile/README.md](../mobile/README.md) for how the phone gives
back what the missing chrome would have done.

### `permissions` — string[]

Permissions are granted **per app**. Anything not listed is denied outright: the
site is never prompted, and no dialog appears.

`camera`, `microphone`, `notifications`, `geolocation`, `clipboard`,
`filesystem`, `midi`, `fullscreen`, `pointer-lock`, `display-capture`,
`downloads`, `open-external`, `usb`, `serial`, `hid`

Friendlier spellings are accepted and normalised: `mic`, `location`, `webcam`,
`files`, `screen`, `push`, and others.

Two notes on behaviour:

- `fullscreen`, sanitised clipboard *writes*, pointer lock and DRM key systems
  are permitted even when unlisted. They cannot leak anything, and denying them
  silently breaks ordinary pages such as video players and games.
- `idle-detection` and `window-management` are **never** granted. They are
  fingerprinting vectors with no legitimate use in a site-app.

### `offline` — `none` | `cache-first` | `stale-while-revalidate`

Default `none`.

- **`none`** — every load goes to the network; nothing is stored.
- **`cache-first`** — a stored copy is served when one exists, so the app opens
  instantly and keeps working with no connection. Content can lag behind the
  site until the cache is cleared.
- **`stale-while-revalidate`** — the stored copy is served immediately and
  refreshed in the background for next time.

Only successful `GET` responses of cacheable types are stored, never responses
marked `no-store` or `private`. `Set-Cookie` and `Authorization` headers are
stripped before anything is written. Each app's cache is capped at 250 MB and
evicted oldest-first; it lives inside that app's own directory.

### `category` — string

Free text. Groups apps into filter chips in the Program Launcher.

### `platforms` — string[]

`desktop`, `mobile`, or both. Both have a runtime: Electron on the desktop, and
an Android shell in [`mobile/`](../mobile/README.md). iOS is not built. The same
manifest installs on either — the id, defaults and permission vocabulary are
identical, and a test asserts the two implementations agree.

### `network` — object

```json
{ "network": { "restrict": true, "allow": ["api.example.com", "*.cdn.example.com"] } }
```

With `restrict: true`, the app may only reach the hosts listed. `*.example.com`
covers subdomains. The app's own host is added automatically if you forget it,
with a warning. Blocked navigations are handed to your real browser instead
(when `open-external` is granted); blocked subresources are cancelled outright.

### `csp` — string

A Content-Security-Policy applied to every document the app loads, **replacing**
whatever the server sends. Useful for locking a third-party site down harder
than its own author did.

### `tray` — boolean

Keep the app in the system tray. Closing the window hides it instead of
quitting, with Open / Reload / Quit on the tray menu.

### `userAgent` — string

Override the User-Agent for this app's session only.

### `singleInstance` — boolean

Default `true`. Launching the app again focuses the existing window rather than
opening a second one.

### `dev` — object

Project Mode settings (see [README → Project Mode](../README.md#project-mode)).

| Key | Type | Meaning |
|---|---|---|
| `liveReload` | boolean | Reload the window when watched files change |
| `watch` | string[] | Folders to watch — relative paths resolve against the manifest |
| `openDevTools` | boolean | Open DevTools on launch |

---

## Identity

An app's `id` is a SHA-256 of `start_url` + `name`, truncated to 16 hex
characters. It is derived, not stored in the portable manifest, which means:

- installing the same manifest twice **updates** the app rather than creating a
  duplicate, and it keeps its existing profile, cookies and logins;
- renaming an app or changing its start URL produces a **new** app with a fresh
  profile.

## Where an installed app lives

| Platform | Location |
|---|---|
| Windows | `%APPDATA%\SiteApp\apps\<id>` |
| macOS | `~/Library/Application Support/SiteApp/apps/<id>` |
| Linux | `~/.local/share/siteapp/apps/<id>` |

```
apps/<id>/
  siteapp.config.json   the manifest as installed
  icons/                icon.png, icon-16..256.png, icon.ico
  profile/              cookies, localStorage, IndexedDB, cache
  offline-cache/        stored responses, when offline is enabled
  stats.json            launch count, last opened
```

Set `SITEAPP_HOME` to relocate all of it — useful for testing.
