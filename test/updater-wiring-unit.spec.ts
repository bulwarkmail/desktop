import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { build, type Plugin } from 'esbuild';
import { CHANNEL, type UpdateState } from '../src/shared/bridge';
import { linuxAutostartEntry } from '../src/main/features/os-rules';
import { fromBase64, toBase64 } from '../src/main/pqc/bytes';
import { expectedManifestNames, newSigningKey, signManifest } from '../src/main/update-signature';
import type { UpdaterHarness } from './support/updater-stubs';

/**
 * The real src/main/features/updater.ts, bundled with Electron and its Electron-bound imports
 * replaced (test/support/updater-stubs.ts) and electron-updater replaced by a fake
 * (test/support/updater-lib-fake.cjs), so the wiring runs here: that the signature check is in
 * place before the first request of every way into a check, that a refusal reaches the menu,
 * the dialog and updater.log, and what happens when the check can't be loaded.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const STUBS = path.join(ROOT, 'test', 'support', 'updater-stubs.ts');
const STUBBED = /^(electron|\.\.\/native|\.\.\/navigation|\.\/policies|\.\.\/installed|\.\.\/message-box|\.\.\/update-keys)$/;
const nodeRequire = createRequire(import.meta.url);

let work: string;
/** A folder with updater.mjs, the fake updater-lib.cjs and the real update-check.cjs. */
let withCheck: string;
/** The same without update-check.cjs: a package whose signature check is missing. */
let withoutCheck: string;
let key: Awaited<ReturnType<typeof newSigningKey>>;
const hostArch = process.env.TEST_UPDATER_ARCH || process.arch;
const manifestFor = (version: string) => `version: ${version}\nfiles:\n  - url: Bulwark-Setup-${version}-x64.exe\n    sha512: AAAA\n    size: 1\npath: Bulwark-Setup-${version}-x64.exe\nsha512: AAAA\n`;
const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const realArch = process.env.TEST_UPDATER_ARCH;
const realAppImage = process.env.APPIMAGE;
const realExecPath = process.execPath;

test.afterEach(() => {
  Object.defineProperty(process, 'platform', realPlatform);
  process.execPath = realExecPath;
  for (const [name, value] of [['TEST_UPDATER_ARCH', realArch], ['APPIMAGE', realAppImage]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

test.beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'bulwark-updater-wiring-'));
  withCheck = path.join(work, 'with');
  withoutCheck = path.join(work, 'without');
  const stubs: Plugin = {
    name: 'stubs',
    setup(builder) {
      builder.onResolve({ filter: STUBBED }, () => ({ path: STUBS }));
    },
  };
  await build({ entryPoints: [path.join(ROOT, 'src', 'main', 'features', 'updater.ts')], outfile: path.join(withCheck, 'updater.mjs'), bundle: true, platform: 'node', format: 'esm', define: { __BULWARK_UPDATER_TEST__: 'false' }, plugins: [stubs], logLevel: 'warning' });
  await build({ entryPoints: [path.join(ROOT, 'src', 'main', 'update-signature.ts')], outfile: path.join(withCheck, 'update-check.cjs'), bundle: true, platform: 'node', format: 'cjs', logLevel: 'warning' });
  mkdirSync(withoutCheck, { recursive: true });
  copyFileSync(path.join(withCheck, 'updater.mjs'), path.join(withoutCheck, 'updater.mjs'));
  for (const dir of [withCheck, withoutCheck]) copyFileSync(path.join(ROOT, 'test', 'support', 'updater-lib-fake.cjs'), path.join(dir, 'updater-lib.cjs'));
  // ability(): an installed build with app-update.yml next to it.
  writeFileSync(path.join(work, 'app-update.yml'), 'provider: github\n');
  key = await newSigningKey();
});

test.afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});

interface Lib {
  files: Record<string, string>;
  manifestName: string;
  tag: string;
  made: { host: string; path: string; request: { trackers: number } }[];
  checks: number;
  downloads: number;
  installs: number;
  /** Hops each download is redirected through, in order. */
  redirects: string[];
  /** What the releases feed says; null: it can't be read. */
  feed: string | null;
  feeds: { provider: string; url?: string }[];
  /** The next this many reads of the executor throw. */
  throwOnExecutor: number;
  /** A check has its answer only once this settles. */
  hold?: Promise<void>;
  /** The AppImage's path after the install, when it gets another name. */
  renamed?: string;
  installedWith?: { silent: boolean; runAfter: boolean };
  /** The installer can't be started. */
  installFails?: boolean;
}

/** The parts of WindowManager the updater goes by. */
type Windows = EventEmitter & { quitSave: string; quietQuit: boolean };

interface Run {
  harness: UpdaterHarness;
  lib: Lib;
  handlers: Record<string, (...args: unknown[]) => unknown>;
  timeouts: (() => void)[];
  intervals: (() => void)[];
  states: UpdateState[];
  menu: () => { id?: string; label?: string; click?: () => void }[];
  log: () => string;
  /** Serves the release's manifest again, with a `.sig` as given. */
  serve: (sig: Sig) => Promise<void>;
  autoUpdater: () => { autoInstallOnAppQuit: boolean };
  windows: Windows;
  data: Record<string, unknown>;
  returnedByItself: () => boolean;
}

type Sig = 'good' | 'bad' | 'missing';

async function releaseFiles(name: string, text: string, sig: Sig): Promise<Record<string, string>> {
  const files: Record<string, string> = { [name]: text };
  if (sig === 'missing') return files;
  const signature = await signManifest(fromBase64(key.secretKey), name, Buffer.from(text));
  if (sig === 'good') files[`${name}.sig`] = signature;
  else {
    const parsed = JSON.parse(signature) as { signature: string };
    const bytes = fromBase64(parsed.signature);
    bytes[9] ^= 1;
    files[`${name}.sig`] = JSON.stringify({ ...parsed, signature: toBase64(bytes) });
  }
  return files;
}

interface StartOptions {
  sig: Sig;
  pinned?: boolean;
  pinsProblem?: string;
  dir?: string;
  /** Runs as if on this system: process.platform and TEST_UPDATER_ARCH. */
  platform?: NodeJS.Platform;
  arch?: string;
  /** An AppImage on Linux, which installs updates itself; otherwise updates are only offered. */
  install?: boolean;
  version?: string;
  channel?: 'stable' | 'beta';
  feed?: string;
  throwOnExecutor?: number;
  /** What the state file has from the run before. */
  data?: Record<string, unknown>;
}

/** A bridge call's event: from a window with no click. */
const FROM_PAGE = { sender: {} };

let runs = 0;

/** A fresh updater, set up as index.ts does, against a release whose `.sig` is as given. */
async function start(options: StartOptions): Promise<Run> {
  const userData = mkdtempSync(path.join(work, 'profile-'));
  const platform = options.install ? 'linux' : options.platform ?? process.platform;
  const arch = options.arch ?? hostArch;
  if (platform !== process.platform) Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  process.env.TEST_UPDATER_ARCH = arch;
  if (options.install) process.env.APPIMAGE = path.join(work, 'Bulwark.AppImage');
  else delete process.env.APPIMAGE;
  const version = options.version ?? '9.9.9';
  // The generic provider updater.ts points beta at reads latest*.yml too.
  const manifestName = expectedManifestNames(platform, arch)[0];
  const text = manifestFor(version);
  const files = await releaseFiles(manifestName, text, options.sig);
  const harness: UpdaterHarness = {
    version: '1.0.0',
    userData,
    keys: options.pinned === false ? [] : [{ name: 'wiring', alg: key.alg, publicKey: key.publicKey }],
    mode: 'require',
    pinsProblem: options.pinsProblem ?? null,
    appEvents: {},
    powerEvents: {},
    boxes: [],
    opened: [],
    openedFor: [],
  };
  const lib: Lib = { files, manifestName, tag: `v${version}`, made: [], checks: 0, downloads: 0, installs: 0, redirects: [], feed: options.feed ?? null, feeds: [], throwOnExecutor: options.throwOnExecutor ?? 0 };
  Object.assign(globalThis, { __updaterHarness: harness, __updaterLib: lib });
  (process as unknown as { resourcesPath: string }).resourcesPath = work;
  const dir = options.dir ?? withCheck;
  // A fresh electron-updater singleton for each run, as a fresh app start has.
  delete nodeRequire.cache[path.join(dir, 'updater-lib.cjs')];
  const module = (await import(`${pathToFileURL(path.join(dir, 'updater.mjs')).href}?run=${(runs += 1)}`)) as { updaterFeature: { setup: (ctx: unknown) => void }; returnedByItself: () => boolean };
  const handlers: Run['handlers'] = {};
  const states: UpdateState[] = [];
  let menuItems: () => { id?: string; label?: string; click?: () => void }[] = () => [];
  const windows: Windows = Object.assign(new EventEmitter(), {
    quitSave: 'idle',
    quietQuit: false,
    broadcast: (_channel: string, state: UpdateState) => states.push(state),
    mainWindow: () => ({ webContents: { getURL: () => 'https://mail.example/en/mail', executeJavaScript: async () => harness.signInEnds ?? false } }),
  });
  const data: Record<string, unknown> = { ...options.data, ...(options.channel ? { updateChannel: options.channel } : {}) };
  const ctx = {
    mode: 'instance',
    origin: 'https://mail.example',
    session: { on: () => {} },
    menu: { extend: (_where: string, items: typeof menuItems) => (menuItems = items), refresh: () => {} },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => (handlers[channel] = handler),
    on: (channel: string, handler: (...args: unknown[]) => unknown) => (handlers[channel] = handler),
    windows,
    state: { data, touch: () => {}, save: () => {}, trySave: () => true },
  };
  // Setup's start-up check and the four-hourly one, caught instead of waited for.
  const timeouts: (() => void)[] = [];
  const intervals: (() => void)[] = [];
  const realTimeout = globalThis.setTimeout;
  const realInterval = globalThis.setInterval;
  globalThis.setTimeout = ((fn: () => void) => {
    timeouts.push(fn);
    return { unref: () => {} };
  }) as unknown as typeof setTimeout;
  globalThis.setInterval = ((fn: () => void) => {
    intervals.push(fn);
    return { unref: () => {} };
  }) as unknown as typeof setInterval;
  try {
    module.updaterFeature.setup(ctx);
  } finally {
    globalThis.setTimeout = realTimeout;
    globalThis.setInterval = realInterval;
  }
  return {
    harness,
    lib,
    handlers,
    timeouts,
    intervals,
    states,
    windows,
    data,
    returnedByItself: module.returnedByItself,
    menu: () => menuItems(),
    serve: async (sig) => {
      lib.files = await releaseFiles(manifestName, text, sig);
    },
    autoUpdater: () => (nodeRequire(path.join(dir, 'updater-lib.cjs')) as { autoUpdater: { autoInstallOnAppQuit: boolean } }).autoUpdater,
    log: () => {
      try {
        return readFileSync(path.join(userData, 'logs', 'updater.log'), 'utf8');
      } catch {
        return '';
      }
    },
  };
}

const last = (run: Run) => run.states[run.states.length - 1];

/** A refused check, as the user and the log see it, with nothing past the manifest and its signature fetched. */
async function expectRefused(run: Run): Promise<void> {
  await expect.poll(() => last(run)?.status).toBe('error');
  expect(last(run).problem).toBe('update-refused');
  expect(run.menu().find((item) => item.id === 'update-refused')?.label).toBe('Update refused…');
  expect(run.log()).toContain('Update refused:');
  expect(run.lib.downloads).toBe(0);
  expect(run.lib.made.map((made) => made.path.slice(made.path.lastIndexOf('/') + 1))).toEqual([run.lib.manifestName, `${run.lib.manifestName}.sig`]);
}

test.describe('every way into a check goes through the signature check', () => {
  test('the bridge call from the page', async () => {
    const run = await start({ sig: 'bad' });
    await run.handlers[CHANNEL.updatesCheck]();
    await expectRefused(run);
  });

  test('the check at start-up', async () => {
    const run = await start({ sig: 'bad' });
    expect(run.timeouts.length).toBe(1);
    run.timeouts[0]();
    await expectRefused(run);
  });

  test('the check every four hours', async () => {
    const run = await start({ sig: 'bad' });
    expect(run.intervals.length).toBe(1);
    run.intervals[0]();
    await expectRefused(run);
  });

  test('the check after waking up', async () => {
    const run = await start({ sig: 'bad' });
    for (const listener of run.harness.powerEvents.resume ?? []) listener();
    await expectRefused(run);
  });

  test('a change of channel', async () => {
    const run = await start({ sig: 'missing' });
    await run.handlers[CHANNEL.updatesSetChannel](FROM_PAGE, undefined, 'beta');
    await expectRefused(run);
  });

  test('"Check for updates" in the menu, which then says why', async () => {
    const run = await start({ sig: 'bad' });
    const item = run.menu().find((entry) => entry.id === 'update-check');
    expect(item).toBeTruthy();
    item!.click!();
    await expectRefused(run);
    await expect.poll(() => run.harness.boxes.map((box) => box.message)).toEqual(['Bulwark refused an update']);
    // "Update refused…" looks again and explains again.
    run.menu().find((entry) => entry.id === 'update-refused')!.click!();
    await expect.poll(() => run.harness.boxes.length).toBe(2);
    expect(run.lib.checks).toBe(2);
  });

  test('a quit installs nothing that was refused, and asks the network nothing', async () => {
    const run = await start({ sig: 'bad' });
    await run.handlers[CHANNEL.updatesCheck]();
    await expectRefused(run);
    const before = run.lib.made.length;
    for (const listener of run.harness.appEvents['will-quit'] ?? []) listener();
    expect(run.lib.installs).toBe(0);
    expect(run.lib.made.length).toBe(before);
  });

  test('a good signature goes through, and so does everything with no key pinned', async () => {
    const good = await start({ sig: 'good' });
    const state = (await good.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state.status).toBe('available');
    expect(state.problem).toBeUndefined();
    expect(good.log()).toContain(`${good.lib.manifestName} is signed with the key wiring`);
    const unpinned = await start({ sig: 'bad', pinned: false });
    expect(((await unpinned.handlers[CHANNEL.updatesCheck]()) as UpdateState).status).toBe('available');
    // No .sig is even asked for.
    expect(unpinned.lib.made.map((made) => made.path.slice(made.path.lastIndexOf('/') + 1))).toEqual([unpinned.lib.manifestName]);
  });
});

test('a no to the beta channel holds: the page can\'t put the question up again', async () => {
  const run = await start({ sig: 'good' });
  run.harness.answer = 1;
  const states = await Promise.all([1, 2, 3].map(() => run.handlers[CHANNEL.updatesSetChannel](FROM_PAGE, undefined, 'beta')));
  states.push(await run.handlers[CHANNEL.updatesSetChannel](FROM_PAGE, undefined, 'beta'));
  expect(states.map((state) => (state as UpdateState).channel)).toEqual(['stable', 'stable', 'stable', 'stable']);
  expect(run.harness.boxes).toHaveLength(1);
});

test('the page\'s own link to the release goes out as the page\'s, the menu\'s as the app\'s', async () => {
  const run = await start({ sig: 'good', platform: 'linux' });
  await run.handlers[CHANNEL.updatesCheck]();
  run.handlers[CHANNEL.updatesOpenDownload](FROM_PAGE);
  run.menu().find((item) => item.id === 'update-download')!.click!();
  const release = 'https://github.com/bulwarkmail/desktop/releases/tag/v9.9.9';
  expect(run.harness.opened).toEqual([release, release]);
  expect(run.harness.openedFor).toEqual([{ from: FROM_PAGE.sender, origin: 'https://mail.example' }, null]);
});

test('an install that gives the AppImage another name keeps start at login', async () => {
  const config = mkdtempSync(path.join(work, 'config-'));
  const entry = path.join(config, 'autostart', 'bulwark.desktop');
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = config;
  try {
    const run = await start({ sig: 'good', install: true });
    mkdirSync(path.dirname(entry), { recursive: true });
    writeFileSync(entry, linuxAutostartEntry(process.env.APPIMAGE!));
    run.lib.renamed = '/home/a/Bulwark-9.9.9-x86_64.AppImage';
    await run.handlers[CHANNEL.updatesCheck]();
    await expect.poll(() => last(run).status).toBe('ready');
    run.handlers[CHANNEL.updatesRestart]();
    for (const listener of run.harness.appEvents['will-quit'] ?? []) listener();
    expect(readFileSync(entry, 'utf8')).toBe(linuxAutostartEntry(run.lib.renamed));
  } finally {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  }
});

test.describe('with nobody there', () => {
  const MINUTE = 60_000;
  const realNow = Date.now;
  test.afterEach(() => {
    Date.now = realNow;
  });

  /** A run with an update ready. `look` is the minute's look whether nobody is there, `later` minutes on. */
  async function ready(options: Partial<StartOptions> = {}) {
    const run = await start({ sig: 'good', install: true, ...options });
    let look = () => {};
    const realInterval = globalThis.setInterval;
    globalThis.setInterval = ((fn: () => void) => {
      look = fn;
      return { unref: () => {} };
    }) as unknown as typeof setInterval;
    try {
      await run.handlers[CHANNEL.updatesCheck]();
      await expect.poll(() => last(run).status).toBe('ready');
    } finally {
      globalThis.setInterval = realInterval;
    }
    let ahead = 0;
    const later = async (minutes: number) => {
      ahead += minutes * MINUTE;
      Date.now = () => realNow() + ahead;
      look();
      // The page and the features answer first.
      await new Promise((resolve) => setTimeout(resolve, 20));
    };
    const willQuit = () => {
      for (const listener of run.harness.appEvents['will-quit'] ?? []) listener();
    };
    return { run, later, willQuit };
  }

  test('a ready update installs after five minutes, shows nothing, and comes back to the tray', async () => {
    const { run, later, willQuit } = await ready();
    run.harness.onScreen = true;
    await later(30);
    run.harness.onScreen = false;
    await later(1);
    await later(4);
    expect(run.harness.quits ?? 0).toBe(0);
    await later(1);
    expect(run.harness.quits).toBe(1);
    expect(run.windows.quietQuit).toBe(true);
    willQuit();
    expect(run.lib.installedWith).toEqual({ silent: true, runAfter: true });
    const after = await start({ sig: 'good', install: true, version: '9.9.9', data: run.data });
    expect(after.returnedByItself()).toBe(true);
  });

  test('a version that did not go in is not tried by itself again', async () => {
    const first = await ready();
    await first.later(0);
    await first.later(5);
    first.willQuit();
    expect(first.run.lib.installs).toBe(1);
    // Still on the old version.
    const second = await ready({ data: first.run.data });
    await second.later(0);
    await second.later(600);
    expect(second.run.harness.quits ?? 0).toBe(0);
    // A quit still installs it, and so does the user.
    expect(second.run.autoUpdater().autoInstallOnAppQuit).toBe(true);
    second.run.handlers[CHANNEL.updatesRestart]();
    second.willQuit();
    expect(second.run.lib.installedWith).toEqual({ silent: false, runAfter: true });
  });

  test('a sign-in that ends with the app keeps it running', async () => {
    const { run, later } = await ready();
    run.harness.signInEnds = true;
    await later(0);
    await later(60);
    expect(run.harness.quits ?? 0).toBe(0);
  });

  test('a page that stays, and a window opened meanwhile, call it off for an hour', async () => {
    const { run, later, willQuit } = await ready();
    await later(0);
    await later(5);
    run.windows.quitSave = 'pending';
    run.harness.onScreen = true;
    run.windows.emit('changed', []);
    expect(run.windows.quietQuit).toBe(false);
    expect(run.data.updateByItself).toBeUndefined();
    willQuit();
    expect(run.lib.installs).toBe(0);
    run.harness.onScreen = false;
    await later(1);
    await later(30);
    expect(run.harness.quits).toBe(1);
    await later(60);
    expect(run.harness.quits).toBe(2);
  });

  test('an installer that does not start brings the app back', async () => {
    const { run, later, willQuit } = await ready();
    run.lib.installFails = true;
    await later(0);
    await later(5);
    willQuit();
    expect(run.harness.relaunches).toHaveLength(1);
    expect(run.harness.relaunches![0].args).toContain('--updated');
  });

  test('nothing installs while Windows is going down', async () => {
    const { run, later, willQuit } = await ready();
    await later(0);
    await later(5);
    run.windows.emit('sessionEnding');
    willQuit();
    expect(run.lib.installs).toBe(0);
    expect(run.autoUpdater().autoInstallOnAppQuit).toBe(false);
  });
});

test('leaving beta during a check downloads nothing of beta, and asks again for stable', async () => {
  const run = await start({ sig: 'good', install: true, channel: 'beta', version: '2.0.0-beta.1', feed: atomFeed('v2.0.0-beta.1') });
  let answer = () => {};
  run.lib.hold = new Promise((resolve) => (answer = resolve));
  const first = run.handlers[CHANNEL.updatesCheck]();
  await expect.poll(() => run.lib.checks).toBe(1);
  const change = run.handlers[CHANNEL.updatesSetChannel](FROM_PAGE, undefined, 'stable');
  await expect.poll(() => run.states.at(-1)?.channel).toBe('stable');
  answer();
  await Promise.all([first, change]);
  expect(run.lib.downloads).toBe(0);
  expect(run.lib.checks).toBe(2);
  expect(last(run).status).toBe('up-to-date');
});

test('updates turned off by policy during a check download nothing, and go on once they are allowed again', async () => {
  const run = await start({ sig: 'good', install: true });
  let answer = () => {};
  run.lib.hold = new Promise((resolve) => (answer = resolve));
  const check = run.handlers[CHANNEL.updatesCheck]();
  await expect.poll(() => run.lib.checks).toBe(1);
  run.harness.autoUpdate = false;
  run.harness.policyChanged!();
  answer();
  await check;
  expect(run.lib.downloads).toBe(0);
  expect(last(run).status).toBe('off');
  run.harness.autoUpdate = true;
  run.harness.policyChanged!();
  await run.handlers[CHANNEL.updatesCheck]();
  await expect.poll(() => last(run).status).toBe('ready');
  expect(run.lib.downloads).toBe(1);
});

test('a Windows installer nothing could check is offered as a download, and fetched once', async () => {
  // The per-user installer's copy, told by its uninstaller; the helper of the stubs never answers.
  writeFileSync(path.join(work, 'Uninstall Bulwark.exe'), '');
  process.execPath = path.join(work, 'Bulwark.exe');
  const run = await start({ sig: 'good', platform: 'win32', arch: 'x64' });
  await run.handlers[CHANNEL.updatesCheck]();
  await expect.poll(() => last(run)).toMatchObject({ status: 'available', target: '9.9.9', ability: 'install' });
  expect(run.menu().map((item) => item.id)).toEqual(['update-download']);
  expect(run.autoUpdater().autoInstallOnAppQuit).toBe(false);
  expect(((await run.handlers[CHANNEL.updatesCheck]()) as UpdateState).status).toBe('available');
  expect(run.lib.downloads).toBe(1);
});

test.describe('a signature check that does not load (M3)', () => {
  test('refuses every check, says so in the menu and the log, and asks electron-updater nothing', async () => {
    const run = await start({ sig: 'good', dir: withoutCheck });
    await run.handlers[CHANNEL.updatesCheck]();
    expect(last(run).status).toBe('error');
    expect(last(run).problem).toBe('update-refused');
    expect(run.menu().find((item) => item.id === 'update-refused')).toBeTruthy();
    expect(run.log()).toContain('Update refused: the signature check could not be loaded');
    expect(run.lib.checks).toBe(0);
    expect(run.lib.made).toEqual([]);
  });

  test('is loaded again at the next check: this check stays refused, the next one is guarded (review 4, nit)', async () => {
    // A package of its own, without update-check.cjs at first.
    const dir = path.join(work, `late-${Date.now()}`);
    mkdirSync(dir);
    for (const file of ['updater.mjs', 'updater-lib.cjs']) copyFileSync(path.join(withoutCheck, file), path.join(dir, file));
    const run = await start({ sig: 'bad', dir });
    await run.handlers[CHANNEL.updatesCheck]();
    expect(last(run)).toMatchObject({ status: 'error', problem: 'update-refused' });
    expect(run.lib.checks).toBe(0);
    copyFileSync(path.join(withCheck, 'update-check.cjs'), path.join(dir, 'update-check.cjs'));
    // Now the guard is there: the bad signature is what refuses this check, after the .sig is read.
    await run.handlers[CHANNEL.updatesCheck]();
    expect(last(run)).toMatchObject({ status: 'error', problem: 'update-refused' });
    expect(run.lib.checks).toBe(1);
    expect(run.lib.made.map((made) => made.path.slice(made.path.lastIndexOf('/') + 1))).toEqual([run.lib.manifestName, `${run.lib.manifestName}.sig`]);
    await run.serve('good');
    expect(((await run.handlers[CHANNEL.updatesCheck]()) as UpdateState).status).toBe('available');
  });

  test('later checks wire electron-updater only once, with the check missing or not', async () => {
    for (const dir of [withoutCheck, withCheck]) {
      const run = await start({ sig: 'bad', dir });
      for (let i = 0; i < 3; i += 1) await Promise.resolve(run.handlers[CHANNEL.updatesCheck]()).catch(() => {});
      const lib = nodeRequire(path.join(dir, 'updater-lib.cjs')) as { autoUpdater: { listenerCount: (event: string) => number; httpExecutor: { request: (options: unknown) => Promise<unknown> } } };
      for (const event of ['error', 'download-progress', 'update-downloaded']) expect(lib.autoUpdater.listenerCount(event), `${path.basename(dir)}: ${event}`).toBe(1);
      // One request-tracking wrapper around a request, not one per check.
      await lib.autoUpdater.httpExecutor.request({ protocol: 'https:', hostname: 'github.com', path: `/bulwarkmail/desktop/releases.atom` }).catch(() => {});
      expect(run.lib.made.length).toBeGreaterThan(0);
      for (const made of run.lib.made) expect(made.request.trackers, path.basename(dir)).toBe(1);
    }
  });
});

const atomFeed = (...tags: string[]) =>
  `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${tags.map((tag) => `<entry><link rel="alternate" type="text/html" href="https://github.com/bulwarkmail/desktop/releases/tag/${tag}"/></entry>`).join('')}</feed>`;

test.describe('one check does not decide the next', () => {
  test('a refused check, then a good release: the next check takes it', async () => {
    const run = await start({ sig: 'bad' });
    await run.handlers[CHANNEL.updatesCheck]();
    await expectRefused(run);
    await run.serve('good');
    const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state.status).toBe('available');
    expect(state.problem).toBeUndefined();
    expect(run.lib.checks).toBe(2);
  });
});

test.describe('the beta feed, with a key pinned', () => {
  test('a feed with no tag the app follows is nothing to get, and nothing is asked of GitHub', async () => {
    const run = await start({ sig: 'good', channel: 'beta', feed: atomFeed('v9.9.9-alpha.1') });
    const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state.status).toBe('up-to-date');
    expect(run.lib.checks).toBe(0);
    expect(run.lib.made).toEqual([]);
  });

  test('a feed with a beta points the generic provider at that release', async () => {
    const run = await start({ sig: 'good', channel: 'beta', version: '9.9.9-beta.2', feed: atomFeed('v9.9.9-beta.2', 'v9.9.8') });
    const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state.status).toBe('available');
    expect(run.lib.feeds.at(-1)).toMatchObject({ provider: 'generic', url: 'https://github.com/bulwarkmail/desktop/releases/download/v9.9.9-beta.2/' });
  });
});

test.describe('the manifest name follows the system the app runs on', () => {
  for (const [platform, arch, name] of [
    ['linux', 'arm64', 'latest-linux-arm64.yml'],
    ['linux', 'x64', 'latest-linux.yml'],
    ['darwin', 'arm64', 'latest-mac.yml'],
    ['win32', 'arm64', 'latest.yml'],
  ] as const) {
    test(`${platform} ${arch} reads ${name}`, async () => {
      const run = await start({ sig: 'good', platform, arch });
      expect(run.lib.manifestName).toBe(name);
      const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
      expect(state.status, run.log()).toBe('available');
    });
  }
});

test.describe('the guard is in place before any request, or nothing is checked (L4)', () => {
  test('wiring that breaks before the guard refuses this check and every later one, without a request', async () => {
    const run = await start({ sig: 'good', throwOnExecutor: 1 });
    let state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state).toMatchObject({ status: 'error', problem: 'update-refused' });
    expect(run.log()).toContain('The updater could not be set up: wiring broke here');
    state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state).toMatchObject({ status: 'error', problem: 'update-refused' });
    // The wiring isn't tried again: the same problem, every check.
    expect(run.log().match(/The updater could not be set up: wiring broke here/g)).toHaveLength(2);
    expect(run.lib.checks).toBe(0);
    expect(run.lib.made).toEqual([]);
  });
});

test.describe('pins this build cannot read (review 4, L1)', () => {
  test('refuse every update and say so, and the app runs on', async () => {
    const run = await start({ sig: 'good', pinned: false, pinsProblem: 'src/main/update-pins.json is not strict JSON' });
    const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
    expect(state).toMatchObject({ status: 'error', problem: 'update-refused' });
    expect(run.log()).toContain("Update refused: this build's update keys can't be read (src/main/update-pins.json is not strict JSON)");
    expect(run.lib.checks).toBe(0);
    expect(run.lib.made).toEqual([]);
  });
});

test.describe('a setup that breaks, with no key pinned (review 3, L1)', () => {
  test('no check ever runs on the half-wired updater', async () => {
    const run = await start({ sig: 'good', pinned: false, throwOnExecutor: 1 });
    for (let i = 0; i < 3; i += 1) {
      const state = (await run.handlers[CHANNEL.updatesCheck]()) as UpdateState;
      expect(state.status).toBe('error');
      expect(state.problem).toBeUndefined();
    }
    expect(run.lib.checks).toBe(0);
    expect(run.lib.made).toEqual([]);
    expect(run.log().match(/The updater could not be set up: wiring broke here/g)).toHaveLength(3);
    // And electron-updater was wired at most once: its listeners aren't stacked.
    const lib = nodeRequire(path.join(withCheck, 'updater-lib.cjs')) as { autoUpdater: { listenerCount: (event: string) => number } };
    expect(lib.autoUpdater.listenerCount('update-downloaded')).toBeLessThanOrEqual(1);
  });
});

test.describe('a download whose redirect is refused (M1)', () => {
  test('ends as a refusal the user sees, installs nothing at quit, and a later check runs', async () => {
    const uncaught: unknown[] = [];
    const record = (error: unknown) => uncaught.push(error);
    process.on('uncaughtException', record);
    try {
      const run = await start({ sig: 'good', install: true });
      run.lib.redirects = ['https://release-assets.githubusercontent.com/asset/1', 'https://github.com/neworg/desktop/releases/download/v9.9.9/Bulwark-Setup-9.9.9-x64.exe'];
      await run.handlers[CHANNEL.updatesCheck]();
      await expect.poll(() => last(run).status).toBe('error');
      expect(last(run).problem).toBe('update-refused');
      expect(run.log()).toContain('https://github.com/neworg/desktop/releases/download/v9.9.9/Bulwark-Setup-9.9.9-x64.exe is not a request the updater makes');
      expect(run.lib.made.some((made) => made.path.startsWith('/neworg/'))).toBe(false);
      // A quit after the refusal installs nothing.
      for (const listener of run.harness.appEvents['will-quit'] ?? []) listener();
      expect(run.lib.installs).toBe(0);
      expect(run.autoUpdater().autoInstallOnAppQuit).toBe(false);
      // The next check isn't held up by a download that never ended.
      run.lib.redirects = ['https://release-assets.githubusercontent.com/asset/1'];
      await run.handlers[CHANNEL.updatesCheck]();
      await expect.poll(() => last(run).status).toBe('ready');
      expect(run.lib.checks).toBe(2);
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', record);
    }
  });
});
