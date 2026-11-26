package com.siteapp.mobile

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Saved passwords, one store per installed app - the phone's counterpart to
 * src/main/core/credentials.js.
 *
 * A site-app has no browser around it, so there is no browser password manager
 * to fall back on: typing the password every single time is the whole
 * complaint.
 *
 * The password is encrypted with AES-GCM under a key held in the Android
 * Keystore, which means the key material never leaves the secure hardware and
 * the ciphertext is worthless if the file is copied off the device. If the
 * Keystore refuses - some devices, some work profiles - saving is refused
 * rather than downgraded, because a plaintext password file is worse than no
 * feature.
 *
 * Two rules, the same as the desktop:
 *   - the page never asks. The runtime decides to fill a form; nothing
 *     reachable from JavaScript can ask what is stored.
 *   - nothing crosses an origin. An entry is keyed by scheme://host:port and
 *     only ever offered back to that exact origin.
 */
object Credentials {

    private const val KEY_ALIAS = "siteapp.credentials"
    private const val TRANSFORM = "AES/GCM/NoPadding"
    private const val TAG_BITS = 128

    data class Login(val username: String, val password: String, val autoSubmit: Boolean = false)

    data class Saved(val origin: String, val username: String, val autoSubmit: Boolean, val updatedAt: Long)

    /**
     * The origin of a URL: scheme, host and port, and nothing else. A login is
     * for a site, not for one page of it.
     */
    fun originOf(url: String?): String? {
        val uri = runCatching { URI(url.orEmpty()) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host ?: return null
        val port = if (uri.port > 0) ":${uri.port}" else ""
        return "$scheme://${host.lowercase()}$port"
    }

    private fun file(context: Context, id: String) = File(Registry.appDir(context, id), "credentials.json")

    /** Can this device encrypt at all? If not, nothing is stored. */
    fun available(): Boolean = key() != null

    @Synchronized
    fun save(
        context: Context,
        id: String,
        url: String,
        username: String,
        password: String,
        autoSubmit: Boolean = false,
    ): Boolean {
        val origin = originOf(url) ?: return false
        if (password.isEmpty()) return false
        val secret = encrypt(password) ?: return false

        val store = read(context, id)
        val entries = store.entries.filterNot { it.origin == origin && it.username == username }
        store.entries = entries + Entry(origin, username, secret, autoSubmit, System.currentTimeMillis())
        store.never = store.never.filterNot { it == origin }
        write(context, id, store)
        return true
    }

    /** The login to offer this page, newest account first, or null. */
    fun find(context: Context, id: String, url: String?): Login? {
        val origin = originOf(url) ?: return null
        val entry = read(context, id).entries
            .filter { it.origin == origin }
            .maxByOrNull { it.updatedAt } ?: return null
        val password = decrypt(entry.secret) ?: return null
        return Login(entry.username, password, entry.autoSubmit)
    }

    fun list(context: Context, id: String): List<Saved> =
        read(context, id).entries.map { Saved(it.origin, it.username, it.autoSubmit, it.updatedAt) }

    /**
     * Change the username, or whether it signs in by itself, without touching
     * the password. Editing an app should not mean typing the password again.
     */
    @Synchronized
    fun update(context: Context, id: String, url: String, username: String, autoSubmit: Boolean): Boolean {
        val origin = originOf(url) ?: return false
        val store = read(context, id)
        val entry = store.entries.filter { it.origin == origin }.maxByOrNull { it.updatedAt } ?: return false
        store.entries = store.entries.filterNot { it === entry } +
            Entry(origin, username, entry.secret, autoSubmit, System.currentTimeMillis())
        write(context, id, store)
        return true
    }

    /** "Never for this site" - remembered, so the offer stops coming back. */
    @Synchronized
    fun never(context: Context, id: String, url: String?) {
        val origin = originOf(url) ?: return
        val store = read(context, id)
        store.entries = store.entries.filterNot { it.origin == origin }
        if (!store.never.contains(origin)) store.never = store.never + origin
        write(context, id, store)
    }

    fun isNever(context: Context, id: String, url: String?): Boolean {
        val origin = originOf(url) ?: return false
        return read(context, id).never.contains(origin)
    }

    /** Forget everything this app has saved. */
    @Synchronized
    fun forget(context: Context, id: String) {
        val store = read(context, id)
        store.entries = emptyList()
        write(context, id, store)
    }

    /* ------------------------------------------------------------- storage */

    private class Entry(
        val origin: String,
        val username: String,
        val secret: String,
        val autoSubmit: Boolean,
        val updatedAt: Long,
    )

    private class Store(var entries: List<Entry>, var never: List<String>)

    private fun read(context: Context, id: String): Store {
        val source = file(context, id)
        if (!source.exists()) return Store(emptyList(), emptyList())
        val json = runCatching { JSONObject(source.readText()) }.getOrNull()
            ?: return Store(emptyList(), emptyList())
        val array = json.optJSONArray("entries") ?: JSONArray()
        val entries = (0 until array.length()).mapNotNull { index ->
            val item = array.optJSONObject(index) ?: return@mapNotNull null
            val origin = item.optString("origin").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            val secret = item.optString("secret").takeIf { it.isNotBlank() } ?: return@mapNotNull null
            Entry(
                origin,
                item.optString("username"),
                secret,
                item.optBoolean("autoSubmit"),
                item.optLong("updatedAt"),
            )
        }
        val neverArray = json.optJSONArray("never") ?: JSONArray()
        val never = (0 until neverArray.length()).mapNotNull { neverArray.optString(it).takeIf(String::isNotBlank) }
        return Store(entries, never)
    }

    private fun write(context: Context, id: String, store: Store) {
        val json = JSONObject().apply {
            put("version", 1)
            put(
                "entries",
                JSONArray(
                    store.entries.map {
                        JSONObject().apply {
                            put("origin", it.origin)
                            put("username", it.username)
                            put("secret", it.secret)
                            put("autoSubmit", it.autoSubmit)
                            put("updatedAt", it.updatedAt)
                        }
                    },
                ),
            )
            put("never", JSONArray(store.never))
        }
        val target = file(context, id)
        val temp = File(target.parentFile, "credentials.json.tmp")
        temp.writeText(json.toString())
        if (target.exists()) target.delete()
        temp.renameTo(target)
    }

    /* ---------------------------------------------------------- encryption */

    /**
     * The app's encryption key, created once and thereafter held by the
     * Keystore. The key itself never comes out - only the cipher does.
     */
    private fun key(): SecretKey? = runCatching {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY_ALIAS, null) as? SecretKey) ?: generate()
    }.getOrNull()

    private fun generate(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build(),
        )
        return generator.generateKey()
    }

    /** The GCM nonce is generated per encryption and stored in front of the text. */
    private fun encrypt(plain: String): String? = runCatching {
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(Cipher.ENCRYPT_MODE, key() ?: return null)
        val body = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        Base64.encodeToString(cipher.iv + body, Base64.NO_WRAP)
    }.getOrNull()

    private fun decrypt(encoded: String): String? = runCatching {
        val raw = Base64.decode(encoded, Base64.NO_WRAP)
        if (raw.size <= 12) return null
        val cipher = Cipher.getInstance(TRANSFORM)
        cipher.init(
            Cipher.DECRYPT_MODE,
            key() ?: return null,
            GCMParameterSpec(TAG_BITS, raw, 0, 12),
        )
        String(cipher.doFinal(raw, 12, raw.size - 12), Charsets.UTF_8)
    }.getOrNull()
}
