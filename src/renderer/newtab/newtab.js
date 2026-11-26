'use strict';
/* New-tab page: search box plus one-click access to installed site-apps. */

const el = (id) => document.getElementById(id);

const form = el('search-form');
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = el('search').value.trim();
  if (value) window.newtab.navigate(value);
});

el('open-launcher').addEventListener('click', () => window.newtab.openLauncher());

function renderApps(apps) {
  const section = el('apps-section');
  section.hidden = apps.length === 0;
  el('empty').hidden = apps.length > 0;
  if (!apps.length) return;

  el('apps').replaceChildren(
    ...apps.slice(0, 12).map((app) => {
      const button = document.createElement('button');
      button.className = 'app';
      button.title = app.manifest.start_url;
      button.addEventListener('click', () => window.newtab.launch(app.id));

      const img = document.createElement('img');
      img.alt = '';
      if (app.icon) img.src = app.icon;

      const label = document.createElement('span');
      label.textContent = app.manifest.short_name || app.name;

      button.append(img, label);
      return button;
    }),
  );
}

function renderBookmarks(bookmarks) {
  const section = el('bookmarks-section');
  section.hidden = bookmarks.length === 0;
  if (!bookmarks.length) return;

  el('bookmarks').replaceChildren(
    ...bookmarks.slice(0, 12).map((bookmark) => {
      const button = document.createElement('button');
      button.className = 'bookmark';
      button.title = bookmark.url;
      button.addEventListener('click', () => window.newtab.navigate(bookmark.url));

      const dot = document.createElement('span');
      dot.className = 'dot';

      const title = document.createElement('span');
      title.className = 'b-title';
      title.textContent = bookmark.title || bookmark.url;

      button.append(dot, title);
      return button;
    }),
  );
}

async function load() {
  try {
    const [apps, bookmarks] = await Promise.all([window.newtab.apps(), window.newtab.bookmarks()]);
    renderApps(apps);
    renderBookmarks(bookmarks);
  } catch (err) {
    console.error('new tab could not load its data', err);
  }
}

el('search').focus();
load();
