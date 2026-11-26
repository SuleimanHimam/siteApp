package com.siteapp.mobile

import android.app.Activity
import android.view.LayoutInflater
import android.widget.CheckBox
import android.widget.EditText
import androidx.appcompat.app.AlertDialog
import com.google.android.material.button.MaterialButton

/**
 * "Install this site as an app" - the one dialog, asked from two places.
 *
 * The launcher asks it with nothing filled in; the browser asks it about the
 * page already on screen, with the address and the site's own title already
 * there. Both end in the same call, so an app installed from the browser is
 * indistinguishable from one installed from the launcher - same id, same
 * storage, same icon.
 */
object InstallDialog {

    data class Answer(val url: String, val overrides: Installer.Overrides, val signIn: SignIn)

    /**
     * What was typed into the sign-in boxes. Never part of the manifest: the
     * manifest is a document that gets exported, a password is not.
     */
    data class SignIn(val username: String, val password: String, val autoSubmit: Boolean)

    /**
     * @param url what to put in the address field, if anything
     * @param name what to call it, if the page already told us
     * @param signIn what is already saved, when this is editing rather than
     *   installing. The password is never passed back in - only whether there
     *   is one, so the field can say so.
     * @param then run with the answer when the person confirms
     */
    fun show(
        activity: Activity,
        url: String? = null,
        name: String? = null,
        signIn: Credentials.Saved? = null,
        then: (Answer) -> Unit,
    ) {
        val view = LayoutInflater.from(activity).inflate(R.layout.dialog_install, null)
        val urlField = view.findViewById<EditText>(R.id.url)
        val nameField = view.findViewById<EditText>(R.id.name)
        url?.let { urlField.setText(it) }
        name?.let { nameField.setText(it) }

        val signInUser = view.findViewById<EditText>(R.id.sign_in_user)
        val signInPass = view.findViewById<EditText>(R.id.sign_in_pass)
        val signInAuto = view.findViewById<android.widget.CheckBox>(R.id.sign_in_auto)
        if (signIn != null) {
            signInUser.setText(signIn.username)
            signInAuto.isChecked = signIn.autoSubmit
            signInPass.hint = activity.getString(R.string.sign_in_kept)
        }

        val boxes = mapOf(
            "notifications" to view.findViewById<CheckBox>(R.id.perm_notifications),
            "camera" to view.findViewById<CheckBox>(R.id.perm_camera),
            "microphone" to view.findViewById<CheckBox>(R.id.perm_microphone),
            "geolocation" to view.findViewById<CheckBox>(R.id.perm_geolocation),
            "downloads" to view.findViewById<CheckBox>(R.id.perm_downloads),
            "open-external" to view.findViewById<CheckBox>(R.id.perm_external),
        )
        val offline = view.findViewById<CheckBox>(R.id.offline)

        // One tap for all of them, and the label says which way it will go.
        val toggleAll = view.findViewById<MaterialButton>(R.id.perm_all)
        fun syncToggleLabel() {
            toggleAll.setText(
                if (boxes.values.all { it.isChecked }) R.string.clear_all else R.string.select_all,
            )
        }
        for (box in boxes.values) box.setOnCheckedChangeListener { _, _ -> syncToggleLabel() }
        toggleAll.setOnClickListener {
            // Anything unticked means "select all"; only a full set clears.
            val turnOn = boxes.values.any { !it.isChecked }
            for (box in boxes.values) box.isChecked = turnOn
        }
        syncToggleLabel()

        AlertDialog.Builder(activity)
            .setTitle(R.string.add_title)
            .setView(view)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.add_confirm) { _, _ ->
                then(
                    Answer(
                        signIn = SignIn(
                            username = signInUser.text.toString().trim(),
                            password = signInPass.text.toString(),
                            autoSubmit = signInAuto.isChecked,
                        ),
                        url = urlField.text.toString(),
                        overrides = Installer.Overrides(
                            name = nameField.text.toString().trim().takeIf { it.isNotEmpty() },
                            permissions = boxes.filterValues { it.isChecked }.keys.toList(),
                            offline = if (offline.isChecked) "cache-first" else "none",
                        ),
                    ),
                )
            }
            .show()
    }
}
