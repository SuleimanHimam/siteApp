package com.siteapp.mobile

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * The registry of installed site-apps - the phone's counterpart to
 * src/main/core/registry.js.
 *
 * One JSON document in the app's private storage, written atomically so a crash
 * mid-install cannot leave half a record behind. Every process reads it: the
 * launcher to list apps, and each slot process to find out which app it is.
 */
data class AppRecord(
    val id: String,
    val manifest: SiteManifest,
    val slot: Int,
    val installedAt: Long,
    val launches: Int = 0,
    val lastOpenedAt: Long = 0,
    /** Observed, not declared: this site draws a loading screen of its own. */
    val hasOwnLoader: Boolean = false,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("manifest", manifest.toJson())
        put("slot", slot)
        put("installedAt", installedAt)
        put("launches", launches)
        put("lastOpenedAt", lastOpenedAt)
        put("hasOwnLoader", hasOwnLoader)
    }
}

object Registry {
    /**
     * How many site-apps can be installed at once.
     *
     * Each one needs its own OS process for its storage to be genuinely
     * separate, and processes have to be declared in AndroidManifest.xml, so
     * the count is fixed at build time rather than unbounded. Eight covers the
     * realistic case; raising it means adding slots to the manifest.
     */
    const val SLOTS = 8

    private fun file(context: Context) = File(context.filesDir, "registry.json")

    fun appDir(context: Context, id: String): File =
        File(context.filesDir, "apps/$id").apply { mkdirs() }

    @Synchronized
    fun all(context: Context): List<AppRecord> {
        val source = file(context)
        if (!source.exists()) return emptyList()
        val json = runCatching { JSONObject(source.readText()) }.getOrElse {
            // A corrupt registry must not brick the app: move it aside.
            source.renameTo(File(source.parentFile, "registry.corrupt-${System.currentTimeMillis()}.json"))
            return emptyList()
        }
        val apps = json.optJSONArray("apps") ?: JSONArray()
        return (0 until apps.length()).mapNotNull { index ->
            runCatching { parse(apps.getJSONObject(index)) }.getOrNull()
        }.sortedByDescending { it.installedAt }
    }

    fun get(context: Context, id: String): AppRecord? = all(context).firstOrNull { it.id == id }

    fun bySlot(context: Context, slot: Int): AppRecord? = all(context).firstOrNull { it.slot == slot }

    /** The lowest unused slot, or null when every slot is taken. */
    fun freeSlot(context: Context, forId: String? = null): Int? {
        val taken = all(context).filter { it.id != forId }.map { it.slot }.toSet()
        return (0 until SLOTS).firstOrNull { it !in taken }
    }

    @Synchronized
    fun put(context: Context, record: AppRecord) {
        val kept = all(context).filter { it.id != record.id }
        write(context, kept + record)
    }

    @Synchronized
    fun remove(context: Context, id: String) {
        write(context, all(context).filter { it.id != id })
        appDir(context, id).deleteRecursively()
        // The slot's WebView storage belongs to the app that just left.
        webDataDir(context, id).deleteRecursively()
    }

    /**
     * Remember that this app may open links in other apps.
     *
     * The answer to a question asked once, rather than a setting: an app
     * installed before anyone thought about the permission still has a
     * WhatsApp button, and it still has to work.
     */
    fun grantPermission(context: Context, id: String, permission: String) {
        val record = get(context, id) ?: return
        if (record.manifest.permissions.contains(permission)) return
        val manifest = record.manifest.copy(permissions = record.manifest.permissions + permission)
        put(context, record.copy(manifest = manifest))
    }

    /** Remember that this site draws its own loading screen, or that it stopped. */
    fun setHasOwnLoader(context: Context, id: String, value: Boolean) {
        val record = get(context, id) ?: return
        if (record.hasOwnLoader == value) return
        put(context, record.copy(hasOwnLoader = value))
    }

    fun recordLaunch(context: Context, id: String) {
        val record = get(context, id) ?: return
        put(context, record.copy(launches = record.launches + 1, lastOpenedAt = System.currentTimeMillis()))
    }

    /**
     * Where a site-app's cookies, localStorage and cache live. WebView keys
     * this off the data directory suffix set once per process, so each app's
     * storage is a different directory that no other app's process opens.
     */
    fun webDataDir(context: Context, id: String): File =
        File(context.dataDir, "app_webview_siteapp_$id")

    fun dataDirSuffix(id: String) = "siteapp_$id"

    private fun write(context: Context, records: List<AppRecord>) {
        val json = JSONObject().apply {
            put("version", 1)
            put("apps", JSONArray(records.map { it.toJson() }))
        }
        val target = file(context)
        val temp = File(target.parentFile, "registry.json.tmp")
        temp.writeText(json.toString(2))
        if (target.exists()) target.delete()
        temp.renameTo(target)
    }

    private fun parse(json: JSONObject): AppRecord {
        val manifest = SiteManifest.fromJson(json.getJSONObject("manifest"))
        return AppRecord(
            id = json.optString("id").ifBlank { manifest.id },
            manifest = manifest,
            slot = json.optInt("slot", 0),
            installedAt = json.optLong("installedAt", System.currentTimeMillis()),
            launches = json.optInt("launches", 0),
            lastOpenedAt = json.optLong("lastOpenedAt", 0),
            hasOwnLoader = json.optBoolean("hasOwnLoader", false),
        )
    }
}
