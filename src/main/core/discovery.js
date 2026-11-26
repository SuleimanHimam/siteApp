'use strict';
/**
 * Look at a live page and work out what its site-app should be called, what
 * icon it should use, and what window colour suits it - so "Install as App"
 * opens with sensible values already filled in (section 4.2).
 *
 * Order of preference for metadata: the site's own Web App Manifest, then
 * <link>/<meta> tags, then the URL itself.
 */
const { net } = require('electron');
const log = require('./logger');

/** Runs inside the page. Must be self-contained and side-effect free. */
const PROBE = `(() => {
  const abs = (href) => { try { return new URL(href, document.baseURI).toString(); } catch { return null; } };
  const metaContent = (selector) => {
    const el = document.querySelector(selector);
    return el && el.content ? el.content.trim() : null;
  };
  const icons = [];
  for (const link of document.querySelectorAll('link[rel]')) {
    const rel = (link.getAttribute('rel') || '').toLowerCase();
    if (!/(^|\\s)(icon|shortcut icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon)(\\s|$)/.test(rel)) continue;
    const src = abs(link.getAttribute('href'));
    if (!src) continue;
    icons.push({
      src,
      sizes: link.getAttribute('sizes') || '',
      type: link.getAttribute('type') || '',
      rel,
    });
  }
  const manifestLink = document.querySelector('link[rel~="manifest"]');
  return {
    title: document.title || '',
    manifestUrl: manifestLink ? abs(manifestLink.getAttribute('href')) : null,
    icons,
    appName: metaContent('meta[name="application-name"]') || metaContent('meta[property="og:site_name"]'),
    description: metaContent('meta[name="description"]') || metaContent('meta[property="og:description"]'),
    themeColor: metaContent('meta[name="theme-color"]'),
    ogImage: metaContent('meta[property="og:image"]'),
    url: location.href,
    origin: location.origin,
  };
})()`;

/** Parse "192x192" / "any" / "48x48 96x96" into the largest edge in px. */
function largestEdge(sizes) {
  if (!sizes) return 0;
  if (/any/i.test(sizes)) return 1024; // scalable, treat as best available
  let best = 0;
  for (const token of String(sizes).split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/i.exec(token);
    if (match) best = Math.max(best, Number(match[1]), Number(match[2]));
  }
  return best;
}

/** Rank icon candidates so the best art wins. */
function rankIcons(icons) {
  return icons
    .map((icon) => {
      let score = largestEdge(icon.sizes);
      // Apple touch icons are reliably large and square even when unlabelled.
      if (/apple-touch-icon/.test(icon.rel || '')) score = Math.max(score, 180);
      if (/manifest/.test(icon.rel || '')) score = Math.max(score, 192);
      if (/\.svg($|\?)/i.test(icon.src) || /svg/i.test(icon.type || '')) score = Math.max(score, 512);
      if (/\.ico($|\?)/i.test(icon.src)) score = Math.min(score || 32, 32);
      if (!score) score = 16; // an unlabelled <link rel=icon> is usually a 16px favicon
      return { ...icon, score };
    })
    .sort((a, b) => b.score - a.score);
}

async function fetchJson(url, ses, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await net.fetch(url, { signal: controller.signal, session: ses });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Inspect a page and return a draft manifest for the install dialog.
 * @param {Electron.WebContents} webContents the tab to inspect
 */
async function inspect(webContents) {
  let probe;
  try {
    probe = await webContents.executeJavaScript(PROBE, true);
  } catch (err) {
    log.warn(`discovery: page probe failed: ${err.message}`);
    probe = null;
  }

  const pageUrl = probe?.url || webContents.getURL();
  let hostname = '';
  try {
    hostname = new URL(pageUrl).hostname.replace(/^www\./, '');
  } catch {
    /* about:blank and friends */
  }

  const draft = {
    name: probe?.appName || probe?.title || hostname || 'New App',
    short_name: null,
    start_url: pageUrl,
    description: probe?.description || null,
    themeColor: probe?.themeColor || null,
    icons: probe?.icons || [],
    source: 'page',
  };

  // The site's own Web App Manifest beats anything scraped from the markup.
  if (probe?.manifestUrl) {
    try {
      const wam = await fetchJson(probe.manifestUrl, webContents.session);
      if (wam && typeof wam === 'object') {
        if (wam.name) draft.name = String(wam.name).trim();
        if (wam.short_name) draft.short_name = String(wam.short_name).trim();
        if (wam.description) draft.description = String(wam.description).trim();
        if (wam.theme_color) draft.themeColor = wam.theme_color;
        // Only when the user is installing the site's front door. Someone who
        // installs ".../#/login" means that page; replacing it with the site's
        // own start_url would quietly send the app somewhere else.
        if (wam.start_url && isFrontDoor(pageUrl)) {
          try {
            draft.start_url = new URL(wam.start_url, probe.manifestUrl).toString();
          } catch {
            /* keep the page URL */
          }
        }
        if (Array.isArray(wam.icons)) {
          for (const icon of wam.icons) {
            if (!icon || !icon.src) continue;
            try {
              draft.icons.push({
                src: new URL(icon.src, probe.manifestUrl).toString(),
                sizes: icon.sizes || '',
                type: icon.type || '',
                rel: 'manifest',
              });
            } catch {
              /* skip unresolvable icon */
            }
          }
        }
        draft.source = 'web-app-manifest';
      }
    } catch (err) {
      log.info(`discovery: no usable web app manifest at ${probe.manifestUrl}: ${err.message}`);
    }
  }

  // Last resort: the conventional /favicon.ico.
  if (!draft.icons.length && /^https?:/.test(pageUrl)) {
    try {
      draft.icons.push({ src: new URL('/favicon.ico', pageUrl).toString(), sizes: '', type: '', rel: 'icon' });
    } catch {
      /* ignore */
    }
  }

  const ranked = rankIcons(draft.icons);
  draft.icons = ranked;
  draft.icon = ranked.length ? ranked[0].src : null;
  if (!draft.short_name) draft.short_name = null; // let the manifest layer derive it

  return draft;
}

/**
 * The same idea as inspect(), but for a URL nobody has opened in a window -
 * the CLI's `siteapp install <url>` path. Fetches the HTML and reads the icon
 * links out of the markup rather than out of a live DOM.
 *
 * @returns {Promise<{name:string|null, icon:string|null, icons:object[]}>}
 */
async function inspectUrl(url, { timeoutMs = 8000 } = {}) {
  const draft = { name: null, icon: null, icons: [], start_url: url };
  if (!/^https?:/i.test(url)) return draft;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let html = '';
  let finalUrl = url;
  try {
    const res = await net.fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    finalUrl = res.url || url;
    // The <head> is all we need; do not pull down a whole large page.
    const text = await res.text();
    html = text.slice(0, 200000);
  } catch (err) {
    log.info(`discovery: could not fetch ${url}: ${err.message}`);
    clearTimeout(timer);
    return draft;
  }
  clearTimeout(timer);

  const absolute = (href, base = finalUrl) => {
    try {
      return new URL(href, base).toString();
    } catch {
      return null;
    }
  };

  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (title) draft.name = title[1].replace(/\s+/g, ' ').trim() || null;

  let manifestUrl = null;
  // Walk every <link> tag and keep the icon-ish ones.
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = (/\brel\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1];
    const href = (/\bhref\s*=\s*["']([^"']+)/i.exec(tag) || [])[1];
    if (!rel || !href) continue;
    const relLower = rel.toLowerCase();
    if (/\bmanifest\b/.test(relLower)) {
      manifestUrl = absolute(href);
      continue;
    }
    if (!/(^|\s)(icon|shortcut icon|apple-touch-icon|apple-touch-icon-precomposed|mask-icon)(\s|$)/.test(relLower)) {
      continue;
    }
    const src = absolute(href);
    if (!src) continue;
    const sizes = (/\bsizes\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '';
    const type = (/\btype\s*=\s*["']?([^"'>]+)/i.exec(tag) || [])[1] || '';
    draft.icons.push({ src, sizes, type, rel: relLower });
  }

  if (manifestUrl) {
    try {
      const wam = await fetchJson(manifestUrl, undefined, timeoutMs);
      if (wam && typeof wam === 'object') {
        if (wam.name) draft.name = String(wam.name).trim();
        if (Array.isArray(wam.icons)) {
          for (const icon of wam.icons) {
            if (!icon || !icon.src) continue;
            const src = absolute(icon.src, manifestUrl);
            if (src) draft.icons.push({ src, sizes: icon.sizes || '', type: icon.type || '', rel: 'manifest' });
          }
        }
      }
    } catch (err) {
      log.info(`discovery: no usable web app manifest at ${manifestUrl}: ${err.message}`);
    }
  }

  if (!draft.icons.length) {
    const fallback = absolute('/favicon.ico');
    if (fallback) draft.icons.push({ src: fallback, sizes: '', type: '', rel: 'icon' });
  }

  draft.icons = rankIcons(draft.icons);
  draft.icon = draft.icons.length ? draft.icons[0].src : null;
  return draft;
}

/**
 * Is this URL the site's front door, rather than one particular page?
 *
 * Decides whether the site's own web app manifest may override what the user
 * typed. A bare origin means "install this site"; anything with a path, query
 * or fragment means "install this page".
 */
function isFrontDoor(url) {
  try {
    const parsed = new URL(url);
    return (parsed.pathname === '/' || parsed.pathname === '') && !parsed.search && !parsed.hash;
  } catch {
    return false;
  }
}

module.exports = {
  isFrontDoor, inspect, inspectUrl, rankIcons, largestEdge, PROBE };
