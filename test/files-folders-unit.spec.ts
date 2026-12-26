// Files on this computer, main's disk side, with no Electron: paths, which folders may be a
// root, the disk calls against temporary folders, the watcher's batches, the read URLs, and
// what removing, the policy and a wipe take. Only temporary folders.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { FilesExpect, FilesLocalEntry, FilesPlaceholderState, FilesResult } from '../src/shared/bridge';
import { FilesDisk } from '../src/main/files/disk';
import { FolderRoots } from '../src/main/files/folder-roots';
import { isLockFileName, overlapReason, splitRelative, systemFolders, TEMP_PREFIX, type OverlapRules } from '../src/main/files/paths';
import { FilesReadGrants } from '../src/main/files/read-grants';
import { filesRegistry, type RegisteredRoot } from '../src/main/files/registry';
import { isShortcutName, MAX_SHORTCUT_BYTES, pointsElsewhere } from '../src/main/files/shortcut-target';
import { FolderRootStore } from '../src/main/files/store';
import { RootWatcher, type Timers, type WatchHandle } from '../src/main/files/watcher';

const value = <T>(result: FilesResult<T>): T => {
  if (!result.ok) throw new Error(`expected ok, got ${result.error}`);
  return result.value;
};
const errorOf = <T>(result: FilesResult<T>) => (result.ok ? 'ok' : result.error);
const expectOf = (entry: FilesLocalEntry): FilesExpect => ({ fileId: entry.fileId, size: entry.size, mtimeMs: entry.mtimeMs });

const made: string[] = [];
function tempFolder(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `bw-ff-${name}-`));
  made.push(dir);
  return dir;
}

test.afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

function rootAt(dir: string, kind: 'folder' | 'drive' = 'folder', id = `root${Math.random().toString(36).slice(2, 10)}`): RegisteredRoot {
  return { root: { id, kind, account: 'acct-1', path: dir, remoteId: null, remoteLabel: 'Files', paused: false, createdAt: 0 }, dir };
}

function diskFor(root: RegisteredRoot, trashed: string[] = [], trash?: (absolute: string) => Promise<void>): FilesDisk {
  return new FilesDisk({
    rootOf: (id) => (id === root.root.id ? root : null),
    trash: trash ?? (async (absolute) => {
      trashed.push(absolute);
      rmSync(absolute, { recursive: true, force: true });
    }),
  });
}

async function writeFile(disk: FilesDisk, root: RegisteredRoot, relative: string, text: string, expectNow: FilesExpect | null = null, mtimeMs = 1_700_000_000_123): Promise<FilesResult<FilesLocalEntry>> {
  const bytes = new TextEncoder().encode(text);
  const begun = await disk.beginWrite(root, relative, { expect: expectNow, mtimeMs, size: bytes.byteLength });
  if (!begun.ok) return begun;
  const half = Math.floor(bytes.byteLength / 2);
  value(await disk.writeChunk(begun.value, bytes.subarray(0, half)));
  value(await disk.writeChunk(begun.value, bytes.subarray(half)));
  return disk.commitWrite(begun.value);
}

const tempsIn = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(TEMP_PREFIX));

test.describe('paths the page names', () => {
  test('a path that leaves the root, or blurs it, is outside', () => {
    for (const bad of ['..', '../x', 'a/../../x', 'a/./b', 'a//b', '/etc/passwd', 'C:/Windows', 'c:x', 'a/']) {
      expect(splitRelative(bad, 'win32'), bad).toEqual({ ok: false, error: 'outside' });
    }
    expect(splitRelative('a\\..\\..\\x', 'win32')).toEqual({ ok: false, error: 'outside' });
    expect(splitRelative('', 'win32')).toEqual({ ok: false, error: 'outside' });
    expect(splitRelative('', 'win32', true)).toEqual({ ok: true, parts: [] });
  });

  test('a name Windows can\'t hold is refused there and fine elsewhere; main\'s temporary names never', () => {
    for (const bad of ['a:b', 'what?', 'CON', 'con.txt', 'LPT1.doc', 'trailing.', 'trailing ', 'x|y']) {
      expect(splitRelative(`docs/${bad}`, 'win32'), bad).toEqual({ ok: false, error: 'name' });
    }
    expect(splitRelative('docs/what?', 'linux')).toEqual({ ok: true, parts: ['docs', 'what?'] });
    expect(splitRelative(`docs/${TEMP_PREFIX}abc`, 'linux')).toEqual({ ok: false, error: 'name' });
    expect(splitRelative('Größe/Bericht (2).pdf', 'win32')).toEqual({ ok: true, parts: ['Größe', 'Bericht (2).pdf'] });
    expect(splitRelative(42, 'win32')).toEqual({ ok: false, error: 'name' });
  });

  test('lock files are told apart from documents', () => {
    expect(isLockFileName('~$Report.docx')).toBe(true);
    expect(isLockFileName('~WRL0001.tmp')).toBe(true);
    expect(isLockFileName('.~lock.Report.odt#')).toBe(true);
    expect(isLockFileName('Report.docx')).toBe(false);
  });
});

test.describe('which folders may be a root', () => {
  const home = 'C:\\Users\\ann';
  const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData', APPDATA: `${home}\\AppData\\Roaming`, LOCALAPPDATA: `${home}\\AppData\\Local`, PUBLIC: 'C:\\Users\\Public' };
  const rules = (extra: Partial<OverlapRules> = {}): OverlapRules => ({
    platform: 'win32',
    home,
    appFolders: [`${home}\\AppData\\Roaming\\Bulwark`, 'C:\\Program Files\\Bulwark', `${home}\\Bulwark Files`],
    ...systemFolders('win32', env, home),
    roots: [`${home}\\Documents\\Synced`],
    ...extra,
  });

  test('a folder of the user\'s own is fine', () => {
    expect(overlapReason(`${home}\\Pictures\\Holiday`, rules())).toBeNull();
    expect(overlapReason(`${home}\\Documents\\Other`, rules())).toBeNull();
    expect(overlapReason('D:\\Projects', rules())).toBeNull();
    // Inside the app data folders is somebody's choice; the folders themselves aren't.
    expect(overlapReason(`${home}\\AppData\\Local\\Temp\\bw-test`, rules())).toBeNull();
  });

  test('inside or around another root, the drive\'s folder, the app or the profile: overlap', () => {
    expect(overlapReason(`${home}\\Documents\\Synced\\Sub`, rules())).toBe('root');
    expect(overlapReason(`${home}\\documents\\synced`, rules())).toBe('root');
    expect(overlapReason(`${home}\\Documents`, rules())).toBe('root');
    expect(overlapReason(`${home}\\Bulwark Files\\x`, rules())).toBe('app');
    expect(overlapReason(`${home}\\AppData\\Roaming\\Bulwark\\files-sync`, rules())).toBe('app');
    expect(overlapReason('C:\\Program Files\\Bulwark\\resources', rules())).toBe('app');
    expect(overlapReason(home, rules())).toBe('home');
    expect(overlapReason('C:\\Users', rules())).toBe('home');
  });

  test('system folders, whole volumes and network shares: overlap', () => {
    expect(overlapReason('C:\\Windows\\System32', rules())).toBe('system');
    expect(overlapReason('C:\\Program Files (x86)\\Game', rules())).toBe('system');
    expect(overlapReason('C:\\ProgramData', rules())).toBe('system');
    expect(overlapReason(`${home}\\AppData\\Roaming`, rules({ appFolders: [] }))).toBe('system');
    expect(overlapReason(`${home}\\AppData`, rules({ appFolders: [] }))).toBe('system');
    expect(overlapReason('D:\\', rules())).toBe('volume');
    expect(overlapReason('\\\\nas\\share\\Docs', rules())).toBe('network');
    // A mapped drive resolves to its share: the caller resolves first.
    expect(overlapReason('\\\\10.0.0.1\\Daten', rules())).toBe('network');
  });

  test('macOS and Linux have their own system folders', () => {
    const mac = { platform: 'darwin' as const, home: '/Users/ann', appFolders: [], roots: [], ...systemFolders('darwin', {}, '/Users/ann') };
    expect(overlapReason('/Users/ann/Documents/Synced', mac)).toBeNull();
    expect(overlapReason('/Users/ann/Library/Mail', mac)).toBe('system');
    expect(overlapReason('/Applications', mac)).toBe('system');
    expect(overlapReason('/Volumes', mac)).toBe('system');
    const linux = { platform: 'linux' as const, home: '/home/ann', appFolders: [], roots: [], ...systemFolders('linux', {}, '/home/ann') };
    expect(overlapReason('/home/ann/Sync', linux)).toBeNull();
    expect(overlapReason('/etc', linux)).toBe('system');
    expect(overlapReason('/home', linux)).toBe('home');
    expect(overlapReason('/', linux)).toBe('volume');
  });

  test('Linux with the home folders in /var and drives in /run/media: those can be picked, the rest of both can\'t', () => {
    const atomic = { platform: 'linux' as const, home: '/var/home/ann', appFolders: ['/var/home/ann/.config/Bulwark'], roots: [], ...systemFolders('linux', {}, '/var/home/ann') };
    for (const folder of ['/var/home/ann/Sync', '/run/media/ann/USB/Projects', '/run/media/ann/USB']) expect(overlapReason(folder, atomic)).toBeNull();
    for (const folder of ['/var', '/var/home', '/var/home/ann']) expect(overlapReason(folder, atomic)).toBe('home');
    for (const folder of ['/var/lib/flatpak', '/var/homes', '/run', '/run/media', '/run/user/1000', '/etc']) expect(overlapReason(folder, atomic)).toBe('system');
    expect(overlapReason('/var/home/ann/.config/Bulwark/files', atomic)).toBe('app');
  });
});

test.describe('on the disk', () => {
  test('a write lands whole, with its time, and leaves no temporary file', async () => {
    const dir = tempFolder('write');
    const root = rootAt(dir);
    const disk = diskFor(root);
    value(await disk.mkdir(root, 'docs'));
    const entry = value(await writeFile(disk, root, 'docs/a.txt', 'hello world'));
    expect(readFileSync(path.join(dir, 'docs', 'a.txt'), 'utf8')).toBe('hello world');
    expect(entry).toMatchObject({ path: 'docs/a.txt', kind: 'file', size: 11 });
    expect(entry.mtimeMs).toBe(1_700_000_000_123);
    expect(tempsIn(path.join(dir, 'docs'))).toEqual([]);
    expect(value(await disk.stat(root, 'docs/a.txt'))).toEqual(entry);
  });

  test('a write never takes what came meanwhile, or what changed since the page looked', async () => {
    const dir = tempFolder('expect');
    const root = rootAt(dir);
    const disk = diskFor(root);
    const bytes = new TextEncoder().encode('from the server');
    // Nothing expected, and the user saves a file of that name while the download runs.
    const begun = value(await disk.beginWrite(root, 'report.txt', { expect: null, mtimeMs: 1000, size: bytes.byteLength }));
    value(await disk.writeChunk(begun, bytes));
    writeFileSync(path.join(dir, 'report.txt'), 'the user\'s');
    expect(errorOf(await disk.commitWrite(begun))).toBe('exists');
    expect(readFileSync(path.join(dir, 'report.txt'), 'utf8')).toBe('the user\'s');
    expect(tempsIn(dir)).toEqual([]);

    // Expected a version, and the user saved another meanwhile.
    const before = value(await disk.stat(root, 'report.txt'))!;
    const second = value(await disk.beginWrite(root, 'report.txt', { expect: expectOf(before), mtimeMs: 1000, size: bytes.byteLength }));
    value(await disk.writeChunk(second, bytes));
    writeFileSync(path.join(dir, 'report.txt'), 'the user\'s, saved again');
    utimesSync(path.join(dir, 'report.txt'), new Date(), new Date(Date.now() + 5000));
    expect(errorOf(await disk.commitWrite(second))).toBe('changed');
    expect(readFileSync(path.join(dir, 'report.txt'), 'utf8')).toBe('the user\'s, saved again');

    // What it expected is still there: replaced.
    const now = value(await disk.stat(root, 'report.txt'))!;
    expect(value(await writeFile(disk, root, 'report.txt', 'from the server', expectOf(now))).size).toBe(bytes.byteLength);
    expect(readFileSync(path.join(dir, 'report.txt'), 'utf8')).toBe('from the server');
    // Up front too: expecting nothing where something is.
    expect(errorOf(await disk.beginWrite(root, 'report.txt', { expect: null, mtimeMs: 1, size: 1 }))).toBe('exists');
    expect(tempsIn(dir)).toEqual([]);
  });

  test('a new version of a file keeps its permissions, and a new file gets the usual ones', async () => {
    test.skip(process.platform === 'win32', 'Windows has no such permissions');
    const dir = tempFolder('mode');
    const root = rootAt(dir);
    const disk = diskFor(root);
    const modeOf = (name: string) => statSync(path.join(dir, name)).mode & 0o777;
    writeFileSync(path.join(dir, 'usual.txt'), 'x');
    for (const [name, mode] of [['private.txt', 0o600], ['script.sh', 0o755]] as const) {
      writeFileSync(path.join(dir, name), 'old');
      chmodSync(path.join(dir, name), mode);
      value(await writeFile(disk, root, name, 'from Files', expectOf(value(await disk.stat(root, name))!)));
      expect(readFileSync(path.join(dir, name), 'utf8')).toBe('from Files');
      expect(modeOf(name), name).toBe(mode);
    }
    value(await writeFile(disk, root, 'new.txt', 'from Files'));
    expect(modeOf('new.txt')).toBe(modeOf('usual.txt'));
  });

  test('a write past its size is cut off, and an aborted one leaves nothing', async () => {
    const dir = tempFolder('cap');
    const root = rootAt(dir);
    const disk = diskFor(root);
    const begun = value(await disk.beginWrite(root, 'big.bin', { expect: null, mtimeMs: 1, size: 4 }));
    expect(errorOf(await disk.writeChunk(begun, new Uint8Array(5)))).toBe('failed');
    expect(errorOf(await disk.commitWrite(begun))).toBe('missing');
    const short = value(await disk.beginWrite(root, 'short.bin', { expect: null, mtimeMs: 1, size: 4 }));
    value(await disk.writeChunk(short, new Uint8Array(2)));
    expect(errorOf(await disk.commitWrite(short))).toBe('failed');
    const aborted = value(await disk.beginWrite(root, 'gone.bin', { expect: null, mtimeMs: 1, size: 4 }));
    await disk.abortWrite(aborted);
    expect(readdirSync(dir)).toEqual([]);
    expect(disk.writeCount).toBe(0);
  });

  test('a move never overwrites, and a case-only rename works on this disk', async () => {
    const dir = tempFolder('move');
    const root = rootAt(dir);
    const disk = diskFor(root);
    const a = value(await writeFile(disk, root, 'a.txt', 'a'));
    const b = value(await writeFile(disk, root, 'b.txt', 'b'));
    expect(errorOf(await disk.move(root, 'a.txt', 'b.txt', null))).toBe('exists');
    expect(readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe('b');
    const renamed = value(await disk.move(root, 'a.txt', 'A.txt', expectOf(a)));
    expect(renamed.fileId).toBe(a.fileId);
    if (process.platform !== 'linux') expect(readdirSync(dir).sort()).toEqual(['A.txt', 'b.txt']);
    // Changed since the page looked: refused.
    writeFileSync(path.join(dir, 'b.txt'), 'b, longer now');
    expect(errorOf(await disk.move(root, 'b.txt', 'c.txt', expectOf(b)))).toBe('changed');
    value(await disk.mkdir(root, 'sub'));
    expect(value(await disk.move(root, 'b.txt', 'sub/b.txt', null)).path).toBe('sub/b.txt');
    expect(errorOf(await disk.move(root, 'sub', 'sub/inner', null))).toBe('failed');
  });

  test('remove goes to the trash in a folder root, says when it deleted, and checks first', async () => {
    const dir = tempFolder('remove');
    const root = rootAt(dir);
    const trashed: string[] = [];
    const disk = diskFor(root, trashed);
    const entry = value(await writeFile(disk, root, 'old.txt', 'x'));
    expect(errorOf(await disk.remove(root, 'old.txt', { ...expectOf(entry), size: 2 }))).toBe('changed');
    expect(existsSync(path.join(dir, 'old.txt'))).toBe(true);
    expect(value(await disk.remove(root, 'old.txt', expectOf(entry)))).toBe('trash');
    expect(trashed).toEqual([path.join(dir, 'old.txt')]);
    expect(errorOf(await disk.remove(root, '', null))).toBe('denied');

    const refusing = diskFor(root, [], async () => {
      throw new Error('no trash here');
    });
    value(await writeFile(refusing, root, 'other.txt', 'y'));
    expect(value(await refusing.remove(root, 'other.txt', null))).toBe('deleted');
    expect(existsSync(path.join(dir, 'other.txt'))).toBe(false);

    // The drive's files are never put in the trash.
    const driveRoot = rootAt(dir, 'drive');
    const driveTrashed: string[] = [];
    const driveDisk = diskFor(driveRoot, driveTrashed);
    value(await writeFile(driveDisk, driveRoot, 'placeholder.txt', 'z'));
    expect(value(await driveDisk.remove(driveRoot, 'placeholder.txt', null))).toBe('deleted');
    expect(driveTrashed).toEqual([]);
  });

  test("a drive folder stays while a file in it holds what Files doesn't have", async () => {
    const dir = tempFolder('drive-remove');
    mkdirSync(path.join(dir, 'Project', 'sub'), { recursive: true });
    for (const file of ['a.txt', 'sub/b.txt', 'sub/~$b.docx']) writeFileSync(path.join(dir, 'Project', file), 'text');
    const synced = { identity: 'node', inSync: true, hydrated: true, pin: 'unspecified' as const };
    const states: Record<string, FilesPlaceholderState> = { 'a.txt': synced, 'b.txt': synced, '~$b.docx': { ...synced, identity: null, inSync: false } };
    const root: RegisteredRoot = { ...rootAt(dir, 'drive'), placeholderState: (absolute) => states[path.basename(absolute)] ?? null };
    const disk = diskFor(root);
    const folder = expectOf(value(await disk.stat(root, 'Project'))!);

    // Edited in place, a level down: the folder itself looks the same.
    states['b.txt'] = { ...synced, inSync: false };
    expect(errorOf(await disk.remove(root, 'Project', folder))).toBe('changed');
    // Made here and never uploaded.
    states['b.txt'] = { ...synced, identity: null, inSync: false };
    expect(errorOf(await disk.remove(root, 'Project', folder))).toBe('changed');
    expect(existsSync(path.join(dir, 'Project', 'a.txt'))).toBe(true);

    // The page saw it like that and still wants the folder gone; what's saved after that it hasn't seen.
    value(await disk.scan(root));
    writeFileSync(path.join(dir, 'Project', 'sub', 'b.txt'), 'saved after the scan');
    expect(errorOf(await disk.remove(root, 'Project', folder))).toBe('changed');
    value(await disk.scan(root));
    expect(value(await disk.remove(root, 'Project', folder))).toBe('deleted');
    expect(existsSync(path.join(dir, 'Project'))).toBe(false);
  });

  test('a link or junction is outside: not listed, not read through, not written or deleted through', async () => {
    const dir = tempFolder('links');
    const elsewhere = tempFolder('elsewhere');
    writeFileSync(path.join(elsewhere, 'secret.txt'), 'not yours');
    mkdirSync(path.join(dir, 'real'));
    writeFileSync(path.join(dir, 'real', 'mine.txt'), 'mine');
    symlinkSync(elsewhere, path.join(dir, 'way-out'), 'junction');
    symlinkSync(elsewhere, path.join(dir, 'real', 'nested-way-out'), 'junction');
    const root = rootAt(dir);
    const disk = diskFor(root);

    const listed = value(await disk.scan(root)).map((entry) => entry.path).sort();
    expect(listed).toEqual(['real', 'real/mine.txt']);
    expect(errorOf(await disk.stat(root, 'way-out'))).toBe('outside');
    expect(errorOf(await disk.stat(root, 'way-out/secret.txt'))).toBe('outside');
    expect(errorOf(await disk.scan(root, 'way-out'))).toBe('outside');
    expect(errorOf(await disk.beginWrite(root, 'way-out/new.txt', { expect: null, mtimeMs: 1, size: 1 }))).toBe('outside');
    expect(errorOf(await disk.mkdir(root, 'way-out/new'))).toBe('outside');
    expect(errorOf(await disk.move(root, 'real/mine.txt', 'way-out/mine.txt', null))).toBe('outside');
    expect(errorOf(await disk.remove(root, 'way-out', null))).toBe('outside');
    // A folder with a junction in it isn't deleted either: that's how a delete reaches through.
    expect(errorOf(await disk.remove(root, 'real', null))).toBe('outside');
    expect(readdirSync(elsewhere)).toEqual(['secret.txt']);
    expect(existsSync(path.join(dir, 'real', 'mine.txt'))).toBe(true);

    // The root itself turned into a junction after it was picked: nothing answers.
    const moved = tempFolder('moved');
    rmSync(moved, { recursive: true });
    symlinkSync(dir, moved, 'junction');
    const swapped = rootAt(moved);
    expect(errorOf(await diskFor(swapped).scan(swapped))).toBe('inactive');
    // Junctions out before the folders go, so no cleanup can follow one.
    for (const link of [moved, path.join(dir, 'way-out'), path.join(dir, 'real', 'nested-way-out')]) unlinkSync(link);
    expect(readdirSync(elsewhere)).toEqual(['secret.txt']);
  });

  test('scans skip main\'s temporary files, and the next start removes those a crash left', async () => {
    const dir = tempFolder('temps');
    const root = rootAt(dir);
    const disk = diskFor(root);
    mkdirSync(path.join(dir, 'deep', 'er'), { recursive: true });
    writeFileSync(path.join(dir, 'deep', 'er', `${TEMP_PREFIX}left-by-a-crash`), 'half a download');
    writeFileSync(path.join(dir, 'keep.txt'), 'keep');
    const active = value(await disk.beginWrite(root, 'deep/now.txt', { expect: null, mtimeMs: 1, size: 3 }));
    expect(value(await disk.scan(root)).map((entry) => entry.path).sort()).toEqual(['deep', 'deep/er', 'keep.txt']);
    expect(await disk.cleanTemps(root)).toBe(1);
    expect(readdirSync(path.join(dir, 'deep', 'er'))).toEqual([]);
    // The write going on now keeps its file.
    expect(tempsIn(path.join(dir, 'deep'))).toHaveLength(1);
    value(await disk.writeChunk(active, new Uint8Array([1, 2, 3])));
    value(await disk.commitWrite(active));
    expect(tempsIn(path.join(dir, 'deep'))).toEqual([]);
    expect(await disk.cleanTemps(rootAt(path.join(dir, 'not-there')))).toBe(-1);
  });

  test('a folder that is renamed, unplugged or replaced while a scan runs gives no list', async () => {
    const dir = tempFolder('goes');
    const inUse = path.join(dir, 'synced');
    const aside = path.join(dir, 'renamed');
    mkdirSync(inUse);
    for (const file of ['a.txt', 'b.txt', 'c.txt']) writeFileSync(path.join(inUse, file), 'x');
    // The first file the scan comes to: the folder goes, and with `then` something else is there.
    const scanWhile = (then?: () => void) => {
      let looked = false;
      const root: RegisteredRoot = {
        ...rootAt(inUse),
        placeholderState: () => {
          if (!looked) {
            renameSync(inUse, aside);
            then?.();
          }
          looked = true;
          return null;
        },
      };
      return diskFor(root).scan(root);
    };
    expect(errorOf(await scanWhile())).toBe('inactive');
    renameSync(aside, inUse);
    expect(errorOf(await scanWhile(() => mkdirSync(inUse)))).toBe('inactive');
  });

  test('a paused root or one that\'s gone answers inactive', async () => {
    const dir = tempFolder('paused');
    const root = rootAt(dir);
    const disk = diskFor(root);
    expect(errorOf(await disk.scan({ ...root, root: { ...root.root, paused: true } }))).toBe('inactive');
    expect(errorOf(await disk.scan(rootAt(path.join(dir, 'unplugged'))))).toBe('inactive');
  });
});

/** Timers the test moves by hand. */
function manualTimers(): Timers & { advance: (ms: number) => void } {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; callback: () => void }>();
  return {
    set: (callback, ms) => {
      const id = next++;
      pending.set(id, { at: now + ms, callback });
      return id;
    },
    clear: (handle) => {
      pending.delete(handle as number);
    },
    now: () => now,
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...pending.entries()].filter(([, timer]) => timer.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].callback();
      }
      now = until;
    },
  };
}

function fakeWatch() {
  const made: { dir: string; listener: (event: string, file: string | null) => void; errors: ((error: Error) => void)[]; closed: boolean }[] = [];
  let failNext = 0;
  const watch = (dir: string, listener: (event: string, file: string | Buffer | null) => void): WatchHandle => {
    if (failNext > 0) {
      failNext -= 1;
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    }
    const handle = { dir, listener: listener as (event: string, file: string | null) => void, errors: [] as ((error: Error) => void)[], closed: false };
    made.push(handle);
    return {
      close: () => {
        handle.closed = true;
      },
      on: (_event: 'error', listener: (error: Error) => void) => handle.errors.push(listener),
    };
  };
  return { watch, made, failNext: (count: number) => (failNext = count) };
}

test.describe('shortcuts that come down on Windows', () => {
  const share = '[InternetShortcut]\r\nURL=https://example.org/\r\nIconFile=\\\\files.example.net\\icons\\a.ico\r\n';
  const denied = { ok: false, error: 'denied', reason: 'shortcut' };
  const quiet = { ok: false, error: 'changed', reason: 'shortcut' };

  test('one that names another computer stays away, under its own name or by a rename; the rest comes down', async () => {
    const dir = tempFolder('shortcut');
    const root = rootAt(dir);
    const disk = new FilesDisk({ platform: 'win32', rootOf: () => root });
    expect(await writeFile(disk, root, 'link.url', share)).toEqual(denied);
    expect(readdirSync(dir)).toEqual([]);
    value(await writeFile(disk, root, 'link.txt', share));
    expect(await disk.move(root, 'link.txt', 'other.url', null)).toEqual(denied);
    expect(await disk.move(root, 'link.txt', 'other.url', null)).toEqual(quiet);
    expect(readdirSync(dir)).toEqual(['link.txt']);
    value(await writeFile(disk, root, 'site.url', '[InternetShortcut]\r\nURL=https://example.org/\r\nIconFile=https://example.org/favicon.ico\r\n'));
    // The user's own, made here: moved with its folder's changes like any file.
    writeFileSync(path.join(dir, 'mine.url'), share);
    value(await disk.move(root, 'mine.url', 'renamed.url', null));
  });

  test('is said once per version, also after a restart, and not fetched again to look', async () => {
    const dir = tempFolder('shortcut-once');
    const root = rootAt(dir);
    const store = new FolderRootStore(tempFolder('shortcut-store'));
    const start = () => new FilesDisk({ platform: 'win32', rootOf: () => root, noteHeldBack: (id, relative, version) => store.noteHeldBack(id, relative, version) });
    const first = start();
    expect(await writeFile(first, root, 'link.url', share)).toEqual(denied);
    // The next pass hears it before it sends a byte.
    expect(await first.beginWrite(root, 'link.url', { expect: null, mtimeMs: 1_700_000_000_123, size: Buffer.byteLength(share) })).toEqual(quiet);
    const second = start();
    expect(await writeFile(second, root, 'link.url', share)).toEqual(quiet);
    expect(await writeFile(second, root, 'link.url', `${share}IconIndex=1\r\n`)).toEqual(denied);
    expect(await writeFile(second, root, 'other.url', share)).toEqual(denied);
    // One that names no other computer any more comes down.
    value(await writeFile(second, root, 'link.url', '[InternetShortcut]\r\nURL=https://example.org/\r\n'));
    // Forgotten with the root's record.
    await store.removeState(root.root.id);
    expect(await writeFile(start(), root, 'other.url', share)).toEqual(denied);
  });

  test('which shortcuts name another computer', () => {
    const elsewhere = [
      'IconFile=\\\\server\\share\\a.ico',
      'IconFile=//server/share/a.ico',
      'URL=file://server/share/a.exe',
      'URL=file:////server/share/a.exe',
      'URL=file:%5C%5Cserver%5Cshare',
      'URL=search-ms:query=a&crumb=location:\\\\server\\share',
      'IconResource=\\\\?\\UNC\\server\\share\\a.dll,0',
      'IconFile=\\\\server@SSL\\DavWWWRoot\\a.ico',
      '<simpleLocation><url>http://server/dav</url></simpleLocation>',
    ];
    const here = [
      'URL=https://example.org/a//b',
      'URL=file:///C:/Users/me/a.txt',
      'URL=file://C:/Users/me/a.txt',
      'IconFile=C:\\Windows\\System32\\shell32.dll',
      'IconResource=%SystemRoot%\\system32\\imageres.dll,-3',
      'cscript.exe //NoLogo "C:\\tools\\a.vbs"',
      'IconFile=\\\\?\\C:\\icons\\a.ico',
      'URL=\\\\wsl.localhost\\Ubuntu\\home',
      '<url>C:\\Users\\me\\Documents</url><x xmlns="http://schemas.microsoft.com/windows/2009/library"/>',
    ];
    for (const text of elsewhere) for (const encoding of ['latin1', 'utf16le'] as const) expect(pointsElsewhere(Buffer.from(text, encoding)), `${encoding}: ${text}`).toBe(true);
    for (const text of here) for (const encoding of ['latin1', 'utf16le'] as const) expect(pointsElsewhere(Buffer.from(text, encoding)), `${encoding}: ${text}`).toBe(false);
    // Too large to look through.
    expect(pointsElsewhere(new Uint8Array(MAX_SHORTCUT_BYTES + 1))).toBe(true);
    expect(['a.LNK', 'desktop.ini', 'Desktop.INI', 'a.library-ms'].every(isShortcutName)).toBe(true);
    expect(['a.txt', 'lnk', 'desktop.ini.txt'].some(isShortcutName)).toBe(false);
  });

  test('a shortcut is held back under a bare ending, encoded names and other device paths too', () => {
    expect(['.scf', '.url', '.LNK', '.library-ms', 'autorun.inf', 'a.theme', 'a.appref-ms'].every(isShortcutName)).toBe(true);
    expect(['.local', 'setup.inf', 'a.cpl'].some(isShortcutName)).toBe(false);
    const elsewhere = [
      '<url>&#92;&#92;attacker.example&#92;s</url>',
      '<url>&#x5C;&#x5c;attacker.example&#x5C;s</url>',
      '<url>\\<![CDATA[\\attacker.example\\s]]></url>',
      '<url>\\<!-- a -->\\attacker.example\\s</url>',
      '<!DOCTYPE a [<!ENTITY b "\\">]><url>&b;&b;attacker.example&b;s</url>',
      'IconFile=\\\\.\\Global\\UNC\\attacker.example\\s\\i.ico',
      'IconFile=//?/GLOBAL??/UNC/attacker.example/s/i.ico',
    ];
    const here = [
      'IconFile=\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\icons\\a.ico',
      '\\\\?\\usb#vid_04e8&pid_6860#1234\\Phone',
      'IconFile=\\\\.\\C:\\icons\\a.ico',
      '<name>Caf&#233; &#x26; more</name>',
    ];
    for (const text of elsewhere) expect(pointsElsewhere(Buffer.from(text, 'utf8')), text).toBe(true);
    for (const text of here) expect(pointsElsewhere(Buffer.from(text, 'utf8')), text).toBe(false);
  });

  test('every spelling of a device path, and whatever brings text in from outside, is held back', () => {
    const table: [string, boolean][] = [
      // A share, behind each prefix Windows knows.
      ['\\\\?\\UNC\\attacker.example\\s', true],
      ['\\\\.\\UNC\\attacker.example\\s', true],
      ['\\??\\UNC\\attacker.example\\s', true],
      ['//?/UNC/attacker.example/s', true],
      ['\\/.\\UNC/attacker.example/s', true],
      ['\\\\?\\GLOBAL\\UNC\\attacker.example\\s', true],
      ['\\??\\Global\\UNC\\attacker.example\\s', true],
      ['\\DosDevices\\UNC\\attacker.example\\s', true],
      ['\\GLOBAL??\\UNC\\attacker.example\\s', true],
      ['\\\\?\\GLOBALROOT\\??\\UNC\\attacker.example\\s', true],
      ['\\\\?\\GLOBALROOT\\Device\\Mup\\attacker.example\\s', true],
      ['\\Device\\Mup\\attacker.example\\s', true],
      ['\\Device\\LanmanRedirector\\;Z:0001\\attacker.example\\s', true],
      ['\\Device\\WebDavRedirector\\attacker.example\\s', true],
      ['\\\\.\\Mup\\attacker.example\\s', true],
      ['\\\\?\\LanmanRedirector\\attacker.example\\s', true],
      ['\\\\.\\C:\\..\\UNC\\attacker.example\\s', true],
      // This computer.
      ['\\\\?\\C:\\icons\\a.ico', false],
      ['\\??\\C:\\icons\\a.ico', false],
      ['\\DosDevices\\C:\\icons\\a.ico', false],
      ['\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\a.ico', false],
      ['\\??\\UNC\\localhost\\c$\\a.ico', false],
      ['\\\\?\\UNC\\wsl.localhost\\Ubuntu\\a.ico', false],
      ['C:\\Program Files\\Device Tools\\a.ico', false],
      // XML.
      ['<!DOCTYPE a SYSTEM "http://attacker.example/x.dtd"><url>C:\\a</url>', true],
      ['<?xml-stylesheet href="http://attacker.example/x.xsl"?><url>C:\\a</url>', true],
      ['<a xsi:schemaLocation="x http://attacker.example/x.xsd"/>', true],
      ['<xi:include href="http://attacker.example/x.xml"/>', true],
      ['<url xmlns="x">https://attacker.example/dav</url>', true],
      ['<ns:url>https://attacker.example/dav</ns:url>', true],
      ['<?xml version="1.0"?><libraryDescription xmlns="http://schemas.microsoft.com/windows/2009/library"><url>C:\\a</url></libraryDescription>', false],
    ];
    for (const [text, held] of table) expect(pointsElsewhere(Buffer.from(text, 'utf8')), text).toBe(held);
  });

  test('a .lnk to a local drive may carry the share its own computer had there, and nothing else', () => {
    const link = (localPath: string) => {
      const header = Buffer.alloc(0x4c);
      header.writeUInt32LE(0x4c, 0);
      header.writeUInt32LE(0x2, 20);
      const base = Buffer.from(`${localPath}\0`, 'latin1');
      const name = Buffer.from('\\\\LAPTOP\\Users\0', 'latin1');
      const share = Buffer.concat([Buffer.alloc(20), name]);
      share.writeUInt32LE(share.length, 0);
      share.writeUInt32LE(20, 8);
      const info = Buffer.alloc(0x1c);
      info.writeUInt32LE(0x1c + base.length + share.length, 0);
      info.writeUInt32LE(0x1c, 4);
      info.writeUInt32LE(0x3, 8);
      info.writeUInt32LE(0x1c, 16);
      info.writeUInt32LE(0x1c + base.length, 20);
      return Buffer.concat([header, info, base, share]);
    };
    expect(pointsElsewhere(link('C:\\Users\\me\\plan.docx'))).toBe(false);
    expect(pointsElsewhere(link(''))).toBe(true);
    expect(pointsElsewhere(link('\\\\server\\share\\plan.docx'))).toBe(true);
    expect(pointsElsewhere(Buffer.concat([link('C:\\a'), Buffer.from('\\\\server\\share\\a.ico')]))).toBe(true);
  });

  test("a .lnk's icon place counts also when the length in front of it reads as a colon", () => {
    const link = (icon: string) => {
      const header = Buffer.alloc(0x4c);
      header.writeUInt32LE(0x4c, 0);
      header.writeUInt32LE(0x40 | 0x80, 20);
      const length = Buffer.alloc(2);
      length.writeUInt16LE(icon.length);
      return Buffer.concat([header, length, Buffer.from(icon, 'utf16le')]);
    };
    const remote = '//server/share/'.padEnd(58, 'a');
    expect(String.fromCharCode(remote.length)).toBe(':');
    expect(pointsElsewhere(link(remote))).toBe(true);
    expect(pointsElsewhere(link('C:\\Program Files\\App\\app.exe'))).toBe(false);
  });
});

test.describe('the watcher', () => {
  test('a burst of changes is one batch, without main\'s temporary files or lock files', () => {
    const timers = manualTimers();
    const fake = fakeWatch();
    const batches: (string[] | null)[] = [];
    const watcher = new RootWatcher('C:\\root', (paths) => batches.push(paths), { watch: fake.watch, timers, debounceMs: 300, maxWaitMs: 2000 });
    watcher.start();
    const emit = fake.made[0].listener;
    emit('change', 'docs\\a.txt');
    timers.advance(100);
    emit('rename', 'docs\\a.txt');
    emit('rename', `docs\\${TEMP_PREFIX}1234`);
    emit('change', 'docs\\~$a.docx');
    emit('rename', 'b.txt');
    expect(batches).toEqual([]);
    timers.advance(299);
    expect(batches).toEqual([]);
    timers.advance(1);
    expect(batches).toEqual([['docs/a.txt', 'b.txt']]);
    // Only ignored ones: nothing goes out.
    emit('change', `${TEMP_PREFIX}5678`);
    timers.advance(1000);
    expect(batches).toHaveLength(1);
    watcher.stop();
  });

  test('a folder that never goes quiet still reports within the longest wait', () => {
    const timers = manualTimers();
    const fake = fakeWatch();
    const batches: (string[] | null)[] = [];
    const watcher = new RootWatcher('/root', (paths) => batches.push(paths), { watch: fake.watch, timers, debounceMs: 300, maxWaitMs: 1000 });
    watcher.start();
    for (let i = 0; i < 10; i += 1) {
      fake.made[0].listener('change', `f${i}`);
      timers.advance(200);
    }
    expect(batches.length).toBeGreaterThanOrEqual(1);
    expect(batches[0]).toEqual(['f0', 'f1', 'f2', 'f3', 'f4']);
    watcher.stop();
  });

  test('too many at once, or no name, means scan everything', () => {
    const timers = manualTimers();
    const fake = fakeWatch();
    const batches: (string[] | null)[] = [];
    const watcher = new RootWatcher('/root', (paths) => batches.push(paths), { watch: fake.watch, timers, maxPaths: 3 });
    watcher.start();
    for (const name of ['a', 'b', 'c', 'd']) fake.made[0].listener('change', name);
    timers.advance(5000);
    fake.made[0].listener('change', null);
    timers.advance(5000);
    expect(batches).toEqual([null, null]);
    watcher.stop();
  });

  test('an error says scan everything and watches again, and so does coming back after the folder was away', () => {
    const timers = manualTimers();
    const fake = fakeWatch();
    const batches: (string[] | null)[] = [];
    const watcher = new RootWatcher('/root', (paths) => batches.push(paths), { watch: fake.watch, timers, rearmMs: 1000 });
    watcher.start();
    fake.failNext(2);
    fake.made[0].errors[0](new Error('overflow'));
    expect(fake.made[0].closed).toBe(true);
    expect(batches).toEqual([null]);
    expect(watcher.watching).toBe(false);
    timers.advance(1000);
    timers.advance(2000);
    expect(fake.made).toHaveLength(1);
    timers.advance(4000);
    expect(fake.made).toHaveLength(2);
    expect(watcher.watching).toBe(true);
    expect(batches).toEqual([null, null]);
    fake.made[1].listener('change', 'x');
    timers.advance(1000);
    expect(batches).toEqual([null, null, ['x']]);
    watcher.stop();
    fake.made[1].listener('change', 'y');
    timers.advance(1000);
    expect(batches).toHaveLength(3);
  });

  test('with the real watcher, a file saved in the folder is reported', async () => {
    const dir = tempFolder('watch');
    const batches: (string[] | null)[] = [];
    const watcher = new RootWatcher(dir, (paths) => batches.push(paths), { debounceMs: 100 });
    watcher.start();
    mkdirSync(path.join(dir, 'sub'));
    await new Promise((resolve) => setTimeout(resolve, 200));
    writeFileSync(path.join(dir, 'sub', 'saved.txt'), 'x');
    await expect.poll(() => batches.flat(), { timeout: 10_000 }).toContain('sub/saved.txt');
    watcher.stop();
  });
});

test.describe('read URLs', () => {
  async function setup() {
    const dir = tempFolder('read');
    const root = rootAt(dir);
    const disk = diskFor(root);
    const entry = value(await writeFile(disk, root, 'doc.txt', '0123456789'));
    const grants = new FilesReadGrants('https://app.example', async (_rootId, relative) => {
      const found = await disk.resolve(root, relative);
      return found.ok && found.value.stats ? found.value.absolute : null;
    });
    return { dir, root, disk, entry, grants };
  }
  test('a range comes back once, with CORS for the app only', async () => {
    const { grants, entry } = await setup();
    const url = grants.add('r', entry);
    expect(url).toMatch(/^bulwark-files:\/\/r\/[A-Za-z0-9_-]{43}$/);
    // Request() won't take a custom scheme here: serve() matches the scheme it gets.
    const serve = (target: string, range?: string) => grants.serve({ method: 'GET', url: target, headers: new Headers(range ? { range } : {}) } as unknown as Request);
    const first = await serve(url, 'bytes=2-5');
    expect(first.status).toBe(206);
    expect(await first.text()).toBe('2345');
    expect(first.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(first.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect((await serve(url, 'bytes=2-5')).status).toBe(404);
    const whole = await serve(grants.add('r', entry));
    expect(whole.status).toBe(200);
    expect(await whole.text()).toBe('0123456789');
    expect((await serve(grants.add('r', entry), 'bytes=20-')).status).toBe(416);
  });

  test('a file that changed after openRead, or a token revoked, is not served', async () => {
    const { grants, entry, dir } = await setup();
    const serve = (target: string) => grants.serve({ method: 'GET', url: target, headers: new Headers() } as unknown as Request);
    const url = grants.add('r', entry);
    writeFileSync(path.join(dir, 'doc.txt'), 'changed!!!!');
    expect((await serve(url)).status).toBe(409);
    const revoked = grants.add('r', entry);
    grants.revokeRoot('r');
    expect((await serve(revoked)).status).toBe(404);
    expect((await serve('bulwark-files://r/not-a-token')).status).toBe(404);
  });
});

test.describe('the folders, the policy and a wipe', () => {
  test.afterEach(() => {
    for (const entry of filesRegistry.list()) filesRegistry.remove(entry.root.id);
  });

  async function world(allowed = { value: true }) {
    const data = tempFolder('data');
    const store = new FolderRootStore(path.join(data, 'files-sync'));
    const disk = new FilesDisk({ rootOf: (id) => filesRegistry.get(id) });
    const grants = new FilesReadGrants('https://app.example', async () => null);
    const folders = new FolderRoots({ store, registry: filesRegistry, disk, grants, origin: 'https://app.example', allowed: () => allowed.value });
    return { data, store, disk, grants, folders, allowed };
  }

  test('a folder is kept across a restart, and removing it keeps its files', async () => {
    const { store, disk, grants, folders } = await world();
    const picked = tempFolder('picked');
    writeFileSync(path.join(picked, 'mine.txt'), 'mine');
    const root = await folders.add(picked, { account: 'acct-1', remoteId: 'node-1', remoteLabel: 'Projects' });
    await store.saveState(root.id, '{"seen":1}');
    for (const entry of filesRegistry.list()) filesRegistry.remove(entry.root.id);

    const again = new FolderRoots({ store, registry: filesRegistry, disk, grants, origin: 'https://app.example', allowed: () => true });
    await again.load();
    expect(filesRegistry.list().map((entry) => entry.root)).toEqual([root]);
    // Another origin's folder isn't this page's.
    const other = new FolderRoots({ store, registry: filesRegistry, disk, grants, origin: 'https://other.example', allowed: () => true });
    for (const entry of filesRegistry.list()) filesRegistry.remove(entry.root.id);
    await other.load();
    expect(filesRegistry.list()).toEqual([]);
    await again.load();

    const write = value(await disk.beginWrite(filesRegistry.get(root.id)!, 'half.txt', { expect: null, mtimeMs: 1, size: 10 }));
    await again.remove([root.id]);
    expect(filesRegistry.list()).toEqual([]);
    expect(await store.list()).toEqual([]);
    expect(await store.loadState(root.id)).toBeNull();
    expect(errorOf(await disk.commitWrite(write))).toBe('missing');
    expect(readdirSync(picked)).toEqual(['mine.txt']);
  });

  test("a list that can't be read isn't written over, and a damaged one goes aside", async () => {
    const { data, store, folders } = await world();
    const list = path.join(data, 'files-sync', 'roots.json');
    const request = { account: 'acct-1', remoteId: null, remoteLabel: 'Files' };
    const first = await folders.add(tempFolder('list1'), request);
    // Another program holds it: here, no right to read it.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      chmodSync(list, 0o000);
      await expect(folders.add(tempFolder('list2'), request)).rejects.toThrow();
      chmodSync(list, 0o600);
      expect((await store.list()).map((stored) => stored.id)).toEqual([first.id]);
    }
    writeFileSync(list, '{"roots":[{"id"');
    const second = await folders.add(tempFolder('list3'), request);
    expect((await store.list()).map((stored) => stored.id)).toEqual([second.id]);
    expect(readFileSync(path.join(data, 'files-sync', 'roots.damaged.json'), 'utf8')).toBe('{"roots":[{"id"');
  });

  test('pausing is kept, and stops writes going on', async () => {
    const { store, disk, folders } = await world();
    const picked = tempFolder('pause');
    const root = await folders.add(picked, { account: 'acct-1', remoteId: null, remoteLabel: 'Files' });
    const write = value(await disk.beginWrite(filesRegistry.get(root.id)!, 'x.txt', { expect: null, mtimeMs: 1, size: 1 }));
    await folders.setPaused(root.id, true);
    expect(filesRegistry.get(root.id)!.root.paused).toBe(true);
    expect((await store.list())[0].paused).toBe(true);
    expect(errorOf(await disk.writeChunk(write, new Uint8Array(1)))).toBe('missing');
    expect(readdirSync(picked)).toEqual([]);
  });

  test('the policy forced off takes every folder root, live and stored, and their records; the files stay', async () => {
    const allowed = { value: true };
    const { store, folders } = await world(allowed);
    const one = tempFolder('pol1');
    const two = tempFolder('pol2');
    writeFileSync(path.join(one, 'a.txt'), 'a');
    const first = await folders.add(one, { account: 'acct-1', remoteId: null, remoteLabel: 'A' });
    await folders.add(two, { account: 'acct-2', remoteId: null, remoteLabel: 'B' });
    await store.saveState(first.id, 'state');
    // Another origin's folder, not listed in this run: the policy is the machine's.
    await store.add({ id: 'other-origin-root', account: 'acct-1', origin: 'https://other.example', dir: tempFolder('pol3'), remoteId: null, remoteLabel: 'C', paused: false, createdAt: 0 });
    const drive = rootAt(tempFolder('drive'), 'drive', 'drive-root-1');
    filesRegistry.add(drive);
    allowed.value = false;
    await folders.applyPolicy();
    expect(filesRegistry.list().map((entry) => entry.root.id)).toEqual(['drive-root-1']);
    expect(await store.list()).toEqual([]);
    expect(await store.loadState(first.id)).toBeNull();
    expect(readFileSync(path.join(one, 'a.txt'), 'utf8')).toBe('a');
    // At the next start too.
    await folders.load();
    expect(filesRegistry.list().map((entry) => entry.root.id)).toEqual(['drive-root-1']);
  });

  test('a wipe of one account takes its roots and records only; a full wipe takes all of them; files stay', async () => {
    const { store, folders, data } = await world();
    const mine = tempFolder('wipe1');
    const theirs = tempFolder('wipe2');
    writeFileSync(path.join(mine, 'keep.txt'), 'keep');
    const a = await folders.add(mine, { account: 'acct-1', remoteId: null, remoteLabel: 'A' });
    const b = await folders.add(theirs, { account: 'acct-2', remoteId: null, remoteLabel: 'B' });
    const drive = rootAt(tempFolder('wdrive'), 'drive', 'drive-root-2');
    filesRegistry.add(drive);
    for (const id of [a.id, b.id, drive.root.id]) await store.saveState(id, `state of ${id}`);

    await folders.wipe('acct-1', 'https://app.example');
    expect(filesRegistry.list().map((entry) => entry.root.id).sort()).toEqual([b.id, 'drive-root-2'].sort());
    expect((await store.list()).map((stored) => stored.id)).toEqual([b.id]);
    expect(await store.loadState(a.id)).toBeNull();
    // The drive root of that account: the drive removes it, its record goes here.
    expect(await store.loadState('drive-root-2')).toBeNull();
    expect(await store.loadState(b.id)).toBe(`state of ${b.id}`);

    await folders.wipe(null, null);
    expect(filesRegistry.list().map((entry) => entry.root.id)).toEqual(['drive-root-2']);
    expect(existsSync(path.join(data, 'files-sync'))).toBe(false);
    expect(readFileSync(path.join(mine, 'keep.txt'), 'utf8')).toBe('keep');
  });

  test("a server's wipe takes its page's folder roots and their records, and leaves another page's", async () => {
    const { store, folders } = await world();
    const mine = tempFolder('own1');
    writeFileSync(path.join(mine, 'keep.txt'), 'keep');
    const a = await folders.add(mine, { account: 'acct-1', remoteId: null, remoteLabel: 'A' });
    const b = await folders.add(tempFolder('own2'), { account: 'acct-2', remoteId: null, remoteLabel: 'B' });
    const other = { id: 'other-origin-root', account: 'acct-1', origin: 'https://other.example', dir: tempFolder('own3'), remoteId: null, remoteLabel: 'C', paused: false, createdAt: 0 };
    await store.add(other);
    for (const id of [a.id, b.id, other.id]) await store.saveState(id, `state of ${id}`);

    // Another page's wipe, from here: this run's roots stay listed, that page's record goes.
    await folders.wipe(null, 'https://other.example');
    expect(filesRegistry.list().map((entry) => entry.root.id).sort()).toEqual([a.id, b.id].sort());
    expect((await store.list()).map((stored) => stored.id).sort()).toEqual([a.id, b.id].sort());
    expect(await store.loadState(other.id)).toBeNull();

    await store.add(other);
    await store.saveState(other.id, 'state of the other');
    await folders.wipe(null, 'https://app.example');
    expect(filesRegistry.list()).toEqual([]);
    expect((await store.list()).map((stored) => stored.id)).toEqual([other.id]);
    expect(await store.loadState(other.id)).toBe('state of the other');
    expect(await store.loadState(a.id)).toBeNull();
    expect(readFileSync(path.join(mine, 'keep.txt'), 'utf8')).toBe('keep');
  });
});
