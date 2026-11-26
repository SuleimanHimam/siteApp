package com.siteapp.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

/**
 * Work out what a site calls itself, so installing is one field and a tap.
 *
 * Same order as the desktop's src/main/core/discovery.js: the site's own web
 * app manifest first, then its `<link>` icons, then /favicon.ico, then the
 * page title, then the hostname. Regex rather than a parser is deliberate -
 * these are four specific tags in a document we do not otherwise trust.
 */
object Discovery {

    data class Result(
        val name: String,
        val shortName: String,
        val startUrl: String,
        val iconUrl: String?,
        val themeColor: String?,
    )

    private const val UA =
        "Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36"

    fun inspect(rawUrl: String): Result {
        val startUrl = SiteManifest.normaliseUrl(rawUrl)
            ?: throw IllegalArgumentException("That does not look like a web address.")
        val host = URI(startUrl).host ?: "site"
        val html = runCatching { fetchText(startUrl) }.getOrDefault("")

        var name = titleOf(html)
        var shortName: String? = null
        var iconUrl: String? = null
        var themeColor = metaContent(html, "theme-color")
        var appStartUrl = startUrl

        manifestUrl(html, startUrl)?.let { url ->
            runCatching { JSONObject(fetchText(url)) }.getOrNull()?.let { json ->
                json.optString("name").takeIf(String::isNotBlank)?.let { name = it }
                json.optString("short_name").takeIf(String::isNotBlank)?.let { shortName = it }
                json.optString("theme_color").takeIf(String::isNotBlank)?.let { themeColor = it }
                // Only when installing the site's front door: someone who typed
                // ".../#/login" means that page, not wherever the site would
                // rather send them.
                if (isFrontDoor(startUrl)) {
                    json.optString("start_url").takeIf(String::isNotBlank)?.let {
                        appStartUrl = resolve(url, it) ?: appStartUrl
                    }
                }
                bestIcon(json.optJSONArray("icons"))?.let { iconUrl = resolve(url, it) }
            }
        }

        if (iconUrl == null) iconUrl = linkIcon(html, startUrl)
        if (iconUrl == null) iconUrl = resolve(startUrl, "/favicon.ico")

        val finalName = name.ifBlank { host.removePrefix("www.") }.trim().take(120)
        return Result(
            name = finalName,
            shortName = (shortName ?: SiteManifest.shortenAtWord(finalName, 18)).take(40),
            startUrl = appStartUrl,
            iconUrl = iconUrl,
            themeColor = themeColor,
        )
    }

    // HttpURLConnection is not Closeable, so it is disconnected by hand.
    /**
     * Is this the site's front door, rather than one particular page? Mirrors
     * isFrontDoor() in src/main/core/discovery.js.
     */
    fun isFrontDoor(url: String): Boolean {
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        val path = uri.path.orEmpty()
        return (path.isEmpty() || path == "/") && uri.query.isNullOrEmpty() && uri.fragment.isNullOrEmpty()
    }

    fun fetchText(url: String): String {
        val connection = open(url)
        try {
            return connection.inputStream.bufferedReader().use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }

    /**
     * @param headers extra request headers - the file viewer sends the
     *   WebView's cookies this way, because the documents worth opening are
     *   behind a login.
     */
    fun fetchBytes(url: String, headers: Map<String, String> = emptyMap()): ByteArray {
        val connection = open(url, headers)
        try {
            return connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
    }

    private fun open(url: String, headers: Map<String, String> = emptyMap()): HttpURLConnection {
        var current = URL(url)
        // Follow redirects by hand: HttpURLConnection will not cross http/https.
        repeat(5) {
            val connection = (current.openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15000
                readTimeout = 20000
                setRequestProperty("User-Agent", UA)
                setRequestProperty("Accept", "*/*")
                for ((name, value) in headers) setRequestProperty(name, value)
            }
            val code = connection.responseCode
            if (code in 300..399) {
                val location = connection.getHeaderField("Location")
                connection.disconnect()
                current = URL(URL(current.toString()), location ?: return@repeat)
            } else {
                if (code >= 400) {
                    connection.disconnect()
                    throw IllegalStateException("The site answered with HTTP $code.")
                }
                return connection
            }
        }
        throw IllegalStateException("Too many redirects.")
    }

    private fun titleOf(html: String) =
        Regex("<title[^>]*>(.*?)</title>", setOf(RegexOption.DOT_MATCHES_ALL, RegexOption.IGNORE_CASE))
            .find(html)?.groupValues?.get(1)?.let(::unescape)?.trim().orEmpty()

    private fun metaContent(html: String, name: String) =
        Regex("""<meta[^>]+name=["']$name["'][^>]*>""", RegexOption.IGNORE_CASE)
            .find(html)?.value?.let { attr(it, "content") }

    private fun manifestUrl(html: String, base: String): String? =
        Regex("""<link[^>]+rel=["'][^"']*\bmanifest\b[^"']*["'][^>]*>""", RegexOption.IGNORE_CASE)
            .find(html)?.value?.let { attr(it, "href") }?.let { resolve(base, it) }

    /** apple-touch-icon before a plain icon: it is the one sized for a phone. */
    private fun linkIcon(html: String, base: String): String? {
        val links = Regex("""<link[^>]+>""", RegexOption.IGNORE_CASE).findAll(html).map { it.value }.toList()
        val ranked = links.sortedByDescending { tag ->
            val rel = attr(tag, "rel")?.lowercase().orEmpty()
            when {
                rel.contains("apple-touch-icon") -> 3
                rel.contains("shortcut icon") -> 2
                rel.contains("icon") -> 1
                else -> 0
            }
        }
        val best = ranked.firstOrNull { attr(it, "rel")?.lowercase()?.contains("icon") == true } ?: return null
        return attr(best, "href")?.let { resolve(base, it) }
    }

    private fun bestIcon(icons: JSONArray?): String? {
        if (icons == null) return null
        var bestSrc: String? = null
        var bestSize = -1
        for (index in 0 until icons.length()) {
            val icon = icons.optJSONObject(index) ?: continue
            val src = icon.optString("src").takeIf(String::isNotBlank) ?: continue
            val size = icon.optString("sizes")
                .split(Regex("\\s+"))
                .mapNotNull { it.split("x", "X").firstOrNull()?.toIntOrNull() }
                .maxOrNull() ?: 0
            // "any" (a vector) sorts high; WebView-rendered SVG is not worth it
            // here, so prefer the largest raster we can actually decode.
            val rank = if (icon.optString("sizes").equals("any", true)) 1 else size
            if (rank > bestSize) {
                bestSize = rank
                bestSrc = src
            }
        }
        return bestSrc
    }

    private fun attr(tag: String, name: String): String? =
        Regex("""$name\s*=\s*["']([^"']*)["']""", RegexOption.IGNORE_CASE)
            .find(tag)?.groupValues?.get(1)?.let(::unescape)

    private fun resolve(base: String, href: String): String? =
        runCatching { URL(URL(base), href).toString() }.getOrNull()

    private fun unescape(text: String) = text
        .replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
        .replace("&quot;", "\"").replace("&#39;", "'").replace("&nbsp;", " ")
}
