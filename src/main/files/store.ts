/**
 * What main keeps about files roots between runs: the folders the user picked, and the sync
 * engine's own record of each root (`loadState`/`saveState`). One folder of the app's,
 * private to this user: `roots.json` and `state/<root id>.json`. No Electron here, so tests
 * can use it on a temporary folder.
 *
 * Only ever the app's own files. Removing a root, a wipe or the policy take these, never
 * anything in the folders the user picked.
 */

import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { removeOwn } from '../remove-tree';

export interface StoredFolderRoot {
  id: string;
  account: string;
  /** The page's origin: an account id means something only there. */
  origin: string;
  /** Resolved when it was picked. */
  dir: string;
  remoteId: string | null;
  remoteLabel: string;
  paused: boolean;
  createdAt: number;
}

const ROOT_ID = /^[A-Za-z0-9_-]{8,64}$/;
/** The engine's record of a big tree is big, but not this big. */
export const MAX_STATE_CHARS = 128 * 1024 * 1024;

/** A scanner or a backup holds a file for a moment. */
const READ_TRIES = 4;
const READ_PAUSE_MS = 150;

/** Held back shortcuts remembered per root. Past this the oldest is forgotten, and said once more. */
const MAX_HELD_BACK = 1000;

export function validRootId(id: unknown): id is string {
  return typeof id === 'string' && ROOT_ID.test(id);
}

function validStored(value: unknown): value is StoredFolderRoot {
  const root = value as StoredFolderRoot;
  return !!root && typeof root === 'object'
    && validRootId(root.id)
    && typeof root.account === 'string' && root.account.length > 0
    && typeof root.origin === 'string'
    && typeof root.dir === 'string' && path.isAbsolute(root.dir)
    && (root.remoteId === null || typeof root.remoteId === 'string')
    && typeof root.remoteLabel === 'string'
    && typeof root.paused === 'boolean'
    && typeof root.createdAt === 'number';
}

export class FolderRootStore {
  private chain: Promise<unknown> = Promise.resolve();
  private privateReady: Promise<boolean> | null = null;

  constructor(
    readonly folder: string,
    /** Makes the folder this user's only (os-edit.ts). True once it is. */
    private readonly makePrivate: (folder: string) => Promise<boolean> = async (folder) => {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      return true;
    },
  ) {}

  private get rootsFile(): string {
    return path.join(this.folder, 'roots.json');
  }

  /** A list that couldn't be made out, kept beside the new one. */
  private get damagedFile(): string {
    return path.join(this.folder, 'roots.damaged.json');
  }

  stateFile(id: string): string {
    if (!validRootId(id)) throw new Error('Not a root id');
    return path.join(this.folder, 'state', `${id}.json`);
  }

  private heldBackFile(id: string): string {
    return this.stateFile(id).replace(/\.json$/, '.held.json');
  }

  /** One change at a time: two saves of the list mustn't cross. */
  private serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => {});
    return next;
  }

  private async ready(): Promise<void> {
    this.privateReady ??= this.makePrivate(this.folder);
    if (!(await this.privateReady)) {
      this.privateReady = null;
      throw new Error('The folder for files sync could not be made private');
    }
  }

  /** Temp and rename: a crash mid-write leaves the old file. Synced first, or a power cut could leave an empty one. */
  private async writeAtomic(file: string, text: string): Promise<void> {
    await this.ready();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const handle = await open(temp, 'w', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  }

  /** Null: there is none yet. Throws when it's there and can't be read. */
  private async readRootsFile(): Promise<string | null> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await readFile(this.rootsFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        if (attempt >= READ_TRIES) throw error;
        await pause(READ_PAUSE_MS);
      }
    }
  }

  /**
   * Throws when the list can't be read: taken for an empty one, the next change would write it
   * back without the folders in it. One that makes no sense goes aside, and there's none.
   */
  private async readAll(): Promise<StoredFolderRoot[]> {
    const text = await this.readRootsFile();
    if (text === null) return [];
    try {
      const { roots } = JSON.parse(text) as { roots: unknown[] };
      return roots.filter(validStored);
    } catch (error) {
      console.warn(`The list of synced folders is damaged and was put aside: ${(error as Error).message}`);
      await rename(this.rootsFile, this.damagedFile);
      return [];
    }
  }

  private writeAll(roots: StoredFolderRoot[]): Promise<void> {
    return this.writeAtomic(this.rootsFile, JSON.stringify({ roots }));
  }

  /** Every origin's. */
  list(): Promise<StoredFolderRoot[]> {
    return this.serial(() => this.readAll());
  }

  add(root: StoredFolderRoot): Promise<void> {
    return this.serial(async () => this.writeAll([...(await this.readAll()).filter((other) => other.id !== root.id), root]));
  }

  update(id: string, patch: Partial<Pick<StoredFolderRoot, 'paused' | 'remoteLabel'>>): Promise<void> {
    return this.serial(async () => {
      const all = await this.readAll();
      if (!all.some((root) => root.id === id)) return;
      await this.writeAll(all.map((root) => (root.id === id ? { ...root, ...patch } : root)));
    });
  }

  /** Those that match go, with their state files. Answers which went. */
  removeWhere(match: (root: StoredFolderRoot) => boolean): Promise<StoredFolderRoot[]> {
    return this.serial(async () => {
      const all = await this.readAll();
      const gone = all.filter(match);
      if (gone.length > 0) await this.writeAll(all.filter((root) => !match(root)));
      for (const root of gone) await this.removeFiles(root.id);
      // It may name the same folders.
      await rm(this.damagedFile, { force: true });
      return gone;
    });
  }

  loadState(id: string): Promise<string | null> {
    return this.serial(async () => {
      try {
        return await readFile(this.stateFile(id), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    });
  }

  saveState(id: string, state: string): Promise<void> {
    if (state.length > MAX_STATE_CHARS) return Promise.reject(new Error('Too large'));
    return this.serial(() => this.writeAtomic(this.stateFile(id), state));
  }

  removeState(id: string): Promise<void> {
    return this.serial(() => this.removeFiles(id));
  }

  private async removeFiles(id: string): Promise<void> {
    await rm(this.stateFile(id), { force: true });
    await rm(this.heldBackFile(id), { force: true });
  }

  /**
   * Notes which version of a shortcut was held back at a path (disk.ts), so the user hears of it
   * once, also after a restart. True when that version was noted before.
   */
  noteHeldBack(id: string, relative: string, version: string): Promise<boolean> {
    return this.serial(async () => {
      const file = this.heldBackFile(id);
      let held = new Map<string, string>();
      try {
        held = new Map(JSON.parse(await readFile(file, 'utf8')) as [string, string][]);
      } catch {
        // None yet, or damaged: said once more.
      }
      if (held.get(relative) === version) return true;
      held.delete(relative);
      held.set(relative, version);
      await this.writeAtomic(file, JSON.stringify([...held].slice(-MAX_HELD_BACK)));
      return false;
    });
  }

  /** Everything here, for a wipe. */
  removeAll(): Promise<void> {
    return this.serial(async () => {
      // Never through a link someone put in it (remove-tree.ts).
      removeOwn(this.folder);
      this.privateReady = null;
    });
  }
}
