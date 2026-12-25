/**
 * Nothing written in the drive is lost when the drive's folder goes (pass-3 files-p3-2,
 * files-p3-3). Before main deletes an account's folder (turned off, signed out, the policy,
 * a leftover at a start), every file whose content is here and isn't in Files yet is copied to
 * `Documents\Bulwark – not uploaded\<date>`, with its folders. A wipe doesn't come here: it
 * deletes, that's what it's for.
 *
 * "Not in Files yet" is what the placeholder says, not the page's word: a file made here and
 * never converted (no placeholder), or a placeholder with its content here and not in sync (an
 * edit Windows saw). Files the computer makes for itself (desktop.ini, Office's owner files,
 * main's own temporary files) never count.
 *
 * Copying takes time, and nothing stops the user from saving meanwhile: the folder is looked at
 * again after each round, until nothing in it waits any more.
 *
 * Pins ("Always keep on this device") go with a sign-out as a list of paths, and come back at
 * the next sign-in when the page places those paths again.
 *
 * No Electron here: plain Node, tested with a fake helper and the real one.
 */

import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { NativePlaceholderInfo } from '../native-loader';

/** The folder in Documents. The same in every language, as the coordinator decided. */
export const RESCUE_FOLDER = 'Bulwark – not uploaded';
/** At most this many pins are kept over a sign-out; a folder's pin covers what's in it. */
export const MAX_KEPT_PINS = 5000;
/** How many entries the search for pins looks at. The one for files that aren't uploaded has no such limit. */
const MAX_WALK = 200_000;
/** Rounds of copying at most: a file that never rests counts as not copied. */
const MAX_ROUNDS = 5;

const JUNK = [/^desktop\.ini$/i, /^thumbs\.db$/i, /^\.ds_store$/i, /^~\$/, /^~wrl.*\.tmp$/i, /^\.~lock\..*#$/i, /^\.bulwark-sync-/i];

/** Files the computer makes for itself, and main's own temporary files: never uploaded, never rescued. */
export function isJunkName(name: string): boolean {
  return JUNK.some((pattern) => pattern.test(name));
}

export type PlaceholderInfo = (absolute: string) => Pick<NativePlaceholderInfo, 'placeholder' | 'inSync' | 'hydrated' | 'pin' | 'directory'> | null;

/** Whether a file's content is here and not in Files. One that can't be told counts, to be safe. */
export function hasUnsyncedContent(state: { placeholder: boolean; inSync: boolean; hydrated: boolean } | null): boolean {
  return !state || !state.placeholder || (!state.inSync && state.hydrated);
}

interface Entry {
  absolute: string;
  /** `/` between parts, relative to the root. */
  relative: string;
  directory: boolean;
}

const isGone = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

/**
 * Everything under `dir`, links left out (a placeholder isn't one for lstat). `unread` counts the
 * folders and files that are there and couldn't be looked at.
 */
function walk(dir: string, limit = Infinity): { entries: Entry[]; unread: number } {
  const out: Entry[] = [];
  let unread = 0;
  const queue: { absolute: string; relative: string }[] = [{ absolute: dir, relative: '' }];
  for (let at = 0; at < queue.length && out.length < limit; at++) {
    const folder = queue[at];
    let names: string[];
    try {
      names = readdirSync(folder.absolute);
    } catch (error) {
      if (!isGone(error)) unread += 1;
      continue;
    }
    for (const name of names) {
      const absolute = path.join(folder.absolute, name);
      const relative = folder.relative ? `${folder.relative}/${name}` : name;
      let facts;
      try {
        facts = lstatSync(absolute);
      } catch (error) {
        if (!isGone(error)) unread += 1;
        continue;
      }
      if (facts.isSymbolicLink()) continue;
      const directory = facts.isDirectory();
      out.push({ absolute, relative, directory });
      if (directory) queue.push({ absolute, relative });
    }
  }
  return { entries: out, unread };
}

/**
 * Files under the drive's folder whose content is here and not in Files. Ask from a process
 * connected to the sync root: to any other, Windows shows placeholders as plain files. `unread`:
 * how much couldn't be looked at, and may hold more of them.
 */
export function unsyncedFiles(dir: string, info: PlaceholderInfo): { files: string[]; unread: number } {
  const { entries, unread } = walk(dir);
  const files = entries.filter((entry) => !entry.directory && !isJunkName(path.basename(entry.absolute)) && hasUnsyncedContent(info(entry.absolute)));
  return { files: files.map((entry) => entry.relative), unread };
}

/** Paths the user pinned themselves, folders and files: what "Always keep on this device" covers comes from these. */
export function pinnedPaths(dir: string, info: PlaceholderInfo): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const pinnedFolders: string[] = [];
  for (const entry of walk(dir, MAX_WALK).entries) {
    // Inside a pinned folder its pin covers it already.
    if (pinnedFolders.some((folder) => entry.relative.startsWith(`${folder}/`))) continue;
    if (info(entry.absolute)?.pin !== 'pinned') continue;
    out.push(entry.relative);
    if (entry.directory) pinnedFolders.push(entry.relative);
    if (out.length >= MAX_KEPT_PINS) break;
  }
  return out;
}

export function dateFolder(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function freeName(target: string): string {
  if (!existsSync(target)) return target;
  const ext = path.extname(target);
  const stem = target.slice(0, target.length - ext.length);
  for (let number = 2; ; number++) {
    const next = `${stem} (${number})${ext}`;
    if (!existsSync(next)) return next;
  }
}

export interface Rescued {
  /** Where they are now. */
  folder: string;
  count: number;
  /** Ones that couldn't be copied (open elsewhere, unreadable), and folders that couldn't be read: still in the drive's folder, which then stays. */
  failed: number;
}

/**
 * Copies what isn't in Files yet to `<documents>\Bulwark – not uploaded\<date>\<path in the drive>`.
 * A copy, read whole and written as a plain file: moving a placeholder out of a sync root would
 * carry its reparse point along. What is saved in the drive meanwhile is copied too, a file saved
 * again under a second name. Null when there was nothing to copy.
 */
export async function rescueUnsynced(dir: string, info: PlaceholderInfo, documents: string, now = new Date()): Promise<Rescued | null> {
  const folder = path.join(documents, RESCUE_FOLDER, dateFolder(now));
  /** The version of each file that is copied. */
  const done = new Map<string, string>();
  let count = 0;
  for (let round = 1; ; round++) {
    // No wait between the last look and the answer: the caller removes the folder right after.
    const { files, unread } = unsyncedFiles(dir, info);
    const waiting = files.filter((relative) => done.get(relative) !== versionAt(absoluteOf(dir, relative)));
    if (waiting.length === 0 || round > MAX_ROUNDS) {
      const failed = unread + waiting.length;
      return count + failed > 0 ? { folder, count, failed } : null;
    }
    let retry = false;
    for (const relative of waiting) {
      const copied = await copyOut(absoluteOf(dir, relative), path.join(folder, ...relative.split('/')));
      if (copied !== 'failed') retry = true;
      if (typeof copied === 'string') continue;
      done.set(relative, copied.version);
      if (copied.written) count += 1;
    }
    // None of them can be read: the next look is the last.
    if (!retry) round = MAX_ROUNDS;
  }
}

const absoluteOf = (dir: string, relative: string): string => path.join(dir, ...relative.split('/'));

/** What tells one save of a file from the next. Null: nothing there, or it can't be looked at. */
export function versionAt(file: string): string | null {
  try {
    const facts = lstatSync(file, { bigint: true });
    return `${facts.ino} ${facts.size} ${facts.mtimeNs}`;
  } catch {
    return null;
  }
}

/** One file, whole, to `target`: `wanted` or a free name like it. `again`: it was saved while it was read. No half copy stays. */
export async function copyOut(source: string, wanted: string): Promise<{ version: string; written: boolean; target: string } | 'again' | 'failed'> {
  const version = versionAt(source);
  if (version === null) return 'failed';
  const target = freeName(wanted);
  const made = { target: false };
  const undo = () => {
    // Only what this made: with wx an open that found a file there fails.
    if (!made.target) return;
    try {
      rmSync(target, { force: true });
    } catch {
      // Held for a moment: a copy too many, nothing lost.
    }
  };
  try {
    const facts = lstatSync(source);
    if (!facts.isFile()) return { version, written: false, target };
    mkdirSync(path.dirname(target), { recursive: true });
    const output = createWriteStream(target, { flags: 'wx' });
    output.once('open', () => (made.target = true));
    await pipeline(createReadStream(source), output);
    const after = versionAt(source);
    // Gone since: what was read is all there is.
    if (after !== null && after !== version) {
      undo();
      return 'again';
    }
    try {
      utimesSync(target, facts.atime, facts.mtime);
    } catch {
      // The time is a nicety.
    }
    return { version, written: true, target };
  } catch {
    undo();
    return 'failed';
  }
}
