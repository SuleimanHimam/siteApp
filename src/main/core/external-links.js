'use strict';
/**
 * Links that belong to another program on the machine.
 *
 * A page can link to `whatsapp://send`, `tel:`, `mailto:`, `zoommtg://` and a
 * hundred others. None of them are things a renderer can display: navigating to
 * one fails, and the app shows an error card - or nothing at all - where the
 * user expected WhatsApp to open. They have to be handed to the OS instead.
 *
 * The risk of handing arbitrary schemes to the shell is real, which is why this
 * is a decision made in one place with a list rather than a `catch` around
 * `openExternal`. Windows in particular ships handlers that take a command line
 * from the URL (`ms-msdt:`, `search-ms:`, `ms-officecmd:`), and a page must
 * never reach those.
 *
 * The Android half of this rule lives in ExternalLinks.kt; keep the two in step.
 */

/** Schemes the renderer loads itself. Never handed out, never blocked. */
const RENDERER = new Set(['about:', 'data:', 'blob:', 'filesystem:', 'javascript:']);

/** Network schemes: the page's own business. */
const WEB = new Set(['http:', 'https:', 'ws:', 'wss:']);

/**
 * Handlers that take instructions, not addresses. A link must never reach one,
 * whatever the manifest says.
 */
const DANGEROUS = new Set([
  'file:',
  'javascript:',
  'vbscript:',
  'chrome:',
  'devtools:',
  'view-source:',
  'shell:',
  'ms-msdt:',
  'search-ms:',
  'ms-officecmd:',
  'ms-appinstaller:',
  'ms-cxh:',
  'ms-settings:',
]);

function protocolOf(url) {
  try {
    return new URL(String(url)).protocol.toLowerCase();
  } catch {
    return null;
  }
}

const isWebScheme = (url) => WEB.has(protocolOf(url));
const isRendererScheme = (url) => RENDERER.has(protocolOf(url));
const isDangerousScheme = (url) => DANGEROUS.has(protocolOf(url));

/**
 * Should this link go to the operating system rather than the window?
 *
 * True for a scheme some other program owns - `whatsapp:`, `mailto:`, `tel:`,
 * `msteams:` - and false for anything the renderer handles, anything on the
 * web, and anything on the dangerous list above.
 */
function isAppLink(url) {
  const protocol = protocolOf(url);
  if (!protocol) return false;
  if (WEB.has(protocol) || RENDERER.has(protocol)) return false;
  if (DANGEROUS.has(protocol)) return false;
  return true;
}

module.exports = { isAppLink, isWebScheme, isRendererScheme, isDangerousScheme, protocolOf };
