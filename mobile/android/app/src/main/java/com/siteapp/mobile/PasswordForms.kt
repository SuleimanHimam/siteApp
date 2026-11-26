package com.siteapp.mobile

/**
 * Finding a login form in someone else's page, and filling it back in.
 *
 * Login forms are not a standard, so this is deliberately dumb: a filled
 * password box, and the likeliest text box above it. The pair is reported when
 * the form is submitted, when a button that looks like a submit is clicked
 * (which is how a single-page app "submits"), or on Enter in the password box.
 *
 * The desktop does the same work in src/preload/siteapp.js, where it gets an
 * isolated world to do it in. A WebView has no isolated world, so the script
 * runs in the page and talks back through a named bridge. That bridge accepts
 * one thing - an offer, which always ends in a dialog the user has to confirm -
 * and returns nothing, so a page can neither read what is stored nor ask to be
 * filled. The origin an entry is filed under is taken natively from the main
 * frame's own URL, never from anything the page says.
 */
object PasswordForms {

    /** Watch for a login being submitted, and report it to [bridge]. */
    fun watchScript(bridge: String): String = """
        (function () {
          try {
            if (window.__siteappWatchingLogins) return;
            window.__siteappWatchingLogins = true;

            function usernameFor(field) {
              var scope = field.form || document;
              var all = Array.prototype.slice.call(scope.querySelectorAll('input'));
              var text = all.filter(function (input) {
                var type = (input.type || 'text').toLowerCase();
                return ['text', 'email', 'tel'].indexOf(type) !== -1 && input.offsetParent !== null;
              });
              if (!text.length) return null;
              var above = text.filter(function (input) {
                return field.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING;
              });
              return above.length ? above[above.length - 1] : text[0];
            }

            function filledPassword(root) {
              var boxes = Array.prototype.slice.call(root.querySelectorAll('input[type="password"]'));
              for (var i = 0; i < boxes.length; i++) if (boxes[i].value) return boxes[i];
              return null;
            }

            function offer(field) {
              if (!field || !field.value) return;
              // Two password boxes is a "change your password" form, not a login.
              var scope = field.form || document;
              if (scope.querySelectorAll('input[type="password"]').length > 1) return;
              var user = usernameFor(field);
              try {
                window.$bridge.offer(user ? String(user.value || '') : '', String(field.value));
              } catch (err) { }
            }

            document.addEventListener('submit', function (event) {
              var form = event.target;
              if (form && form.querySelectorAll) offer(filledPassword(form));
            }, true);

            document.addEventListener('click', function (event) {
              var target = event.target;
              if (!target || !target.closest) return;
              var button = target.closest('button, input[type="submit"], [role="button"]');
              if (!button) return;
              offer(filledPassword(button.form || document));
            }, true);

            document.addEventListener('keydown', function (event) {
              if (event.key !== 'Enter') return;
              var field = event.target;
              if (field && (field.type || '').toLowerCase() === 'password') offer(field);
            }, true);
          } catch (err) { }
        })();
    """.trimIndent()

    /**
     * Put a saved login back into the form.
     *
     * Values are set through the native setter and followed by input and change
     * events, or React and Vue never notice the field changed. A form drawn by
     * script arrives after the page does, so this keeps looking for a few
     * seconds before giving up.
     */
    fun fillScript(username: String, password: String, autoSubmit: Boolean = false): String = """
        (function () {
          try {
            var user = ${quote(username)};
            var pass = ${quote(password)};
            var auto = $autoSubmit;
            var submitted = false;
            function setValue(field, value) {
              var proto = Object.getPrototypeOf(field);
              var desc = Object.getOwnPropertyDescriptor(proto, 'value');
              if (desc && desc.set) desc.set.call(field, value); else field.value = value;
              field.dispatchEvent(new Event('input', { bubbles: true }));
              field.dispatchEvent(new Event('change', { bubbles: true }));
            }
            function usernameFor(field) {
              var scope = field.form || document;
              var all = Array.prototype.slice.call(scope.querySelectorAll('input'));
              var text = all.filter(function (input) {
                var type = (input.type || 'text').toLowerCase();
                return ['text', 'email', 'tel'].indexOf(type) !== -1 && input.offsetParent !== null;
              });
              if (!text.length) return null;
              var above = text.filter(function (input) {
                return field.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING;
              });
              return above.length ? above[above.length - 1] : text[0];
            }
            /*
             * Sign in without waiting to be asked - once per page load, never
             * more. A saved password that has gone stale would otherwise be
             * resubmitted the moment the login screen came back, over and
             * over, which is how an account gets locked out.
             *
             * A click on the real button beats form.submit(): most login
             * screens hang their work on the button's own handler, and half of
             * them have no form element at all.
             */
            function signIn(field) {
              if (submitted) return;
              submitted = true;
              setTimeout(function () {
                var form = field.form;
                var scope = form || document;
                var button = scope.querySelector(
                  'button[type="submit"], input[type="submit"], button:not([type="button"]):not([type="reset"])'
                );
                if (button) button.click();
                else if (form && form.requestSubmit) form.requestSubmit();
                else if (form) form.submit();
              }, 150);
            }
            function attempt() {
              var boxes = Array.prototype.slice.call(document.querySelectorAll('input[type="password"]'));
              for (var i = 0; i < boxes.length; i++) {
                var field = boxes[i];
                if (field.offsetParent === null || field.value) continue;
                var name = usernameFor(field);
                if (name && !name.value && user) setValue(name, user);
                setValue(field, pass);
                if (auto) signIn(field);
                return true;
              }
              return false;
            }
            if (attempt()) return;
            var tries = 0;
            var timer = setInterval(function () {
              if (attempt() || ++tries > 20) clearInterval(timer);
            }, 250);
          } catch (err) { }
        })();
    """.trimIndent()

    /** A JavaScript string literal - the password is data, never code. */
    fun quote(text: String): String {
        val out = StringBuilder("\"")
        for (character in text) {
            when (character) {
                '\\' -> out.append("\\\\")
                '"' -> out.append("\\\"")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                '<' -> out.append("\\u003c")
                '>' -> out.append("\\u003e")
                '&' -> out.append("\\u0026")
                '\u2028' -> out.append("\\u2028")
                '\u2029' -> out.append("\\u2029")
                else -> if (character.code < 0x20) out.append("\\u%04x".format(character.code)) else out.append(character)
            }
        }
        return out.append('"').toString()
    }
}
