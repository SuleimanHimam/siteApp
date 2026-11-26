package com.siteapp.mobile

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.button.MaterialButton
import com.google.android.material.floatingactionbutton.FloatingActionButton
import com.google.android.material.snackbar.Snackbar
import java.util.concurrent.Executors

/**
 * The Program Launcher: what is installed, and how to install more.
 *
 * Two ways in: + for an address you already know, and Browse for one you have
 * to go and find (see BrowserActivity). Between them, this and the browser are
 * the only screens with any chrome - every site-app they open is frameless.
 */
class LauncherActivity : AppCompatActivity() {

    private val work = Executors.newSingleThreadExecutor()
    private lateinit var list: RecyclerView
    private lateinit var empty: View
    private val apps = mutableListOf<AppRecord>()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_launcher)

        list = findViewById(R.id.list)
        empty = findViewById(R.id.empty)
        list.layoutManager = LinearLayoutManager(this)
        list.adapter = Adapter()

        findViewById<FloatingActionButton>(R.id.add).setOnClickListener { askForSite() }
        // The other way in: browse first, install once you are on the page you
        // wanted. Not everyone knows the address before they go looking.
        findViewById<MaterialButton>(R.id.browse).setOnClickListener {
            startActivity(Intent(this, BrowserActivity::class.java))
        }
    }

    override fun onResume() {
        super.onResume()
        reload()
    }

    override fun onDestroy() {
        work.shutdownNow()
        super.onDestroy()
    }

    private fun reload() {
        apps.clear()
        apps += Registry.all(this)
        list.adapter?.notifyDataSetChanged()
        empty.visibility = if (apps.isEmpty()) View.VISIBLE else View.GONE
    }

    /* ------------------------------------------------------------ install */

    private fun askForSite() {
        if (Registry.freeSlot(this) == null) {
            Snackbar.make(list, getString(R.string.slots_full, Registry.SLOTS), Snackbar.LENGTH_LONG).show()
            return
        }
        InstallDialog.show(this) { answer -> install(answer.url, answer.overrides, answer.signIn) }
    }

    private fun install(rawUrl: String, overrides: Installer.Overrides, signIn: InstallDialog.SignIn? = null) {
        val progress = Snackbar.make(list, R.string.installing, Snackbar.LENGTH_INDEFINITE).also { it.show() }
        work.execute {
            val result = runCatching { Installer.install(this, rawUrl, overrides) }
            runOnUiThread {
                progress.dismiss()
                result.onSuccess { record ->
                    saveSignIn(record, signIn)
                    reload()
                    // Prefer the widget: it is the only home-screen icon Android
                    // will draw without stamping SiteApp's badge on it.
                    if (!SiteAppWidget.requestPin(this, record)) {
                        Installer.pinToHomeScreen(this, record)
                    }
                    Snackbar.make(list, getString(R.string.installed, record.manifest.name), Snackbar.LENGTH_LONG).show()
                }.onFailure { error ->
                    val message = when (error) {
                        is Installer.SlotsFullException -> getString(R.string.slots_full, Registry.SLOTS)
                        else -> error.message ?: getString(R.string.install_failed)
                    }
                    Snackbar.make(list, message, Snackbar.LENGTH_LONG).show()
                }
            }
        }
    }

    /* --------------------------------------------------------------- list */

    private fun open(record: AppRecord) {
        startActivity(SiteAppActivity.intentFor(this, record))
    }

    private fun showActions(record: AppRecord) {
        val actions = arrayOf(
            getString(R.string.action_open),
            getString(R.string.action_pin_widget),
            getString(R.string.action_pin),
            getString(R.string.action_sign_in),
            getString(R.string.action_forget_passwords),
            getString(R.string.action_uninstall),
        )
        AlertDialog.Builder(this)
            .setTitle(record.manifest.name)
            .setItems(actions) { _, which ->
                when (which) {
                    0 -> open(record)
                    1 -> if (!SiteAppWidget.requestPin(this, record)) {
                        Snackbar.make(list, R.string.widget_unsupported, Snackbar.LENGTH_LONG).show()
                    }
                    2 -> if (!Installer.pinToHomeScreen(this, record)) {
                        Snackbar.make(list, R.string.pin_unsupported, Snackbar.LENGTH_LONG).show()
                    }
                    3 -> editSignIn(record)
                    4 -> forgetPasswords(record)
                    5 -> confirmUninstall(record)
                }
            }
            .show()
    }

    /**
     * Keep the sign-in details that were typed into the install dialog, so the
     * first launch already knows how to get in. Saved against the app's start
     * URL, and only ever into its own encrypted store.
     */
    private fun saveSignIn(record: AppRecord, signIn: InstallDialog.SignIn?) {
        if (signIn == null) return
        val url = record.manifest.startUrl
        if (signIn.password.isNotEmpty()) {
            val saved = Credentials.save(this, record.id, url, signIn.username, signIn.password, signIn.autoSubmit)
            if (!saved) {
                Snackbar.make(list, R.string.password_no_keystore, Snackbar.LENGTH_LONG).show()
                return
            }
        } else {
            // Blank means "leave the password alone", not "clear it" - the
            // username and the automatic sign-in are still editable.
            if (!Credentials.update(this, record.id, url, signIn.username, signIn.autoSubmit)) return
        }
        Snackbar.make(list, R.string.sign_in_saved, Snackbar.LENGTH_SHORT).show()
    }

    /** Set or change the sign-in details of an app that is already installed. */
    private fun editSignIn(record: AppRecord) {
        val saved = Credentials.list(this, record.id)
            .firstOrNull { it.origin == Credentials.originOf(record.manifest.startUrl) }
        InstallDialog.show(
            activity = this,
            url = record.manifest.startUrl,
            name = record.manifest.name,
            signIn = saved,
        ) { answer -> saveSignIn(record, answer.signIn) }
    }

    /**
     * Forget what this app has saved. There is no "show me the password" here
     * and there is not meant to be: the app fills it in, nobody displays it.
     */
    private fun forgetPasswords(record: AppRecord) {
        val saved = Credentials.list(this, record.id)
        if (saved.isEmpty()) {
            Snackbar.make(list, R.string.passwords_none, Snackbar.LENGTH_SHORT).show()
            return
        }
        Credentials.forget(this, record.id)
        Snackbar.make(list, R.string.passwords_forgotten, Snackbar.LENGTH_LONG).show()
    }

    private fun confirmUninstall(record: AppRecord) {
        AlertDialog.Builder(this)
            .setTitle(getString(R.string.uninstall_title, record.manifest.name))
            .setMessage(R.string.uninstall_body)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.action_uninstall) { _, _ ->
                Installer.unpin(this, record)
                Registry.remove(this, record.id)
                // Any widget still pointing at it falls back to the placeholder.
                SiteAppWidget.refreshAll(this)
                reload()
                Snackbar.make(list, getString(R.string.uninstalled, record.manifest.name), Snackbar.LENGTH_LONG).show()
            }
            .show()
    }

    private inner class Adapter : RecyclerView.Adapter<Adapter.Holder>() {
        inner class Holder(view: View) : RecyclerView.ViewHolder(view) {
            val icon: ImageView = view.findViewById(R.id.icon)
            val name: TextView = view.findViewById(R.id.name)
            val detail: TextView = view.findViewById(R.id.detail)
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): Holder =
            Holder(LayoutInflater.from(parent.context).inflate(R.layout.item_app, parent, false))

        override fun getItemCount() = apps.size

        override fun onBindViewHolder(holder: Holder, position: Int) {
            val record = apps[position]
            holder.name.text = record.manifest.name
            holder.detail.text = buildString {
                append(record.manifest.host ?: record.manifest.startUrl)
                if (record.launches > 0) {
                    append(" · ")
                    append(resources.getQuantityString(R.plurals.launches, record.launches, record.launches))
                }
            }
            val icon = IconStore.load(this@LauncherActivity, record.id)
                ?: IconStore.lettermark(record.id, record.manifest.name)
            holder.icon.setImageBitmap(icon)
            holder.itemView.setOnClickListener { open(record) }
            holder.itemView.setOnLongClickListener { showActions(record); true }
        }
    }
}
