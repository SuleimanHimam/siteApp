package com.siteapp.mobile

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

/**
 * Installing a site-app: work out what the site is, store its art, claim a
 * slot, and put an icon on the home screen.
 *
 * The desktop equivalent is src/main/core/installer.js. The shape is the same
 * on purpose - discover, materialise the icon, write the record, create the
 * shortcut - so an app means the same thing on both.
 */
object Installer {

    class SlotsFullException : Exception()

    /** Runs on a background thread: it fetches the page and its icon. */
    fun install(context: Context, rawUrl: String, overrides: Overrides = Overrides()): AppRecord {
        val found = Discovery.inspect(rawUrl)
        val name = overrides.name?.takeIf { it.isNotBlank() } ?: found.name
        val manifest = SiteManifest(
            name = name,
            shortName = SiteManifest.shortenAtWord(name, 18),
            startUrl = found.startUrl,
            icon = null,
            permissions = overrides.permissions,
            offline = overrides.offline,
            category = "uncategorised",
            restrictNetwork = false,
            allowHosts = emptyList(),
            themeColor = found.themeColor?.let {
                runCatching { android.graphics.Color.parseColor(it.trim()) }.getOrNull()
            },
        )

        val existing = Registry.get(context, manifest.id)
        val slot = existing?.slot ?: Registry.freeSlot(context) ?: throw SlotsFullException()

        IconStore.materialise(context, manifest.id, manifest.name, found.iconUrl)

        val record = AppRecord(
            id = manifest.id,
            manifest = manifest,
            slot = slot,
            installedAt = existing?.installedAt ?: System.currentTimeMillis(),
            launches = existing?.launches ?: 0,
            lastOpenedAt = existing?.lastOpenedAt ?: 0,
        )
        Registry.put(context, record)
        return record
    }

    data class Overrides(
        val name: String? = null,
        val permissions: List<String> = emptyList(),
        val offline: String = "none",
    )

    /**
     * Ask the launcher to pin an icon for this app. The user confirms it; there
     * is no way to place one silently on a modern Android, and there should not
     * be.
     */
    fun pinToHomeScreen(context: Context, record: AppRecord): Boolean {
        if (!ShortcutManagerCompat.isRequestPinShortcutSupported(context)) return false
        val icon = IconStore.load(context, record.id)
            ?: IconStore.lettermark(record.id, record.manifest.name)
        val shortcut = ShortcutInfoCompat.Builder(context, "siteapp_${record.id}")
            .setShortLabel(record.manifest.shortName)
            .setLongLabel(record.manifest.name)
            .setIcon(adaptiveIcon(icon))
            .setIntent(SiteAppActivity.intentFor(context, record).apply { action = Intent.ACTION_VIEW })
            .build()
        return ShortcutManagerCompat.requestPinShortcut(context, shortcut, null)
    }

    fun unpin(context: Context, record: AppRecord) {
        runCatching {
            ShortcutManagerCompat.removeLongLivedShortcuts(context, listOf("siteapp_${record.id}"))
        }
    }

    /**
     * Adaptive icons are cropped to whatever shape the launcher uses, and the
     * outer ~1/3 is reserved for that crop, so the art is inset rather than
     * having its edges eaten.
     */
    private fun adaptiveIcon(source: Bitmap): IconCompat {
        val size = (source.width * 1.5f).toInt()
        val canvasBitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = android.graphics.Canvas(canvasBitmap)
        canvas.drawColor(android.graphics.Color.WHITE)
        val inset = (size - source.width) / 2f
        canvas.drawBitmap(source, inset, inset, android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG))
        return IconCompat.createWithAdaptiveBitmap(canvasBitmap)
    }
}
