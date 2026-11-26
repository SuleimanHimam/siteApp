package com.siteapp.mobile

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import java.io.File

/**
 * An installed app's art, stored once so the app never depends on the original
 * source staying reachable - the same bargain the desktop installer makes.
 *
 * If the site's icon cannot be fetched or decoded (an SVG favicon, most often)
 * a lettermark is drawn instead: the app's initials on a colour derived from
 * its id, so the same app is always the same colour.
 */
object IconStore {

    private const val SIZE = 384

    fun file(context: Context, id: String) = File(Registry.appDir(context, id), "icon.png")

    fun load(context: Context, id: String): Bitmap? {
        val source = file(context, id)
        if (!source.exists()) return null
        return BitmapFactory.decodeFile(source.absolutePath)
    }

    /**
     * Fetch and store the icon for an app, falling back to a lettermark.
     * Runs on a background thread - it does network and bitmap work.
     * @return true when the site's own art was used.
     */
    fun materialise(context: Context, id: String, name: String, iconUrl: String?): Boolean {
        val downloaded = iconUrl?.let { url ->
            runCatching {
                val bytes = Discovery.fetchBytes(url)
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
            }.getOrNull()
        }
        // Anything tiny is a 16px favicon: a letter tile looks better than that
        // blown up to launcher size.
        val usable = downloaded?.takeIf { it.width >= 48 && it.height >= 48 }
        val bitmap = usable?.let { square(it) } ?: lettermark(id, name)
        file(context, id).outputStream().use { bitmap.compress(Bitmap.CompressFormat.PNG, 100, it) }
        return usable != null
    }

    /** Centre-crop to a square and scale, so no launcher stretches it. */
    private fun square(source: Bitmap): Bitmap {
        val side = minOf(source.width, source.height)
        val left = (source.width - side) / 2
        val top = (source.height - side) / 2
        val output = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        Canvas(output).drawBitmap(
            source,
            Rect(left, top, left + side, top + side),
            RectF(0f, 0f, SIZE.toFloat(), SIZE.toFloat()),
            Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG),
        )
        return output
    }

    fun lettermark(id: String, name: String): Bitmap {
        val bitmap = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val hue = (id.take(6).toIntOrNull(16) ?: name.hashCode()).let { Math.floorMod(it, 360) }.toFloat()
        canvas.drawColor(Color.HSVToColor(floatArrayOf(hue, 0.52f, 0.58f)))

        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE
            textAlign = Paint.Align.CENTER
            textSize = SIZE * 0.42f
            isFakeBoldText = true
        }
        val text = initials(name)
        val metrics = paint.fontMetrics
        val baseline = SIZE / 2f - (metrics.ascent + metrics.descent) / 2f
        canvas.drawText(text, SIZE / 2f, baseline, paint)
        return bitmap
    }

    /**
     * Up to two initials. Taken by code point, not by byte, so Arabic, Hebrew
     * and CJK names get their own real initials rather than a mangled glyph.
     */
    private fun initials(name: String): String {
        val words = name.trim().split(Regex("\\s+")).filter { it.isNotBlank() }
        if (words.isEmpty()) return "?"
        val first = firstCharacter(words[0])
        if (words.size == 1) return first
        return first + firstCharacter(words[1])
    }

    private fun firstCharacter(word: String): String {
        val code = word.codePointAt(0)
        return String(Character.toChars(code)).uppercase()
    }
}
