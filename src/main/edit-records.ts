/**
 * What's on the disk of an edited attachment (features/os-edit.ts): a folder with the records
 * of its sessions and, in `f`, the files. The parts with no Electron in them, for the unit specs.
 */

import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import path from 'node:path';
import { EDIT_CHANGED_MAX_MS, editFileName, isEditTempName } from '../shared/edit-rules';

export const FILE_FOLDER = 'f';
export const PRIMARY_RECORD = 'session.json';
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
    && typeof record.name === 'string' && editFileName(record.name) === record.name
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

/**
 * The files in a session's folder that no session has: what the user saved there under a new
 * name. Not a program's own working files, and nothing older than any changed copy is kept.
 */
export function untrackedFiles(folder: string, tracked: readonly string[], now: number): string[] {
  const dir = path.join(folder, FILE_FOLDER);
  const known = new Set(tracked.map((name) => name.toLowerCase()));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.filter((name) => {
    if (known.has(name.toLowerCase()) || isEditTempName(name) || editFileName(name) !== name) return false;
    try {
      const info = statSync(path.join(dir, name));
      return info.isFile() && info.size > 0 && now - info.mtimeMs <= EDIT_CHANGED_MAX_MS;
    } catch (error) {
      return !isGone(error);
    }
  });
}

/** Whether a folder without a usable record stays: its record is damaged, and there's a file the user may have saved. */
export function keptWithoutRecord(folder: string, { records, damaged }: FolderRecords, now: number): boolean {
  return records.length === 0 && damaged && untrackedFiles(folder, [], now).length > 0;
}
