'use strict';
/* Renders the site-app window's navigation bar from state pushed by main. */

const el = (id) => document.getElementById(id);
const nodes = {
  back: el('back'),
  forward: el('forward'),
  reload: el('reload'),
  reloadIcon: el('reload-icon'),
  home: el('home'),
  external: el('external'),
  name: el('name'),
  url: el('url'),
  sep: el('sep'),
  dev: el('dev'),
  progress: el('progress'),
};

for (const [id, action] of Object.entries({
  back: 'back',
  forward: 'forward',
  home: 'home',
  external: 'open-external',
})) {
  nodes[id].addEventListener('click', () => window.appbar.nav(action));
}

let loading = false;
nodes.reload.addEventListener('click', () => window.appbar.nav(loading ? 'stop' : 'reload'));

// Keyboard shortcuts people expect from any window that shows web content.
window.addEventListener('keydown', (event) => {
  const mod = event.ctrlKey || event.metaKey;
  if (mod && event.key.toLowerCase() === 'r') window.appbar.nav('reload');
  else if (event.key === 'F5') window.appbar.nav('reload');
  else if (event.key === 'F12') window.appbar.nav('devtools');
  else if (mod && event.key === '[') window.appbar.nav('back');
  else if (mod && event.key === ']') window.appbar.nav('forward');
});

/** Show the origin plus a trimmed path - the full URL is rarely useful here. */
function prettyUrl(raw) {
  if (!raw || raw.startsWith('data:')) return '';
  try {
    const url = new URL(raw);
    const host = url.hostname.replace(/^www\./, '');
    const tail = url.pathname === '/' ? '' : url.pathname;
    const full = host + tail;
    return full.length > 72 ? `${full.slice(0, 71)}…` : full;
  } catch {
    return raw;
  }
}

window.appbar.onState((state) => {
  loading = state.loading;

  // macOS puts its window buttons on the left; the bar pads accordingly.
  if (state.platform && document.body.dataset.platform !== state.platform) {
    document.body.dataset.platform = state.platform;
  }

  nodes.back.disabled = !state.canGoBack;
  nodes.forward.disabled = !state.canGoForward;
  nodes.reload.title = state.loading ? 'Stop' : 'Reload';
  nodes.reloadIcon.classList.toggle('spinning', state.loading);
  nodes.progress.hidden = !state.loading;

  nodes.name.textContent = state.name || '';
  const pretty = prettyUrl(state.url);
  // Only show the URL when it adds something beyond the app's own name.
  const showUrl = state.chrome === 'full' && Boolean(pretty);
  nodes.url.textContent = showUrl ? pretty : '';
  nodes.sep.hidden = !showUrl;
  nodes.url.title = state.url || '';

  nodes.dev.hidden = !state.dev;
  nodes.external.hidden = !state.canOpenExternal;
});
