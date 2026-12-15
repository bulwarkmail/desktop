import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { expect, test } from '@playwright/test';
import { fromBase64, toBase64 } from '../src/main/pqc/bytes';
import { SIGNATURE_CONTEXTS, type SignatureContext } from '../src/main/pqc/ids';
import { compositePublicKey, isAcceptableCompositePublicKey, signComposite, verifyComposite } from '../src/main/pqc/signature';
import { UPDATE_KEYS, UPDATE_SIGNATURE_MODE, type PinnedUpdateKey } from '../src/main/update-keys';
import { acceptDownload, judgeFeedVersion, manifestRefused } from '../src/main/update-rules';
import {
  checkManifest,
  guardManifestRequests,
  isUsablePin,
  manifestMessage,
  manifestNameOf,
  newSigningKey,
  readSigningKey,
  signManifest,
  type ManifestRequestExecutor,
  type ManifestRequestOptions,
  type SigningKeyFile,
} from '../src/main/update-signature';

/**
 * Update manifest signatures (src/main/update-signature.ts). The shared fixture in
 * test/fixtures/update-signature is scripts/sign-update-manifests.mjs's output with a test key
 * whose private half was thrown away: the signing script and the app's check must agree on it.
 * Every test that signs makes its own key at run time.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const FIXTURE = path.join(ROOT, 'test', 'fixtures', 'update-signature');
const require = createRequire(import.meta.url);
const manifest = readFileSync(path.join(FIXTURE, 'latest.yml'));
const fixtureSig = readFileSync(path.join(FIXTURE, 'latest.yml.sig'), 'utf8');
const testKey = JSON.parse(readFileSync(path.join(FIXTURE, 'test-public-key.json'), 'utf8')) as { alg: string; publicKey: string };
const PIN: PinnedUpdateKey = { name: 'test-1', alg: 'mldsa65-ed25519', publicKey: testKey.publicKey };
const CONTEXT = SIGNATURE_CONTEXTS.desktopUpdateManifest;

/** A key made for this run, and its pin. */
let signer: SigningKeyFile;
let SIGNER: PinnedUpdateKey;
test.beforeAll(async () => {
  signer = await newSigningKey();
  SIGNER = { name: 'run', alg: signer.alg, publicKey: signer.publicKey };
});

function flip(sigText: string, at: number): string {
  const parsed = JSON.parse(sigText) as { signature: string };
  const bytes = fromBase64(parsed.signature);
  bytes[at] ^= 1;
  return JSON.stringify({ ...parsed, signature: toBase64(bytes) });
}

function sigWith(fields: Record<string, unknown>): string {
  return JSON.stringify({ ...(JSON.parse(fixtureSig) as object), ...fields });
}

test.describe('the shared fixture', () => {
  test("the signing script's output verifies in the app's check", async () => {
    const verdict = await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: fixtureSig });
    expect(verdict).toEqual({ ok: true, key: 'test-1', note: 'latest.yml is signed with the key test-1' });
  });

  test('a key file reads back to its public key, and the format is the one documented', async () => {
    expect((await readSigningKey(JSON.stringify(signer))).publicKey).toBe(signer.publicKey);
    expect(readdirSync(FIXTURE).filter((name) => !name.startsWith('.')).sort()).toEqual(['latest.yml', 'latest.yml.sig', 'test-public-key.json']);
    expect(Object.keys(testKey)).not.toContain('secretKey');
    const sig = JSON.parse(fixtureSig) as Record<string, unknown>;
    expect(Object.keys(sig)).toEqual(['v', 'alg', 'signature']);
    expect(sig.v).toBe(1);
    expect(sig.alg).toBe('mldsa65-ed25519');
    expect(fromBase64(String(sig.signature)).length).toBe(3309 + 64);
    // The signature covers the file name, a newline and the bytes, under the desktop's own context.
    const ok = await verifyComposite(fromBase64(testKey.publicKey), new Uint8Array([...Buffer.from('latest.yml\n'), ...manifest]), fromBase64(String(sig.signature)), CONTEXT);
    expect(ok).toBe(true);
    expect(await verifyComposite(fromBase64(testKey.publicKey), manifest, fromBase64(String(sig.signature)), CONTEXT)).toBe(false);
  });
});

test.describe('require', () => {
  test('a manifest without a signature is refused', async () => {
    const verdict = await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: null });
    expect(verdict.ok).toBe(false);
  });

  test('a bad signature is refused: either half, the manifest, the encoding', async () => {
    for (const at of [0, 3308, 3309, 3372]) {
      expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: flip(fixtureSig, at) })).ok, `byte ${at}`).toBe(false);
    }
    const changed = Buffer.from(manifest.toString('utf8').replace('version: 1.2.0', 'version: 1.2.1'));
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest: changed, signature: fixtureSig })).ok).toBe(false);
    const plain = (JSON.parse(fixtureSig) as { signature: string }).signature;
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ signature: plain.replace(/=*$/, '') }) })).ok).toBe(false);
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: 'not json' })).ok).toBe(false);
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ v: 2 }) })).ok).toBe(false);
  });

  test('the Ed25519 half alone is refused, under either id', async () => {
    const edHalf = toBase64(fromBase64((JSON.parse(fixtureSig) as { signature: string }).signature).subarray(3309));
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ signature: edHalf }) })).ok).toBe(false);
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ alg: 'ed25519', signature: edHalf }) })).ok).toBe(false);
    // A pin of the Ed25519 half under its own id never verifies either.
    const edPin = { name: 'ed', alg: 'ed25519', publicKey: toBase64(fromBase64(testKey.publicKey).subarray(1952)) };
    expect((await checkManifest({ mode: 'require', keys: [edPin], fileName: 'latest.yml', manifest, signature: sigWith({ alg: 'ed25519', signature: edHalf }) })).ok).toBe(false);
  });

  test('an unknown algorithm id is refused, and says so', async () => {
    for (const alg of ['mldsa87-ed448', 'ed25519', 'MLDSA65-ED25519', '', null]) {
      const verdict = await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ alg }) });
      expect(verdict.ok, String(alg)).toBe(false);
      expect(!verdict.ok && verdict.reason).toContain('algorithm');
    }
  });

  test('a signature made for another manifest of the release, or another channel, is refused', async () => {
    const fresh = await signManifest(fromBase64(signer.secretKey), 'latest.yml', manifest);
    expect((await checkManifest({ mode: 'require', keys: [SIGNER], fileName: 'latest.yml', manifest, signature: fresh })).ok).toBe(true);
    for (const fileName of ['latest-mac.yml', 'latest-linux.yml', 'latest-linux-arm64.yml', 'beta.yml']) {
      expect((await checkManifest({ mode: 'require', keys: [SIGNER], fileName, manifest, signature: fresh })).ok, fileName).toBe(false);
      expect((await checkManifest({ mode: 'require', keys: [PIN], fileName, manifest, signature: fixtureSig })).ok, fileName).toBe(false);
    }
  });

  test('a signature over the same bytes for another use is refused', async () => {
    const secret = fromBase64(signer.secretKey);
    for (const context of Object.values(SIGNATURE_CONTEXTS).filter((value) => value !== CONTEXT)) {
      const other = toBase64(await signComposite(secret, manifestMessage('latest.yml', manifest), context as SignatureContext));
      expect((await checkManifest({ mode: 'require', keys: [SIGNER], fileName: 'latest.yml', manifest, signature: sigWith({ signature: other }) })).ok, context).toBe(false);
    }
  });
});

test.describe('check when present', () => {
  test('a missing signature is accepted and said so; a bad one is refused', async () => {
    const missing = await checkManifest({ mode: 'check-when-present', keys: [PIN], fileName: 'latest.yml', manifest, signature: null });
    expect(missing).toEqual({ ok: true, note: 'latest.yml has no signature, accepted until signatures are required' });
    expect((await checkManifest({ mode: 'check-when-present', keys: [PIN], fileName: 'latest.yml', manifest, signature: flip(fixtureSig, 10) })).ok).toBe(false);
    expect((await checkManifest({ mode: 'check-when-present', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ alg: 'ed25519' }) })).ok).toBe(false);
    expect((await checkManifest({ mode: 'check-when-present', keys: [PIN], fileName: 'latest.yml', manifest, signature: fixtureSig })).ok).toBe(true);
  });
});

test.describe('pinned keys', () => {
  test('with two pinned, a signature by either verifies, and says which', async () => {
    const other = await newSigningKey();
    const otherPin = { name: 'next', alg: other.alg, publicKey: other.publicKey };
    const byOther = await signManifest(fromBase64(other.secretKey), 'latest.yml', manifest);
    expect(await checkManifest({ mode: 'require', keys: [PIN, otherPin], fileName: 'latest.yml', manifest, signature: fixtureSig })).toMatchObject({ ok: true, key: 'test-1' });
    expect(await checkManifest({ mode: 'require', keys: [PIN, otherPin], fileName: 'latest.yml', manifest, signature: byOther })).toMatchObject({ ok: true, key: 'next' });
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: byOther })).ok).toBe(false);
  });

  test('with no key pinned, nothing is checked and no request changes', async () => {
    expect(await checkManifest({ mode: 'require', keys: [], fileName: 'latest.yml', manifest, signature: 'garbage' })).toMatchObject({ ok: true });
    const executor = fakeExecutor({});
    const before = executor.request;
    expect(guardManifestRequests(executor, { mode: 'require', keys: [], log: () => {} })).toBe(false);
    expect(executor.request).toBe(before);
  });

  test("what this build pins is usable: at most two, named once each, and verifiable", async () => {
    expect(['check-when-present', 'require']).toContain(UPDATE_SIGNATURE_MODE);
    expect(UPDATE_KEYS.length).toBeLessThanOrEqual(2);
    expect(new Set(UPDATE_KEYS.map((key) => key.name)).size).toBe(UPDATE_KEYS.length);
    for (const key of UPDATE_KEYS) expect(await isUsablePin(key), key.name).toBe(true);
    // Requiring signatures with nothing pinned would check nothing: never ship that.
    if (UPDATE_SIGNATURE_MODE === 'require') expect(UPDATE_KEYS.length).toBeGreaterThan(0);
  });

  test('a pin that could never verify is not usable', async () => {
    expect(await isUsablePin(PIN)).toBe(true);
    expect(await isUsablePin({ ...PIN, alg: 'ed25519' })).toBe(false);
    expect(await isUsablePin({ ...PIN, publicKey: testKey.publicKey.slice(4) })).toBe(false);
    // An Ed25519 half of small order (the identity) next to a real ML-DSA key.
    const identity = new Uint8Array(32);
    identity[0] = 1;
    expect(await isUsablePin({ ...PIN, publicKey: toBase64(new Uint8Array([...fromBase64(testKey.publicKey).subarray(0, 1952), ...identity])) })).toBe(false);
  });
});

/** A stand-in for electron-updater's HTTP executor: answers per path, 404 for the rest. */
function fakeExecutor(files: Record<string, string>): ManifestRequestExecutor & { asked: string[] } {
  const { HttpError } = require('builder-util-runtime') as { HttpError: new (status: number) => Error };
  const asked: string[] = [];
  return {
    asked,
    async request(options: ManifestRequestOptions) {
      const path = String(options.path).split('?')[0];
      asked.push(path);
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (!(name in files)) throw new HttpError(404);
      return files[name];
    },
  };
}

/** electron-updater's own generic provider, on the executor: what the app's check would read. */
function provider(executor: ManifestRequestExecutor) {
  const { GenericProvider } = require('electron-updater/out/providers/GenericProvider.js') as {
    GenericProvider: new (configuration: unknown, updater: unknown, runtimeOptions: unknown) => {
      getLatestVersion(): Promise<{ version: string; files: unknown[] }>;
      resolveFiles(info: unknown): { url: URL; info: { sha512: string } }[];
    };
  };
  return new GenericProvider({ provider: 'generic', url: 'https://github.com/bulwarkmail/desktop/releases/download/v1.2.0/' }, { channel: null, isAddNoCacheQuery: false }, { executor, platform: 'win32', isUseMultipleRangeRequest: false });
}

test.describe("through electron-updater's provider", () => {
  test('require: a missing or bad signature fails the check, so there is nothing to download', async () => {
    const releases: Record<string, string>[] = [{ 'latest.yml': manifest.toString('utf8') }, { 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': flip(fixtureSig, 5) }];
    for (const files of releases) {
      const executor = fakeExecutor(files);
      const lines: string[] = [];
      guardManifestRequests(executor, { mode: 'require', keys: [PIN], log: (level, line) => lines.push(`${level} ${line}`) });
      const error = await provider(executor).getLatestVersion().then(() => null, (failure: unknown) => failure);
      expect(manifestRefused(error), String(error)).toBe(true);
      expect(String((error as Error).message)).toMatch(/^Update refused: .*Nothing was downloaded\.$/);
      expect(lines.some((line) => line.startsWith('error Update refused'))).toBe(true);
      // Only the manifest and its signature were asked for: no installer.
      expect(executor.asked.every((asked) => /\/latest\.yml(\.sig)?$/.test(asked))).toBe(true);
    }
  });

  test('check when present: a missing signature lets the update through, logged; a bad one does not', async () => {
    const lines: string[] = [];
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8') });
    guardManifestRequests(executor, { mode: 'check-when-present', keys: [PIN], log: (level, line) => lines.push(`${level} ${line}`) });
    expect((await provider(executor).getLatestVersion()).version).toBe('1.2.0');
    expect(lines).toEqual(['warn latest.yml has no signature, accepted until signatures are required']);
    const bad = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': flip(fixtureSig, 3340) });
    guardManifestRequests(bad, { mode: 'check-when-present', keys: [PIN], log: () => {} });
    expect(manifestRefused(await provider(bad).getLatestVersion().then(() => null, (failure: unknown) => failure))).toBe(true);
  });

  test('a signature that fails to download for another reason than 404 fails the check', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8') });
    const inner = executor.request.bind(executor);
    executor.request = async (options) => {
      if (String(options.path).endsWith('.sig')) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return inner(options);
    };
    guardManifestRequests(executor, { mode: 'check-when-present', keys: [PIN], log: () => {} });
    const error = await provider(executor).getLatestVersion().then(() => null, (failure: unknown) => failure);
    expect((error as Error).message).toBe('socket hang up');
  });

  test('a valid manifest whose file has another sha512 is refused by the download check', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': fixtureSig });
    guardManifestRequests(executor, { mode: 'require', keys: [PIN], log: () => {} });
    const updates = provider(executor);
    const info = await updates.getLatestVersion();
    const [file] = updates.resolveFiles(info);
    expect(file.url.href).toBe('https://github.com/bulwarkmail/desktop/releases/download/v1.2.0/Bulwark-Setup-1.2.0-x64.exe');
    // electron-updater downloads through this transform with the manifest's sha512 (AppUpdater.executeDownload).
    const { DigestTransform } = require('builder-util-runtime') as { DigestTransform: new (expected: string) => NodeJS.ReadWriteStream };
    const sink = () => new Writable({ write: (_chunk, _encoding, done) => done() });
    const other = Buffer.from('not the installer the manifest names');
    await expect(pipeline(Readable.from([other]), new DigestTransform(file.info.sha512), sink())).rejects.toThrow(/sha512 checksum mismatch/);
    // The transform does pass a file that matches.
    await pipeline(Readable.from([other]), new DigestTransform(createHash('sha512').update(other).digest('base64')), sink());
  });

  test('an older signed manifest verifies, and the version check then ignores it', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': fixtureSig });
    guardManifestRequests(executor, { mode: 'require', keys: [PIN], log: () => {} });
    const { version } = await provider(executor).getLatestVersion();
    // updater.ts sets allowDowngrade for the check, so electron-updater's own rule doesn't apply: this one does.
    expect(judgeFeedVersion('1.3.0', version, 'stable')).toBe('ignore');
    expect(judgeFeedVersion('1.3.0-beta.2', version, 'beta')).toBe('ignore');
    expect(acceptDownload({ allowed: true, wanted: { version, older: false }, version, current: '1.3.0', channel: 'stable' })).toBe(false);
  });

  test('only manifests are checked, by their file name', () => {
    expect(manifestNameOf({ path: '/bulwarkmail/desktop/releases/download/v1.2.0/latest.yml' })).toBe('latest.yml');
    expect(manifestNameOf({ path: '/x/latest-linux-arm64.yml?noCache=1abc' })).toBe('latest-linux-arm64.yml');
    expect(manifestNameOf({ path: '/bulwarkmail/desktop/releases.atom' })).toBeNull();
    expect(manifestNameOf({ path: '/bulwarkmail/desktop/releases/latest' })).toBeNull();
    expect(manifestNameOf({ path: '/x/Bulwark-Setup-1.2.0-x64.exe' })).toBeNull();
  });
});

test.describe('the signing script', () => {
  function run(args: string[], keyFile?: string) {
    const env = { ...process.env };
    delete env.BULWARK_UPDATE_SIGNING_KEY_FILE;
    if (keyFile !== undefined) env.BULWARK_UPDATE_SIGNING_KEY_FILE = keyFile;
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sign-update-manifests.mjs'), ...args], { cwd: ROOT, env, encoding: 'utf8' });
  }

  function release(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-manifests-'));
    for (const name of ['latest.yml', 'latest-mac.yml', 'beta.yml', 'builder-debug.yml']) copyFileSync(path.join(FIXTURE, 'latest.yml'), path.join(dir, name));
    return dir;
  }

  test('without a key it signs nothing, says why and succeeds', () => {
    const dir = release();
    try {
      const result = run([dir]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set)');
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a key that is configured but not there fails the release', () => {
    const dir = release();
    try {
      const result = run([dir], path.join(dir, 'no-such-key.json'));
      expect(result.status).toBe(1);
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('with the key, every manifest gets a .sig the app accepts, and builder-debug.yml none', async () => {
    const dir = release();
    try {
      const keyFile = path.join(dir, 'key.json');
      writeFileSync(keyFile, JSON.stringify(signer));
      const result = run([dir], keyFile);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(signer.secretKey);
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig')).sort()).toEqual(['beta.yml.sig', 'latest-mac.yml.sig', 'latest.yml.sig']);
      for (const name of ['latest.yml', 'latest-mac.yml', 'beta.yml']) {
        const signature = readFileSync(path.join(dir, `${name}.sig`), 'utf8');
        expect(await checkManifest({ mode: 'require', keys: [SIGNER], fileName: name, manifest: readFileSync(path.join(dir, name)), signature }), name).toMatchObject({ ok: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keygen writes a key that reads back, never over an existing file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-keygen-'));
    try {
      const file = path.join(dir, 'key.json');
      const made = run(['keygen', file]);
      expect(made.status, made.stderr).toBe(0);
      const key = JSON.parse(readFileSync(file, 'utf8')) as { secretKey: string; publicKey: string };
      expect(made.stdout).toContain(key.publicKey);
      expect(made.stdout).not.toContain(key.secretKey);
      expect((await readSigningKey(readFileSync(file, 'utf8'))).publicKey).toBe(key.publicKey);
      expect(await isAcceptableCompositePublicKey(fromBase64(key.publicKey))).toBe(true);
      expect(toBase64(await compositePublicKey(fromBase64(key.secretKey)))).toBe(key.publicKey);
      expect(run(['keygen', file]).status).toBe(1);
      expect(readFileSync(file, 'utf8')).toContain(key.secretKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a key file with another algorithm id is refused', async () => {
    await expect(readSigningKey(JSON.stringify({ ...signer, alg: 'ed25519' }))).rejects.toThrow(/algorithm/);
    await expect(readSigningKey(JSON.stringify({ ...signer, publicKey: PIN.publicKey.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')) }))).rejects.toThrow(/publicKey/);
  });
});

test.describe('in the Node that Electron ships', () => {
  // The app's main process: Electron's Node has ML-DSA in node:crypto and WebCrypto, so lib/pqc
  // takes the native half there. CI installs no Electron binary and skips this.
  const electron = (() => {
    try {
      return require('electron') as unknown as string;
    } catch {
      return '';
    }
  })();
  test.skip(!electron || !existsSync(electron) || !existsSync(path.join(ROOT, 'dist', 'update-check.cjs')), 'needs the Electron binary and a build (node build.mjs)');

  test('the fixture verifies there, natively, and a signature made there verifies here', async () => {
    const script = `
      const check = require(${JSON.stringify(path.join(ROOT, 'dist', 'update-check.cjs'))});
      const fs = require('node:fs');
      (async () => {
        const pin = ${JSON.stringify(PIN)};
        const manifest = fs.readFileSync(${JSON.stringify(path.join(FIXTURE, 'latest.yml'))});
        const signature = fs.readFileSync(${JSON.stringify(path.join(FIXTURE, 'latest.yml.sig'))}, 'utf8');
        const native = await globalThis.crypto.subtle.importKey('raw-public', Buffer.from(pin.publicKey, 'base64').subarray(0, 1952), { name: 'ML-DSA-65' }, false, ['verify']).then(() => true, () => false);
        const good = await check.checkManifest({ mode: 'require', keys: [pin], fileName: 'latest.yml', manifest, signature });
        const bad = await check.checkManifest({ mode: 'require', keys: [pin], fileName: 'latest-mac.yml', manifest, signature });
        const key = await check.newSigningKey();
        const made = await check.signManifest(Buffer.from(key.secretKey, 'base64'), 'latest.yml', manifest);
        process.stdout.write(JSON.stringify({ node: process.versions.node, native, good: good.ok, bad: bad.ok, made, publicKey: key.publicKey }));
      })();`;
    const result = spawnSync(electron, ['-e', script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    const out = JSON.parse(result.stdout) as { node: string; native: boolean; good: boolean; bad: boolean; made: string; publicKey: string };
    expect(Number(out.node.split('.')[0])).toBeGreaterThanOrEqual(24);
    expect(out.native).toBe(true);
    expect(out.good).toBe(true);
    expect(out.bad).toBe(false);
    expect(await checkManifest({ mode: 'require', keys: [{ name: 'electron', alg: 'mldsa65-ed25519', publicKey: out.publicKey }], fileName: 'latest.yml', manifest, signature: out.made })).toMatchObject({ ok: true });
  });
});
