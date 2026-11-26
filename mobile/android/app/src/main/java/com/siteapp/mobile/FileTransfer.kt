package com.siteapp.mobile

import android.app.Activity
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import java.io.File
import java.util.UUID

/**
 * Getting a file out of the page and onto the phone.
 *
 * Plenty of web apps do not link to a PDF at all - they build one in the
 * browser and hand it over as a `blob:` URL, which exists only inside that
 * page. Android cannot fetch one, no app can open one, and the download
 * manager refuses it, so "print" or "download" in those apps ended with
 * *No app on this phone can open that link*. The file was never on the phone
 * to begin with.
 *
 * So it is asked for: the page reads its own blob, base64-encodes it, and posts
 * it back through the bridge in chunks. `data:` URLs need no page at all - they
 * carry their bytes with them - and are decoded here directly.
 *
 * Guards, because this is a bridge a website can see:
 *   - a transfer only proceeds if it quotes the token we generated when *we*
 *     started it, so a page cannot push a file at us unprompted;
 *   - it is capped, so a page cannot fill the phone's storage;
 *   - the result lands in the viewer's own cache folder and nowhere else.
 */
class FileTransfer(
    private val activity: Activity,
    private val web: WebView,
    private val onReady: (File, String, String?) -> Unit,
    private val onFailed: () -> Unit,
) {

    /** Random per instance: one less thing for an embedded page to guess. */
    val bridgeName: String = "siteappFiles_" + UUID.randomUUID().toString().replace("-", "")

    val bridge = Bridge()

    private var token: String? = null
    private var pendingName: String = "file"
    private var pendingMime: String? = null
    private var buffer = StringBuilder()

    /** Is this a URL only the page itself can read? */
    fun handles(url: String) = url.startsWith("blob:") || url.startsWith("data:")

    /**
     * Fetch [url] and hand the result to `onReady`.
     * @return false when this is an ordinary URL somebody else should fetch.
     */
    fun open(url: String, name: String?, mime: String?): Boolean {
        if (!handles(url)) return false
        pendingMime = mime
        pendingName = name ?: FileKind.nameFor(url, fallback = "document")

        if (url.startsWith("data:")) {
            // data:[<mime>][;base64],<data> - everything needed is in the URL.
            val header = url.substringBefore(',', "")
            val body = url.substringAfter(',', "")
            val declared = header.removePrefix("data:").substringBefore(';').takeIf { it.isNotBlank() }
            pendingMime = mime ?: declared
            val bytes = runCatching {
                if (header.contains(";base64", ignoreCase = true)) {
                    Base64.decode(body, Base64.DEFAULT)
                } else {
                    java.net.URLDecoder.decode(body, "UTF-8").toByteArray()
                }
            }.getOrNull()
            if (bytes == null || bytes.size > MAX_BYTES) {
                onFailed()
                return true
            }
            finish(bytes)
            return true
        }

        val id = UUID.randomUUID().toString()
        token = id
        buffer = StringBuilder()
        web.evaluateJavascript(script(id, url), null)
        return true
    }

    /** Ask the page to read its own blob and post it back. */
    private fun script(id: String, url: String): String = """
        (function () {
          var bridge = window.$bridgeName;
          var token = ${PasswordForms.quote(id)};
          try {
            fetch(${PasswordForms.quote(url)})
              .then(function (response) { return response.blob(); })
              .then(function (blob) {
                var reader = new FileReader();
                reader.onloadend = function () {
                  try {
                    var text = String(reader.result || '');
                    var body = text.slice(text.indexOf(',') + 1);
                    bridge.begin(token, blob.type || '', body.length);
                    var size = $CHUNK;
                    for (var at = 0; at < body.length; at += size) {
                      bridge.chunk(token, body.substr(at, size));
                    }
                    bridge.end(token);
                  } catch (err) { bridge.failed(token); }
                };
                reader.onerror = function () { bridge.failed(token); };
                reader.readAsDataURL(blob);
              })
              .catch(function () { bridge.failed(token); });
          } catch (err) {
            try { bridge.failed(token); } catch (ignored) { }
          }
        })();
    """.trimIndent()

    private fun finish(bytes: ByteArray) {
        val target = runCatching {
            val directory = File(activity.cacheDir, "viewer").apply { mkdirs() }
            File(directory, safeName()).also { it.writeBytes(bytes) }
        }.getOrNull()
        activity.runOnUiThread {
            if (target == null) onFailed() else onReady(target, pendingName, pendingMime)
        }
    }

    /**
     * A name with the right extension on it. A blob has no name at all, so
     * without this every generated invoice would be saved as "document" and no
     * app on the phone would know what to do with it.
     */
    private fun safeName(): String {
        val name = FileKind.nameFor(pendingName, fallback = "document")
        if (name.contains('.')) return name
        val extension = when (FileKind.of(null, pendingMime)) {
            FileKind.Kind.PDF -> "pdf"
            FileKind.Kind.IMAGE -> pendingMime?.substringAfterLast('/')?.take(5) ?: "img"
            FileKind.Kind.OTHER -> return name
        }
        return "$name.$extension"
    }

    inner class Bridge {

        @JavascriptInterface
        fun begin(id: String?, mime: String?, length: Int) {
            if (id == null || id != token) return
            if (length > MAX_BASE64) {
                cancel()
                return
            }
            synchronized(this@FileTransfer) {
                buffer = StringBuilder(length.coerceAtLeast(16))
                if (pendingMime.isNullOrBlank() && !mime.isNullOrBlank()) pendingMime = mime
            }
        }

        @JavascriptInterface
        fun chunk(id: String?, part: String?) {
            if (id == null || id != token || part == null) return
            synchronized(this@FileTransfer) {
                if (buffer.length + part.length > MAX_BASE64) {
                    cancel()
                    return
                }
                buffer.append(part)
            }
        }

        @JavascriptInterface
        fun end(id: String?) {
            if (id == null || id != token) return
            val encoded = synchronized(this@FileTransfer) {
                token = null
                buffer.toString().also { buffer = StringBuilder() }
            }
            val bytes = runCatching { Base64.decode(encoded, Base64.DEFAULT) }.getOrNull()
            if (bytes == null || bytes.isEmpty()) activity.runOnUiThread { onFailed() } else finish(bytes)
        }

        @JavascriptInterface
        fun failed(id: String?) {
            if (id == null || id != token) return
            cancel()
            activity.runOnUiThread { onFailed() }
        }
    }

    private fun cancel() {
        synchronized(this) {
            token = null
            buffer = StringBuilder()
        }
    }

    companion object {
        /** 64 MB of file; base64 is a third larger again. */
        private const val MAX_BYTES = 64 * 1024 * 1024
        private const val MAX_BASE64 = (MAX_BYTES / 3) * 4 + 4
        private const val CHUNK = 262144
    }
}
