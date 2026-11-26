package com.siteapp.mobile

import android.Manifest
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.ImageButton
import android.widget.PopupMenu
import android.widget.ProgressBar
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import com.google.android.material.snackbar.Snackbar
import java.util.concurrent.Executors

/**
 * The browser half of SiteApp.
 *
 * SiteApp's point is turning a website into a program, and until now you had to
 * know the address before you could do it. This is the other order: go and
 * look, and when you are on the page you want, one button turns it into an app
 * - the same install, the same id and the same storage as one added from the
 * launcher.
 *
 * It is a real browser, not a preview pane: it can be set as the phone's
 * default, it handles downloads, uploads, camera, microphone and location, and
 * it keeps its own cookies. What it deliberately does not have is tabs. A tab
 * strip is the thing this app replaces - the sites you keep going back to
 * belong on the home screen as apps, not in a row you scroll through.
 *
 * Storage note: this runs in the main process, which never calls
 * WebView.setDataDirectorySuffix(), so browsing shares nothing with any
 * installed app's session. Signing in here does not sign you in there.
 */
class BrowserActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private lateinit var address: EditText
    private lateinit var refresh: SwipeRefreshLayout
    private lateinit var progress: ProgressBar
    private lateinit var reload: ImageButton
    private lateinit var startPage: View

    private val work = Executors.newSingleThreadExecutor()

    /**
     * Files that exist only inside the page - a PDF the site generated rather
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
            onFailed = { Snackbar.make(web, R.string.download_unsupported, Snackbar.LENGTH_LONG).show() },
        )
    }
    private val bridgeName = "siteapp_" + java.util.UUID.randomUUID().toString().replace("-", "")
    private var askingToSave = false
    private var loading = false
    private var pageTitle: String? = null
    private var desktopSite = false

    private var fileChooser: ValueCallback<Array<Uri>>? = null
    private var pendingWeb: PermissionRequest? = null
    private var pendingGeoOrigin: String? = null
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null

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

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_browser)

        web = findViewById(R.id.web)
        address = findViewById(R.id.address)
        refresh = findViewById(R.id.refresh)
        progress = findViewById(R.id.progress)
        reload = findViewById(R.id.reload)
        startPage = findViewById(R.id.start_page)

        configure()
        wire()

        val requested = urlFromIntent(intent)
        when {
            savedInstanceState != null -> web.restoreState(savedInstanceState)
            requested != null -> load(requested)
            else -> showStartPage()
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (web.canGoBack()) web.goBack() else finish()
            }
        })
    }

    /** Handed another link while already running - as the phone's browser. */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        urlFromIntent(intent)?.let { load(it) }
    }

    private fun urlFromIntent(intent: Intent?): String? {
        if (intent == null) return null
        intent.dataString?.takeIf { it.isNotBlank() }?.let { return it }
        // A link shared from another app. Share sheets send a sentence as often
        // as a bare URL - "Look at this https://example.com/x" - so the address
        // is picked out of the text rather than assumed to be all of it.
        if (intent.action == Intent.ACTION_SEND) {
            val shared = intent.getStringExtra(Intent.EXTRA_TEXT).orEmpty()
            val link = Regex("""https?://\S+""").find(shared)?.value
            if (link != null) return link
            if (shared.isNotBlank()) return shared
        }
        // The launcher's search widget hands over words, not an address.
        val query = intent.getStringExtra(android.app.SearchManager.QUERY)
        return query?.takeIf { it.isNotBlank() }
    }

    /* ------------------------------------------------------------- webview */

    private fun configure() {
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            loadWithOverviewMode = true
            useWideViewPort = true
            builtInZoomControls = true
            displayZoomControls = false
            // A browser visits sites it has never seen. An https page pulling
            // plaintext subresources is that site's bug to fix, but refusing it
            // outright breaks pages people genuinely have to use.
            mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = mobileUserAgent
        }
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
        web.addJavascriptInterface(LoginBridge(), bridgeName)
        web.addJavascriptInterface(transfer.bridge, transfer.bridgeName)
    }

    /**
     * The page's one way in: it may offer a login it just saw typed, and
     * nothing else. It cannot read what is stored, cannot ask to be filled,
     * and cannot say which site it is - the origin is read from the WebView.
     */
    private inner class LoginBridge {
        @android.webkit.JavascriptInterface
        fun offer(username: String?, password: String?) {
            val user = username.orEmpty().take(256)
            val secret = password.orEmpty().take(512)
            if (secret.isEmpty()) return
            runOnUiThread { offerToSavePassword(user, secret) }
        }

        /** The page's own print button; a WebView has no window.print(). */
        @android.webkit.JavascriptInterface
        fun print() {
            runOnUiThread { printPage() }
        }
    }

    private fun wire() {
        address.setOnEditorActionListener { _, actionId, event ->
            val entered = actionId == EditorInfo.IME_ACTION_GO ||
                actionId == EditorInfo.IME_ACTION_DONE ||
                event?.keyCode == KeyEvent.KEYCODE_ENTER
            if (entered) {
                load(address.text.toString())
                address.clearFocus()
                hideKeyboard()
            }
            entered
        }
        // At rest the bar shows the host; the moment it is touched it shows the
        // whole address, because that is the thing being edited.
        address.setOnFocusChangeListener { _, focused ->
            if (focused) {
                web.url?.let { address.setText(it) }
                address.selectAll()
            } else {
                address.setText(Omnibox.display(web.url))
            }
        }

        reload.setOnClickListener { if (loading) web.stopLoading() else web.reload() }
        findViewById<ImageButton>(R.id.install).setOnClickListener { installCurrentPage() }
        findViewById<ImageButton>(R.id.menu).setOnClickListener { showMenu(it) }

        refresh.setOnRefreshListener { web.reload() }
        // Same rule as the site-app shell: hands off unless the document really
        // is scrollable and really is at its top.
        refresh.setOnChildScrollUpCallback { _, _ -> web.scrollY > 0 || !web.canScrollVertically(1) }

        web.webViewClient = object : WebViewClient() {
            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                loading = true
                reload.setImageResource(R.drawable.ic_stop)
                reload.contentDescription = getString(R.string.action_stop)
                if (!address.hasFocus()) address.setText(Omnibox.display(url))
                startPage.visibility = View.GONE
            }

            override fun onPageFinished(view: WebView, url: String) {
                loading = false
                reload.setImageResource(R.drawable.ic_reload)
                reload.contentDescription = getString(R.string.action_reload)
                refresh.isRefreshing = false
                progress.visibility = View.GONE
                if (!address.hasFocus()) address.setText(Omnibox.display(url))
                web.evaluateJavascript(PasswordForms.watchScript(bridgeName), null)
                web.evaluateJavascript(Printing.windowPrintShim(bridgeName), null)
                fillSavedPassword()
            }

            /**
             * Links that belong to another app. A browser is the one place a
             * `whatsapp://` or `intent://` link is most likely to be tapped, so
             * this is the same handoff the installed apps use - except that a
             * browser has no site of its own, so every https link is a
             * candidate for the app that owns it.
             */
            override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest): Boolean {
                val url = request.url.toString()
                return when (val outcome = ExternalLinks.open(this@BrowserActivity, url, ownHost = null)) {
                    is ExternalLinks.Outcome.Ignore -> false
                    is ExternalLinks.Outcome.LoadInstead -> {
                        web.loadUrl(outcome.url)
                        true
                    }
                    is ExternalLinks.Outcome.Handled -> {
                        if (!outcome.opened) {
                            Snackbar.make(web, R.string.no_app_for_link, Snackbar.LENGTH_SHORT).show()
                        }
                        true
                    }
                }
            }
        }

        web.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress.progress = newProgress
                progress.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
            }

            override fun onReceivedTitle(view: WebView, title: String?) {
                pageTitle = title
            }

            /**
             * Camera and microphone. A browser has no manifest to check, so the
             * question goes to the person: this site, these devices, now.
             */
            override fun onPermissionRequest(request: PermissionRequest) {
                val wanted = request.resources.mapNotNull {
                    when (it) {
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
                        else -> null
                    }
                }
                if (wanted.size != request.resources.size) {
                    request.deny()
                    return
                }
                confirm(request.origin.host.orEmpty(), R.string.ask_capture) { allowed ->
                    if (!allowed) {
                        request.deny()
                        return@confirm
                    }
                    askThenRun(wanted) { granted ->
                        if (granted) request.grant(request.resources) else request.deny()
                    }?.let { pendingWeb = request }
                }
            }

            override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
                confirm(Uri.parse(origin).host ?: origin, R.string.ask_location) { allowed ->
                    if (!allowed) {
                        callback.invoke(origin, false, false)
                        return@confirm
                    }
                    askThenRun(listOf(Manifest.permission.ACCESS_FINE_LOCATION)) { granted ->
                        callback.invoke(origin, granted, false)
                    }?.let {
                        pendingGeoOrigin = origin
                        pendingGeoCallback = callback
                    }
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

        web.setDownloadListener { url, userAgent, disposition, mimeType, _ ->
            download(url, userAgent, disposition, mimeType)
        }
    }

    /* ------------------------------------------------------------- actions */

    /** Load what was typed, which may well have been words rather than an address. */
    private fun load(typed: String) {
        val url = Omnibox.resolve(typed)
        startPage.visibility = View.GONE
        address.setText(Omnibox.display(url))
        web.loadUrl(url)
    }

    private fun showStartPage() {
        startPage.visibility = View.VISIBLE
        address.requestFocus()
    }

    /**
     * The button this browser exists for.
     *
     * If the site on screen is already installed there is nothing to install -
     * open the app, which is what someone tapping it wants anyway.
     */
    private fun installCurrentPage() {
        val url = web.url
        if (!Omnibox.installable(url)) {
            Snackbar.make(web, R.string.nothing_to_install, Snackbar.LENGTH_SHORT).show()
            return
        }
        alreadyInstalled(url!!)?.let { existing ->
            startActivity(SiteAppActivity.intentFor(this, existing))
            return
        }
        if (Registry.freeSlot(this) == null) {
            Snackbar.make(web, getString(R.string.slots_full, Registry.SLOTS), Snackbar.LENGTH_LONG).show()
            return
        }
        InstallDialog.show(this, url, pageTitle) { answer -> install(answer) }
    }

    private fun install(answer: InstallDialog.Answer) {
        val progressBar = Snackbar.make(web, R.string.installing, Snackbar.LENGTH_INDEFINITE).also { it.show() }
        work.execute {
            val result = runCatching { Installer.install(this, answer.url, answer.overrides) }
            runOnUiThread {
                progressBar.dismiss()
                result.onSuccess { record ->
                    // Sign-in details typed into the dialog belong to the new
                    // app, not to browsing: they go into its own store.
                    val signIn = answer.signIn
                    if (signIn.password.isNotEmpty()) {
                        Credentials.save(
                            this,
                            record.id,
                            record.manifest.startUrl,
                            signIn.username,
                            signIn.password,
                            signIn.autoSubmit,
                        )
                    }
                    // Prefer the widget: it is the only home-screen icon Android
                    // will draw without stamping SiteApp's badge on it.
                    if (!SiteAppWidget.requestPin(this, record)) Installer.pinToHomeScreen(this, record)
                    Snackbar.make(web, getString(R.string.installed, record.manifest.name), Snackbar.LENGTH_LONG)
                        .setAction(R.string.action_open) { startActivity(SiteAppActivity.intentFor(this, record)) }
                        .show()
                }.onFailure { error ->
                    val message = when (error) {
                        is Installer.SlotsFullException -> getString(R.string.slots_full, Registry.SLOTS)
                        else -> error.message ?: getString(R.string.install_failed)
                    }
                    Snackbar.make(web, message, Snackbar.LENGTH_LONG).show()
                }
            }
        }
    }

    /**
     * An installed app for the site on screen, if there is one. Matched on host
     * rather than on the whole URL: an app installed at a site's front door is
     * still that site's app when you are three pages deep into it.
     */
    private fun alreadyInstalled(url: String): AppRecord? {
        val host = runCatching { Uri.parse(url).host }.getOrNull() ?: return null
        return Registry.all(this).firstOrNull { it.manifest.host.equals(host, ignoreCase = true) }
    }

    private fun showMenu(anchor: View) {
        val menu = PopupMenu(this, anchor)
        val hasPage = Omnibox.installable(web.url)
        menu.menu.add(0, MENU_FORWARD, 0, R.string.action_forward).isEnabled = web.canGoForward()
        menu.menu.add(0, MENU_PRINT, 0, R.string.action_print).isEnabled = hasPage
        menu.menu.add(0, MENU_SHARE, 0, R.string.action_share).isEnabled = hasPage
        menu.menu.add(0, MENU_COPY, 0, R.string.action_copy_link).isEnabled = hasPage
        menu.menu.add(0, MENU_EXTERNAL, 0, R.string.action_open_elsewhere).isEnabled = hasPage
        menu.menu.add(
            0,
            MENU_DESKTOP,
            0,
            if (desktopSite) R.string.action_mobile_site else R.string.action_desktop_site,
        ).isEnabled = hasPage
        menu.menu.add(0, MENU_APPS, 0, R.string.action_my_apps)
        menu.menu.add(0, MENU_CLEAR, 0, R.string.action_clear_browsing)
        menu.setOnMenuItemClickListener { item ->
            when (item.itemId) {
                MENU_FORWARD -> web.goForward()
                MENU_PRINT -> printPage()
                MENU_SHARE -> share()
                MENU_COPY -> copyLink()
                MENU_EXTERNAL -> openElsewhere()
                MENU_DESKTOP -> toggleDesktopSite()
                MENU_APPS -> openLauncher()
                MENU_CLEAR -> confirmClear()
            }
            true
        }
        menu.show()
    }

    private fun openLauncher() {
        startActivity(
            Intent(this, LauncherActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
        )
    }

    /** The page, on paper or as a PDF - Android's print dialog decides which. */
    private fun printPage() {
        Printing.print(this, web, pageTitle ?: Omnibox.display(web.url))
    }

    private fun share() {
        val url = web.url ?: return
        startActivity(
            Intent.createChooser(
                Intent(Intent.ACTION_SEND).apply {
                    type = "text/plain"
                    putExtra(Intent.EXTRA_SUBJECT, pageTitle.orEmpty())
                    putExtra(Intent.EXTRA_TEXT, url)
                },
                getString(R.string.action_share),
            ),
        )
    }

    private fun copyLink() {
        val url = web.url ?: return
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText(pageTitle.orEmpty(), url))
        Snackbar.make(web, R.string.link_copied, Snackbar.LENGTH_SHORT).show()
    }

    /** Hand the page to whatever else can open it - never back to ourselves. */
    private fun openElsewhere() {
        val url = web.url ?: return
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
        val others = packageManager.queryIntentActivities(intent, 0)
            .filter { it.activityInfo.packageName != packageName }
        if (others.isEmpty()) {
            Snackbar.make(web, R.string.no_browser, Snackbar.LENGTH_SHORT).show()
            return
        }
        startActivity(Intent.createChooser(intent, getString(R.string.action_open_elsewhere)))
    }

    private fun toggleDesktopSite() {
        desktopSite = !desktopSite
        web.settings.userAgentString = if (desktopSite) DESKTOP_UA else mobileUserAgent
        web.reload()
    }

    private fun confirmClear() {
        AlertDialog.Builder(this)
            .setTitle(R.string.clear_title)
            .setMessage(R.string.clear_body)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.action_clear_browsing) { _, _ ->
                CookieManager.getInstance().removeAllCookies(null)
                WebStorage.getInstance().deleteAllData()
                Credentials.forget(this, PASSWORD_STORE)
                web.clearCache(true)
                web.clearHistory()
                web.loadUrl("about:blank")
                pageTitle = null
                address.setText("")
                showStartPage()
                Snackbar.make(web, R.string.cleared, Snackbar.LENGTH_SHORT).show()
            }
            .show()
    }

    private fun download(url: String, userAgent: String?, disposition: String?, mimeType: String?) {
        // A file the page built for itself has to be asked for; nothing else
        // on the phone can read a blob: URL.
        if (transfer.handles(url)) {
            Snackbar.make(web, R.string.viewer_preparing, Snackbar.LENGTH_SHORT).show()
            transfer.open(url, FileKind.nameFor(url, disposition, pageTitle ?: "document"), mimeType)
            return
        }
        // A PDF is not really a download - it is a document somebody wants to
        // read. Show it, with print and share, and let them save it from there
        // if they actually want a copy.
        if (FileKind.previewable(url, mimeType) && (url.startsWith("http://") || url.startsWith("https://"))) {
            startActivity(
                FileViewerActivity.intentFor(this, url, FileKind.nameFor(url, disposition), mimeType),
            )
            return
        }
        val name = URLUtil.guessFileName(url, disposition, mimeType)
        val request = runCatching {
            DownloadManager.Request(Uri.parse(url)).apply {
                setMimeType(mimeType)
                setTitle(name)
                addRequestHeader("User-Agent", userAgent ?: web.settings.userAgentString)
                addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            }
        }.getOrNull()
        // blob: and data: downloads have no address the download manager can
        // fetch, and there is nothing useful to do about that from out here.
        if (request == null) {
            Toast.makeText(this, R.string.download_unsupported, Toast.LENGTH_SHORT).show()
            return
        }
        runCatching {
            (getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager).enqueue(request)
            Snackbar.make(web, getString(R.string.downloading, name), Snackbar.LENGTH_LONG).show()
        }.onFailure {
            Toast.makeText(this, R.string.download_unsupported, Toast.LENGTH_SHORT).show()
        }
    }

    /* ------------------------------------------------------------ passwords */

    /**
     * Browsing keeps its own passwords, filed under [PASSWORD_STORE] rather
     * than under any installed app - the same separation as its cookies. A
     * login typed here does not appear inside an installed app, and clearing
     * browsing data takes these with it and leaves the apps' alone.
     */
    private fun offerToSavePassword(username: String, password: String) {
        val url = web.url ?: return
        val origin = Credentials.originOf(url) ?: return
        if (Credentials.isNever(this, PASSWORD_STORE, url)) return
        val existing = Credentials.find(this, PASSWORD_STORE, url)
        if (existing != null && existing.password == password && existing.username == username) return
        if (askingToSave) return
        askingToSave = true

        val message = if (existing != null) R.string.password_update else R.string.password_save
        AlertDialog.Builder(this)
            .setMessage(getString(message, if (username.isEmpty()) origin else username, origin))
            .setOnDismissListener { askingToSave = false }
            .setNeutralButton(R.string.password_never) { _, _ -> Credentials.never(this, PASSWORD_STORE, url) }
            .setNegativeButton(R.string.password_not_now, null)
            .setPositiveButton(R.string.password_save_confirm) { _, _ ->
                if (!Credentials.save(this, PASSWORD_STORE, url, username, password)) {
                    Toast.makeText(this, R.string.password_no_keystore, Toast.LENGTH_LONG).show()
                }
            }
            .show()
    }

    private fun fillSavedPassword() {
        val login = Credentials.find(this, PASSWORD_STORE, web.url) ?: return
        web.evaluateJavascript(PasswordForms.fillScript(login.username, login.password, login.autoSubmit), null)
    }

    /* ------------------------------------------------------------ plumbing */

    /** "example.com wants to use your camera" - asked once, per request. */
    private fun confirm(host: String, bodyRes: Int, then: (Boolean) -> Unit) {
        AlertDialog.Builder(this)
            .setMessage(getString(bodyRes, host))
            .setNegativeButton(R.string.deny) { _, _ -> then(false) }
            .setPositiveButton(R.string.allow) { _, _ -> then(true) }
            .setOnCancelListener { then(false) }
            .show()
    }

    /** @return null when Android already granted everything and [then] has run. */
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

    private fun hideKeyboard() {
        val manager = getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
        manager.hideSoftInputFromWindow(address.windowToken, 0)
    }

    private val mobileUserAgent: String by lazy { WebSettings.getDefaultUserAgent(this) }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        if (::web.isInitialized) web.saveState(outState)
    }

    override fun onDestroy() {
        work.shutdownNow()
        if (::web.isInitialized) web.destroy()
        super.onDestroy()
    }

    companion object {
        /** Browsing's own password store, kept apart from every installed app. */
        private const val PASSWORD_STORE = "browser"

        private const val MENU_FORWARD = 1
        private const val MENU_SHARE = 2
        private const val MENU_COPY = 3
        private const val MENU_EXTERNAL = 4
        private const val MENU_DESKTOP = 5
        private const val MENU_APPS = 6
        private const val MENU_CLEAR = 7
        private const val MENU_PRINT = 8

        /** What "Desktop site" means: a UA with neither Android nor Mobile in it. */
        private const val DESKTOP_UA =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"

        fun intentFor(context: Context, url: String? = null): Intent =
            Intent(context, BrowserActivity::class.java).apply {
                if (url != null) data = Uri.parse(url)
            }
    }
}
