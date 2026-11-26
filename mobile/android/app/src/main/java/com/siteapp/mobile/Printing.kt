package com.siteapp.mobile

import android.content.Context
import android.print.PrintAttributes
import android.print.PrintManager
import android.webkit.WebView

/**
 * Printing a page from a WebView.
 *
 * Two gaps to fill. A WebView has **no** `window.print()` - a page that offers
 * a "Print invoice" button gets a JavaScript error and the user gets nothing -
 * and there is no chrome in an installed app to put a print command in. So the
 * page's own button is wired up through the same bridge the login watcher uses,
 * and the browser has a Print item in its menu.
 *
 * Android does the hard part: `createPrintDocumentAdapter` renders the page to
 * PDF, and the system dialog draws the preview, the page range, the paper size
 * and the printer picker - including "Save as PDF", which is what most people
 * mean by printing from a phone.
 *
 * The desktop equivalent is src/main/core/printing.js.
 */
object Printing {

    fun print(context: Context, web: WebView, jobName: String?) {
        val manager = context.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: return
        val name = jobName?.trim().orEmpty().ifBlank { context.getString(R.string.app_name) }.take(80)
        val adapter = web.createPrintDocumentAdapter(name)
        manager.print(
            name,
            adapter,
            PrintAttributes.Builder()
                .setMediaSize(PrintAttributes.MediaSize.ISO_A4)
                .build(),
        )
    }

    /**
     * Give the page a window.print() that reaches [bridge].
     *
     * Left as a function rather than a constant so the bridge name - random per
     * launch - is baked in at the point of use.
     */
    fun windowPrintShim(bridge: String): String = """
        (function () {
          try {
            if (window.__siteappPrint) return;
            window.__siteappPrint = true;
            window.print = function () {
              try { window.$bridge.print(); } catch (err) { }
            };
          } catch (err) { }
        })();
    """.trimIndent()
}
