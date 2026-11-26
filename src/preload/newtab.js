'use strict';
/**
 * Preload for browser tabs.
 *
 * A tab's preload runs for *every* page that tab loads, including untrusted
 * sites, so the privileged API below is exposed only when the document really
 * is our bundled new-tab page. The main process independently verifies the
 * sender frame on each of these channels - this check is the first of two.
 */
const { contextBridge, ipcRenderer } = require('electron');

function isOwnNewTabPage() {
  try {
    if (window.location.protocol !== 'file:') return false;
    const pathname = decodeURIComponent(window.location.pathname).replace(/\\/g, '/').toLowerCase();
    return pathname.endsWith('/renderer/newtab/index.html');
  } catch {
    return false;
  }
}

if (isOwnNewTabPage()) {
  contextBridge.exposeInMainWorld('newtab', {
    apps: () => ipcRenderer.invoke('newtab:apps'),
    launch: (id) => ipcRenderer.invoke('newtab:launch', id),
    bookmarks: () => ipcRenderer.invoke('browser:bookmarks'),
    openLauncher: () => ipcRenderer.invoke('launcher:open'),
    navigate: (url) => ipcRenderer.send('newtab:navigate', url),
  });
}

/* ------------------------------------------------------------- passwords */

/**
 * Remembering a login.
 *
 * The same code as src/preload/siteapp.js, and it has to be kept in step by
 * hand: a sandboxed preload cannot require a module of ours, only electron,
 * so there is nowhere shared to put it.
 *
 * All of this runs in the isolated world. That matters: an isolated world
 * shares the DOM with the page but nothing else, so listeners here read the
 * fields the user typed into without the page being able to see the listener,
 * the channel, or anything that came back from the main process.
 *
 * Detection is deliberately dumb, because login forms are not a standard: find
 * a filled password field, take the likeliest username field near it, and
 * report the pair when the form is submitted - or when a button that looks
 * like a submit is clicked, which is how a single-page app "submits".
 */

/** The username field for a password field: the text input just before it. */
function usernameFor(passwordField) {
  const scope = passwordField.form || document;
  const fields = Array.from(scope.querySelectorAll('input')).filter((input) => {
    const type = (input.type || 'text').toLowerCase();
    return ['text', 'email', 'tel', 'username'].includes(type) && input.offsetParent !== null;
  });
  if (!fields.length) return null;
  // The one immediately above the password box, which is where every login
  // form on earth puts it.
  const above = fields.filter(
    (input) => passwordField.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_PRECEDING,
  );
  return (above.length ? above[above.length - 1] : fields[0]) || null;
}

function passwordFieldIn(root) {
  const fields = Array.from(root.querySelectorAll('input[type="password"]'));
  return fields.find((field) => field.value && field.value.length > 0) || null;
}

/** Report a filled-in login to the main process, which decides what to ask. */
function offerCredentials(passwordField) {
  if (!passwordField || !passwordField.value) return;
  // A "change your password" form has more than one password box; those are
  // not a login and guessing which is which would get it wrong.
  const boxes = Array.from((passwordField.form || document).querySelectorAll('input[type="password"]'));
  if (boxes.length > 1) return;
  const username = usernameFor(passwordField);
  ipcRenderer.send('browser:credential-offer', {
    username: username ? String(username.value || '') : '',
    password: String(passwordField.value),
  });
}

function watchLogins() {
  // A real form submit.
  document.addEventListener(
    'submit',
    (event) => {
      const form = event.target;
      if (!form || !form.querySelectorAll) return;
      offerCredentials(passwordFieldIn(form));
    },
    true,
  );

  // A single-page app, where "submit" is a click on a button and the form
  // element either does not exist or never fires anything.
  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!target || !target.closest) return;
      const button = target.closest('button, input[type="submit"], [role="button"]');
      if (!button) return;
      offerCredentials(passwordFieldIn(button.form || document));
    },
    true,
  );

  // Enter in the password box itself.
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Enter') return;
      const field = event.target;
      if (!field || (field.type || '').toLowerCase() !== 'password') return;
      offerCredentials(field);
    },
    true,
  );
}

/**
 * Fill a saved login.
 *
 * Sent by the main process when it recognises the page's origin - never in
 * response to anything the page did, because a page that could ask to be
 * filled could ask on behalf of an attacker. Values are set through the
 * native setter and followed by input/change events, or React and Vue never
 * notice the field changed.
 */
function fillCredentials({ username, password, autoSubmit }) {
  const attempt = () => {
    const field = Array.from(document.querySelectorAll('input[type="password"]')).find(
      (input) => input.offsetParent !== null && !input.value,
    );
    if (!field) return false;
    const user = usernameFor(field);
    if (user && !user.value && username) setValue(user, username);
    setValue(field, password);
    if (autoSubmit) submitLogin(field);
    return true;
  };
  if (attempt()) return;
  // A login form that is drawn by script arrives later than the page does.
  let tries = 0;
  const timer = setInterval(() => {
    if (attempt() || (tries += 1) > 20) clearInterval(timer);
  }, 250);
}

/**
 * Sign in without waiting to be asked.
 *
 * Only ever done once per page load. A saved password that has gone stale
 * would otherwise be resubmitted the moment the login screen came back, over
 * and over, which is how an account gets locked out.
 *
 * A click on the real button beats form.submit(): most login screens hang
 * their work on the button's own handler, and half of them have no form
 * element at all.
 */
let submitted = false;
function submitLogin(passwordField) {
  if (submitted) return;
  submitted = true;
  setTimeout(() => {
    const form = passwordField.form;
    const scope = form || document;
    const button = scope.querySelector(
      'button[type="submit"], input[type="submit"], button:not([type="button"]):not([type="reset"])',
    );
    if (button) button.click();
    else if (form && form.requestSubmit) form.requestSubmit();
    else if (form) form.submit();
  }, 150);
}

function setValue(field, value) {
  const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(prototype.prototype, 'value');
  if (setter && setter.set) setter.set.call(field, value);
  else field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  field.dispatchEvent(new Event('change', { bubbles: true }));
}

ipcRenderer.on('browser:credential-fill', (_event, payload) => {
  try {
    if (payload && payload.password) fillCredentials(payload);
  } catch (err) {
    /* a page that will not be filled is not worth breaking */
  }
});

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', watchLogins, { once: true });
} else {
  watchLogins();
}
