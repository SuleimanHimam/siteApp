package com.siteapp.mobile

import java.util.Locale

/**
 * What a person meant by what they typed into the address bar.
 *
 * One field has to serve two jobs - go to an address, and search for words -
 * and getting the guess wrong is annoying in both directions: searching for
 * "intranet:8080" is useless, and navigating to "site app" is a DNS error. The
 * rule here is deliberately conservative: it is an address only when it really
 * looks like one, and everything else is a search.
 *
 * Kept free of Android types so it can be tested on the JVM.
 */
object Omnibox {

    /** Where words go when they are not an address. */
    const val SEARCH_URL = "https://duckduckgo.com/?q=%s"

    private val HAS_SCHEME = Regex("""^[a-z][a-z0-9+.-]*://""", RegexOption.IGNORE_CASE)
    private val IPV4_PORT = Regex("""^\d{1,3}(\.\d{1,3}){3}(:\d+)?(/.*)?$""")
    private val HOST_PORT = Regex("""^[^\s/?#@]+\.[a-z]{2,}(:\d+)?([/?#].*)?$""", RegexOption.IGNORE_CASE)
    private val LOCALHOST = Regex("""^localhost(:\d+)?([/?#].*)?$""", RegexOption.IGNORE_CASE)

    /**
     * Turn what was typed into something loadable.
     *
     * @return an http(s) URL, either the address that was meant or a search for
     *   the words that were not.
     */
    fun resolve(typed: String): String {
        val text = typed.trim()
        if (text.isEmpty()) return search("")
        if (HAS_SCHEME.containsMatchIn(text)) {
            // A scheme we cannot show - mailto:, intent:, javascript: - is not
            // ours to load; hand it back as a search rather than guessing.
            return SiteManifest.normaliseUrl(text) ?: search(text)
        }
        if (looksLikeAddress(text)) {
            SiteManifest.normaliseUrl(text)?.let { return it }
        }
        return search(text)
    }

    /** Would this be an address even without a scheme in front of it? */
    fun looksLikeAddress(text: String): Boolean {
        val candidate = text.trim()
        // A space means words. Even a valid host stops being one when someone
        // types it as part of a sentence.
        if (candidate.isEmpty() || candidate.any { it.isWhitespace() }) return false
        return LOCALHOST.matches(candidate) ||
            IPV4_PORT.matches(candidate) ||
            HOST_PORT.matches(candidate)
    }

    fun search(query: String): String =
        SEARCH_URL.format(java.net.URLEncoder.encode(query, "UTF-8"))

    /**
     * The address as it should read in the bar: the host, without the noise
     * that every URL carries and nobody reads. The full URL is still what gets
     * edited - this is only what is shown while the bar is at rest.
     */
    fun display(url: String?): String {
        val text = url.orEmpty()
        if (text.isBlank() || text == "about:blank") return ""
        if (text.startsWith("data:")) return ""
        val uri = runCatching { java.net.URI(text) }.getOrNull() ?: return text
        val host = uri.host ?: return text
        val shown = host.removePrefix("www.").lowercase(Locale.ROOT)
        val port = if (uri.port > 0) ":${uri.port}" else ""
        return shown + port
    }

    /** Is this page something we could sensibly install as an app? */
    fun installable(url: String?): Boolean {
        val text = url.orEmpty()
        if (!text.startsWith("http://") && !text.startsWith("https://")) return false
        return runCatching { java.net.URI(text).host }.getOrNull().isNullOrBlank().not()
    }
}
