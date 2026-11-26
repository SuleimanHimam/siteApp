package com.siteapp.mobile

import android.Manifest
import android.app.ActivityManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import java.io.ByteArrayInputStream

/**
 * One installed site-app, filling the screen.
 *
 * There is no title bar, no address bar and no toolbar - on a phone there is no
 * window frame to keep, so the site owns everything. That is what
 * manifest.presentationFor(m, "mobile") says on the desktop side, and this is
 * the shell that honours it.
 *
 * What the missing chrome would have given you instead:
 *   back        the system back gesture, then it leaves the app
 *   reload      pull down from the top of the page
 *   identity    the app's own card, name and icon in the task switcher
 *
 * Subclassed once per slot (see Slots.kt) because each slot is its own process,
 * which is what makes each app's cookies and storage genuinely separate.
 */
open class SiteAppActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var refresh: SwipeRefreshLayout
    private lateinit var progress: ProgressBar
    private lateinit var splash: View
    private var record: AppRecord? = null

    /** A WebView permission request parked while Android's own dialog is up. */
    private var pendingWeb: PermissionRequest? = null
    private var pendingGeoOrigin: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    private var fileChooser: ValueCallback<Array<Uri>>? = null

    /** The page we meant to be on, and whether an error page is standing in for it. */
    private var lastRequested: String? = null
    private var showingError = false

    /** A splash queued for a load that is taking long enough to be worth one. */
    private var pendingSplash: Runnable? = null

    /**
     * Files that exist only inside the page - a PDF the app generated rather
     * than linked to. Without this they reach the download manager as a blob:
     * URL it cannot fetch, and the user is told no app can open the file.
     */
    private val transfer by lazy {
        FileTransfer(
            activity = this,
            web = web,
            onReady = { file, name, mime ->
                startActivity(FileViewerActivity.intentForFile(this, file, name, mime))
            },
            onFailed = { Toast.makeText(this, R.string.download_unsupported, Toast.LENGTH_LONG).show() },
        )
    }

    /** The login watcher's bridge name, and the dialog it must not stack up. */
    private val bridgeName = "siteapp_" + java.util.UUID.randomUUID().toString().replace("-", "")
    private var askingToSave = false

    private val askAndroid = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { granted ->
        val ok = granted.values.all { it }
        pendingWeb?.let { request ->
            if (ok) request.grant(request.resources) else request.deny()
            pendingWeb = null
        }
        pendingGeoCallback?.let { callback ->
            callback.invoke(pendingGeoOrigin.orEmpty(), ok, false)
            pendingGeoCallback = null
            pendingGeoOrigin = null
        }
    }

    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val data = result.data
        val uris = when {
            data?.clipData != null -> (0 until data.clipData!!.itemCount).map { data.clipData!!.getItemAt(it).uri }
            data?.data != null -> listOf(data.data!!)
            else -> emptyList()
        }
        fileChooser?.onReceiveValue(uris.toTypedArray().takeIf { it.isNotEmpty() })
        fileChooser = null
    }

    /** Which slot this process is; the intent carries the app id as a check. */
    private val slot: Int get() = javaClass.simpleName.removePrefix("Slot").toIntOrNull() ?: 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val wanted = intent.getStringExtra(EXTRA_APP_ID)
        record = Registry.bySlot(this, slot)?.takeIf { wanted == null || it.id == wanted }
        val app = record
        if (app == null) {
            // The shortcut outlived its app - say so rather than showing a blank screen.
            Toast.makeText(this, R.string.app_missing, Toast.LENGTH_LONG).show()
            finish()
            return
        }

        goFullscreen()
        setContentView(R.layout.activity_siteapp)
        web = findViewById(R.id.web)
        refresh = findViewById(R.id.refresh)
        progress = findViewById(R.id.progress)
        splash = findViewById(R.id.splash)
        // Two loading screens in a row is worse than one, and the site's is the
        // one its author designed. Once we have seen it, ours stays away.
        if (!app.hasOwnLoader) showSplash(app)

        adoptIdentity(app)
        configure(app)
        wire(app)

        if (savedInstanceState == null) {
            web.loadUrl(intent.getStringExtra(EXTRA_URL) ?: app.manifest.startUrl)
            Registry.recordLaunch(this, app.id)
        } else {
            web.restoreState(savedInstanceState)
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })
    }

    /**
     * The app's own name and icon on its card in the task switcher, so it reads
     * as its own program rather than a page inside SiteApp.
     */
    private fun adoptIdentity(app: AppRecord) {
        val icon = IconStore.load(this, app.id)
        val colour = app.manifest.themeColor ?: Color.WHITE
        @Suppress("DEPRECATION")
        setTaskDescription(ActivityManager.TaskDescription(app.manifest.name, icon, colour))
        if (app.manifest.themeColor != null) {
            window.statusBarColor = colour
            window.navigationBarColor = colour
        }
    }

    /** Frameless and fullscreen; the bars come back on a swipe from the edge. */
    private fun goFullscreen() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    private fun configure(app: AppRecord) {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = true
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = false
            // A site-app is one origin; there is no reason to let it pull
            // plaintext subresources into an https page.
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = when (app.manifest.offline) {
                "cache-first" -> WebSettings.LOAD_CACHE_ELSE_NETWORK
                "stale-while-revalidate" -> WebSettings.LOAD_DEFAULT
                else -> WebSettings.LOAD_NO_CACHE
            }
        }
        WebView.setWebContentsDebuggingEnabled(false)

        // The channel the login watcher reports through. Its name is random
        // per launch: the bridge is visible to every frame the WebView loads,
        // including third-party ones, and a name nobody can write down in
        // advance is one less thing for an embedded page to poke at. What
        // really protects it is that it only accepts an offer - which always
        // ends in a dialog - and hands back nothing at all.
        web.addJavascriptInterface(LoginBridge(), bridgeName)
        web.addJavascriptInterface(transfer.bridge, transfer.bridgeName)
    }

    /**
     * The page's one way in. It cannot read a password, cannot ask to be
     * filled, and cannot say which site it is speaking for: the origin comes
     * from the WebView's own URL, on the UI thread, below.
     */
    private inner class LoginBridge {
        @android.webkit.JavascriptInterface
        fun offer(username: String?, password: String?) {
            val user = username.orEmpty().take(256)
            val secret = password.orEmpty().take(512)
            if (secret.isEmpty()) return
            runOnUiThread { offerToSavePassword(user, secret) }
        }

        /**
         * The page's own print button. A WebView has no window.print() at all,
         * so an app full of invoices could not print a single one of them.
         */
        @android.webkit.JavascriptInterface
        fun print() {
            runOnUiThread { Printing.print(this@SiteAppActivity, web, record?.manifest?.name) }
        }
    }

    private fun wire(app: AppRecord) {
        refresh.setOnRefreshListener {
            // Reloading the error page would just show the error again.
            if (showingError) web.loadUrl(lastRequested ?: app.manifest.startUrl) else web.reload()
        }

        /*
         * When a downward swipe is a scroll, and when it is a refresh.
         *
         * SwipeRefreshLayout's default test is "the WebView is not scrolled",
         * which is wrong for an app shell. Plenty of sites size themselves to
         * the screen and scroll an inner element instead, so the WebView itself
         * never scrolls, the default test is always true, and every attempt to
         * scroll back up fires a refresh - the page becomes unusable.
         *
         * Returning true here means "the content handles this swipe, leave it
         * alone". So: hands off unless the document really is scrollable and
         * really is at its top.
         */
        refresh.setOnChildScrollUpCallback { _, _ ->
            web.scrollY > 0 || !web.canScrollVertically(1)
        }

        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                // The error page loads with no base URL, which Android reports
                // as about:blank; that is not a page we should remember.
                claimStandalone(view)
                if (!url.startsWith("data:") && url != "about:blank") {
                    lastRequested = url
                    showingError = false
                    // Reloads and real navigations get the loading screen too,
                    // not just the first one.
                    scheduleSplash()
                }
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: android.webkit.WebResourceError,
            ) {
                // Subresources fail all the time; only a dead main frame is
                // worth taking over the screen for.
                if (!request.isForMainFrame) return
                showError(app, request.url.toString(), error.description?.toString().orEmpty())
            }

            override fun onReceivedHttpError(
                view: WebView,
                request: WebResourceRequest,
                response: WebResourceResponse,
            ) {
                if (!request.isForMainFrame) return
                showError(app, request.url.toString(), "The server answered with HTTP ${response.statusCode}.")
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                val url = request.url.toString()
                // A link for another app - whatsapp:, tel:, mailto:, intent:,
                // or an https address WhatsApp and friends have verified they
                // own. The WebView can do nothing with any of them, so a tap
                // that reaches loadUrl() is a tap that silently does nothing.
                if (handOff(app, url)) return true
                if (isAllowed(app, url)) return false
                openExternally(app, url)
                return true
            }

            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                if (isAllowed(app, request.url.toString())) return null
                // Blocked subresources are cancelled outright, as on the desktop.
                return WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(ByteArray(0)))
            }

            /**
             * Android's own "the page has painted something" callback. Handing
             * over here means a site with its own loading screen gets to show
             * it, instead of sitting behind ours until the whole page is ready.
             */
            override fun onPageCommitVisible(view: WebView, url: String) {
                dismissSplash()
                detectOwnLoader(app)
            }

            override fun onPageFinished(view: WebView, url: String) {
                refresh.isRefreshing = false
                progress.visibility = View.GONE
                // Belt and braces, for a page that never commits a paint.
                view.postDelayed({ dismissSplash() }, 250)
                watchLogins()
                web.evaluateJavascript(Printing.windowPrintShim(bridgeName), null)
                fillSavedPassword(app)
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                val needed = mutableListOf<String>()
                for (resource in request.resources) {
                    val token = when (resource) {
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> "camera"
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> "microphone"
                        else -> null
                    }
                    // Anything the manifest did not ask for is denied outright,
                    // with no prompt - the site never gets to nag.
                    if (token == null || !app.manifest.grants(token)) {
                        request.deny()
                        return
                    }
                    needed += if (token == "camera") Manifest.permission.CAMERA else Manifest.permission.RECORD_AUDIO
                }
                askThenRun(needed) { granted ->
                    if (granted) request.grant(request.resources) else request.deny()
                }?.let { pendingWeb = request }
            }

            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                if (!app.manifest.grants("geolocation")) {
                    callback.invoke(origin, false, false)
                    return
                }
                val needed = listOf(Manifest.permission.ACCESS_FINE_LOCATION)
                askThenRun(needed) { granted -> callback.invoke(origin, granted, false) }?.let {
                    pendingGeoOrigin = origin
                    pendingGeoCallback = callback
                }
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                fileChooser?.onReceiveValue(null)
                fileChooser = callback
                return runCatching { pickFiles.launch(params.createIntent()); true }.getOrElse {
                    fileChooser = null
                    false
                }
            }
        }

        web.setDownloadListener { url, _, disposition, mimeType, _ ->
            // A file the app built for itself has to be asked for; nothing
            // else on the phone can read a blob: URL. This is what a "print"
            // or "export" button in a web app actually produces.
            if (transfer.handles(url)) {
                Toast.makeText(this, R.string.viewer_preparing, Toast.LENGTH_SHORT).show()
                transfer.open(url, FileKind.nameFor(url, disposition, app.manifest.name), mimeType)
            } else if (url.startsWith("http://") || url.startsWith("https://")) {
                // Everything else goes to the viewer, whether or not we can
                // draw it - it fetches with this app's cookies, which no other
                // app on the phone has. Handing the URL to a browser instead
                // fetches the login page and saves that.
                //
                // Viewing is not "downloading": nothing leaves the app until
                // the person taps Share or Save, and the permission exists to
                // stop a *site* writing files unasked, not to stop someone
                // opening a document they just asked for.
                startActivity(FileViewerActivity.intentFor(this, url, FileKind.nameFor(url, disposition), mimeType))
            } else if (app.manifest.grants("downloads")) {
                openExternally(app, url, force = true)
            } else {
                Toast.makeText(this, R.string.downloads_denied, Toast.LENGTH_SHORT).show()
            }
        }
    }

    /**
     * Stand in for a page that would not load.
     *
     * Without this a failed load is a blank white screen with nothing to act
     * on - the phone's version of the desktop runtime's error card.
     */
    /** The app's own icon and name while the first page loads. */
    private fun showSplash(app: AppRecord) {
        val icon = IconStore.load(this, app.id) ?: IconStore.lettermark(app.id, app.manifest.name)
        findViewById<android.widget.ImageView>(R.id.splash_icon).setImageBitmap(icon)
        findViewById<android.widget.TextView>(R.id.splash_name).text = app.manifest.name
        splash.visibility = View.VISIBLE
        // Never leave it up forever: a site that never finishes should show its
        // own half-drawn self, not our icon.
        splash.postDelayed({ dismissSplash() }, 20_000)
    }

    /**
     * Tell the page it is installed.
     *
     * The web platform's answer to "am I running as an app?" is
     * matchMedia('(display-mode: standalone)'), and a plain WebView says
     * "browser" - so sites skip the splash animation they wrote for installed
     * users and show an "install this app" banner inside the installed app.
     * The desktop runtime does the same thing in src/preload/siteapp.js.
     */
    private fun claimStandalone(view: WebView) {
        view.evaluateJavascript(
            """
            (function () {
              try {
                if (window.__siteappStandalone) return;
                window.__siteappStandalone = true;
                var native = window.matchMedia.bind(window);
                var APPLIKE = ['display-mode:standalone', 'display-mode:minimal-ui',
                               'display-mode:window-controls-overlay'];
                window.matchMedia = function (query) {
                  var list = native(query);
                  if (typeof query !== 'string') return list;
                  var flat = query.toLowerCase().split(' ').join('');
                  var forced = null;
                  if (APPLIKE.some(function (m) { return flat.indexOf(m) !== -1; })) forced = true;
                  else if (flat.indexOf('display-mode:browser') !== -1) forced = false;
                  if (forced === null) return list;
                  return new Proxy(list, {
                    get: function (target, prop) {
                      if (prop === 'matches') return forced;
                      var value = target[prop];
                      return typeof value === 'function' ? value.bind(target) : value;
                    }
                  });
                };
                Object.defineProperty(navigator, 'standalone', {
                  get: function () { return true; }, configurable: true
                });
              } catch (err) { /* the page keeps whatever it had */ }
            })();
            """.trimIndent(),
            null,
        )
    }

    /* ------------------------------------------------------------ passwords */

    private fun watchLogins() {
        web.evaluateJavascript(PasswordForms.watchScript(bridgeName), null)
    }

    /**
     * A login the page just saw being typed.
     *
     * The origin is read here, from the WebView, rather than taken from the
     * message: a page may offer a password for itself and for nothing else.
     */
    private fun offerToSavePassword(username: String, password: String) {
        val app = record ?: return
        val url = web.url ?: return
        val origin = Credentials.originOf(url) ?: return
        if (Credentials.isNever(this, app.id, url)) return
        val existing = Credentials.find(this, app.id, url)
        if (existing != null && existing.password == password && existing.username == username) return
        if (askingToSave) return
        askingToSave = true

        val message = if (existing != null) R.string.password_update else R.string.password_save
        androidx.appcompat.app.AlertDialog.Builder(this)
            .setMessage(getString(message, if (username.isEmpty()) origin else username, origin))
            .setOnDismissListener { askingToSave = false }
            .setNeutralButton(R.string.password_never) { _, _ ->
                Credentials.never(this, app.id, url)
            }
            .setNegativeButton(R.string.password_not_now, null)
            .setPositiveButton(R.string.password_save_confirm) { _, _ ->
                val saved = Credentials.save(this, app.id, url, username, password)
                if (!saved) Toast.makeText(this, R.string.password_no_keystore, Toast.LENGTH_LONG).show()
            }
            .show()
    }

    /** Put a saved login back into the form, if this origin has one. */
    private fun fillSavedPassword(app: AppRecord) {
        val login = Credentials.find(this, app.id, web.url) ?: return
        web.evaluateJavascript(PasswordForms.fillScript(login.username, login.password, login.autoSubmit), null)
    }

    /**
     * Watch for the site drawing a loading screen of its own.
     *
     * From out here that is one thing: an opaque, fixed-position element
     * covering the screen while the content is still on its way. Sampled over
     * several seconds, because a loading screen that lasts two of them is easy
     * to miss with a single glance.
     */
    private fun detectOwnLoader(app: AppRecord, elapsed: Int = 0) {
        if (isFinishing || isDestroyed) return
        val script = """
            (function () {
              try {
                var nodes = document.body.querySelectorAll('*');
                for (var i = 0; i < nodes.length; i++) {
                  var s = getComputedStyle(nodes[i]);
                  if (s.position !== 'fixed' || s.display === 'none') continue;
                  if (s.visibility === 'hidden') continue;
                  if (parseFloat(s.opacity || '1') < 0.5) continue;
                  var b = nodes[i].getBoundingClientRect();
                  if (b.width >= innerWidth * 0.85 && b.height >= innerHeight * 0.85) return true;
                }
              } catch (err) { }
              return false;
            })();
        """.trimIndent()
        web.evaluateJavascript(script) { result ->
            if (result == "true") {
                Registry.setHasOwnLoader(this, app.id, true)
            } else if (elapsed < OWN_LOADER_WINDOW_MS) {
                web.postDelayed({ detectOwnLoader(app, elapsed + OWN_LOADER_STEP_MS) }, OWN_LOADER_STEP_MS.toLong())
            } else {
                Registry.setHasOwnLoader(this, app.id, false)
            }
        }
    }

    /**
     * Bring the loading screen back for a reload - but only if the reload is
     * slow enough to be worth it. Showing it for a load that finishes in
     * 200ms would just be a flash of the icon, which reads as a glitch.
     */
    private fun scheduleSplash() {
        cancelPendingSplash()
        val task = Runnable { splash.visibility = View.VISIBLE }
        pendingSplash = task
        splash.postDelayed(task, SPLASH_DELAY_MS)
    }

    private fun cancelPendingSplash() {
        pendingSplash?.let { splash.removeCallbacks(it) }
        pendingSplash = null
    }

    private fun dismissSplash() {
        cancelPendingSplash()
        if (splash.visibility != View.GONE) splash.visibility = View.GONE
    }

    private fun showError(app: AppRecord, url: String, reason: String) {
        dismissSplash()
        showingError = true
        refresh.isRefreshing = false
        progress.visibility = View.GONE
        val html = """
            <!doctype html><meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <style>
              :root { color-scheme: light dark }
              body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
                     font:16px/1.6 system-ui, -apple-system, sans-serif; background:#f6f7fb; color:#1f2330;
                     padding:24px; text-align:center }
              @media (prefers-color-scheme:dark){ body{ background:#14161d; color:#e8eaf2 } }
              h1 { font-size:1.2rem; margin:0 0 .5rem }
              p { margin:.4rem 0; opacity:.75 }
              code { font-size:.8rem; opacity:.6; word-break:break-all }
              button { margin-top:1.5rem; padding:.8rem 1.6rem; font:inherit; font-weight:600; border:0;
                       border-radius:10px; background:#6366f1; color:#fff }
            </style>
            <div>
              <h1>${escapeHtml(app.manifest.name)} could not load</h1>
              <p>${escapeHtml(reason)}</p>
              <p><code>${escapeHtml(url)}</code></p>
              <button onclick="location.replace('${escapeHtml(url).replace("'", "&#39;")}')">Try again</button>
            </div>
        """.trimIndent()
        web.loadDataWithBaseURL(null, html, "text/html", "utf-8", null)
    }

    private fun escapeHtml(text: String) = text
        .replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        .replace("\"", "&quot;")

    /**
     * Ask Android for permissions if we do not already hold them.
     * @return null when everything was already held and [then] has run.
     */
    private fun askThenRun(permissions: List<String>, then: (Boolean) -> Unit): Unit? {
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            then(true)
            return null
        }
        askAndroid.launch(missing.toTypedArray())
        return Unit
    }

    /**
     * Try to hand this link to the app that owns it.
     *
     * @return true when the link is dealt with and the WebView should not load
     *   it - either another app took it, or nothing on the phone could and the
     *   person has been told so.
     */
    private fun handOff(app: AppRecord, url: String): Boolean {
        val ownHost = app.manifest.host
        if (ExternalLinks.isWebScheme(url) && !ExternalLinks.mayBelongToAnApp(url, ownHost)) return false

        // A link to another app is not a web link and cannot be shown here at
        // all, so refusing it silently means a button that does nothing. Ask
        // instead - once, with the option not to be asked again, which is what
        // the permission means. Web links stay gated as they always were.
        if (!app.manifest.grants("open-external")) {
            if (ExternalLinks.isWebScheme(url)) return false
            askBeforeLeaving(app, url)
            return true
        }
        return handOffNow(app, url, ownHost)
    }

    /** "Open this link in another app?" - asked once per app, not per tap. */
    private fun askBeforeLeaving(app: AppRecord, url: String) {
        androidx.appcompat.app.AlertDialog.Builder(this)
            .setMessage(getString(R.string.ask_leave_app, url))
            .setNegativeButton(android.R.string.cancel, null)
            .setNeutralButton(R.string.always_allow) { _, _ ->
                Registry.grantPermission(this, app.id, "open-external")
                // The record in this process is a copy; keep it in step so the
                // next tap does not ask again before the activity is recreated.
                record = Registry.get(this, app.id)
                handOffNow(record ?: app, url, app.manifest.host)
            }
            .setPositiveButton(R.string.allow) { _, _ -> handOffNow(app, url, app.manifest.host) }
            .show()
    }

    private fun handOffNow(app: AppRecord, url: String, ownHost: String?): Boolean {
        return when (val outcome = ExternalLinks.open(this, url, ownHost)) {
            is ExternalLinks.Outcome.Ignore -> false
            is ExternalLinks.Outcome.LoadInstead -> {
                web.loadUrl(outcome.url)
                true
            }
            is ExternalLinks.Outcome.Handled -> {
                if (!outcome.opened) Toast.makeText(this, R.string.no_app_for_link, Toast.LENGTH_SHORT).show()
                true
            }
        }
    }

    private fun isAllowed(app: AppRecord, url: String): Boolean {
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
        // Inline schemes only - anything a real app owns went to handOff() first.
        if (uri.scheme !in listOf("http", "https")) return true // data:, blob:, about:
        val host = uri.host ?: return false
        val own = app.manifest.host
        if (!app.manifest.restrictNetwork) return true
        if (own != null && host.equals(own, ignoreCase = true)) return true
        return app.manifest.allowHosts.any { SiteManifest.hostMatches(host, it) }
    }

    private fun openExternally(app: AppRecord, url: String, force: Boolean = false) {
        if (!force && !app.manifest.grants("open-external")) {
            Toast.makeText(this, R.string.external_denied, Toast.LENGTH_SHORT).show()
            return
        }
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
            .onFailure { Toast.makeText(this, R.string.no_browser, Toast.LENGTH_SHORT).show() }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::web.isInitialized) web.saveState(outState)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) goFullscreen()
    }

    override fun onDestroy() {
        if (::splash.isInitialized) cancelPendingSplash()
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    companion object {
        /** How long a reload must take before the loading screen is worth showing. */
        private const val SPLASH_DELAY_MS = 400L

        /** How long, and how often, to watch for the site's own loading screen. */
        private const val OWN_LOADER_WINDOW_MS = 6000
        private const val OWN_LOADER_STEP_MS = 200

        const val EXTRA_APP_ID = "com.siteapp.mobile.APP_ID"
        const val EXTRA_URL = "com.siteapp.mobile.URL"

        /** The activity class that owns a given slot. */
        fun classForSlot(slot: Int): Class<out SiteAppActivity> = when (slot) {
            0 -> Slot0::class.java
            1 -> Slot1::class.java
            2 -> Slot2::class.java
            3 -> Slot3::class.java
            4 -> Slot4::class.java
            5 -> Slot5::class.java
            6 -> Slot6::class.java
            else -> Slot7::class.java
        }

        fun intentFor(context: android.content.Context, record: AppRecord): Intent =
            Intent(context, classForSlot(record.slot)).apply {
                action = Intent.ACTION_VIEW
                putExtra(EXTRA_APP_ID, record.id)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
    }
}
