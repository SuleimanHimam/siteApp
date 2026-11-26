package com.siteapp.mobile

import android.app.Application
import android.os.Build
import android.webkit.WebView

/**
 * Runs in every process this package starts - the launcher, and each site-app
 * slot.
 *
 * Its one job is the reason slots exist at all. WebView keys its cookies,
 * localStorage, IndexedDB and cache off a data directory suffix that can only
 * be set once, before any WebView is touched, and only per process. Setting it
 * here from the slot that this process *is* gives every site-app storage no
 * other app can read - the phone's version of the desktop's per-app session.
 */
class SiteAppApplication : Application() {

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return

        val slot = slotOfCurrentProcess() ?: return
        val record = Registry.bySlot(this, slot) ?: return
        runCatching { WebView.setDataDirectorySuffix(Registry.dataDirSuffix(record.id)) }
    }

    /** ":s3" at the end of the process name means this is slot 3. */
    private fun slotOfCurrentProcess(): Int? {
        val name = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            Application.getProcessName()
        } else {
            null
        } ?: return null
        val marker = name.substringAfterLast(':', "")
        if (!marker.startsWith("s")) return null
        return marker.drop(1).toIntOrNull()
    }
}
