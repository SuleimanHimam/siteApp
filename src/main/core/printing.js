'use strict';
/**
 * Printing, and saving what is on screen as a PDF.
 *
 * An installed app is where somebody's invoices, reports and delivery notes
 * live, so "print this" is not a browser nicety - it is the point of the page.
 * A site-app has no browser chrome to borrow a print command from, so the
 * runtime provides one: Ctrl+P, the page's own window.print(), and a menu item
 * in browser mode all end up here.
 *
 * Two ways out:
 *   print()      the operating system's print dialog, with its preview,
 *                page range, copies and "Microsoft Print to PDF".
 *   saveAsPdf()  straight to a PDF file, without a printer in the way.
 */
const fs = require('fs');
const path = require('path');
const { dialog, shell } = require('electron');
const log = require('./logger');

/** A filename that will not upset Windows, from a page title. */
function safeName(title, fallback = 'Document') {
  const clean = String(title || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return clean || fallback;
}

/**
 * Open the system print dialog for this page.
 *
 * Deliberately not silent: the print dialog is where the preview, the printer
 * and the page range live, and guessing any of those on someone's behalf is
 * how you waste a ream of paper.
 *
 * @returns {Promise<boolean>} false when the user cancelled or it failed.
 */
function print(webContents) {
  return new Promise((resolve) => {
    if (!webContents || webContents.isDestroyed()) return resolve(false);
    try {
      webContents.print({ silent: false, printBackground: true }, (success, reason) => {
        // "cancelled" is the normal way out of a print dialog, not a fault.
        if (!success && reason && reason !== 'cancelled') {
          log.warn(`printing: ${reason}`);
        }
        resolve(Boolean(success));
      });
    } catch (err) {
      log.warn(`printing: could not print: ${err.message}`);
      resolve(false);
    }
  });
}

/**
 * Render the page to a PDF file the user chooses.
 *
 * @param {object} opts.parent  window to hang the save dialog off
 * @param {string} opts.name    what to call the file, before the user renames it
 * @returns {Promise<string|null>} the file written, or null
 */
async function saveAsPdf(webContents, { parent = null, name = '' } = {}) {
  if (!webContents || webContents.isDestroyed()) return null;

  const suggested = `${safeName(name || webContents.getTitle())}.pdf`;
  const { canceled, filePath } = await dialog.showSaveDialog(parent, {
    title: 'Save as PDF',
    defaultPath: suggested,
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return null;

  try {
    const data = await webContents.printToPDF({
      printBackground: true,
      // Chromium's default is US Letter; A4 is what the rest of the world
      // actually feeds into its printers.
      pageSize: 'A4',
      margins: { marginType: 'default' },
    });
    fs.writeFileSync(filePath, data);
    log.info(`printing: wrote ${path.basename(filePath)}`);
    return filePath;
  } catch (err) {
    log.error(`printing: could not write the PDF: ${err.message}`);
    await dialog.showMessageBox(parent, {
      type: 'error',
      message: 'This page could not be saved as a PDF.',
      detail: err.message,
    });
    return null;
  }
}

/** Show the finished file in Explorer, which is what people look for next. */
function reveal(filePath) {
  if (filePath) shell.showItemInFolder(filePath);
}

module.exports = { print, saveAsPdf, safeName, reveal };
