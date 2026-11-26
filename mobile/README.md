# SiteApp for Android

The phone half of SiteApp: a browser that turns websites into apps. Browse to a
site, tap one button, and it becomes its own app — its own icon on the home
screen, its own card in the task switcher, its own cookies, and no browser
furniture at all.

```
mobile/
  make-apk.sh          builds the APK
  serve-apk.py         serves it to a phone, with a QR code
  android/             the Gradle project
```

## Build

```sh
npm run apk            # or: bash mobile/make-apk.sh release
bash mobile/make-apk.sh debug
```

The result lands in `dist/SiteApp-<version>-release.apk`.

You need a JDK 17+ and an Android SDK with platform 35 and build-tools 35. The
script points at the ones already on this machine; override with `JAVA_HOME`,
`ANDROID_SDK_ROOT` and `GRADLE` if yours live elsewhere. On the first run it
generates `android/siteapp.jks`, a self-signed key. That key is what lets the
APK install at all, and it must stay put: Android refuses an update signed with
a different key, so losing it means uninstalling before you can upgrade.

## Install it on a phone

```sh
npm run apk:serve
```

Serves the newest `dist/*.apk` on this machine's LAN address and opens a page
with a **QR code**. Point the phone's camera at it and the download starts — no
cable, no cloud account. The page is also written to
`dist/install-on-phone.html`, so the QR can be scanned off the screen later; it
only works while the server is running. `Ctrl+C` stops it and leaves nothing
behind.

The phone has to be on the same network as this machine. Use `--port` if 8777 is
taken, and `--no-browser` to skip opening the page here.

The APK is not from the Play Store, so the phone will ask twice:

1. Open the file when the download finishes.
2. Android will offer to let your browser or file manager install unknown apps
   — that permission is per-app and worth turning off again afterwards.
3. Open **SiteApp**, tap **+**, and paste a web address.

## What it does

**Browsing.** Tap **Browse** in the launcher and you get a real browser: one
address bar that takes an address or words to search for, pull-to-refresh,
downloads, uploads, camera, microphone and location, and a **Desktop site**
toggle. It registers as a browser (`VIEW` on http/https, `CATEGORY_APP_BROWSER`)
so it can be set as the phone's default and links from other apps land in it.

What it does not have is **tabs** — deliberately. A tab strip is the thing this
app replaces: the sites you keep coming back to belong on the home screen as
apps, not in a row you scroll through. So the toolbar's centre of gravity is the
install button instead.

**⤓ Install this site as an app** takes the page you are on and installs it:
same discovery, same id, same storage as installing from the launcher, with the
address and the site's own title already filled in. If the site is already
installed, that button opens the app instead of installing it twice — matched on
host, so it still recognises the site three pages deep.

Browsing keeps its own session. The browser runs in the main process, which
never calls `WebView.setDataDirectorySuffix()`, so signing in while browsing does
not sign you in inside the installed app, and **Clear browsing data** never
touches an installed app's cookies.


**Install** reads the site's own web app manifest for its name, icon, start URL
and theme colour, falling back to `apple-touch-icon`, then `/favicon.ico`, then
the page title, then the hostname — the same order as the desktop installer. The
icon is stored on the phone, so the app keeps its face even if the site changes.
When nothing usable is found it draws a lettermark from the app's initials,
taken by code point so Arabic, Hebrew and CJK names get real initials.

**Running an app** is frameless and fullscreen. There is no title bar, no
address bar and no toolbar, because on a phone there is no window frame to keep
— which is exactly what `manifest.presentationFor(m, "mobile")` says on the
desktop side. What the missing chrome would have given you instead:

| You want | You do |
|---|---|
| Back | The system back gesture; at the first page it leaves the app |
| Reload | Pull down from the top of the page |
| Which app is this | Its own name and icon on its own card in the task switcher |
| The status bar | Swipe in from the top edge |

**Printing works, and PDFs open.** A WebView has no `window.print()` at all, so
a site's "Print invoice" button used to do nothing whatsoever; it is wired to
Android's print service now, which renders the page and draws the preview,
paper size, page range and printer picker — including *Save as PDF*. The
browser has **Print** in its menu for pages that never offered a button.

PDFs and images no longer become download notifications. They open in a viewer:
pages rendered with `PdfRenderer` in order, with **Print**, **Share**, **Save to
Downloads** and **Open in another app**. The file is fetched with the WebView's
own cookies, because the documents worth reading are behind a login, and it
lands in a cache folder that only `FileProvider` can share out — never the
app's storage. A filename the server supplies can never escape that folder;
`FileKindTest` asserts it.

**A PDF the page builds for itself is fetched out of the page.** Plenty of web
apps do not link to a file at all — they generate it and hand over a `blob:`
URL, which exists only inside that page. Android cannot fetch one and no app
can open one, so those buttons ended in *No app on this phone can open that
link*. Now the page is asked for the bytes: it base64-encodes its own blob and
posts it back through a bridge in chunks, guarded by a token so a site cannot
push a file at the viewer unprompted, and capped so it cannot fill the phone.
`data:` URLs carry their bytes with them and are decoded directly.

**Nothing dead-ends in an error any more.** A file we cannot draw — a
spreadsheet, an archive, a Word document — opens the share sheet instead:
WhatsApp, the file manager, mail, whatever is installed. The type handed over
is worked out from the extension, because a share sheet given a real type
recommends apps that can do something with the file.

**In an installed app, downloads go through the viewer**, whatever the type.
The viewer fetches with that app's own cookies, which no other app on the phone
has — handing an authenticated download URL to a browser fetches the login page
and saves *that*. Viewing is not downloading: nothing leaves the app until the
person taps Share or Save, so it needs no `downloads` permission. That
permission stops a *site* writing files unasked; it was never meant to stop
someone opening a document they just asked for.

**A PDF can be shared *to* SiteApp, not only from it.** The viewer is a share
target for `application/pdf` and images, and can open a PDF tapped in a file
manager. A file handed over that way belongs to the sending app and is readable
only while the grant lasts, so it is copied into our own cache first — which is
also what makes Print, Share and Save behave identically whether the document
came from a website or from WhatsApp. A link shared as text opens in the
browser; the address is picked out of the text, because share sheets send
"Look at this https://…" as often as a bare URL.

**Passwords are remembered.** Submit a login and the app offers to save it;
the next visit to the same origin fills it back in. The password is encrypted
with AES-GCM under a key held in the Android Keystore, so the key material
never leaves secure hardware and the file is worthless if it is copied off the
device. A phone that will not encrypt gets no saving at all rather than a
plaintext file.

It can also be set up front: the install dialog has **Username**, **Password**
and *Sign in automatically when it opens*, and an installed app's long-press
menu has **Sign-in details** to set or change them later. The password field
stays empty when editing and says so — changing a username does not mean
retyping a password. Automatic sign-in clicks the site's own submit button
once per page load and never more, so a stale password cannot lock the account
out by retrying.

A WebView has no isolated world, so the form watcher runs in the page and
reports through a bridge whose name is random per launch. That bridge takes an
offer and returns nothing: a page cannot read what is stored, cannot ask to be
filled, and cannot say which site it is — the origin is read natively from the
WebView. Browsing keeps its own store, cleared by *Clear browsing data*; an
app's passwords are forgotten from its long-press menu, or with the app.

**Links that belong to another app work.** A WhatsApp button is either a
`whatsapp://` link, an `intent://` link, or a plain `https://wa.me/...` that
WhatsApp has verified it owns. A WebView can render none of the first two and
renders the third as a web page, so all three used to do nothing at all. Now
they are handed to Android: app schemes directly, `intent://` with its
`browser_fallback_url` honoured, and https links offered to a native owner with
`FLAG_ACTIVITY_REQUIRE_NON_BROWSER` — which either reaches the app or throws,
and throwing means "keep it in the page". A short deny-list keeps handlers that
take a command line rather than an address out of reach.

Leaving the app is still the `open-external` permission, but an app-scheme link
cannot be shown anywhere, so refusing it silently is just a dead button. An app
without the permission asks instead — **Allow**, **Always allow**, or cancel —
and *Always allow* is written back to the app's record.

**Installing offers the home-screen icon straight away** — no second trip
through a menu. Android will not let any app place an icon silently: since 8.0
every `requestPin…` call goes through the launcher's own confirmation, and the
old silent broadcast is ignored. So installing gets you the launcher's "Add to
home screen?" prompt immediately, and one tap finishes it.

**Home-screen icons come without the SiteApp badge.** Android stamps the owning
app's icon onto every pinned *shortcut* — the launcher's way of saying "this
belongs to SiteApp" — and no API turns it off. Widgets are not badged, so
installing offers a one-cell widget instead: the site's own icon and name, and
nothing else. It is placed in one tap with `requestPinAppWidget`, exactly like
pinning a shortcut. Long-pressing an app offers both, in case a launcher refuses
widgets. (Chrome avoids the badge for installed PWAs by minting a real APK per
site, which needs a signing service; that is the only other way.)

**Isolation is real, not cosmetic.** WebView keys its cookies, localStorage,
IndexedDB and cache off a data directory suffix that can only be set once per
process, so each site-app runs in its own OS process — `:s0` to `:s7`, declared
in `AndroidManifest.xml`. Logging into one app tells the others nothing. It is
also why there are **eight slots**: Android cannot create processes at runtime,
so a ninth app means adding `Slot8` and its manifest entry.

**Permissions are per app and deny-by-default.** Camera, microphone, location,
downloads and opening external links are ticked at install time, with a
**Select all** button for the case where the app needs everything — it turns
into **Clear all** once they are all on. Anything left
unticked is refused outright — the site never sees a prompt, so it cannot nag.
Where Android also wants its own runtime permission, that is asked for at the
moment the site first uses the feature, not up front.

**Plain http works.** A site-app runtime hosts whatever you install, and much
of that — a box on the LAN, a server at `http://46.43.95.122:8080` — will never
have a certificate, so cleartext is permitted. Per-app tightening lives in the
manifest instead, where `network.restrict` and `csp` can lock one app down.

**A site with its own loading screen gets it to itself.** The runtime notices
one — an opaque fixed element covering the screen — remembers it, and skips its
own splash for that app from then on.

**Loading is visible.** The app opens on its own icon, name and a spinner, and
hands over the moment the site paints something of its own — so a site with its
own loading screen gets to show it. Reloads and navigations bring the same
screen back, but only after 400ms, so a fast reload does not flash the icon at
you.

**A page that will not load says so**, with the reason and a Try again button,
rather than leaving a blank screen. Pull down to retry.

**A typed deep link is kept.** Installing `http://46.43.95.122:8080/#/login`
opens that route; the site's own web app manifest may only redirect an install
of the bare origin.

**Network restriction and offline** follow the manifest as on the desktop:
`network.restrict` blocks subresources outside the allow-list and hands blocked
navigations to a browser, and `offline: cache-first` serves the stored copy
first so the app opens with no connection.

## The manifest is the same document

`siteapp.config.json` means the same thing on both platforms — same fields, same
defaults, same id. An app's id is a SHA-256 of `start_url` + `name` truncated to
16 hex characters, and `SiteManifestTest` asserts the Kotlin implementation
produces byte-identical ids to `src/main/core/manifest.js` for the same input,
so the two cannot drift apart unnoticed. `window.chrome`, `width` and `height`
are desktop-only and ignored here.

## Testing

```sh
cd mobile/android && gradle :app:testReleaseUnitTest
```

28 unit tests over id derivation, URL completion (including bare IP
addresses), deep-link handling, host-pattern matching, manifest defaults,
permission filtering, and the address-bar rule for deciding whether what was
typed is an address or a search, and which files are shown rather than
downloaded. They run on the JVM. The scheme rule behind
app links needs `android.net.Uri`, so it is asserted on the desktop side
instead, in `test/main.js` against `src/main/core/external-links.js`.

**The APK has not been run on a device or emulator.** This machine has
virtualisation disabled in firmware (`VirtualizationFirmwareEnabled: False`), so
no Android emulator can start here, and no phone is attached. What is verified
is that it compiles, that it is signed and installable, that its manifest
declares the right entry point, permissions and processes, and that the shared
manifest logic agrees with the desktop. The UI itself — the launcher list, the
install dialog, a site filling the screen — has been written but not seen
running. Try it on a real phone before trusting it with anything.

## Known limits

- **Eight apps**, for the process reason above.
- **No offline cache eviction.** The desktop caps each app at 250 MB; here the
  WebView cache is whatever Android decides to keep.
- **No notifications yet.** The permission is requested and stored, but web push
  needs a service worker running outside the activity, which this shell does not
  host.
- **No sync**, same as the desktop — it needs a backend that does not exist.
- **A widget dragged in from the widget picker** shows a placeholder until it is
  bound to an app; use **Add to home screen, no badge** from the app's long-press
  menu instead, which binds it as it is placed.
- **The browser has no tabs, history list or bookmarks.** Back and forward
  work within a session; anything you want to keep is meant to become an app.
- **No import of a `siteapp.config.json` file.** Apps are added by URL. The
  format is read and written internally, but there is no file picker.
