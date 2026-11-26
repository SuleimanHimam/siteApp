'use strict';
/**
 * Icon pipeline: take whatever art we can find for a site (web app manifest
 * icon, apple-touch-icon, favicon, a local file the user picked, or nothing at
 * all) and turn it into the concrete files each OS wants.
 *
 * Output per app, under apps/<id>/icons/:
 *   icon.png            512x512 master
 *   icon-<size>.png     16/32/64/128/256
 *   icon.ico            Windows shortcut icon (PNG-compressed entries)
 */
const fs = require('fs');
const path = require('path');
const { nativeImage, net, BrowserWindow } = require('electron');
const { paths, ensureDir } = require('./paths');
const png = require('./png');
const keepalive = require('./keepalive');
const log = require('./logger');

const PNG_SIZES = [512, 256, 128, 64, 32, 16];
const ICO_SIZES = [256, 128, 64, 48, 32, 16];

/**
 * Pack PNG buffers into a Windows .ico.
 * Vista and later accept PNG-compressed entries directly, so no BMP encoding.
 */
function packIco(pngBuffers) {
  const entries = pngBuffers
    .map((buf) => ({ buf, dim: png.size(buf) }))
    .filter((e) => e.dim)
    .sort((a, b) => a.dim.width - b.dim.width);
  if (!entries.length) throw new Error('packIco: no valid PNG buffers');

  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // 1 = icon
  header.writeUInt16LE(entries.length, 4);

  const directory = Buffer.alloc(16 * entries.length);
  let offset = header.length + directory.length;
  entries.forEach((entry, i) => {
    const base = i * 16;
    // 0 means 256 in the ICO directory.
    directory[base] = entry.dim.width >= 256 ? 0 : entry.dim.width;
    directory[base + 1] = entry.dim.height >= 256 ? 0 : entry.dim.height;
    directory[base + 2] = 0; // palette size
    directory[base + 3] = 0; // reserved
    directory.writeUInt16LE(1, base + 4); // colour planes
    directory.writeUInt16LE(32, base + 6); // bits per pixel
    directory.writeUInt32LE(entry.buf.length, base + 8);
    directory.writeUInt32LE(offset, base + 12);
    offset += entry.buf.length;
  });

  return Buffer.concat([header, directory, ...entries.map((e) => e.buf)]);
}

/** Fetch bytes over Electron's network stack (so proxies/certs behave). */
async function download(url, { timeoutMs = 10000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await net.fetch(url, { signal: controller.signal, credentials: 'omit' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) throw new Error('empty response');
    return buf;
  } finally {
    clearTimeout(timer);
  }
}

/** Deterministic, pleasant hue from a string - same app always gets same colour. */
function hueFor(seed) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return hash % 360;
}

/**
 * Render a lettermark tile for apps with no discoverable icon.
 * Uses an offscreen renderer so we get real font shaping rather than a bitmap
 * font baked into the repo.
 */
async function renderLettermark(text, seed, size = 512) {
  const letters = String(text || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join('')
    .toUpperCase()
    .slice(0, 2) || '?';
  const hue = hueFor(seed || letters);
  const html = `<!doctype html><meta charset="utf-8"><style>
    html,body{margin:0;padding:0;width:${size}px;height:${size}px;overflow:hidden;background:transparent}
    .tile{width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center;
      border-radius:${Math.round(size * 0.22)}px;
      background:linear-gradient(145deg, hsl(${hue} 72% 58%), hsl(${(hue + 42) % 360} 68% 46%));
      font-family:'Segoe UI',system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif;
      font-weight:600;color:#fff;font-size:${Math.round(size * (letters.length > 1 ? 0.38 : 0.5))}px;
      letter-spacing:${letters.length > 1 ? '-0.02em' : '0'};
      text-shadow:0 ${Math.round(size * 0.01)}px ${Math.round(size * 0.03)}px rgba(0,0,0,.22)}
  </style><div class="tile">${letters.replace(/[<&>]/g, '')}</div>`;

  // This window opens and closes on its own; without a hold, its closing can
  // look like "the last window closed" and quit the app mid-install.
  const release = keepalive.acquire('render icon');
  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, javascript: false },
  });

  try {
    const image = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('lettermark render timed out')), 8000);
      win.webContents.once('paint', (_event, _dirty, img) => {
        clearTimeout(timer);
        resolve(img);
      });
      win.webContents.once('did-fail-load', (_e, code, desc) => {
        clearTimeout(timer);
        reject(new Error(`lettermark load failed: ${desc} (${code})`));
      });
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(reject);
    });
    return image;
  } finally {
    if (!win.isDestroyed()) win.destroy();
    release();
  }
}

/**
 * Rasterise an SVG through the renderer.
 *
 * nativeImage cannot decode SVG, but Chromium obviously can - and plenty of
 * sites now serve favicon.svg as their best (often only) high-resolution art.
 * Loading it in an offscreen page and capturing the result keeps that art
 * usable instead of falling back to a letter tile.
 */
async function rasterizeSvg(source, size = 512) {
  const release = keepalive.acquire('rasterise svg');
  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    webPreferences: { offscreen: true, sandbox: true, contextIsolation: true, javascript: false },
  });

  try {
    const html = `<!doctype html><meta charset="utf-8"><style>
      html,body{margin:0;padding:0;width:${size}px;height:${size}px;background:transparent;overflow:hidden}
      img{width:${size}px;height:${size}px;object-fit:contain;display:block}
    </style><img src="${String(source).replace(/"/g, '&quot;')}">`;

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('svg rasterise timed out')), 9000);
      // did-finish-load waits for the <img> to load, unlike the first paint.
      win.webContents.once('did-finish-load', () => {
        clearTimeout(timer);
        setTimeout(resolve, 160);
      });
      win.webContents.once('did-fail-load', (_e, code, desc) => {
        clearTimeout(timer);
        reject(new Error(`${desc} (${code})`));
      });
      win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(reject);
    });

    const image = await win.webContents.capturePage();
    // A fully transparent capture means the SVG never actually drew.
    return image && !image.isEmpty() ? image : null;
  } finally {
    if (!win.isDestroyed()) win.destroy();
    release();
  }
}

function looksLikeSvg(source) {
  return typeof source === 'string' && (/\.svg($|[?#])/i.test(source) || /^data:image\/svg\+xml/i.test(source));
}

/**
 * Resolve an icon source to a NativeImage.
 * @param {string|Buffer|null} source http(s) URL, data: URL, absolute file path, or Buffer
 */
async function toNativeImage(source) {
  if (!source) return null;
  if (looksLikeSvg(source)) {
    try {
      const rasterised = await rasterizeSvg(source);
      if (rasterised) return rasterised;
      log.info(`icons: ${source} rendered blank; falling back`);
    } catch (err) {
      log.warn(`icons: could not rasterise ${source}: ${err.message}`);
    }
    return null;
  }
  try {
    let image;
    if (Buffer.isBuffer(source)) {
      image = nativeImage.createFromBuffer(source);
    } else if (/^data:/i.test(source)) {
      image = nativeImage.createFromDataURL(source);
    } else if (/^https?:/i.test(source)) {
      image = nativeImage.createFromBuffer(await download(source));
    } else if (/^file:/i.test(source)) {
      image = nativeImage.createFromPath(require('url').fileURLToPath(source));
    } else {
      image = nativeImage.createFromPath(path.resolve(source));
    }
    return image && !image.isEmpty() ? image : null;
  } catch (err) {
    log.warn(`icons: could not read source ${String(source).slice(0, 120)}: ${err.message}`);
    return null;
  }
}

/**
 * Write the full icon set for an app.
 * @param {string} id app id
 * @param {object} opts
 * @param {string|Buffer|null} opts.source preferred art
 * @param {string} opts.name used for the lettermark fallback
 * @returns {Promise<{dir:string, png:string, ico:string|null, generated:boolean, sizes:object}>}
 */
async function materialise(id, { source, name } = {}) {
  const dir = ensureDir(paths.appIcons(id));

  let image = await toNativeImage(source);
  let generated = false;
  // Anything smaller than 48px upscales into mush - prefer a clean lettermark.
  if (image) {
    const { width } = image.getSize();
    if (width < 48) {
      log.info(`icons: source for ${id} is only ${width}px, using a lettermark instead`);
      image = null;
    }
  }
  if (!image) {
    image = await renderLettermark(name || 'App', id);
    generated = true;
  }

  const sizes = {};
  const pngBuffers = [];
  for (const size of PNG_SIZES) {
    const resized = image.resize({ width: size, height: size, quality: 'best' });
    const buf = resized.toPNG();
    const file = path.join(dir, size === 512 ? 'icon.png' : `icon-${size}.png`);
    fs.writeFileSync(file, buf);
    sizes[size] = file;
    pngBuffers.push(buf);
  }

  // The .ico needs a 48px entry that the PNG set does not carry.
  let icoPath = null;
  try {
    const icoBuffers = ICO_SIZES.map((size) =>
      image.resize({ width: size, height: size, quality: 'best' }).toPNG(),
    );
    icoPath = path.join(dir, 'icon.ico');
    fs.writeFileSync(icoPath, packIco(icoBuffers));
  } catch (err) {
    log.warn(`icons: could not build .ico for ${id}: ${err.message}`);
    icoPath = null;
  }

  return { dir, png: sizes[512], ico: icoPath, generated, sizes };
}

/** The icon file the current platform wants for a window/shortcut. */
function iconFor(id, { format = 'png' } = {}) {
  const file =
    format === 'ico'
      ? path.join(paths.appIcons(id), 'icon.ico')
      : path.join(paths.appIcons(id), 'icon.png');
  return fs.existsSync(file) ? file : null;
}

/** Data URL of an app's icon, for rendering in the launcher UI. */
function dataUrl(id, size = 128) {
  const file = path.join(paths.appIcons(id), size === 512 ? 'icon.png' : `icon-${size}.png`);
  try {
    return `data:image/png;base64,${fs.readFileSync(file).toString('base64')}`;
  } catch {
    return null;
  }
}

module.exports = {
  materialise,
  toNativeImage,
  rasterizeSvg,
  renderLettermark,
  packIco,
  iconFor,
  dataUrl,
  download,
  hueFor,
  PNG_SIZES,
  ICO_SIZES,
};
