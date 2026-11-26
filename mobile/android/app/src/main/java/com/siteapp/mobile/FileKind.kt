package com.siteapp.mobile

import java.util.Locale

/**
 * What kind of file is at the end of this link, and can we show it ourselves?
 *
 * A WebView renders HTML and images and nothing else. A PDF - which is what an
 * invoice, a payslip, a delivery note and a report all are - gets handed to the
 * download manager, and the person is left hunting through Files for it. That
 * is the gap [FileViewerActivity] fills, and this decides what goes there.
 *
 * The MIME type is believed first, because a server that bothers to send one is
 * more reliable than a URL; the extension is the fallback for the servers that
 * do not. Kept free of Android types so it can be tested on the JVM.
 */
object FileKind {

    enum class Kind { PDF, IMAGE, OTHER }

    private val IMAGE_EXTENSIONS = setOf("png", "jpg", "jpeg", "gif", "webp", "bmp", "heic", "heif")

    fun of(url: String?, mimeType: String? = null): Kind {
        val mime = mimeType?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (mime.startsWith("application/pdf") || mime.startsWith("application/x-pdf")) return Kind.PDF
        if (mime.startsWith("image/") && !mime.startsWith("image/svg")) return Kind.IMAGE
        // A generic type tells us nothing - octet-stream is what a server says
        // when it has not been configured, so fall through to the extension.
        if (mime.isNotEmpty() && mime != "application/octet-stream" && mime != "binary/octet-stream") {
            return Kind.OTHER
        }
        return when (extensionOf(url)) {
            "pdf" -> Kind.PDF
            in IMAGE_EXTENSIONS -> Kind.IMAGE
            else -> Kind.OTHER
        }
    }

    /** Can this be shown in the viewer rather than dropped in Downloads? */
    fun previewable(url: String?, mimeType: String? = null) = of(url, mimeType) != Kind.OTHER

    /** The extension, without the query string or fragment that follows it. */
    fun extensionOf(url: String?): String {
        val text = url.orEmpty().substringBefore('#').substringBefore('?')
        val name = text.substringAfterLast('/', text)
        if (!name.contains('.')) return ""
        return name.substringAfterLast('.').lowercase(Locale.ROOT).take(8)
    }

    /**
     * What to call the file. Content-Disposition wins when the server sent one,
     * because that is the name it meant; otherwise the last path segment, and
     * failing that something rather than nothing.
     */
    fun nameFor(url: String?, disposition: String? = null, fallback: String = "file"): String {
        fromDisposition(disposition)?.let { return sanitise(it, fallback) }
        val path = url.orEmpty().substringBefore('#').substringBefore('?')
        val last = path.substringAfterLast('/', "")
        if (last.isNotBlank()) return sanitise(last, fallback)
        val extension = extensionOf(url)
        return if (extension.isEmpty()) fallback else "$fallback.$extension"
    }

    private fun fromDisposition(disposition: String?): String? {
        val text = disposition.orEmpty()
        if (text.isBlank()) return null
        // filename*=UTF-8''name.pdf is the encoded form, and it wins when present.
        Regex("""filename\*\s*=\s*[^']*'[^']*'([^;]+)""", RegexOption.IGNORE_CASE)
            .find(text)?.groupValues?.get(1)?.let { encoded ->
                return runCatching { java.net.URLDecoder.decode(encoded.trim(), "UTF-8") }.getOrNull()
            }
        return Regex("""filename\s*=\s*"?([^";]+)"?""", RegexOption.IGNORE_CASE)
            .find(text)?.groupValues?.get(1)?.trim()
    }

    /** A name the filesystem will accept, and that is not a path of its own. */
    private fun sanitise(name: String, fallback: String): String {
        val clean = name.substringAfterLast('/').substringAfterLast('\\')
            .replace(Regex("""[\\/:*?"<>|]"""), "_")
            .trim()
            .take(120)
        return clean.ifBlank { fallback }
    }
}
