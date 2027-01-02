/**
 * What's on the disk of an edited attachment (features/os-edit.ts): a folder with the records
 * of its sessions and, in `f`, the files. The parts with no Electron in them, for the unit specs.
 */

import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EDIT_CHANGED_MAX_MS, isEditSavedName, isEditTempName } from '../shared/edit-rules';
import { copyOut, dateFolder, isJunkName, versionAt } from './files/drive-rescue';

export const FILE_FOLDER = 'f';
export const PRIMARY_RECORD = 'session.json';
/** The folder in Documents for files saved next to an edited attachment that can't be offered. The same in every language. */
export const MOVED_FOLDER = 'Bulwark – edited files';
/** Written to this recently, a file may not be finished. */
const SETTLED_MS = 1000;
export const RECORD_NAME = /^session(-[0-9a-f]+)?\.json$/;

export interface SessionRecord {
  id: string;
  key: string;
  name: string;
  type: string;
  account: string;
  source: string;
  origin: string;
  createdAt: number;
  /** Opened, saved or taken. What the age limits count from. */
  touchedAt: number;
  /** What the page last took or started from. */
  baseHash: string;
  currentHash: string;
  version: number;
  /** Set for a file the user saved under a new name. The folder belongs to the session it came from. */
  folder?: string;
  /**
   * Wanted gone, and a program holds it, or a file saved under a new name next to it hasn't been
   * taken yet. `release`: a save offers it again. `forced`: a wipe or the organisation's no, so
   * nothing it writes is offered.
   */
  closing?: 'release' | 'forced';
  /** Files next to it that can't be offered and that the user agreed to have deleted, with their version then. A later save counts again. */
  dropped?: Record<string, string>;
  /** When the last offer before deleting it was seen. */
  lastCallAt?: number;
}

export interface FolderRecords {
  records: SessionRecord[];
  /** One couldn't be read just now (a virus scanner, a backup): the next try may. */
  unreadable: boolean;
  /** One is there and makes no sense, such as after a power cut. */
  damaged: boolean;
}

const isGone = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '');

export function readRecords(folder: string): FolderRecords {
  const found: FolderRecords = { records: [], unreadable: false, damaged: false };
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch (error) {
    return { ...found, unreadable: !isGone(error) };
  }
  for (const name of names) {
    if (!RECORD_NAME.test(name)) continue;
    let text: string;
    try {
      text = readFileSync(path.join(folder, name), 'utf8');
    } catch (error) {
      if (!isGone(error)) found.unreadable = true;
      continue;
    }
    const record = parseRecord(text, path.basename(folder));
    if (record) found.records.push(record);
    else found.damaged = true;
  }
  return found;
}

function parseRecord(text: string, folder: string): SessionRecord | null {
  let record: Partial<SessionRecord> | null;
  try {
    record = JSON.parse(text) as Partial<SessionRecord> | null;
  } catch {
    return null;
  }
  const valid = !!record && (record.folder ?? record.id) === folder
    && typeof record.id === 'string'
    && typeof record.name === 'string' && isEditSavedName(record.name)
    && typeof record.baseHash === 'string' && typeof record.currentHash === 'string'
    && typeof record.touchedAt === 'number' && typeof record.account === 'string' && typeof record.origin === 'string';
  return valid ? { key: '', type: '', source: '', createdAt: record!.touchedAt!, version: 0, ...record } as SessionRecord : null;
}

/** Temp, sync and rename: a crash or a power cut mid-write must not lose what the session is. */
export async function writeRecord(target: string, record: SessionRecord): Promise<void> {
  const temp = `${target}.${randomBytes(4).toString('hex')}`;
  const handle = await open(temp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(record));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, target);
}

/** A file with something in it, and not older than any changed copy is kept. One that can't be looked at counts. */
function mayBeWanted(file: string, now: number): boolean {
  try {
    const info = statSync(file);
    return info.isFile() && info.size > 0 && now - info.mtimeMs <= EDIT_CHANGED_MAX_MS;
  } catch (error) {
    return !isGone(error);
  }
}

/** A case-insensitive folder may return a different spelling. Two entries are always distinct. */
export function trackedNames(tracked: readonly string[], entries: readonly string[]): Set<string> {
  const known = new Set(tracked);
  const present = new Set(entries);
  for (const name of tracked) {
    if (present.has(name)) continue;
    const matches = entries.filter((entry) => entry.toLowerCase() === name.toLowerCase());
    if (matches.length === 1) known.add(matches[0]);
  }
  return known;
}

/**
 * The files in a session's folder that no session has and that can get one: what the user saved
 * there under a new name. Not a program's own working files.
 */
export function untrackedFiles(folder: string, tracked: readonly string[], now: number): string[] {
  const dir = path.join(folder, FILE_FOLDER);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const known = trackedNames(tracked, names);
  return names.filter((name) => !known.has(name) && !isEditTempName(name) && isEditSavedName(name) && mayBeWanted(path.join(dir, name), now));
}

/**
 * What else the user saved there: files Edit doesn't take, such as `.xlsm` or `.html`, and
 * whatever is in a folder of its own. Relative to the files' folder, `/` between parts.
 */
export function refusedFiles(folder: string, tracked: readonly string[], now: number): string[] {
  const root = path.join(folder, FILE_FOLDER);
  const found: string[] = [];
  const look = (inner: string) => {
    let entries;
    try {
      entries = readdirSync(path.join(root, inner), { withFileTypes: true });
    } catch {
      return;
    }
    const known = inner ? null : trackedNames(tracked, entries.map((entry) => entry.name));
    for (const entry of entries) {
      const { name } = entry;
      if (isEditTempName(name) || isJunkName(name)) continue;
      const relative = inner ? `${inner}/${name}` : name;
      if (entry.isDirectory()) look(relative);
      else if (entry.isFile() && (inner || !(known!.has(name) || isEditSavedName(name))) && mayBeWanted(path.join(root, relative), now)) found.push(relative);
    }
  };
  look('');
  return found;
}

/** The mark of a file from the internet moves along, as it does when Windows moves a file. */
async function copyMark(source: string, target: string): Promise<void> {
  if (process.platform !== 'win32') return;
  try {
    await writeFile(`${target}:Zone.Identifier`, await readFile(`${source}:Zone.Identifier`));
  } catch {
    // It has none, or Documents is somewhere that can't hold it.
  }
}

/**
 * Moves files of `refusedFiles` to `<documents>\Bulwark – edited files\<date>`, and says how many.
 * One that a program holds, that was written to a moment ago or that can't be moved stays, for the
 * next try. `wanted` is asked before each original goes: after a wipe the copy goes instead.
 */
export async function moveRefused(
  folder: string,
  names: readonly string[],
  documents: string,
  { held, wanted }: { held: (file: string) => Promise<boolean>; wanted: () => boolean },
): Promise<{ folder: string; count: number }> {
  const target = path.join(documents, MOVED_FOLDER, dateFolder(new Date()));
  let count = 0;
  for (const name of names) {
    const parts = name.split('/');
    const source = path.join(folder, FILE_FOLDER, ...parts);
    try {
      if (Math.abs(Date.now() - lstatSync(source).mtimeMs) < SETTLED_MS || await held(source)) continue;
    } catch {
      continue;
    }
    if (!wanted()) break;
    const copied = await copyOut(source, path.join(target, ...parts));
    if (typeof copied === 'string' || !copied.written) continue;
    await copyMark(source, copied.target);
    try {
      // No wait from here on: a save in between would go with the original.
      if (!wanted() || versionAt(source) !== copied.version) throw new Error('not the file that was copied');
      rmSync(source);
      count += 1;
    } catch {
      rmSync(copied.target, { force: true });
    }
  }
  return { folder: target, count };
}

/** Whether a folder without a usable record stays: its record is damaged, and there's a file the user may have saved. */
export function keptWithoutRecord(folder: string, { records, damaged }: FolderRecords, now: number): boolean {
  return records.length === 0 && damaged && (untrackedFiles(folder, [], now).length > 0 || refusedFiles(folder, [], now).length > 0);
}
