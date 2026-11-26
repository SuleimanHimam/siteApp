package com.siteapp.mobile

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.appbar.MaterialToolbar
import com.google.android.material.snackbar.Snackbar
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors

/**
 * Showing a file instead of dropping it in Downloads.
 *
 * A WebView renders HTML and images and nothing else, so every PDF a site
 * offers - the invoice, the payslip, the delivery note - used to become a
 * download notification and a hunt through the Files app. This opens it: the
 * pages, in order, with print and share.
 *
 * The file is fetched with the WebView's own cookies, because the interesting
 * documents are behind a login. It lands in the cache directory, which the
 * system is free to clear later; **Save** puts a copy somewhere permanent.
 */
class FileViewerActivity : AppCompatActivity() {

    private lateinit var toolbar: MaterialToolbar
    private lateinit var pages: RecyclerView
    private lateinit var image: ImageView
    private lateinit var status: TextView
    private lateinit var progress: View

    private val work = Executors.newSingleThreadExecutor()
    private var file: File? = null
    private var fileName: String = "file"
    private var kind: FileKind.Kind = FileKind.Kind.OTHER

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_file_viewer)

        toolbar = findViewById(R.id.toolbar)
        pages = findViewById(R.id.pages)
        image = findViewById(R.id.image)
        status = findViewById(R.id.status)
        progress = findViewById(R.id.progress)

        pages.layoutManager = LinearLayoutManager(this)
        toolbar.setNavigationOnClickListener { finish() }
        toolbar.setOnMenuItemClickListener { item ->
            when (item.itemId) {
                R.id.action_print -> printIt()
                R.id.action_share -> shareIt()
                R.id.action_save -> saveIt()
                R.id.action_open_with -> openWith()
            }
            true
        }

        // Three ways in: a link inside one of our own apps, a file another app
        // shared to us, and a file another app asked us to open.
        val url = intent.getStringExtra(EXTRA_URL)
        val local = intent.getStringExtra(EXTRA_FILE)
        val handed = handedToUs()
        when {
            local != null -> openLocal(File(local))
            !url.isNullOrBlank() -> {
                fileName = intent.getStringExtra(EXTRA_NAME)
                    ?: FileKind.nameFor(url, fallback = getString(R.string.viewer_untitled))
                kind = FileKind.of(url, intent.getStringExtra(EXTRA_MIME))
                toolbar.title = fileName
                fetch(url)
            }
            handed != null -> openShared(handed)
            else -> finish()
        }
    }

    /**
     * A file already on this phone, pulled out of a page that generated it -
     * see [FileTransfer]. Nothing to fetch; it is here.
     */
    private fun openLocal(source: File) {
        fileName = intent.getStringExtra(EXTRA_NAME) ?: source.name
        kind = FileKind.of(fileName, intent.getStringExtra(EXTRA_MIME))
        toolbar.title = fileName
        file = source
        when (kind) {
            FileKind.Kind.PDF -> showPdf(source)
            FileKind.Kind.IMAGE -> showImage(source)
            FileKind.Kind.OTHER -> offerToShare()
        }
    }

    /**
     * A file we cannot draw - a spreadsheet, an archive, a Word document.
     *
     * The file is on the phone by this point, so the useful thing is the share
     * sheet: WhatsApp, the file manager, mail, whatever is installed. An error
     * message would be a dead end when the document is sitting right there.
     */
    private fun offerToShare() {
        progress.visibility = View.GONE
        status.visibility = View.VISIBLE
        status.text = getString(R.string.viewer_cannot_show, fileName)
        openWith()
    }

    /** The file another app shared with us, or asked us to open. */
    private fun handedToUs(): Uri? = when (intent?.action) {
        Intent.ACTION_VIEW -> intent.data
        Intent.ACTION_SEND -> {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM) as? Uri
        }
        else -> null
    }

    override fun onDestroy() {
        work.shutdownNow()
        super.onDestroy()
    }

    /* ---------------------------------------------------------- the file */

    /**
     * A file from another app - a PDF shared out of a mail client, or one
     * tapped in a file manager.
     *
     * The URI is somebody else's, readable only for as long as this activity
     * holds the grant, so it is copied into our own cache first. That is also
     * what makes Print, Share and Save work identically afterwards, whether the
     * document arrived from a website or from WhatsApp.
     */
    private fun openShared(source: Uri) {
        val type = intent.type ?: contentResolver.getType(source)
        fileName = displayName(source) ?: FileKind.nameFor(source.toString(), fallback = getString(R.string.viewer_untitled))
        kind = FileKind.of(fileName, type)
        toolbar.title = fileName
        showProgress(getString(R.string.viewer_opening))

        work.execute {
            val result = runCatching {
                val target = File(cacheDir, "viewer").apply { mkdirs() }.let { File(it, fileName) }
                contentResolver.openInputStream(source).use { input ->
                    requireNotNull(input) { getString(R.string.viewer_failed) }
                    FileOutputStream(target).use { output -> input.copyTo(output) }
                }
                target
            }
            runOnUiThread {
                result.onSuccess { copied ->
                    file = copied
                    when (kind) {
                        FileKind.Kind.PDF -> showPdf(copied)
                        FileKind.Kind.IMAGE -> showImage(copied)
                        // Something we cannot draw: the file is here, so offer
                        // it to the apps that can, rather than showing an
                        // empty screen or an error.
                        FileKind.Kind.OTHER -> offerToShare()
                    }
                }.onFailure { error ->
                    showMessage(error.message ?: getString(R.string.viewer_failed))
                }
            }
        }
    }

    /** What the sending app calls the file, if it says. */
    private fun displayName(source: Uri): String? {
        if (source.scheme == "file") return source.lastPathSegment
        val projection = arrayOf(android.provider.OpenableColumns.DISPLAY_NAME)
        return runCatching {
            contentResolver.query(source, projection, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst()) return@use null
                val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
                if (index < 0) null else cursor.getString(index)
            }
        }.getOrNull()?.let { FileKind.nameFor(it, fallback = getString(R.string.viewer_untitled)) }
    }

    private fun fetch(url: String) {
        showProgress(getString(R.string.viewer_opening))
        work.execute {
            val result = runCatching {
                val cookies = android.webkit.CookieManager.getInstance().getCookie(url)
                val headers = buildMap {
                    if (!cookies.isNullOrBlank()) put("Cookie", cookies)
                }
                val bytes = Discovery.fetchBytes(url, headers)
                // The cache is the right home: this is a copy of something that
                // lives on a server, and Android may reclaim it whenever it likes.
                val target = File(cacheDir, "viewer").apply { mkdirs() }
                    .let { File(it, fileName) }
                FileOutputStream(target).use { it.write(bytes) }
                target
            }
            runOnUiThread {
                result.onSuccess { downloaded ->
                    file = downloaded
                    when (kind) {
                        FileKind.Kind.PDF -> showPdf(downloaded)
                        FileKind.Kind.IMAGE -> showImage(downloaded)
                        FileKind.Kind.OTHER -> offerToShare()
                    }
                }.onFailure { error ->
                    showMessage(error.message ?: getString(R.string.viewer_failed))
                }
            }
        }
    }

    /* -------------------------------------------------------- rendering */

    /**
     * Render every page to a bitmap at the screen's width.
     *
     * PdfRenderer only allows one page open at a time, so pages are rendered
     * on demand as the list scrolls rather than all at once - a fifty-page
     * report would otherwise be fifty full-screen bitmaps in memory.
     */
    private fun showPdf(source: File) {
        val descriptor = runCatching {
            ParcelFileDescriptor.open(source, ParcelFileDescriptor.MODE_READ_ONLY)
        }.getOrNull()
        val renderer = descriptor?.let { runCatching { PdfRenderer(it) }.getOrNull() }
        if (renderer == null) {
            showMessage(getString(R.string.viewer_not_a_pdf))
            return
        }
        progress.visibility = View.GONE
        status.visibility = View.GONE
        pages.visibility = View.VISIBLE
        pages.adapter = PageAdapter(renderer)
        toolbar.subtitle = resources.getQuantityString(R.plurals.viewer_pages, renderer.pageCount, renderer.pageCount)
    }

    private inner class PageAdapter(private val renderer: PdfRenderer) :
        RecyclerView.Adapter<PageAdapter.Holder>() {

        inner class Holder(val view: ImageView) : RecyclerView.ViewHolder(view)

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder {
            val view = ImageView(parent.context).apply {
                layoutParams = RecyclerView.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT,
                )
                adjustViewBounds = true
                setBackgroundColor(Color.WHITE)
                val margin = (8 * resources.displayMetrics.density).toInt()
                setPadding(0, margin, 0, margin)
            }
            return Holder(view)
        }

        override fun getItemCount() = renderer.pageCount

        override fun onBindViewHolder(holder: Holder, position: Int) {
            val width = pages.width.takeIf { it > 0 } ?: resources.displayMetrics.widthPixels
            val bitmap = runCatching {
                synchronized(renderer) {
                    renderer.openPage(position).use { page ->
                        val height = (width.toFloat() / page.width * page.height).toInt().coerceAtLeast(1)
                        Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { bitmap ->
                            bitmap.eraseColor(Color.WHITE)
                            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        }
                    }
                }
            }.getOrNull()
            holder.view.setImageBitmap(bitmap)
        }
    }

    private fun showImage(source: File) {
        val bitmap = runCatching { android.graphics.BitmapFactory.decodeFile(source.path) }.getOrNull()
        if (bitmap == null) {
            showMessage(getString(R.string.viewer_failed))
            return
        }
        progress.visibility = View.GONE
        status.visibility = View.GONE
        image.visibility = View.VISIBLE
        image.setImageBitmap(bitmap)
    }

    private fun showProgress(message: String) {
        progress.visibility = View.VISIBLE
        status.visibility = View.VISIBLE
        status.text = message
    }

    private fun showMessage(message: String) {
        progress.visibility = View.GONE
        status.visibility = View.VISIBLE
        status.text = message
    }

    /* ---------------------------------------------------------- actions */

    /**
     * Hand the document to Android's print service, which draws the preview,
     * the page range and the printer picker. A PDF needs no rendering for
     * this - the print system speaks PDF natively, so the adapter below simply
     * hands over the bytes.
     */
    private fun printIt() {
        val source = file ?: return
        val manager = getSystemService(PRINT_SERVICE) as? PrintManager ?: return
        when (kind) {
            FileKind.Kind.PDF -> manager.print(fileName, PdfPrintAdapter(source, fileName), null)
            else -> {
                // An image is drawn onto the page by the framework's own helper.
                val bitmap = runCatching { android.graphics.BitmapFactory.decodeFile(source.path) }.getOrNull()
                if (bitmap == null) {
                    Snackbar.make(toolbar, R.string.viewer_failed, Snackbar.LENGTH_SHORT).show()
                    return
                }
                androidx.print.PrintHelper(this).apply {
                    scaleMode = androidx.print.PrintHelper.SCALE_MODE_FIT
                }.printBitmap(fileName, bitmap)
            }
        }
    }

    private fun shareIt() {
        val uri = shareUri() ?: return
        runCatching {
            startActivity(
            Intent.createChooser(
                Intent(Intent.ACTION_SEND).apply {
                    type = mimeType()
                    putExtra(Intent.EXTRA_STREAM, uri)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                },
                getString(R.string.action_share),
            ),
        )
        }.onFailure { Snackbar.make(toolbar, R.string.no_app_for_link, Snackbar.LENGTH_SHORT).show() }
    }

    /**
     * Hand the file to another app to open.
     *
     * If nothing on the phone claims that type - which is common for anything
     * that is not a PDF or an image - fall back to the share sheet, where
     * WhatsApp, the file manager, mail and the rest are all waiting. Telling
     * somebody "no app can open this" while the file sits on their phone is
     * a dead end; offering to send it somewhere is not.
     */
    private fun openWith() {
        val uri = shareUri() ?: return
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mimeType())
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val canOpen = packageManager.queryIntentActivities(intent, 0).isNotEmpty()
        if (!canOpen) {
            shareIt()
            return
        }
        runCatching { startActivity(Intent.createChooser(intent, getString(R.string.action_open_elsewhere))) }
            .onFailure { shareIt() }
    }

    /** Copy out of the cache, which Android may clear, into Downloads, which it will not. */
    private fun saveIt() {
        val source = file ?: return
        work.execute {
            val result = runCatching {
                val downloads = android.os.Environment
                    .getExternalStoragePublicDirectory(android.os.Environment.DIRECTORY_DOWNLOADS)
                downloads.mkdirs()
                val target = uniqueIn(downloads, fileName)
                source.copyTo(target, overwrite = false)
                // Otherwise it does not appear in Files or the Downloads app
                // until something else happens to rescan the folder.
                android.media.MediaScannerConnection.scanFile(this, arrayOf(target.path), null, null)
                target
            }
            runOnUiThread {
                result.onSuccess {
                    Snackbar.make(toolbar, getString(R.string.viewer_saved, it.name), Snackbar.LENGTH_LONG).show()
                }.onFailure {
                    Snackbar.make(toolbar, R.string.viewer_save_failed, Snackbar.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun uniqueIn(directory: File, name: String): File {
        var candidate = File(directory, name)
        if (!candidate.exists()) return candidate
        val stem = name.substringBeforeLast('.', name)
        val extension = name.substringAfterLast('.', "")
        var index = 2
        while (candidate.exists() && index < 1000) {
            val suffix = if (extension.isEmpty()) "" else ".$extension"
            candidate = File(directory, "$stem ($index)$suffix")
            index += 1
        }
        return candidate
    }

    /** A content:// URI, because a file:// one is refused by every other app. */
    private fun shareUri(): Uri? {
        val source = file ?: return null
        return runCatching {
            FileProvider.getUriForFile(this, "$packageName.files", source)
        }.getOrNull()
    }

    /**
     * The type to hand other apps. A share sheet given a real type shows the
     * apps that can do something useful with the file; the wildcard type shows
     * everything, and so recommends nothing.
     */
    private fun mimeType(): String = when (kind) {
        FileKind.Kind.PDF -> "application/pdf"
        FileKind.Kind.IMAGE -> "image/*"
        FileKind.Kind.OTHER -> {
            val extension = FileKind.extensionOf(fileName)
            android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
                ?: intent.getStringExtra(EXTRA_MIME)
                ?: "*/*"
        }
    }

    /**
     * Hands an existing PDF to the print system unchanged.
     *
     * The framework's print pipeline already speaks PDF, so there is nothing to
     * lay out or draw: the whole job is copying the file to the descriptor the
     * printer gave us.
     */
    private class PdfPrintAdapter(private val source: File, private val name: String) : PrintDocumentAdapter() {

        override fun onLayout(
            oldAttributes: PrintAttributes?,
            newAttributes: PrintAttributes?,
            cancellationSignal: CancellationSignal?,
            callback: LayoutResultCallback,
            extras: Bundle?,
        ) {
            if (cancellationSignal?.isCanceled == true) {
                callback.onLayoutCancelled()
                return
            }
            val info = PrintDocumentInfo.Builder(name)
                .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
                .setPageCount(PrintDocumentInfo.PAGE_COUNT_UNKNOWN)
                .build()
            callback.onLayoutFinished(info, true)
        }

        override fun onWrite(
            pageRanges: Array<out PageRange>?,
            destination: ParcelFileDescriptor,
            cancellationSignal: CancellationSignal?,
            callback: WriteResultCallback,
        ) {
            runCatching {
                source.inputStream().use { input ->
                    FileOutputStream(destination.fileDescriptor).use { output -> input.copyTo(output) }
                }
            }.onSuccess {
                callback.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
            }.onFailure { error ->
                callback.onWriteFailed(error.message)
            }
        }
    }

    companion object {
        const val EXTRA_URL = "com.siteapp.mobile.VIEWER_URL"
        const val EXTRA_FILE = "com.siteapp.mobile.VIEWER_FILE"
        const val EXTRA_NAME = "com.siteapp.mobile.VIEWER_NAME"
        const val EXTRA_MIME = "com.siteapp.mobile.VIEWER_MIME"

        /** A file already on the phone - pulled out of a page, or written by us. */
        fun intentForFile(context: android.content.Context, file: File, name: String?, mimeType: String?): Intent =
            Intent(context, FileViewerActivity::class.java).apply {
                putExtra(EXTRA_FILE, file.absolutePath)
                if (name != null) putExtra(EXTRA_NAME, name)
                if (mimeType != null) putExtra(EXTRA_MIME, mimeType)
            }

        fun intentFor(context: android.content.Context, url: String, name: String?, mimeType: String?): Intent =
            Intent(context, FileViewerActivity::class.java).apply {
                putExtra(EXTRA_URL, url)
                if (name != null) putExtra(EXTRA_NAME, name)
                if (mimeType != null) putExtra(EXTRA_MIME, mimeType)
            }
    }
}
