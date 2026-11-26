'use strict';
/* The install / edit dialog: builds a manifest from the form and submits it. */

const el = (id) => document.getElementById(id);

/** Permissions that deserve a visible warning tint when switched on. */
const SENSITIVE = new Set(['camera', 'microphone', 'geolocation', 'display-capture', 'filesystem', 'usb', 'serial', 'hid']);

const OFFLINE_HINTS = {
  none: 'Every load goes to the network. Nothing is stored on disk.',
  'cache-first': 'Stored pages are served instantly and the app keeps working offline. Content can lag behind the site.',
  'stale-while-revalidate': 'Stored pages are served instantly, then refreshed in the background for next time.',
};

let draft = null;
/** A local file path or data URL chosen by the user; null means keep the draft's. */
let iconSource = null;

/* ---- Tabs ---- */

for (const tab of document.querySelectorAll('.tab')) {
  tab.addEventListener('click', () => {
    for (const other of document.querySelectorAll('.tab')) other.classList.toggle('active', other === tab);
    for (const panel of document.querySelectorAll('.panel')) {
      panel.classList.toggle('active', panel.id === `panel-${tab.dataset.panel}`);
    }
  });
}

/* ---- Form -> manifest ---- */

function lines(value) {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function collect() {
  const permissions = [...document.querySelectorAll('.perm input:checked')].map((input) => input.value);
  const devMode = el('dev-mode').checked;

  const manifest = {
    name: el('name').value.trim(),
    short_name: el('short-name').value.trim() || undefined,
    start_url: el('start-url').value.trim(),
    category: el('category').value.trim() || undefined,
    offline: el('offline').value,
    permissions,
    platforms: ['desktop'],
    window: {
      width: Number(el('width').value) || 1200,
      height: Number(el('height').value) || 800,
      minWidth: Number(el('min-width').value) || undefined,
      minHeight: Number(el('min-height').value) || undefined,
      resizable: el('resizable').checked,
      fullscreen: el('fullscreen').checked,
      alwaysOnTop: el('always-on-top').checked,
      chrome: el('chrome-mode').value,
    },
    tray: el('tray').checked,
    singleInstance: el('single-instance').checked,
  };

  if (el('restrict-network').checked) {
    manifest.network = { restrict: true, allow: lines(el('allow-list').value) };
  }
  const csp = el('csp').value.trim();
  if (csp) manifest.csp = csp;
  const userAgent = el('user-agent').value.trim();
  if (userAgent) manifest.userAgent = userAgent;

  if (devMode) {
    manifest.dev = {
      liveReload: el('live-reload').checked,
      watch: lines(el('watch-paths').value),
      openDevTools: el('open-devtools').checked,
    };
  }

  return manifest;
}

/* ---- Rendering ---- */

function renderPermissions(labels) {
  el('perms').replaceChildren(
    ...Object.entries(labels).map(([token, label]) => {
      const wrapper = document.createElement('label');
      wrapper.className = `perm${SENSITIVE.has(token) ? ' sensitive' : ''}`;

      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = token;
      input.checked = (draft.permissions || []).includes(token);
      input.addEventListener('change', () => {
        wrapper.classList.toggle('checked', input.checked);
        validate();
      });

      const text = document.createElement('span');
      text.textContent = label;

      wrapper.classList.toggle('checked', input.checked);
      wrapper.append(input, text);
      return wrapper;
    }),
  );
}

function showMessages({ errors = [], warnings = [] }) {
  const container = el('messages');
  if (errors.length) {
    container.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'error';
    p.textContent = errors[0];
    p.title = errors.join('\n');
    container.append(p);
    return;
  }
  if (warnings.length) {
    container.innerHTML = '';
    const p = document.createElement('p');
    p.className = 'warning';
    p.textContent = warnings[0];
    p.title = warnings.join('\n');
    container.append(p);
    return;
  }
  container.replaceChildren();
}

let validateTimer = null;
function validate() {
  clearTimeout(validateTimer);
  validateTimer = setTimeout(async () => {
    const result = await window.installer.validate(collect());
    showMessages(result);
    el('submit').disabled = !result.ok;
  }, 140);
}

/* ---- Icon ---- */

/** Same hash the icon pipeline uses, so the preview shows the real colour. */
function hueFor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return hash % 360;
}

/** Draw the placeholder tile for a name with no usable icon. */
function showFallbackIcon() {
  const name = el('name').value.trim() || draft?.name || 'App';
  const letters =
    name
      .split(/\s+/)
      .slice(0, 2)
      .map((word) => word[0])
      .join('')
      .toUpperCase()
      .slice(0, 2) || '?';
  const hue = hueFor(draft?.id || name);
  const tile = el('icon-fallback');
  tile.textContent = letters;
  tile.style.background = `linear-gradient(145deg, hsl(${hue} 72% 58%), hsl(${(hue + 42) % 360} 68% 46%))`;
  tile.style.fontSize = letters.length > 1 ? '24px' : '30px';
  tile.hidden = false;
  el('icon-preview').hidden = true;
}

function showImageIcon(src) {
  el('icon-preview').src = src;
  el('icon-preview').hidden = false;
  el('icon-fallback').hidden = true;
}

async function setIconPreview(source) {
  if (!source) {
    showFallbackIcon();
    return;
  }
  if (typeof source === 'string' && source.startsWith('data:')) {
    showImageIcon(source);
    return;
  }
  try {
    const preview = await window.installer.previewIcon(source);
    if (preview) {
      showImageIcon(preview);
      el('icon-note').textContent = '';
    } else {
      showFallbackIcon();
      el('icon-note').textContent = 'No icon found on that site — a letter tile will be used.';
    }
  } catch {
    showFallbackIcon();
    el('icon-note').textContent = 'That icon could not be loaded — a letter tile will be used.';
  }
}

el('pick-icon').addEventListener('click', async () => {
  try {
    const picked = await window.installer.pickIcon();
    if (!picked) return;
    iconSource = picked.path;
    showImageIcon(picked.preview);
    el('icon-note').textContent = 'Using a custom icon.';
  } catch (err) {
    el('icon-note').textContent = err.message;
  }
});

/* ---- Conditional sections ---- */

el('restrict-network').addEventListener('change', (event) => {
  el('allow-wrap').hidden = !event.target.checked;
  validate();
});

el('dev-mode').addEventListener('change', (event) => {
  el('dev-wrap').hidden = !event.target.checked;
  validate();
});

el('offline').addEventListener('change', (event) => {
  el('offline-hint').textContent = OFFLINE_HINTS[event.target.value] || '';
  validate();
});

el('pick-folder').addEventListener('click', async () => {
  const folder = await window.installer.pickFolder();
  if (!folder) return;
  const current = el('watch-paths').value.trim();
  el('watch-paths').value = current ? `${current}\n${folder}` : folder;
});

for (const id of ['name', 'start-url', 'short-name', 'category', 'width', 'height', 'min-width', 'min-height', 'chrome-mode', 'allow-list', 'csp', 'user-agent', 'shortcut-label']) {
  el(id).addEventListener('input', validate);
}

// The placeholder tile follows the name as it is typed.
el('name').addEventListener('input', () => {
  if (!el('icon-fallback').hidden) showFallbackIcon();
});

/* ---- Submit ---- */

el('cancel').addEventListener('click', () => window.installer.cancel());

el('submit').addEventListener('click', async () => {
  const button = el('submit');
  const original = button.textContent;
  button.disabled = true;
  button.textContent = draft.mode === 'edit' ? 'Saving…' : 'Installing…';

  try {
    const result = await window.installer.submit(collect(), {
      iconSource,
      // Kept out of the manifest deliberately: it is saved to the app's own
      // encrypted store, not to a document that gets exported and shared.
      signIn: {
        username: el('sign-in-user').value,
        password: el('sign-in-pass').value,
        autoSubmit: el('sign-in-auto').checked,
      },
      shortcuts: {
        startMenu: el('sc-start-menu').checked,
        desktop: el('sc-desktop').checked,
        startup: el('sc-startup').checked,
        label: el('shortcut-label').value.trim(),
      },
    });
    // A returned error means the dialog stays open so the user can fix it.
    if (result && result.error) {
      showMessages({ errors: [result.error, ...(result.details || [])] });
      button.disabled = false;
      button.textContent = original;
    }
  } catch (err) {
    showMessages({ errors: [err.message] });
    button.disabled = false;
    button.textContent = original;
  }
});

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') window.installer.cancel();
  else if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) el('submit').click();
});

/* ---- Windows shortcut arrow (machine-wide) ---- */

/**
 * Wire the "hide the arrow" control, but only where it means anything. It is a
 * Windows registry setting covering every shortcut on the PC, so the row stays
 * hidden elsewhere rather than pretending to work.
 */
async function setUpLinkArrow() {
  const state = await window.installer.linkArrow();
  if (!state || !state.supported) return;

  const row = el('arrow-row');
  const box = el('hide-link-arrow');
  const note = el('arrow-note');
  row.hidden = false;
  box.checked = Boolean(state.hidden);

  box.addEventListener('change', async () => {
    const wanted = box.checked;
    box.disabled = true;
    const result = await window.installer.setLinkArrow(wanted);
    box.disabled = false;
    if (!result.ok) {
      box.checked = !wanted;
      note.textContent = result.error || 'Windows refused the change.';
      return;
    }
    note.textContent = result.changed
      ? 'Saved. Restart Explorer, or sign out and back in, to see it.'
      : '';
  });

  el('restart-explorer').addEventListener('click', async () => {
    note.textContent = 'Restarting Explorer…';
    const ok = await window.installer.restartExplorer();
    note.textContent = ok ? 'Explorer restarted.' : 'Could not restart Explorer.';
  });
}

/* ---- Boot ---- */

async function boot() {
  const [loaded, labels] = await Promise.all([
    window.installer.draft(),
    window.installer.permissionLabels(),
  ]);
  draft = loaded || {};

  const isEdit = draft.mode === 'edit';
  document.title = isEdit ? 'App settings' : 'Install as App';
  el('submit').textContent = isEdit ? 'Save changes' : 'Install';

  el('name').value = draft.name || '';
  el('short-name').value = draft.short_name || '';
  el('start-url').value = draft.start_url || '';
  el('category').value = draft.category || '';
  el('offline').value = draft.offline || 'none';
  el('offline-hint').textContent = OFFLINE_HINTS[el('offline').value];

  const win = draft.window || {};
  el('width').value = win.width || 1200;
  el('height').value = win.height || 800;
  el('min-width').value = win.minWidth || '';
  el('min-height').value = win.minHeight || '';
  el('resizable').checked = win.resizable !== false;
  el('fullscreen').checked = Boolean(win.fullscreen);
  el('always-on-top').checked = Boolean(win.alwaysOnTop);
  el('chrome-mode').value = win.chrome || 'none';
  el('tray').checked = Boolean(draft.tray);
  el('single-instance').checked = draft.singleInstance !== false;

  // Editing an app shows the shortcuts it actually has; installing shows the
  // defaults, which are a Start Menu entry and nothing else.
  const sc = draft.shortcuts || {};
  el('sc-start-menu').checked = sc.startMenu !== false;
  // A new app gets a desktop icon by default; an installed one shows the truth.
  el('sc-desktop').checked = isEdit ? Boolean(sc.desktop) : sc.desktop !== false;
  el('sc-startup').checked = Boolean(sc.startup);
  el('shortcut-label').value = sc.label || '';
  el('shortcut-label').placeholder = draft.name || 'Same as the app name';
  await setUpLinkArrow();

  // Sign-in details. The username comes back when editing; the password never
  // leaves the main process, so the field stays empty and says so.
  const signIn = draft.signIn || {};
  el('sign-in-user').value = signIn.username || '';
  el('sign-in-auto').checked = signIn.autoSubmit !== false;
  el('sign-in-pass').placeholder = signIn.hasPassword ? 'Saved — leave blank to keep it' : 'Optional';

  const network = draft.network || {};
  el('restrict-network').checked = Boolean(network.restrict);
  el('allow-wrap').hidden = !network.restrict;
  el('allow-list').value = (network.allow || []).join('\n');

  el('csp').value = draft.csp || '';
  el('user-agent').value = draft.userAgent || '';

  if (draft.dev) {
    el('dev-mode').checked = true;
    el('dev-wrap').hidden = false;
    el('live-reload').checked = draft.dev.liveReload !== false;
    el('open-devtools').checked = Boolean(draft.dev.openDevTools);
    el('watch-paths').value = (draft.dev.watch || []).join('\n');
  }

  renderPermissions(labels);
  await setIconPreview(draft.icon);

  // Start on whichever field still needs the user's attention.
  (draft.name ? el('start-url') : el('name')).focus();
  validate();
}

boot().catch((err) => showMessages({ errors: [`Could not open this dialog: ${err.message}`] }));
