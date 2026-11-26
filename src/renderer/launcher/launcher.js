'use strict';
/* Program Launcher: list, filter, and manage every installed site-app. */

const el = (id) => document.getElementById(id);

let apps = [];
let categories = [];
/** Filled in once by launcher.meta(); the status bar renders without it too. */
let meta = null;
let activeCategory = 'all';
let query = '';
let selectedId = null;

/* ---- Helpers ---- */

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const exp = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** exp;
  return `${value >= 10 || exp === 0 ? Math.round(value) : value.toFixed(1)} ${units[exp]}`;
}

function relativeTime(ts) {
  if (!ts) return 'never';
  const seconds = Math.round((Date.now() - ts) / 1000);
  if (seconds < 60) return 'just now';
  const steps = [
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.35, 'week'],
    [12, 'month'],
  ];
  let value = seconds / 60;
  let unit = 'minute';
  for (let i = 0; i < steps.length; i++) {
    if (value < steps[i][0]) break;
    value /= steps[i][0];
    unit = steps[i][1] === 'minute' ? 'hour' : steps[i][1];
  }
  const rounded = Math.round(value);
  return `${rounded} ${unit}${rounded === 1 ? '' : 's'} ago`;
}

function hostOf(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname.replace(/^www\./, '') + (parsed.port ? `:${parsed.port}` : '');
  } catch {
    return url;
  }
}

let toastTimer = null;
function toast(message, kind = '') {
  const node = el('toast');
  node.textContent = message;
  node.className = `toast ${kind}`.trim();
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 2600);
}

/* ---- Data ---- */

async function load() {
  [apps, categories] = await Promise.all([window.launcher.list(), window.launcher.categories()]);
  renderFilters();
  renderGrid();
  if (selectedId) {
    const still = apps.find((a) => a.id === selectedId);
    if (still) renderDrawer(still);
    else closeDrawer();
  }
  renderStatus();
}

function visibleApps() {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (activeCategory !== 'all' && (app.manifest.category || 'uncategorised') !== activeCategory) {
      return false;
    }
    if (!needle) return true;
    return (
      app.name.toLowerCase().includes(needle) ||
      (app.manifest.start_url || '').toLowerCase().includes(needle) ||
      (app.manifest.category || '').toLowerCase().includes(needle)
    );
  });
}

/* ---- Rendering ---- */

function renderFilters() {
  const container = el('filters');
  container.hidden = apps.length === 0;
  if (!apps.length) return container.replaceChildren();

  const all = { name: 'all', count: apps.length };
  container.replaceChildren(
    ...[all, ...categories].map((category) => {
      const button = document.createElement('button');
      button.className = `chip${activeCategory === category.name ? ' active' : ''}`;
      button.addEventListener('click', () => {
        activeCategory = category.name;
        renderFilters();
        renderGrid();
      });

      const label = document.createElement('span');
      label.textContent = category.name === 'all' ? 'All apps' : category.name;

      const count = document.createElement('span');
      count.className = 'count';
      count.textContent = category.count;

      button.append(label, count);
      return button;
    }),
  );
}

function renderGrid() {
  const list = visibleApps();
  const grid = el('grid');
  const empty = el('empty');

  if (!apps.length) {
    grid.replaceChildren();
    empty.hidden = false;
    el('empty-title').textContent = 'No apps installed yet';
    el('empty-body').innerHTML =
      'Open a site in browser mode and choose <strong>Install as App</strong>, or point SiteApp straight at a URL.';
    el('empty-new').hidden = false;
    el('empty-browse').hidden = false;
    return;
  }

  if (!list.length) {
    grid.replaceChildren();
    empty.hidden = false;
    el('empty-title').textContent = 'Nothing matches';
    el('empty-body').textContent = 'Try a different search term or category.';
    el('empty-new').hidden = true;
    el('empty-browse').hidden = true;
    return;
  }

  empty.hidden = true;
  grid.replaceChildren(
    ...list.map((app) => {
      const card = document.createElement('button');
      card.className = `card${app.id === selectedId ? ' selected' : ''}`;
      card.title = `${app.name}\n${app.manifest.start_url}`;
      card.addEventListener('click', () => select(app.id));
      card.addEventListener('dblclick', () => launch(app.id));

      const img = document.createElement('img');
      img.alt = '';
      if (app.icon) img.src = app.icon;

      const text = document.createElement('div');
      text.className = 'card-text';

      const name = document.createElement('div');
      name.className = 'card-name';
      const nameLabel = document.createElement('span');
      nameLabel.textContent = app.name;
      name.append(nameLabel);
      if (app.running) {
        const dot = document.createElement('span');
        dot.className = 'running-dot';
        dot.title = 'Running';
        name.append(dot);
      }

      const host = document.createElement('div');
      host.className = 'card-host';
      host.textContent = hostOf(app.manifest.start_url);

      const lastOpened = document.createElement('div');
      lastOpened.className = 'card-meta';
      lastOpened.textContent = app.stats.launches
        ? `Opened ${relativeTime(app.stats.lastOpenedAt)}`
        : 'Not opened yet';

      text.append(name, host, lastOpened);
      card.append(img, text);
      return card;
    }),
  );
}

function renderStatus() {
  const running = apps.filter((a) => a.running).length;
  const parts = [`${apps.length} app${apps.length === 1 ? '' : 's'} installed`];
  if (running) parts.push(`${running} running`);
  if (meta) parts.push(`SiteApp ${meta.version}`, `Electron ${meta.electron}`, meta.root);
  el('statusbar').textContent = parts.join('  ·  ');
  el('subtitle').textContent = apps.length
    ? `${apps.length} installed site-app${apps.length === 1 ? '' : 's'}`
    : 'Your installed site-apps';
}

/* ---- Drawer ---- */

function select(id) {
  selectedId = id;
  const app = apps.find((a) => a.id === id);
  renderGrid();
  if (app) renderDrawer(app);
}

function closeDrawer() {
  selectedId = null;
  el('drawer').hidden = true;
  renderGrid();
}

async function renderDrawer(app) {
  const drawer = el('drawer');
  drawer.hidden = false;

  el('d-icon').src = app.icon || '';
  el('d-name').textContent = app.name;
  const url = el('d-url');
  url.textContent = app.manifest.start_url;
  url.onclick = () => window.launcher.openBrowser(app.manifest.start_url);

  const win = app.manifest.window || {};
  const facts = {
    Category: app.manifest.category || 'uncategorised',
    Window: `${win.width || 1200} x ${win.height || 800}`,
    Chrome: win.chrome || 'none',
    Offline: app.manifest.offline || 'none',
    Network: app.manifest.network && app.manifest.network.restrict ? 'restricted' : 'unrestricted',
    Launches: String(app.stats.launches || 0),
    'Last opened': relativeTime(app.stats.lastOpenedAt),
    Installed: relativeTime(app.installedAt),
    Shortcuts: app.shortcuts.length ? app.shortcuts.map((s) => s.kind).join(', ') : 'none',
  };
  el('d-facts').replaceChildren(
    ...Object.entries(facts).flatMap(([key, value]) => {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      return [dt, dd];
    }),
  );

  const permissions = app.manifest.permissions || [];
  el('d-permissions').replaceChildren(
    ...(permissions.length
      ? permissions.map((permission) => {
          const chip = document.createElement('span');
          chip.className = 'perm-chip';
          chip.textContent = permission;
          return chip;
        })
      : [
          (() => {
            const chip = document.createElement('span');
            chip.className = 'perm-chip none';
            chip.textContent = 'No special permissions';
            return chip;
          })(),
        ]),
  );

  // Buttons
  el('d-launch').onclick = () => launch(app.id);
  el('d-edit').onclick = async () => {
    await window.launcher.edit(app.id);
    load();
  };
  el('d-uninstall').onclick = () => uninstall(app.id, app.name);
  el('d-reveal').onclick = () => window.launcher.reveal(app.id);
  el('d-export').onclick = async () => {
    const file = await window.launcher.exportManifest(app.id);
    if (file) toast(`Manifest written to ${file}`);
  };
  el('d-resync').onclick = async () => {
    try {
      await window.launcher.resyncIcon(app.id);
      toast('Icon re-synced');
      load();
    } catch (err) {
      toast(err.message, 'error');
    }
  };
  // Saved passwords: how many there are, and the one thing worth doing to
  // them from here. Reading one back is not on offer - the app fills it in,
  // nobody displays it.
  const passwordsButton = el('d-passwords');
  const showPasswordCount = async () => {
    const saved = await window.launcher.passwords(app.id);
    passwordsButton.textContent = saved.length
      ? `Forget ${saved.length} saved password${saved.length === 1 ? '' : 's'}`
      : 'No saved passwords';
    passwordsButton.disabled = saved.length === 0;
  };
  showPasswordCount();
  passwordsButton.onclick = async () => {
    const { forgotten } = await window.launcher.forgetPasswords(app.id);
    if (forgotten) toast(`Forgot ${forgotten} saved password${forgotten === 1 ? '' : 's'}`);
    showPasswordCount();
  };

  el('d-clear-cache').onclick = async () => {
    const { formatted } = await window.launcher.clearCache(app.id);
    toast(`Cleared ${formatted} of offline cache`);
    refreshUsage(app.id);
  };

  // Project mode section only applies to apps that declared dev settings.
  const devSection = el('d-dev-section');
  devSection.hidden = !app.manifest.dev;
  if (app.manifest.dev) {
    const status = await window.launcher.watchStatus(app.id);
    paintWatch(app.id, status);
  }

  refreshUsage(app.id);
}

function paintWatch(id, status) {
  const button = el('d-watch');
  button.textContent = status.watching ? 'Stop live reload' : 'Start live reload';
  el('d-watch-hint').textContent = status.watching
    ? `Watching: ${status.paths.join(', ')}`
    : status.reason || 'Reloads the app window when watched files change.';
  button.onclick = async () => {
    const next = await window.launcher.toggleWatch(id);
    paintWatch(id, next);
    toast(next.watching ? 'Live reload on' : 'Live reload off');
  };
}

async function refreshUsage(id) {
  const { disk } = await window.launcher.usage(id);
  const total = Math.max(disk.total, 1);
  const container = el('d-usage');

  const bar = document.createElement('div');
  bar.className = 'usage-bar';
  for (const [key, value] of [
    ['profile', disk.profile],
    ['cache', disk.cache],
    ['icons', disk.icons],
  ]) {
    const seg = document.createElement('span');
    seg.className = `seg-${key}`;
    seg.style.width = `${(value / total) * 100}%`;
    bar.append(seg);
  }

  const rows = [
    ['Profile data', disk.profile],
    ['Offline cache', disk.cache],
    ['Icons', disk.icons],
    ['Total', disk.total],
  ].map(([label, value]) => {
    const row = document.createElement('div');
    row.className = 'usage-row';
    const name = document.createElement('span');
    name.textContent = label;
    const size = document.createElement('strong');
    size.textContent = formatBytes(value);
    row.append(name, size);
    return row;
  });

  container.replaceChildren(bar, ...rows);
}

/* ---- Actions ---- */

async function launch(id) {
  try {
    await window.launcher.launch(id);
    toast('Launching…');
    setTimeout(load, 400);
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function uninstall(id, name) {
  try {
    const result = await window.launcher.uninstall(id);
    if (result.cancelled) return;
    if (result.removed) {
      toast(`${name} uninstalled — ${formatBytes(result.freedBytes)} freed`);
      closeDrawer();
    }
    load();
  } catch (err) {
    toast(err.message, 'error');
  }
}

/* ---- Wiring ---- */

el('search').addEventListener('input', (event) => {
  query = event.target.value;
  renderGrid();
});

el('new-app').addEventListener('click', async () => {
  await window.launcher.newApp();
  load();
});

el('import').addEventListener('click', async () => {
  const result = await window.launcher.importManifest();
  if (result) {
    toast(`Installed ${result.record.name}`);
    load();
  }
});

el('empty-new').addEventListener('click', async () => {
  await window.launcher.newApp();
  load();
});

el('empty-browse').addEventListener('click', () => window.launcher.openBrowser());
el('d-close').addEventListener('click', closeDrawer);

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && selectedId) closeDrawer();
  else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    el('search').focus();
  } else if (event.key === 'Enter' && selectedId && document.activeElement?.tagName !== 'INPUT') {
    launch(selectedId);
  }
});

window.launcher.onRefresh(() => load());

window.launcher.meta().then((value) => {
  meta = value;
  renderStatus();
});

load();
