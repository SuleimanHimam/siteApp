package com.siteapp.mobile

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.widget.RemoteViews

/**
 * A home-screen icon with no badge.
 *
 * Android stamps the owning app's icon onto every pinned *shortcut*. That badge
 * is the launcher saying "this belongs to SiteApp", it is drawn by the launcher
 * rather than by us, and no API turns it off - `ShortcutInfo` has no such
 * setting. Chrome avoids it for installed PWAs by minting a real APK per site,
 * which needs a signing service.
 *
 * Widgets are not badged. So a one-cell widget showing the app's own icon and
 * name is the way to put an icon on the home screen that looks like the app
 * itself and nothing else. `requestPinAppWidget` places it in one tap, the same
 * as pinning a shortcut.
 */
class SiteAppWidget : AppWidgetProvider() {

    override fun onUpdate(context: Context, manager: AppWidgetManager, appWidgetIds: IntArray) {
        for (id in appWidgetIds) render(context, manager, id)
    }

    override fun onDeleted(context: Context, appWidgetIds: IntArray) {
        val editor = prefs(context).edit()
        for (id in appWidgetIds) editor.remove(keyFor(id))
        editor.apply()
    }

    companion object {
        const val EXTRA_APP_ID = "com.siteapp.mobile.WIDGET_APP_ID"
        private const val PREFS = "widgets"

        private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        private fun keyFor(widgetId: Int) = "widget_$widgetId"

        fun isSupported(context: Context): Boolean =
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                AppWidgetManager.getInstance(context).isRequestPinAppWidgetSupported

        /**
         * Ask the launcher to place an icon for this app. The launcher confirms
         * it with the user; nothing lands on the home screen silently.
         */
        fun requestPin(context: Context, record: AppRecord): Boolean {
            if (!isSupported(context)) return false
            val manager = AppWidgetManager.getInstance(context)
            val provider = ComponentName(context, SiteAppWidget::class.java)

            // The launcher hands the new widget's id back through this callback,
            // which is the only moment we learn which id belongs to which app.
            val callbackIntent = Intent(context, WidgetPinnedReceiver::class.java)
                .putExtra(EXTRA_APP_ID, record.id)
            val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
            val callback = PendingIntent.getBroadcast(
                context,
                record.id.hashCode(),
                callbackIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or mutable,
            )
            return manager.requestPinAppWidget(provider, null, callback)
        }

        /** Remember which app a freshly placed widget shows, and draw it. */
        fun bind(context: Context, widgetId: Int, appId: String) {
            prefs(context).edit().putString(keyFor(widgetId), appId).apply()
            render(context, AppWidgetManager.getInstance(context), widgetId)
        }

        /** Redraw every widget - after an icon re-sync, or an uninstall. */
        fun refreshAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            val ids = manager.getAppWidgetIds(ComponentName(context, SiteAppWidget::class.java))
            for (id in ids) render(context, manager, id)
        }

        private fun render(context: Context, manager: AppWidgetManager, widgetId: Int) {
            val views = RemoteViews(context.packageName, R.layout.widget_site_app)
            val appId = prefs(context).getString(keyFor(widgetId), null)
            val record = appId?.let { Registry.get(context, it) }

            if (record == null) {
                // Dragged in from the widget picker, or its app is gone: send the
                // tap somewhere useful rather than doing nothing.
                views.setTextViewText(R.id.widget_label, context.getString(R.string.app_name))
                views.setImageViewResource(R.id.widget_icon, R.mipmap.ic_launcher)
                views.setOnClickPendingIntent(R.id.widget_root, activityIntent(context, widgetId, null))
            } else {
                val icon = IconStore.load(context, record.id)
                    ?: IconStore.lettermark(record.id, record.manifest.name)
                views.setTextViewText(R.id.widget_label, record.manifest.shortName)
                views.setImageViewBitmap(R.id.widget_icon, rounded(icon))
                views.setOnClickPendingIntent(R.id.widget_root, activityIntent(context, widgetId, record))
            }
            manager.updateAppWidget(widgetId, views)
        }

        private fun activityIntent(context: Context, widgetId: Int, record: AppRecord?): PendingIntent {
            val intent = record?.let { SiteAppActivity.intentFor(context, it) }
                ?: Intent(context, LauncherActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val immutable =
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
            return PendingIntent.getActivity(
                context,
                widgetId,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or immutable,
            )
        }

        /**
         * Round the corners the way a launcher would, so the widget reads as an
         * icon rather than a photo pasted on the wallpaper.
         */
        private fun rounded(source: Bitmap): Bitmap {
            val size = minOf(source.width, source.height)
            val output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(output)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG)
            val bounds = RectF(0f, 0f, size.toFloat(), size.toFloat())
            val radius = size * 0.22f
            canvas.drawRoundRect(bounds, radius, radius, paint)
            paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
            canvas.drawBitmap(source, Rect(0, 0, source.width, source.height), bounds, paint)
            return output
        }
    }
}

/** Catches the launcher's "the widget is placed" callback. */
class WidgetPinnedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val widgetId = intent.getIntExtra(
            AppWidgetManager.EXTRA_APPWIDGET_ID,
            AppWidgetManager.INVALID_APPWIDGET_ID,
        )
        val appId = intent.getStringExtra(SiteAppWidget.EXTRA_APP_ID) ?: return
        if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return
        SiteAppWidget.bind(context, widgetId, appId)
    }
}
