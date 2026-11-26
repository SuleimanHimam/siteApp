'use strict';
/**
 * Generates SiteApp's own application icon into assets/.
 *
 * Everything is drawn procedurally (4x supersampled, then box-downsampled) so
 * the repo carries no binary art and the icon can be regenerated on any machine
 * with just Node:  node build/make-icon.js
 */
const fs = require('fs');
const path = require('path');
const png = require('../src/main/core/png');

const SS = 4; // supersampling factor

/** A simple straight-alpha RGBA canvas with source-over compositing. */
class Canvas {
  constructor(size) {
    this.size = size;
    this.data = new Float64Array(size * size * 4); // r,g,b,a in 0..1
  }

  blend(x, y, [r, g, b], alpha) {
    if (alpha <= 0 || x < 0 || y < 0 || x >= this.size || y >= this.size) return;
    const i = (y * this.size + x) * 4;
    const da = this.data[i + 3];
    const outA = alpha + da * (1 - alpha);
    if (outA <= 0) return;
    this.data[i] = (r * alpha + this.data[i] * da * (1 - alpha)) / outA;
    this.data[i + 1] = (g * alpha + this.data[i + 1] * da * (1 - alpha)) / outA;
    this.data[i + 2] = (b * alpha + this.data[i + 2] * da * (1 - alpha)) / outA;
    this.data[i + 3] = outA;
  }

  /**
   * Fill a rounded rectangle.
   * @param {function|number[]} colour either an [r,g,b] triple or (x,y) => [r,g,b]
   */
  roundRect(x0, y0, w, h, radius, colour, alpha = 1) {
    const pick = typeof colour === 'function' ? colour : () => colour;
    for (let y = Math.floor(y0); y < Math.ceil(y0 + h); y++) {
      for (let x = Math.floor(x0); x < Math.ceil(x0 + w); x++) {
        if (inRoundRect(x + 0.5, y + 0.5, x0, y0, w, h, radius)) {
          this.blend(x, y, pick(x, y), alpha);
        }
      }
    }
  }

  circle(cx, cy, r, colour, alpha = 1) {
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        const dx = x + 0.5 - cx;
        const dy = y + 0.5 - cy;
        if (dx * dx + dy * dy <= r * r) this.blend(x, y, colour, alpha);
      }
    }
  }

  /** A round-capped bar from (x0,y0) to (x1,y1). */
  bar(x0, y0, x1, y1, thickness, colour, alpha = 1) {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(len));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      this.circle(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, thickness / 2, colour, alpha);
    }
  }

  /** Box-downsample to `target` px, averaging in premultiplied space. */
  downsample(target) {
    const factor = this.size / target;
    const out = Buffer.alloc(target * target * 4);
    for (let y = 0; y < target; y++) {
      for (let x = 0; x < target; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        let a = 0;
        for (let sy = 0; sy < factor; sy++) {
          for (let sx = 0; sx < factor; sx++) {
            const i = ((y * factor + sy) * this.size + (x * factor + sx)) * 4;
            const sa = this.data[i + 3];
            r += this.data[i] * sa;
            g += this.data[i + 1] * sa;
            b += this.data[i + 2] * sa;
            a += sa;
          }
        }
        const n = factor * factor;
        const o = (y * target + x) * 4;
        // Un-premultiply; a fully transparent pixel keeps colour 0.
        out[o] = a > 0 ? Math.round((r / a) * 255) : 0;
        out[o + 1] = a > 0 ? Math.round((g / a) * 255) : 0;
        out[o + 2] = a > 0 ? Math.round((b / a) * 255) : 0;
        out[o + 3] = Math.round((a / n) * 255);
      }
    }
    return out;
  }
}

function inRoundRect(px, py, x0, y0, w, h, radius) {
  const r = Math.min(radius, w / 2, h / 2);
  if (px < x0 || py < y0 || px > x0 + w || py > y0 + h) return false;
  const cx = Math.min(Math.max(px, x0 + r), x0 + w - r);
  const cy = Math.min(Math.max(py, y0 + r), y0 + h - r);
  const dx = px - cx;
  const dy = py - cy;
  return dx * dx + dy * dy <= r * r;
}

const hex = (h) => [
  parseInt(h.slice(1, 3), 16) / 255,
  parseInt(h.slice(3, 5), 16) / 255,
  parseInt(h.slice(5, 7), 16) / 255,
];

const mix = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/**
 * The mark: a translucent browser window (title bar + traffic lights) with a
 * solid app tile emerging from it - "site becomes app".
 */
function draw(size) {
  const S = size * SS;
  const c = new Canvas(S);
  const u = S / 512; // design units: the artwork is authored at 512

  const top = hex('#6366f1');
  const bottom = hex('#a855f7');
  const gradient = (x, y) => mix(top, bottom, Math.min(1, Math.max(0, (x / S) * 0.35 + (y / S) * 0.65)));

  // Full-bleed rounded background.
  c.roundRect(0, 0, S, S, 112 * u, gradient);

  const white = [1, 1, 1];

  // Back plate: the "website" window.
  const bx = 92 * u;
  const by = 104 * u;
  const bw = 244 * u;
  const bh = 196 * u;
  c.roundRect(bx, by, bw, bh, 24 * u, white, 0.42);
  // Title bar traffic lights, punched through in the background colour.
  for (let i = 0; i < 3; i++) {
    c.circle(bx + (28 + i * 26) * u, by + 28 * u, 8 * u, gradient(bx, by), 0.75);
  }

  // Front plate: the installed "app" tile.
  const fx = 176 * u;
  const fy = 212 * u;
  const fw = 244 * u;
  const fh = 196 * u;
  // A soft dark edge so the tile reads as sitting above the window.
  c.roundRect(fx - 6 * u, fy - 6 * u, fw + 12 * u, fh + 12 * u, 34 * u, [0.18, 0.13, 0.35], 0.28);
  c.roundRect(fx, fy, fw, fh, 30 * u, white);

  // The app's own glyph inside the tile: a rounded square + launch chevron.
  const gx = fx + fw / 2;
  const gy = fy + fh / 2;
  c.roundRect(gx - 42 * u, gy - 42 * u, 84 * u, 84 * u, 24 * u, gradient(gx, gy), 0.92);
  // "Launch" arrow pointing up-right: a diagonal shaft plus a two-bar head.
  const t = 11 * u;
  c.bar(gx - 20 * u, gy + 20 * u, gx + 16 * u, gy - 16 * u, t, white);
  c.bar(gx - 4 * u, gy - 20 * u, gx + 20 * u, gy - 20 * u, t, white);
  c.bar(gx + 20 * u, gy - 20 * u, gx + 20 * u, gy + 4 * u, t, white);

  return c.downsample(size);
}

function main() {
  const outDir = path.resolve(__dirname, '..', 'assets');
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of [512, 256, 128, 64, 32, 16]) {
    const rgba = draw(size);
    const file = path.join(outDir, size === 512 ? 'icon.png' : `icon-${size}.png`);
    fs.writeFileSync(file, png.encode(rgba, size, size));
    console.log(`wrote ${path.relative(process.cwd(), file)} (${size}x${size})`);
  }
}

if (require.main === module) main();
module.exports = { draw, Canvas };
