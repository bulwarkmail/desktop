/**
 * Print and Save as PDF from the File menu. Both print what the page's print CSS
 * makes of it (app/print.css: the open message, event or contact, without the app
 * around it). The device policy is applied by the page itself: under "No printing"
 * it reports `file.print: false` here, and its CSS prints only a note if anything
 * gets through.
 */

import path from 'node:path';
import { dialog, type BrowserWindow } from 'electron';
import type { MenuState } from '../shared/bridge';
import { pdfFileName } from './menu-text';
import { showMessageBox } from './message-box';
import { replaceExport } from './replace-export';
import { fill, strings } from './strings';

function allowed(state: MenuState | undefined, id: 'file.print' | 'file.savePdf'): boolean {
  const entry = state?.[id];
  return (typeof entry === 'boolean' ? entry : entry?.enabled) !== false;
}

export function printWindow(window: BrowserWindow, state: MenuState | undefined): void {
  if (!allowed(state, 'file.print')) return;
  window.webContents.print({ printBackground: true }, () => {
    // Cancelled or failed: the OS's dialog has said so.
  });
}

/** Says that a PDF isn't there: a file open in another program, a full disk, a drive that went. */
export function tellPdfNotSaved(window: BrowserWindow, file: string): void {
  const text = strings();
  const options = { type: 'warning' as const, title: 'Bulwark', message: fill(text.printSaveFailedTitle, { name: path.basename(file) }), detail: text.printSaveFailedDetail, buttons: [text.ok] };
  void showMessageBox(window.isDestroyed() ? null : window, options);
}

export async function saveWindowAsPdf(window: BrowserWindow, state: MenuState | undefined): Promise<string | null> {
  if (!allowed(state, 'file.savePdf')) return null;
  const answer = await dialog.showSaveDialog(window, {
    defaultPath: pdfFileName(window.getTitle()),
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (answer.canceled || !answer.filePath || window.isDestroyed()) return null;
  try {
    await replaceExport(answer.filePath, await window.webContents.printToPDF({ printBackground: true }));
  } catch (error) {
    console.error('A PDF could not be saved:', error);
    tellPdfNotSaved(window, answer.filePath);
    return null;
  }
  return answer.filePath;
}
