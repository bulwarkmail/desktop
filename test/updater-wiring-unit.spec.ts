import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, test } from '@playwright/test';
import { build, type Plugin } from 'esbuild';
import { CHANNEL, type UpdateState } from '../src/shared/bridge';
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
const manifestName = expectedManifestNames(process.platform, process.env.TEST_UPDATER_ARCH || process.arch)[0];
const manifestText = 'version: 9.9.9\nfiles:\n  - url: Bulwark-Setup-9.9.9-x64.exe\n    sha512: AAAA\n    size: 1\npath: Bulwark-Setup-9.9.9-x64.exe\nsha512: AAAA\n';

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
  made: { path: string; request: { trackers: number } }[];
  checks: number;
  downloads: number;
  installs: number;
}

interface Run {
  harness: UpdaterHarness;
  lib: Lib;
  handlers: Record<string, (...args: unknown[]) => unknown>;
  timeouts: (() => void)[];
  intervals: (() => void)[];
  states: UpdateState[];
  menu: () => { id?: string; label?: string; click?: () => void }[];
  log: () => string;
}

let runs = 0;

/** A fresh updater, set up as index.ts does, against a release whose `.sig` is as given. */
async function start(options: { sig: 'good' | 'bad' | 'missing'; pinned?: boolean; dir?: string }): Promise<Run> {
  const userData = mkdtempSync(path.join(work, 'profile-'));
  const files: Record<string, string> = { [manifestName]: manifestText };
  if (options.sig !== 'missing') {
    const sig = await signManifest(fromBase64(key.secretKey), manifestName, Buffer.from(manifestText));
    if (options.sig === 'good') files[`${manifestName}.sig`] = sig;
    else {
      const parsed = JSON.parse(sig) as { signature: string };
      const bytes = fromBase64(parsed.signature);
      bytes[9] ^= 1;
      files[`${manifestName}.sig`] = JSON.stringify({ ...parsed, signature: toBase64(bytes) });
    }
  }
  const harness: UpdaterHarness = {
    version: '1.0.0',
    userData,
    keys: options.pinned === false ? [] : [{ name: 'wiring', alg: key.alg, publicKey: key.publicKey }],
    mode: 'require',
    appEvents: {},
    powerEvents: {},
    boxes: [],
    opened: [],
  };
  const lib: Lib = { files, manifestName, made: [], checks: 0, downloads: 0, installs: 0 };
  Object.assign(globalThis, { __updaterHarness: harness, __updaterLib: lib });
  (process as unknown as { resourcesPath: string }).resourcesPath = work;
  const dir = options.dir ?? withCheck;
  // A fresh electron-updater singleton for each run, as a fresh app start has.
  delete nodeRequire.cache[path.join(dir, 'updater-lib.cjs')];
  const module = (await import(`${pathToFileURL(path.join(dir, 'updater.mjs')).href}?run=${(runs += 1)}`)) as { updaterFeature: { setup: (ctx: unknown) => void } };
  const handlers: Run['handlers'] = {};
  const states: UpdateState[] = [];
  let menuItems: () => { id?: string; label?: string; click?: () => void }[] = () => [];
  const ctx = {
    menu: { extend: (_where: string, items: typeof menuItems) => (menuItems = items), refresh: () => {} },
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => (handlers[channel] = handler),
    on: (channel: string, handler: (...args: unknown[]) => unknown) => (handlers[channel] = handler),
    windows: { broadcast: (_channel: string, state: UpdateState) => states.push(state), on: () => {} },
    state: { data: {} as Record<string, unknown>, touch: () => {}, save: () => {} },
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
    menu: () => menuItems(),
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
  expect(run.lib.made.map((made) => made.path.slice(made.path.lastIndexOf('/') + 1))).toEqual([manifestName, `${manifestName}.sig`]);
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
    await run.handlers[CHANNEL.updatesSetChannel](undefined, undefined, 'beta');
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
    expect(good.log()).toContain(`${manifestName} is signed with the key wiring`);
    const unpinned = await start({ sig: 'bad', pinned: false });
    expect(((await unpinned.handlers[CHANNEL.updatesCheck]()) as UpdateState).status).toBe('available');
    // No .sig is even asked for.
    expect(unpinned.lib.made.map((made) => made.path.slice(made.path.lastIndexOf('/') + 1))).toEqual([manifestName]);
  });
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
