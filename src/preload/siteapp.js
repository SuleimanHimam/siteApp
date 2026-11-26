'use strict';
/**
 * Preload injected into site-app content.
 *
 * Deliberately tiny. The site is untrusted, so this exposes read-only facts
 * about the container and nothing that can touch the filesystem, the registry
 * or other apps. Its purpose is to let a web app detect that it is running as
 * an installed site-app and adapt (hide its own install prompt, show a title
 * bar, and so on).
 *
 * It also watches login forms, so an installed app can remember a password the
 * way a browser does. That work happens here, in the isolated world, and none
 * of it is exposed to the page: the page cannot ask what is stored, cannot ask
 * to be filled, and cannot see the channel. See src/main/core/credentials.js.
 */
const { contextBridge, webFrame, ipcRenderer } = require('electron');

/**
 * Tell the page it is installed.
 *
 * The web platform's answer to "am I running as an app?" is
 * `matchMedia('(display-mode: standalone)')`, and Chromium only reports that
 * for windows its own PWA machinery opened. An Electron site-app is standalone
 * by every meaningful measure - no tabs, no address bar, its own icon and
 * window - but reports "browser", so sites treat it as a browser tab: they
 * skip the splash animation they wrote for their installed users, and they
 * show an "install this app" banner inside the installed app.
 *
 * So the query is answered honestly rather than literally. Only display-mode
 * is touched; every other media query goes to the real implementation.
 */
function claimStandalone() {
  const source = `(() => {
    try {
      const native = window.matchMedia.bind(window);
      // Compared as text with the spaces taken out: a backslash escape inside
      // this template literal would be eaten before the page ever sees it.
      const APPLIKE = ['display-mode:standalone', 'display-mode:minimal-ui',
                       'display-mode:window-controls-overlay'];
      window.matchMedia = (query) => {
        const list = native(query);
        if (typeof query !== 'string') return list;
        const flat = query.toLowerCase().split(' ').join('');
        let forced = null;
        if (APPLIKE.some((mode) => flat.indexOf(mode) !== -1)) forced = true;
        else if (flat.indexOf('display-mode:browser') !== -1) forced = false;
        if (forced === null) return list;
        return new Proxy(list, {
          get(target, prop) {
            if (prop === 'matches') return forced;
            const value = target[prop];
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      };
      // Safari's older spelling, which plenty of sites still check first.
      Object.defineProperty(navigator, 'standalone', {
        get: () => true,
        configurable: true,
      });
    } catch (err) {
      /* a page that has frozen these keeps whatever it chose */
    }
  })()`;
  try {
    webFrame.executeJavaScript(source);
  } catch (err) {
    /* not fatal: the site simply sees a browser */
  }
}

function readInfo() {
  const arg = process.argv.find((a) => a.startsWith('--siteapp-info='));
  if (!arg) return null;
  try {
    return JSON.parse(decodeURIComponent(arg.slice('--siteapp-info='.length)));
  } catch {
    return null;
  }
}

const info = readInfo();

claimStandalone();

if (info) {
  contextBridge.exposeInMainWorld('siteapp', Object.freeze({
    isSiteApp: true,
    id: info.id,
    name: info.name,
    shortName: info.short_name,
    category: info.category,
    version: info.version,
    platform: process.platform,
    /** Permissions this app was installed with, so a page can degrade gracefully. */
    permissions: Object.freeze([...(info.permissions || [])]),
    offline: info.offline,
    devMode: Boolean(info.dev),
  }));
}

/* ------------------------------------------------------------- passwords */

/**
 * Remembering a login, the way a browser does.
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
  ipcRenderer.send('siteapp:credential-offer', {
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

ipcRenderer.on('siteapp:credential-fill', (_event, payload) => {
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
