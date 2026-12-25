/**
 * File > Save as… and File > Open…, the parts with no Electron in them, so the unit
 * specs can load them. features/os-save-open.ts does the dialogs and the writing.
 */

import path from 'node:path';
import type { SaveAsRequest } from '../shared/bridge';
import { safeFileName } from './features/os-rules';

/** What Open… offers: the files "Open with Bulwark" takes from Explorer (os-rules.ts OPENABLE). */
export const OPEN_EXTENSIONS = ['eml', 'ics', 'vcf'] as const;

/** More than anyone selects to save at once; past it the request is refused, not cut short. */
export const MAX_SAVE_FILES = 500;
/** One message. A bigger one than any server takes. */
export const MAX_SAVE_FILE_BYTES = 200 * 1024 * 1024;
/** A save the page started goes after this long without another file. */
export const SAVE_SESSION_MS = 10 * 60_000;

/** One Save as…: which files have come, and how many of them were written. */
export class SaveProgress {
  private readonly taken = new Set<number>();
  private saved = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Nothing came for too long. No more files are taken, and what's missing counts as failed. */
  expired = false;

  constructor(private readonly count: number, private readonly lifeMs = SAVE_SESSION_MS) {
    this.renew();
  }

  /** Whether this file may be written now. Each one once. */
  take(index: unknown): index is number {
    if (this.expired || typeof index !== 'number' || !Number.isInteger(index)) return false;
    if (index < 0 || index >= this.count || this.taken.has(index)) return false;
    this.taken.add(index);
    this.renew();
    return true;
  }

  written(): void {
    this.saved += 1;
    if (!this.expired) this.renew();
  }

  end(): { saved: number; failed: number } {
    if (this.timer) clearTimeout(this.timer);
    this.expired = true;
    return { saved: this.saved, failed: this.count - this.saved };
  }

  private renew(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.expired = true), this.lifeMs);
    this.timer.unref?.();
  }
}

/**
 * A message's file name: the page's name made safe, always ending in .eml. A subject that
 * reads "invoice.pdf.exe" stays text in a file Windows opens as mail.
 */
export function messageFileName(name: unknown): string {
  const clean = safeFileName(name, 'message');
  return clean.toLowerCase().endsWith('.eml') ? clean : `${clean.slice(0, 150)}.eml`;
}

/** The path the user typed in the Save dialog, with .eml added if it lost it. */
export function withMessageExtension(file: string): string {
  return path.extname(file).toLowerCase() === '.eml' ? file : `${file}.eml`;
}

/**
 * Where a message saved under the path from the dialog goes. The dialog asked about replacing
 * that path and no other, so one that got its .eml here is a name in the folder like any other,
 * which never replaces a file.
 */
export function saveTarget(chosen: string): { file: string } | { folder: string; name: string } {
  const file = withMessageExtension(chosen);
  return file === chosen ? { file } : { folder: path.dirname(file), name: path.basename(file) };
}

/** "Subject.eml", then "Subject (2).eml", "Subject (3).eml": the `attempt`th name to try. */
export function numberedName(name: string, attempt: number): string {
  if (attempt <= 1) return name;
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)} (${attempt})${ext}`;
}

/** The request as the page sent it, or null when it isn't one. */
export function cleanSaveRequest(raw: unknown): { kind: 'message'; names: string[] } | null {
  const request = (raw ?? {}) as Partial<SaveAsRequest>;
  if (request.kind !== 'message' || !Array.isArray(request.names)) return null;
  if (request.names.length === 0 || request.names.length > MAX_SAVE_FILES) return null;
  return { kind: 'message', names: request.names.map(messageFileName) };
}

/** A folder remembered from last time, if it's still a plain absolute path. */
export function rememberedFolder(value: unknown): string | undefined {
  return typeof value === 'string' && value.length < 1024 && path.isAbsolute(value) ? value : undefined;
}
