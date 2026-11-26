package com.siteapp.mobile

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Locale

/**
 * siteapp.config.json, on Android.
 *
 * Deliberately the same document the desktop runtime reads - same field names,
 * same defaults, same id derivation - so a manifest written on a laptop
 * installs unchanged on a phone. The desktop reference is
 * src/main/core/manifest.js; keep the two in step.
 */
data class SiteManifest(
    val name: String,
    val shortName: String,
    val startUrl: String,
    val icon: String?,
    val permissions: List<String>,
    val offline: String,
    val category: String,
    val restrictNetwork: Boolean,
    val allowHosts: List<String>,
    val themeColor: Int?,
) {
    /** SHA-256 of start_url|name, truncated - identical to the desktop rule. */
    val id: String by lazy { deriveId(startUrl, name) }

    val host: String? get() = runCatching { java.net.URI(startUrl).host }.getOrNull()

    fun grants(permission: String) = permissions.contains(permission)

    /**
     * The mobile half of manifest.presentationFor(): a phone has no window
     * manager to borrow a frame from, so a site-app is always frameless and
     * fullscreen and window.chrome is ignored.
     */
    fun isFullscreenFrameless() = true

    fun toJson(): JSONObject = JSONObject().apply {
        put("name", name)
        put("short_name", shortName)
        put("start_url", startUrl)
        icon?.let { put("icon", it) }
        put("permissions", JSONArray(permissions))
        put("offline", offline)
        put("category", category)
        put("platforms", JSONArray(listOf("mobile")))
        if (restrictNetwork || allowHosts.isNotEmpty()) {
            put("network", JSONObject().apply {
                put("restrict", restrictNetwork)
                put("allow", JSONArray(allowHosts))
            })
        }
        themeColor?.let { put("theme_color", String.format("#%06X", it and 0xFFFFFF)) }
    }

    companion object {
        val PERMISSIONS = listOf(
            "camera", "microphone", "notifications", "geolocation",
            "clipboard", "downloads", "open-external",
        )
        private val OFFLINE = listOf("none", "cache-first", "stale-while-revalidate")

        fun deriveId(startUrl: String, name: String): String {
            val seed = "${startUrl.lowercase(Locale.ROOT)}|${name.lowercase(Locale.ROOT)}"
            val digest = MessageDigest.getInstance("SHA-256").digest(seed.toByteArray())
            return digest.joinToString("") { "%02x".format(it) }.take(16)
        }

        /** An IPv4 literal, or a bracketed IPv6 one, with an optional port. */
        private val IP_LITERAL =
            Regex("""^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+])(?::\d+)?(?:[/?#]|$)""")
        private val LOOPBACK =
            Regex("""^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1]|0\.0\.0\.0)(?::\d+)?(?:[/?#]|$)""")

        /**
         * The scheme to assume for a bare host. Mirrors defaultScheme() in
         * src/main/core/manifest.js: https everywhere except loopback and bare
         * IP addresses, which never have a certificate - guessing https for
         * `46.43.95.122:5080` fails with a TLS error the user reads as "not
         * supported".
         */
        fun defaultScheme(host: String): String {
            val h = host.trim()
            return if (LOOPBACK.containsMatchIn(h) || IP_LITERAL.containsMatchIn(h)) "http" else "https"
        }

        /** Complete a URL the way the desktop does. */
        fun normaliseUrl(raw: String): String? {
            var input = raw.trim()
            if (input.isEmpty()) return null
            if (!input.contains("://")) {
                input = defaultScheme(input) + "://" + input
            }
            val uri = runCatching { java.net.URI(input) }.getOrNull() ?: return null
            if (uri.scheme !in listOf("http", "https")) return null
            if (uri.host.isNullOrBlank()) return null
            return uri.toString()
        }

        /** Trim at a word boundary rather than mid-word, as the desktop does. */
        fun shortenAtWord(text: String, max: Int): String {
            if (text.length <= max) return text
            val cut = text.take(max)
            val space = cut.lastIndexOf(' ')
            return (if (space > max / 2) cut.take(space) else cut).trim()
        }

        fun hostMatches(host: String, pattern: String): Boolean {
            val h = host.lowercase(Locale.ROOT)
            val p = pattern.lowercase(Locale.ROOT).trim()
            if (p.isEmpty()) return false
            if (p.startsWith("*.")) {
                val bare = p.substring(2)
                return h == bare || h.endsWith(".$bare")
            }
            return h == p
        }

        fun fromJson(json: JSONObject): SiteManifest {
            val startUrl = normaliseUrl(json.optString("start_url"))
                ?: throw IllegalArgumentException("start_url is required")
            val fallbackName = runCatching { java.net.URI(startUrl).host }.getOrNull() ?: "Site App"
            val name = json.optString("name").ifBlank { fallbackName }.take(120)
            val network = json.optJSONObject("network")
            return SiteManifest(
                name = name,
                shortName = json.optString("short_name").ifBlank { shortenAtWord(name, 18) },
                startUrl = startUrl,
                icon = json.optString("icon").ifBlank { null },
                permissions = json.optJSONArray("permissions").toStringList()
                    .map { it.lowercase(Locale.ROOT) }
                    .filter { PERMISSIONS.contains(it) },
                offline = json.optString("offline").takeIf { OFFLINE.contains(it) } ?: "none",
                category = json.optString("category").ifBlank { "uncategorised" },
                restrictNetwork = network?.optBoolean("restrict") ?: false,
                allowHosts = network?.optJSONArray("allow").toStringList(),
                themeColor = parseColour(json.optString("theme_color")),
            )
        }

        private fun parseColour(raw: String?): Int? {
            val text = raw?.trim().orEmpty()
            if (!text.startsWith("#")) return null
            return runCatching { android.graphics.Color.parseColor(text) }.getOrNull()
        }

        private fun JSONArray?.toStringList(): List<String> {
            if (this == null) return emptyList()
            return (0 until length()).mapNotNull { optString(it).takeIf(String::isNotBlank) }
        }
    }
}
