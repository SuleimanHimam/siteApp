'use strict';
/* Browser-mode chrome: renders tabs, drives the omnibox, opens the installer. */

const el = (id) => document.getElementById(id);
const nodes = {
  tabs: el('tabs'),
  newTab: el('new-tab'),
  back: el('back'),
  forward: el('forward'),
  reload: el('reload'),
  reloadIcon: el('reload-icon'),
  address: el('address'),
  scheme: el('scheme-icon'),
  bookmark: el('bookmark'),
  bookmarkIcon: el('bookmark-icon'),
  install: el('install'),
  launcher: el('launcher'),
  suggestions: el('suggestions'),
  privateBadge: el('private-badge'),
};

let state = { tabs: [], url: '', loading: false };
let addressFocused = false;
let suggestions = [];
let selectedSuggestion = -1;

/* ---- Toolbar wiring ---- */

nodes.back.addEventListener('click', () => window.browser.command('back'));
nodes.forward.addEventListener('click', () => window.browser.command('forward'));
nodes.reload.addEventListener('click', () => window.browser.command(state.loading ? 'stop' : 'reload'));
nodes.newTab.addEventListener('click', () => window.browser.command('new-tab'));
nodes.bookmark.addEventListener('click', () => window.browser.command('bookmark'));
el('print').addEventListener('click', () => window.browser.command('print-menu'));
nodes.launcher.addEventListener('click', () => window.browser.openLauncher());

nodes.install.addEventListener('click', async () => {
  nodes.install.disabled = true;
  try {
    await window.browser.installActiveTab();
  } finally {
    nodes.install.disabled = !state.canInstall;
  }
});

/* ---- Omnibox ---- */

nodes.address.addEventListener('focus', () => {
  addressFocused = true;
  nodes.address.select();
  refreshSuggestions(nodes.address.value);
});

nodes.address.addEventListener('blur', () => {
  addressFocused = false;
  // Let a click on a suggestion land before the list disappears.
  setTimeout(hideSuggestions, 120);
  render();
});

nodes.address.addEventListener('input', () => refreshSuggestions(nodes.address.value));

nodes.address.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    const chosen = selectedSuggestion >= 0 ? suggestions[selectedSuggestion] : null;
    window.browser.command('navigate', chosen ? chosen.url : nodes.address.value);
    hideSuggestions();
    nodes.address.blur();
  } else if (event.key === 'Escape') {
    hideSuggestions();
    nodes.address.blur();
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!suggestions.length) return;
    event.preventDefault();
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    selectedSuggestion = (selectedSuggestion + delta + suggestions.length + 1) % (suggestions.length + 1);
    if (selectedSuggestion === suggestions.length) selectedSuggestion = -1;
    renderSuggestions();
  }
});

let suggestTimer = null;
function refreshSuggestions(query) {
  clearTimeout(suggestTimer);
  suggestTimer = setTimeout(async () => {
    const text = query.trim();
    if (!text) return hideSuggestions();
    const [history, bookmarks] = await Promise.all([
      window.browser.history(text),
      window.browser.bookmarks(),
    ]);
    const needle = text.toLowerCase();
    const marks = bookmarks
      .filter((b) => b.url.toLowerCase().includes(needle) || (b.title || '').toLowerCase().includes(needle))
      .slice(0, 3)
      .map((b) => ({ ...b, kind: 'bookmark' }));
    const seen = new Set(marks.map((m) => m.url));
    const hist = history
      .filter((h) => !seen.has(h.url))
      .slice(0, 6)
      .map((h) => ({ ...h, kind: 'history' }));
    suggestions = [...marks, ...hist];
    selectedSuggestion = -1;
    renderSuggestions();
  }, 90);
}

function renderSuggestions() {
  if (!suggestions.length || !addressFocused) return hideSuggestions();
  nodes.suggestions.hidden = false;
  nodes.suggestions.replaceChildren(
    ...suggestions.map((item, index) => {
      const button = document.createElement('button');
      button.className = `suggestion${index === selectedSuggestion ? ' selected' : ''}`;
      button.addEventListener('mousedown', (event) => {
        event.preventDefault();
        window.browser.command('navigate', item.url);
        hideSuggestions();
      });

      const title = document.createElement('span');
      title.className = 's-title';
      title.textContent = item.title || item.url;

      const url = document.createElement('span');
      url.className = 's-url';
      url.textContent = item.url;

      const kind = document.createElement('span');
      kind.className = 's-kind';
      kind.textContent = item.kind;

      button.append(title, url, kind);
      return button;
    }),
  );
}

function hideSuggestions() {
  nodes.suggestions.hidden = true;
  suggestions = [];
  selectedSuggestion = -1;
}

/* ---- Keyboard shortcuts ---- */

window.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.key.toLowerCase() === 't') window.browser.command('new-tab');
  else if (mod && event.key.toLowerCase() === 'w') window.browser.command('close-tab');
  else if (mod && event.key.toLowerCase() === 'l') nodes.address.focus();
  else if (mod && event.key.toLowerCase() === 'n') window.browser.command('new-window');
  else if (mod && event.key.toLowerCase() === 'r') window.browser.command('reload');
  else if (event.key === 'F5') window.browser.command('reload');
  else if (event.key === 'F12') window.browser.command('devtools');
  else if (mod && event.key >= '1' && event.key <= '9') {
    const index = Number(event.key) - 1;
    if (state.tabs[index]) window.browser.command('activate-tab', state.tabs[index].id);
  } else return;
  event.preventDefault();
});

/* ---- Rendering ---- */

function renderTabs() {
  nodes.tabs.replaceChildren(
    ...state.tabs.map((tab) => {
      const node = document.createElement('div');
      node.className = `tab${tab.active ? ' active' : ''}`;
      node.title = tab.title || '';
      node.addEventListener('mousedown', (event) => {
        if (event.button === 1) {
          event.preventDefault();
          window.browser.command('close-tab', tab.id);
        } else if (event.button === 0) {
          window.browser.command('activate-tab', tab.id);
        }
      });

      if (tab.loading) {
        const spinner = document.createElement('span');
        spinner.className = 'tab-spinner';
        node.append(spinner);
      } else {
        const icon = document.createElement('img');
        icon.className = 'favicon';
        if (tab.favicon) {
          icon.src = tab.favicon;
          icon.addEventListener('error', () => icon.classList.add('placeholder'), { once: true });
        } else {
          icon.classList.add('placeholder');
        }
        node.append(icon);
      }

      const label = document.createElement('span');
      label.className = 'label';
      label.textContent = tab.title || 'New tab';

      const close = document.createElement('span');
      close.className = 'close';
      close.title = 'Close tab';
      close.innerHTML = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
      close.addEventListener('mousedown', (event) => {
        event.stopPropagation();
        event.preventDefault();
        window.browser.command('close-tab', tab.id);
      });

      node.append(label, close);
      return node;
    }),
  );
}

function render() {
  renderTabs();

  nodes.back.disabled = !state.canGoBack;
  nodes.forward.disabled = !state.canGoForward;
  nodes.reload.title = state.loading ? 'Stop' : 'Reload';
  nodes.reloadIcon.classList.toggle('spinning', state.loading);

  // Never fight the user for the address bar while they are typing in it.
  if (!addressFocused) nodes.address.value = state.url || '';

  const insecure = Boolean(state.url) && state.url.startsWith('http://');
  nodes.scheme.classList.toggle('insecure', insecure);
  nodes.scheme.style.visibility = state.url ? 'visible' : 'hidden';

  nodes.bookmarkIcon.classList.toggle('on', Boolean(state.bookmarked));
  nodes.install.disabled = !state.canInstall;
  nodes.privateBadge.hidden = !state.private;
}

window.browser.onState((next) => {
  state = next;
  // macOS puts its window buttons on the left; the tab strip pads accordingly.
  if (next.platform && document.body.dataset.platform !== next.platform) {
    document.body.dataset.platform = next.platform;
  }
  render();
});

window.browser.onFocusAddress(() => {
  nodes.address.focus();
  nodes.address.select();
});
