import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { expect, test } from '@playwright/test';
import { fromBase64, toBase64 } from '../src/main/pqc/bytes';
import { SIGNATURE_CONTEXTS, type SignatureContext } from '../src/main/pqc/ids';
import { compositePublicKey, isAcceptableCompositePublicKey, signComposite, verifyComposite } from '../src/main/pqc/signature';
import { UPDATE_KEYS, UPDATE_PINS_PROBLEM, UPDATE_SIGNATURE_MODE, type PinnedUpdateKey } from '../src/main/update-keys';
import { parsePins, parsePinsText, strictJson } from '../src/main/update-pins';
import { acceptDownload, judgeFeedVersion, manifestRefused } from '../src/main/update-rules';
import { checkExpected, collectManifests, fieldPins, PINS_PATH, pinsFromText, previousTags, signFolder, verifyFolder, type Git } from '../scripts/update-manifests';
import {
  checkManifest,
  guardUpdateRequests,
  readManifest,
  refusedRequest,
  isUsablePin,
  manifestMessage,
  manifestNameOf,
  newSigningKey,
  readSigningKey,
  signManifest,
  type UpdateExecutor,
  type UpdateGuardSettings,
  type UpdateRequestOptions,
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

/** Public keys of the test fixtures here and of the webmail's composite vectors: never to be pinned. */
function isTestKey(publicKey: string): boolean {
  const vectors = JSON.parse(readFileSync(path.join(ROOT, 'src', 'main', 'pqc', 'mldsa65-ed25519.bulwark.json'), 'utf8')) as { publicKey: string; mustFail: { publicKey: string }[] };
  const known = [testKey.publicKey, vectors.publicKey, ...vectors.mustFail.map((entry) => entry.publicKey)].map((key) => (key === testKey.publicKey ? key : Buffer.from(key, 'hex').toString('base64')));
  return known.includes(publicKey);
}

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

  test('a .sig larger than a signature can be is refused unread', async () => {
    const verdict = await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ padding: 'x'.repeat(17_000) }) });
    expect(verdict).toEqual({ ok: false, reason: 'latest.yml.sig is larger than a signature can be' });
    // Members it doesn't know are ignored otherwise.
    expect((await checkManifest({ mode: 'require', keys: [PIN], fileName: 'latest.yml', manifest, signature: sigWith({ padding: 'x' }) })).ok).toBe(true);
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
    const before = { request: executor.request, download: executor.download, downloadToBuffer: executor.downloadToBuffer, createRequest: executor.createRequest };
    expect(guardUpdateRequests(executor, settings('require', { keys: [] }))).toBeNull();
    expect({ request: executor.request, download: executor.download, downloadToBuffer: executor.downloadToBuffer, createRequest: executor.createRequest }).toEqual(before);
  });

  test("what this build pins is usable: at most two, named once each, and verifiable", async () => {
    expect(['check-when-present', 'require']).toContain(UPDATE_SIGNATURE_MODE);
    expect(UPDATE_KEYS.length).toBeLessThanOrEqual(2);
    expect(new Set(UPDATE_KEYS.map((key) => key.name)).size).toBe(UPDATE_KEYS.length);
    for (const key of UPDATE_KEYS) expect(await isUsablePin(key), key.name).toBe(true);
    // Requiring signatures with nothing pinned would check nothing: never ship that.
    if (UPDATE_SIGNATURE_MODE === 'require') expect(UPDATE_KEYS.length).toBeGreaterThan(0);
    expect(UPDATE_KEYS.filter((key) => isTestKey(key.publicKey)).map((key) => key.name), 'test keys in the pin slot').toEqual([]);
  });

  test('the test keys are recognised as such, so the pin slot refuses them (L1)', () => {
    expect(isTestKey(testKey.publicKey)).toBe(true);
    expect(isTestKey(PIN.publicKey)).toBe(true);
    expect(isTestKey(signer.publicKey)).toBe(false);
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

const OWNER = 'bulwarkmail';
const REPO = 'desktop';
const RELEASES = `/${OWNER}/${REPO}/releases`;

function settings(mode: 'require' | 'check-when-present', extra: Partial<UpdateGuardSettings> = {}): UpdateGuardSettings {
  return { mode, keys: [PIN, SIGNER], log: () => {}, owner: OWNER, repo: REPO, platform: 'win32', arch: 'x64', currentVersion: '1.1.0', ...extra };
}

/**
 * A stand-in for electron-updater's HTTP executor, built the way builder-util-runtime's is:
 * `request`, `download` and `downloadToBuffer` each go through `createRequest`, which records
 * every request made. Files are served by their last path segment; anything else is a 404.
 */
function fakeExecutor(files: Record<string, string | Buffer>): UpdateExecutor & Required<Pick<UpdateExecutor, 'download' | 'downloadToBuffer' | 'createRequest'>> & { asked: string[]; made: string[] } {
  const { HttpError } = require('builder-util-runtime') as { HttpError: new (status: number) => Error };
  const asked: string[] = [];
  const made: string[] = [];
  const serve = (pathname: string) => {
    const name = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1));
    if (!(name in files)) throw new HttpError(404);
    return files[name];
  };
  const executor = {
    asked,
    made,
    createRequest(options: UpdateRequestOptions) {
      made.push(`${options.hostname}${String(options.path).split('?')[0]}`);
      return {};
    },
    async request(options: UpdateRequestOptions) {
      executor.createRequest(options);
      const pathname = String(options.path).split('?')[0];
      asked.push(pathname);
      return String(serve(pathname));
    },
    async download(url: URL, destination: string) {
      executor.createRequest({ protocol: url.protocol, hostname: url.hostname, path: url.pathname });
      asked.push(url.pathname);
      serve(url.pathname);
      return destination;
    },
    async downloadToBuffer(url: URL) {
      executor.createRequest({ protocol: url.protocol, hostname: url.hostname, path: url.pathname });
      asked.push(url.pathname);
      return Buffer.from(serve(url.pathname));
    },
  };
  return executor;
}

/** The error a request emits, as electron-updater's handlers get it; null when it emits none in time. */
function requestError(request: unknown): Promise<unknown> {
  return new Promise((resolve) => {
    (request as { once?: (event: string, listener: (error: unknown) => void) => void }).once?.('error', resolve);
    setTimeout(() => resolve(null), 1000);
  });
}

/** Runs a promise to its end and hands back what it failed with, or null. */
function failure(run: Promise<unknown>): Promise<unknown> {
  return run.then(() => null, (error: unknown) => error);
}

type Provider = {
  getLatestVersion(): Promise<{ version: string; path: string; files: unknown[] }>;
  resolveFiles(info: unknown): { url: URL; info: { sha512: string } }[];
  getBlockMapFiles(url: URL, oldVersion: string, newVersion: string): Promise<URL[]>;
};

/** electron-updater's own generic provider, as updater.ts points it at a beta release. */
function generic(executor: UpdateExecutor, tag = 'v1.2.0', platform = 'win32'): Provider {
  const { GenericProvider } = require('electron-updater/out/providers/GenericProvider.js') as { GenericProvider: new (configuration: unknown, updater: unknown, runtimeOptions: unknown) => Provider };
  return new GenericProvider({ provider: 'generic', url: `https://github.com${RELEASES}/download/${tag}/` }, { channel: null, isAddNoCacheQuery: false }, { executor, platform, isUseMultipleRangeRequest: false });
}

/** electron-updater's own GitHub provider, as updater.ts uses it for stable and as the beta fallback. */
function github(executor: UpdateExecutor, platform: string, allowPrerelease: boolean, currentVersion = '1.1.0'): Provider {
  const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider.js') as { GitHubProvider: new (configuration: unknown, updater: unknown, runtimeOptions: unknown) => Provider };
  const updater = { allowPrerelease, channel: null, currentVersion: { version: currentVersion }, fullChangelog: false };
  return new GitHubProvider({ provider: 'github', owner: OWNER, repo: REPO }, updater, { executor, platform, isUseMultipleRangeRequest: false });
}

function atom(...tags: string[]): string {
  const entries = tags.map((tag) => `<entry><id>${tag}</id><link rel="alternate" type="text/html" href="https://github.com${RELEASES}/tag/${tag}"/><title>${tag}</title><content>x</content><updated>2026-12-15T00:00:00Z</updated></entry>`);
  return `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entries.join('')}</feed>`;
}

/** The fixture manifest under another version, signed for this run. */
async function signedRelease(version: string, names: string[]): Promise<Record<string, string>> {
  const text = manifest.toString('utf8').replaceAll('1.2.0', version);
  const out: Record<string, string> = {};
  for (const name of names) {
    out[name] = text;
    out[`${name}.sig`] = await signManifest(fromBase64(signer.secretKey), name, Buffer.from(text));
  }
  return out;
}

test.describe("through electron-updater's providers", () => {
  test('require: a missing or bad signature fails the check, so there is nothing to download', async () => {
    const releases: Record<string, string>[] = [{ 'latest.yml': manifest.toString('utf8') }, { 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': flip(fixtureSig, 5) }];
    for (const files of releases) {
      const executor = fakeExecutor(files);
      const lines: string[] = [];
      guardUpdateRequests(executor, settings('require', { log: (level, line) => lines.push(`${level} ${line}`) }));
      const error = await failure(generic(executor).getLatestVersion());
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
    guardUpdateRequests(executor, settings('check-when-present', { log: (level, line) => lines.push(`${level} ${line}`) }));
    expect((await generic(executor).getLatestVersion()).version).toBe('1.2.0');
    expect(lines).toEqual(['warn latest.yml has no signature, accepted until signatures are required']);
    const bad = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': flip(fixtureSig, 3340) });
    guardUpdateRequests(bad, settings('check-when-present'));
    expect(manifestRefused(await failure(generic(bad).getLatestVersion()))).toBe(true);
  });

  test('a signature that fails to download for another reason than 404 fails the check, and says so', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8') });
    const inner = executor.request.bind(executor);
    executor.request = async (options) => {
      if (String(options.path).endsWith('.sig')) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      return inner(options);
    };
    const lines: string[] = [];
    guardUpdateRequests(executor, settings('check-when-present', { log: (level, line) => lines.push(`${level} ${line}`) }));
    const error = await failure(generic(executor).getLatestVersion());
    expect((error as Error).message).toBe('socket hang up');
    expect(lines).toEqual(['warn latest.yml.sig could not be fetched, so this check fails: socket hang up']);
  });

  test('a valid manifest whose file has another sha512 is refused by the download check', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': fixtureSig });
    guardUpdateRequests(executor, settings('require'));
    const updates = generic(executor);
    const info = await updates.getLatestVersion();
    const [file] = updates.resolveFiles(info);
    expect(file.url.href).toBe(`https://github.com${RELEASES}/download/v1.2.0/Bulwark-Setup-1.2.0-x64.exe`);
    // electron-updater downloads through this transform with the manifest's sha512 (AppUpdater.executeDownload).
    const { DigestTransform } = require('builder-util-runtime') as { DigestTransform: new (expected: string) => NodeJS.ReadWriteStream };
    const sink = () => new Writable({ write: (_chunk, _encoding, done) => done() });
    const other = Buffer.from('not the installer the manifest names');
    await expect(pipeline(Readable.from([other]), new DigestTransform(file.info.sha512), sink())).rejects.toThrow(/sha512 checksum mismatch/);
    // The transform does pass a file that matches.
    await pipeline(Readable.from([other]), new DigestTransform(createHash('sha512').update(other).digest('base64')), sink());
    // And the guard lets a download through only with the manifest's own checksum.
    expect(manifestRefused(await failure(executor.download(file.url, 'x', { sha512: createHash('sha512').update(other).digest('base64') })))).toBe(true);
  });

  test('an older signed manifest verifies, and the version check then ignores it', async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': fixtureSig });
    guardUpdateRequests(executor, settings('require'));
    const { version } = await generic(executor).getLatestVersion();
    // updater.ts sets allowDowngrade for the check, so electron-updater's own rule doesn't apply: this one does.
    expect(judgeFeedVersion('1.3.0', version, 'stable')).toBe('ignore');
    expect(judgeFeedVersion('1.3.0-beta.2', version, 'beta')).toBe('ignore');
    expect(acceptDownload({ allowed: true, wanted: { version, older: false }, version, current: '1.3.0', channel: 'stable' })).toBe(false);
  });

  test("a signed manifest served under another release's tag is refused (L3)", async () => {
    const executor = fakeExecutor({ 'latest.yml': manifest.toString('utf8'), 'latest.yml.sig': fixtureSig });
    const lines: string[] = [];
    guardUpdateRequests(executor, settings('require', { log: (level, line) => lines.push(`${level} ${line}`) }));
    const error = await failure(generic(executor, 'v1.3.0').getLatestVersion());
    expect(manifestRefused(error)).toBe(true);
    expect(lines.join('\n')).toContain('latest.yml says version "1.2.0", but was published under the tag v1.3.0');
  });

  test('a tag whose prerelease name gives a manifest name of its own is refused, not passed through (H1)', async () => {
    // The review's reproduction: GitHubProvider builds the channel file from the tag, so v9.0.0--x reads "-x-linux*.yml".
    const arch = process.env.TEST_UPDATER_ARCH || process.arch;
    const name = `-x-linux${arch === 'x64' ? '' : `-${arch}`}.yml`;
    const evil = 'version: 9.0.0\nfiles:\n  - url: evil.AppImage\n    sha512: AAAA\n    size: 1\npath: evil.AppImage\nsha512: AAAA\nreleaseDate: 2026-12-15T00:00:00.000Z\n';
    const executor = fakeExecutor({ 'releases.atom': atom('v9.0.0--x'), [name]: evil });
    const lines: string[] = [];
    guardUpdateRequests(executor, settings('require', { platform: 'linux', arch, log: (level, line) => lines.push(`${level} ${line}`) }));
    const error = await failure(github(executor, 'linux', true, '1.0.0').getLatestVersion());
    expect(manifestRefused(error), String(error)).toBe(true);
    expect(lines.join('\n')).toContain(`${RELEASES}/download/v9.0.0--x/${name} is not an update manifest for this system`);
    // Not fetched, and nothing the evil manifest names can be downloaded.
    expect(executor.asked).not.toContain(`${RELEASES}/download/v9.0.0--x/${name}`);
    expect(manifestRefused(await failure(executor.download(new URL(`https://github.com${RELEASES}/download/v9.0.0--x/evil.AppImage`), 'x', { sha512: 'AAAA' })))).toBe(true);
  });

  test("a refused beta.yml stays refused when GitHubProvider falls back to the tag's latest.yml (L4)", async () => {
    const release = await signedRelease('1.2.0-beta.1', ['beta.yml', 'latest.yml']);
    release['beta.yml.sig'] = flip(release['beta.yml.sig'], 7);
    const executor = fakeExecutor({ 'releases.atom': atom('v1.2.0-beta.1'), ...release });
    const lines: string[] = [];
    const guard = guardUpdateRequests(executor, settings('require', { log: (level, line) => lines.push(`${level} ${line}`) }))!;
    const error = await failure(github(executor, 'win32', true, '1.1.0-beta.3').getLatestVersion());
    expect(manifestRefused(error), String(error)).toBe(true);
    expect((error as Error).message).toContain("beta.yml's signature doesn't verify");
    // GitHubProvider did fall back, and latest.yml itself verified: the earlier refusal is what counts.
    expect(executor.asked).toContain(`${RELEASES}/download/v1.2.0-beta.1/latest.yml`);
    // The next check starts clean.
    guard.startCheck();
    release['beta.yml.sig'] = await signManifest(fromBase64(signer.secretKey), 'beta.yml', Buffer.from(release['beta.yml']));
    const good = fakeExecutor({ 'releases.atom': atom('v1.2.0-beta.1'), ...release });
    guardUpdateRequests(good, settings('require'));
    expect((await github(good, 'win32', true, '1.1.0-beta.3').getLatestVersion()).version).toBe('1.2.0-beta.1');
  });

  test('a manifest name for another system is refused before it is fetched', async () => {
    const release = await signedRelease('1.2.0', ['latest-mac.yml']);
    const executor = fakeExecutor(release);
    guardUpdateRequests(executor, settings('require'));
    expect(manifestRefused(await failure(generic(executor, 'v1.2.0', 'darwin').getLatestVersion()))).toBe(true);
    expect(executor.asked).toEqual([]);
  });
});

/**
 * Every request electron-updater makes in a stable check, a beta check and a Windows
 * differential download, walked with its own providers and URL rules. Each one the executor
 * makes must be on this list; anything else must be refused.
 */
const ALLOWED = [
  { what: 'releases feed', place: /^github\.com\/bulwarkmail\/desktop\/releases\.atom$/ },
  { what: 'latest release (stable)', place: /^github\.com\/bulwarkmail\/desktop\/releases\/latest$/ },
  { what: 'manifest', place: /^github\.com\/bulwarkmail\/desktop\/releases\/download\/v[^/]+\/(latest|beta|rc)\.yml$/ },
  { what: 'its signature', place: /^github\.com\/bulwarkmail\/desktop\/releases\/download\/v[^/]+\/(latest|beta|rc)\.yml\.sig$/ },
  { what: 'installer of a verified manifest', place: /^github\.com\/bulwarkmail\/desktop\/releases\/download\/v[^/]+\/Bulwark-Setup-[^/]+\.exe$/ },
  { what: 'blockmaps, new and running version', place: /^github\.com\/bulwarkmail\/desktop\/releases\/download\/v[^/]+\/Bulwark-Setup-[^/]+\.exe\.blockmap$/ },
];

function onList(made: string[]): string[] {
  return made.filter((place) => !ALLOWED.some((entry) => entry.place.test(place)));
}

test.describe('what the guard lets through', () => {
  test('a stable check and its download make only requests on the list', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const executor = fakeExecutor({ 'releases.atom': atom('v1.2.0'), latest: JSON.stringify({ tag_name: 'v1.2.0' }), ...release, 'Bulwark-Setup-1.2.0-x64.exe': 'x' });
    guardUpdateRequests(executor, settings('require'));
    const updates = github(executor, 'win32', false);
    const info = await updates.getLatestVersion();
    const [file] = updates.resolveFiles(info);
    await executor.download(file.url, 'x', { sha512: file.info.sha512 });
    expect(executor.made).toEqual([
      `github.com${RELEASES}.atom`,
      `github.com${RELEASES}/latest`,
      `github.com${RELEASES}/download/v1.2.0/latest.yml`,
      `github.com${RELEASES}/download/v1.2.0/latest.yml.sig`,
      `github.com${RELEASES}/download/v1.2.0/Bulwark-Setup-1.2.0-x64.exe`,
    ]);
    expect(onList(executor.made)).toEqual([]);
  });

  test('a beta check, its differential download and the range requests make only requests on the list', async () => {
    const version = '1.2.0-beta.4';
    const release = await signedRelease(version, ['latest.yml']);
    const installer = `Bulwark-Setup-${version}-x64.exe`;
    const executor = fakeExecutor({ ...release, [installer]: 'x', [`${installer}.blockmap`]: 'new', 'Bulwark-Setup-1.1.0-x64.exe.blockmap': 'old' });
    guardUpdateRequests(executor, settings('require', { currentVersion: '1.1.0' }));
    const updates = generic(executor, `v${version}`);
    const info = await updates.getLatestVersion();
    const [file] = updates.resolveFiles(info);
    // AppUpdater.differentialDownloadInstaller: the blockmaps by electron-updater's own rule, then range requests to the file.
    const [oldMap, newMap] = await updates.getBlockMapFiles(file.url, '1.1.0', version);
    await executor.downloadToBuffer(newMap, {});
    await executor.downloadToBuffer(oldMap, {});
    executor.createRequest({ protocol: 'https:', hostname: 'github.com', path: file.url.pathname, headers: { range: 'bytes=0-99' } }, () => {});
    // A redirect hop of any of these goes to GitHub's download host.
    executor.createRequest({ protocol: 'https:', hostname: 'release-assets.githubusercontent.com', path: '/github-production-release-asset/1/abc' }, () => {});
    await executor.download(file.url, 'x', { sha512: file.info.sha512 });
    const made = executor.made.filter((place) => !place.startsWith('release-assets.githubusercontent.com/'));
    expect(onList(made)).toEqual([]);
    // The running version's blockmap sits in its own release: electron-updater swaps the version everywhere in the path.
    expect(made).toContain(`github.com${RELEASES}/download/v1.1.0/Bulwark-Setup-1.1.0-x64.exe.blockmap`);
    expect(made).toContain(`github.com${RELEASES}/download/v${version}/${installer}.blockmap`);
  });

  test('anything else is refused, and the log names it', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const executor = fakeExecutor({ ...release, 'evil.exe': 'x', 'notes.txt': 'x' });
    const lines: string[] = [];
    guardUpdateRequests(executor, settings('require', { log: (level, line) => lines.push(`${level} ${line}`) }));
    const info = await generic(executor).getLatestVersion();
    expect(info.version).toBe('1.2.0');
    const at = (name: string) => new URL(`https://github.com${RELEASES}/download/v1.2.0/${name}`);
    const refused = [
      failure(executor.request({ protocol: 'https:', hostname: 'github.com', path: `${RELEASES}/download/v1.2.0/notes.txt` })),
      failure(executor.request({ protocol: 'https:', hostname: 'github.com', path: '/someone/else/releases/download/v1.2.0/latest.yml' })),
      failure(executor.request({ protocol: 'https:', hostname: 'github.com', path: `${RELEASES}/download/v1.2.0/electron-builder.yml` })),
      failure(executor.download(at('evil.exe'), 'x', { sha512: 'AAAA' })),
      failure(executor.downloadToBuffer(at('evil.exe.blockmap'), {})),
      requestError(executor.createRequest({ protocol: 'https:', hostname: 'github.com', path: `${RELEASES}/download/v1.2.0/evil.exe` }, () => {})),
    ];
    for (const error of await Promise.all(refused)) expect(manifestRefused(error), String(error)).toBe(true);
    // Four end what they are part of; the blockmap and the request hop may end only the differential download.
    expect(lines.filter((line) => line.startsWith('error Update refused')).length).toBe(4);
    expect(lines.filter((line) => line.startsWith('error Update request refused')).length).toBe(2);
    expect(lines.join('\n')).toContain(`https://github.com${RELEASES}/download/v1.2.0/evil.exe is not a file a verified manifest names`);
  });

  test('each entry point refuses on its own, without the check under it', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const full = fakeExecutor({ ...release, 'notes.txt': 'x', 'evil.exe.blockmap': 'x' });
    // The same methods with no createRequest to wrap: nothing underneath refuses for them.
    const bare: UpdateExecutor = { request: full.request, download: full.download, downloadToBuffer: full.downloadToBuffer };
    guardUpdateRequests(bare, settings('require'));
    expect((await generic(bare).getLatestVersion()).version).toBe('1.2.0');
    const at = (name: string) => new URL(`https://github.com${RELEASES}/download/v1.2.0/${name}`);
    expect(manifestRefused(await failure(bare.request({ protocol: 'https:', hostname: 'github.com', path: `${RELEASES}/download/v1.2.0/notes.txt` })))).toBe(true);
    expect(manifestRefused(await failure(bare.request({ protocol: 'https:', hostname: 'github.com', path: '/someone/else/file' })))).toBe(true);
    expect(manifestRefused(await failure(bare.downloadToBuffer!(at('evil.exe.blockmap'), {})))).toBe(true);
    expect(manifestRefused(await failure(bare.download!(at('evil.exe'), 'x', { sha512: 'AAAA' })))).toBe(true);
    expect(full.asked.filter((asked) => /notes|evil|someone/.test(asked))).toEqual([]);
  });

  test('a refused request fails once, and not at all once aborted (review 3, nit)', async () => {
    const errors: unknown[] = [];
    const tick = () => new Promise((resolve) => setImmediate(resolve));
    const refused = refusedRequest(new Error('refused'));
    refused.on('error', (error) => errors.push(error));
    for (let i = 0; i < 3; i += 1) await tick();
    expect(errors).toHaveLength(1);
    // Cancelled in the same tick, as abandonDownload does: no error after the abort.
    const aborted = refusedRequest(new Error('refused')) as EventEmitter & { abort: () => void; destroy: () => void };
    aborted.on('error', (error) => errors.push(error));
    aborted.abort();
    const destroyed = refusedRequest(new Error('refused')) as EventEmitter & { abort: () => void; destroy: () => void };
    destroyed.on('error', (error) => errors.push(error));
    destroyed.destroy();
    for (let i = 0; i < 3; i += 1) await tick();
    expect(errors).toHaveLength(1);
  });

  test('the feed and the manifests count only on their own host', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const executor = fakeExecutor({ ...release, 'releases.atom': atom('v1.2.0') });
    const lines: string[] = [];
    guardUpdateRequests(executor, settings('require', { log: (level, line) => lines.push(`${level} ${line}`) }));
    for (const host of ['evil.example', 'github.com.evil.example']) {
      expect(manifestRefused(await failure(executor.request({ protocol: 'https:', hostname: host, path: `${RELEASES}/download/v1.2.0/latest.yml` }))), host).toBe(true);
      expect(manifestRefused(await failure(executor.request({ protocol: 'https:', hostname: host, path: `${RELEASES}.atom` }))), host).toBe(true);
      expect(manifestRefused(await requestError(executor.createRequest({ protocol: 'https:', hostname: host, path: `${RELEASES}.atom` }, () => {}))), host).toBe(true);
    }
    expect(executor.asked).toEqual([]);
    // A test build's own feed is its origin instead.
    const local = fakeExecutor({ ...release });
    guardUpdateRequests(local, settings('require', { origin: 'http://localhost:4123' }));
    expect(await local.request({ protocol: 'http:', hostname: 'localhost', port: 4123, path: `${RELEASES}/download/v1.2.0/latest.yml` })).toBe(release['latest.yml']);
    expect(manifestRefused(await failure(local.request({ protocol: 'https:', hostname: 'github.com', path: `${RELEASES}/download/v1.2.0/latest.yml` })))).toBe(true);
  });

  test('a refusal does not outlive its check (review 2, E)', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const bad = { ...release, 'latest.yml.sig': flip(release['latest.yml.sig'], 3) };
    const executor = fakeExecutor(bad);
    const guard = guardUpdateRequests(executor, settings('require'))!;
    expect(manifestRefused(await failure(generic(executor).getLatestVersion()))).toBe(true);
    guard.startCheck();
    Object.assign(bad, release);
    expect((await generic(executor).getLatestVersion()).version).toBe('1.2.0');
  });

  test('the tag must be the version itself, not end with it (review 2, D)', async () => {
    for (const tag of ['v11.2.0', 'vv1.2.0', '1.2.0', 'v1.2.0-x']) {
      const release = await signedRelease('1.2.0', ['latest.yml']);
      const executor = fakeExecutor(release);
      guardUpdateRequests(executor, settings('require'));
      expect(manifestRefused(await failure(generic(executor, tag).getLatestVersion())), tag).toBe(true);
    }
  });

  test('a verified file counts only on its own host, and GitHub\'s download host only with its dot (review 2, C and F)', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const executor = fakeExecutor({ ...release, 'Bulwark-Setup-1.2.0-x64.exe': 'x' });
    guardUpdateRequests(executor, settings('require'));
    const updates = generic(executor);
    const [file] = updates.resolveFiles(await updates.getLatestVersion());
    const elsewhere = new URL(file.url.href.replace('https://github.com', 'https://evil.example'));
    expect(manifestRefused(await failure(executor.download(elsewhere, 'x', { sha512: file.info.sha512 })))).toBe(true);
    for (const host of ['evilgithubusercontent.com', 'githubusercontent.com.evil.example']) {
      expect(manifestRefused(await requestError(executor.createRequest({ protocol: 'https:', hostname: host, path: '/asset/1' }, () => {}))), host).toBe(true);
    }
    expect(await requestError(executor.createRequest({ protocol: 'https:', hostname: 'release-assets.githubusercontent.com', path: '/asset/1' }, () => {}))).toBeNull();
  });

  test('the next check forgets what the last one verified', async () => {
    const release = await signedRelease('1.2.0', ['latest.yml']);
    const executor = fakeExecutor({ ...release, 'Bulwark-Setup-1.2.0-x64.exe': 'x' });
    const guard = guardUpdateRequests(executor, settings('require'))!;
    const updates = generic(executor);
    const [file] = updates.resolveFiles(await updates.getLatestVersion());
    guard.startCheck();
    expect(manifestRefused(await failure(executor.download(file.url, 'x', { sha512: file.info.sha512 })))).toBe(true);
  });

  test('reads version and files the way electron-builder writes them', () => {
    expect(readManifest(manifest.toString('utf8'))).toEqual({
      version: '1.2.0',
      files: [
        { url: 'Bulwark-Setup-1.2.0-x64.exe', sha512: '4Hhkh2N5jvl3ZsEFjkSwBg8zr1q7Kf2JRwhCqzOO6tsnRIXHCcU0Dm8uEZ7Mmhhs6wfI9wJFaBwF4Q0fBdUlXQ==' },
        { url: 'Bulwark-Setup-1.2.0-arm64.exe', sha512: 'qbQ0x7Jz8f8tIQYrVYwR8hVv1dHmnFqC9sV3bW4hGkq8P1bJ2Y0wP3sM8nU1fC4tY3hGq1bS5rV0wN2mK9pL7A==' },
        { url: 'Bulwark-Setup-1.2.0-x64.exe', sha512: '4Hhkh2N5jvl3ZsEFjkSwBg8zr1q7Kf2JRwhCqzOO6tsnRIXHCcU0Dm8uEZ7Mmhhs6wfI9wJFaBwF4Q0fBdUlXQ==' },
      ],
    });
  });

  test('only manifests are named as such, by their file name', () => {
    expect(manifestNameOf({ path: `${RELEASES}/download/v1.2.0/latest.yml` })).toBe('latest.yml');
    expect(manifestNameOf({ path: '/x/latest-linux-arm64.yml?noCache=1abc' })).toBe('latest-linux-arm64.yml');
    expect(manifestNameOf({ path: `${RELEASES}.atom` })).toBeNull();
    expect(manifestNameOf({ path: '/x/Bulwark-Setup-1.2.0-x64.exe' })).toBeNull();
  });
});

test.describe('the signing script', () => {
  function run(args: string[], keyFile?: string) {
    const env = { ...process.env };
    delete env.BULWARK_UPDATE_SIGNING_KEY_FILE;
    if (keyFile !== undefined) env.BULWARK_UPDATE_SIGNING_KEY_FILE = keyFile;
    // The tags of this clone hold no pins file: nothing is pinned in the field for v1.2.0.
    const tagged = args[0] === 'keygen' ? args : [...args, '--tag', 'v1.2.0'];
    return spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sign-update-manifests.mjs'), ...tagged], { cwd: ROOT, env, encoding: 'utf8' });
  }

  function release(): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-manifests-'));
    for (const name of ['latest.yml', 'latest-mac.yml', 'beta.yml']) copyFileSync(path.join(FIXTURE, 'latest.yml'), path.join(dir, name));
    return dir;
  }

  const sigs = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.sig')).sort();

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

  test('only update manifests are signed: electron-builder.yml or any other *.yml stops it (L5)', () => {
    for (const other of ['electron-builder.yml', 'builder-debug.yml', '-x-linux.yml']) {
      const dir = release();
      try {
        copyFileSync(path.join(FIXTURE, 'latest.yml'), path.join(dir, other));
        const keyFile = path.join(dir, 'key.json');
        writeFileSync(keyFile, JSON.stringify(signer));
        const result = run([dir], keyFile);
        expect(result.status, other).toBe(1);
        expect(result.stderr).toContain(`not update manifests: ${other}`);
        expect(sigs(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  test('verify, with no key pinned in the app, says so and passes', () => {
    const dir = release();
    try {
      const result = run(['verify', dir]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('No update key is pinned anywhere: 3 manifest(s) not checked.');
      expect(result.stdout).toContain('pins: this checkout (nothing)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('with the key, every manifest gets a .sig the app accepts', async () => {
    const dir = release();
    try {
      const keyFile = path.join(dir, 'key.json');
      writeFileSync(keyFile, JSON.stringify(signer));
      const result = run([dir], keyFile);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout + result.stderr).not.toContain(signer.secretKey);
      expect(sigs(dir)).toEqual(['beta.yml.sig', 'latest-mac.yml.sig', 'latest.yml.sig']);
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
      // One line, so a CI secret holds it whole.
      expect(readFileSync(file, 'utf8').trimEnd().split('\n')).toHaveLength(1);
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

test.describe('which pins decide, read as data (review 3, M1 and M2)', () => {
  function release(names = ['latest.yml', 'latest-linux.yml']): string {
    const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-pinned-'));
    for (const name of names) copyFileSync(path.join(FIXTURE, 'latest.yml'), path.join(dir, name));
    return dir;
  }
  const quiet = () => {};
  const set = (source: string, ...keys: PinnedUpdateKey[]) => ({ source, keys });
  const pins = (field: ReturnType<typeof set>[], checkout: PinnedUpdateKey[]) => ({ field, checkout: set('this checkout', ...checkout) });
  let other: SigningKeyFile;
  let OTHER: PinnedUpdateKey;
  test.beforeAll(async () => {
    other = await newSigningKey();
    OTHER = { name: 'next', alg: other.alg, publicKey: other.publicKey };
  });

  test('a missing key is an error once anything pins one, here or in the field', async () => {
    const dir = release();
    try {
      await expect(signFolder(dir, null, pins([], [SIGNER]), quiet)).rejects.toThrow(/keys are pinned/);
      await expect(signFolder(dir, null, pins([set('v1.1.0', SIGNER)], []), quiet)).rejects.toThrow(/keys are pinned/);
      const lines: string[] = [];
      expect(await signFolder(dir, null, pins([set('v1.1.0')], []), (line) => lines.push(line))).toBe(0);
      expect(lines).toContain('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set): the update manifests go out unsigned.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a key the installs in the field do not pin signs nothing', async () => {
    const dir = release();
    try {
      await expect(signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0', PIN)], [SIGNER]), quiet)).rejects.toThrow(/not pinned by v1.1.0/);
      // Each field set must pin it: the stable installs' and the beta installs'.
      await expect(signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0', SIGNER), set('v1.2.0-beta.3', PIN)], [SIGNER]), quiet)).rejects.toThrow(/not pinned by v1.2.0-beta.3/);
      // The first signed release: nothing in the field pins anything, so this checkout decides.
      await expect(signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0')], [PIN]), quiet)).rejects.toThrow(/not pinned by this checkout/);
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('verify checks with the field, reports this checkout too, and names each failure', async () => {
    const dir = release();
    try {
      expect(await signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0', SIGNER)], [SIGNER]), quiet)).toBe(2);
      const lines: string[] = [];
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], [SIGNER]), (line) => lines.push(line), { tag: 'v1.2.0' })).toEqual([]);
      expect(lines).toEqual(['pins: v1.1.0 (run), deciding', 'pins: this checkout (run)', 'ok latest-linux.yml', '  this checkout: accepted too', 'ok latest.yml', '  this checkout: accepted too']);
      // A signature lost on the way, one for another manifest, a key the field doesn't pin, the wrong tag.
      rmSync(path.join(dir, 'latest-linux.yml.sig'));
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], [SIGNER]), quiet)).toEqual(['latest-linux.yml']);
      copyFileSync(path.join(dir, 'latest.yml.sig'), path.join(dir, 'latest-linux.yml.sig'));
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], [SIGNER]), quiet)).toEqual(['latest-linux.yml']);
      expect(await verifyFolder(dir, pins([set('v1.1.0', PIN)], [SIGNER]), quiet)).toEqual(['latest-linux.yml', 'latest.yml']);
      rmSync(path.join(dir, 'latest-linux.yml'));
      rmSync(path.join(dir, 'latest-linux.yml.sig'));
      const said: string[] = [];
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], []), (line) => said.push(line), { tag: 'v1.3.0' })).toEqual(['latest.yml']);
      expect(said).toContain('REFUSED latest.yml: it says version "1.2.0", but the release\'s tag is v1.3.0');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a stolen key: one release signed with it pins only the new key, then the new key signs', async () => {
    // Installs run v1.1.0, which pins the stolen key (run). v1.2.0 pins only the new key (next).
    const dir = release(['latest.yml']);
    try {
      const lines: string[] = [];
      expect(await signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0', SIGNER)], [OTHER]), (line) => lines.push(line))).toBe(1);
      expect(lines.some((line) => line.startsWith("WARNING: this checkout (next) doesn't pin the signing key"))).toBe(true);
      // What an install that pins only the old key does with it: takes it.
      const manifest = readFileSync(path.join(dir, 'latest.yml'));
      const signature = readFileSync(path.join(dir, 'latest.yml.sig'), 'utf8');
      expect(await checkManifest({ mode: 'require', keys: [SIGNER], fileName: 'latest.yml', manifest, signature })).toMatchObject({ ok: true });
      const said: string[] = [];
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], [OTHER]), (line) => said.push(line), { tag: 'v1.2.0' })).toEqual([]);
      expect(said.join('\n')).toContain("this checkout: not accepted");
      // The new key can't sign that release: the field doesn't know it yet.
      await expect(signFolder(dir, JSON.stringify(other), pins([set('v1.1.0', SIGNER)], [OTHER]), quiet)).rejects.toThrow(/not pinned by v1.1.0/);
      // v1.3.0: installs now run v1.2.0, which pins only the new key. It signs; the stolen one can't.
      expect(await signFolder(dir, JSON.stringify(other), pins([set('v1.2.0', OTHER)], [OTHER]), quiet)).toBe(1);
      expect(await checkManifest({ mode: 'require', keys: [OTHER], fileName: 'latest.yml', manifest, signature: readFileSync(path.join(dir, 'latest.yml.sig'), 'utf8') })).toMatchObject({ ok: true });
      await expect(signFolder(dir, JSON.stringify(signer), pins([set('v1.2.0', OTHER)], [OTHER]), quiet)).rejects.toThrow(/not pinned by v1.2.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a rotation: pin the next key next to the current one, then sign with it, then drop the old one', async () => {
    const dir = release(['latest.yml']);
    try {
      // v1.2.0 pins both, signed with the current key: installs on v1.1.0 (current only) take it.
      expect(await signFolder(dir, JSON.stringify(signer), pins([set('v1.1.0', SIGNER)], [SIGNER, OTHER]), quiet)).toBe(1);
      expect(await verifyFolder(dir, pins([set('v1.1.0', SIGNER)], [SIGNER, OTHER]), quiet, { tag: 'v1.2.0' })).toEqual([]);
      // v1.3.0 signed with the next key: installs on v1.2.0 pin both, so they take it.
      expect(await signFolder(dir, JSON.stringify(other), pins([set('v1.2.0', SIGNER, OTHER)], [SIGNER, OTHER]), quiet)).toBe(1);
      // v1.4.0 pins only the next key and is signed with it.
      expect(await signFolder(dir, JSON.stringify(other), pins([set('v1.3.0', SIGNER, OTHER)], [OTHER]), quiet)).toBe(1);
      // Signing v1.3.0 with the next key before any release pinned it would have been refused.
      await expect(signFolder(dir, JSON.stringify(other), pins([set('v1.1.0', SIGNER)], [SIGNER, OTHER]), quiet)).rejects.toThrow(/not pinned by v1.1.0/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the field is the newest stable and the newest release before this one, by version', () => {
    const tags = ['v1.0.0', 'v1.1.0-beta.1', 'v1.1.0-beta.2', 'v1.1.0', 'v1.2.0-beta.1', 'v1.10.0-beta.1', 'v2.0.0', 'nightly', 'v1.1.0-rc.1'];
    expect(previousTags(tags, 'v1.1.0')).toEqual(['v1.0.0', 'v1.1.0-rc.1']);
    expect(previousTags(tags, 'v1.2.0-beta.2')).toEqual(['v1.1.0', 'v1.2.0-beta.1']);
    expect(previousTags(tags, 'v1.2.0')).toEqual(['v1.1.0', 'v1.2.0-beta.1']);
    expect(previousTags(tags, 'v1.10.0-beta.1')).toEqual(['v1.1.0', 'v1.2.0-beta.1']);
    expect(previousTags(tags, 'v2.0.1')).toEqual(['v2.0.0']);
    // A rerun: its own tag exists already and doesn't count.
    expect(previousTags(tags, 'v2.0.0')).toEqual(['v1.1.0', 'v1.10.0-beta.1']);
    // The first release of all.
    expect(previousTags(tags, 'v0.9.0')).toEqual([]);
  });

  test("the field's pins come from the earlier tags' pins files, as data, in a real git clone", () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'bulwark-pins-repo-'));
    try {
      const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      run('init', '-q');
      run('config', 'user.email', 'test@example.invalid');
      run('config', 'user.name', 'test');
      writeFileSync(path.join(repo, 'README'), 'x');
      run('add', '.');
      run('commit', '-qm', 'before pins');
      run('tag', 'v1.0.0');
      mkdirSync(path.join(repo, 'src', 'main'), { recursive: true });
      writeFileSync(path.join(repo, PINS_PATH), JSON.stringify({ mode: 'check-when-present', keys: [SIGNER] }));
      run('add', '.');
      run('commit', '-qm', 'pin');
      run('tag', 'v1.1.0-beta.1');
      const inRepo: Git = (args) => {
        try {
          return execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        } catch {
          return null;
        }
      };
      expect(fieldPins('v1.1.0', inRepo)).toEqual([
        { source: 'v1.0.0 (no pins file: pins nothing)', keys: [] },
        { source: `v1.1.0-beta.1:${PINS_PATH}`, keys: [SIGNER] },
      ]);
      // A tag whose pins file isn't strictly what it must be stops it.
      writeFileSync(path.join(repo, PINS_PATH), JSON.stringify({ mode: 'require', keys: [SIGNER], extra: true }));
      run('commit', '-qam', 'bad');
      run('tag', 'v1.1.0');
      expect(() => fieldPins('v1.2.0', inRepo)).toThrow(/members it may not have: extra/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('each build job may supply only its own manifests, and each name once (review 3, L2)', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'bulwark-collect-'));
    const layout = (files: Record<string, readonly string[]>) => {
      const input = mkdtempSync(path.join(root, 'in-'));
      for (const [artifact, names] of Object.entries(files)) {
        mkdirSync(path.join(input, artifact));
        for (const name of names) writeFileSync(path.join(input, artifact, name), `${artifact} ${name}`);
      }
      return input;
    };
    const out = () => path.join(mkdtempSync(path.join(root, 'out-')), 'manifests');
    try {
      const good = layout({ 'manifests-windows': ['latest.yml'], 'manifests-macos': ['latest-mac.yml'], 'manifests-linux-x64': ['latest-linux.yml', 'beta-linux.yml'], 'manifests-linux-arm64': ['latest-linux-arm64.yml'] });
      const target = out();
      expect(collectManifests(good, target, () => {})).toEqual(['beta-linux.yml', 'latest-linux-arm64.yml', 'latest-linux.yml', 'latest-mac.yml', 'latest.yml']);
      expect(readFileSync(path.join(target, 'latest.yml'), 'utf8')).toBe('manifests-windows latest.yml');
      for (const [files, why] of [
        [{ 'manifests-windows': ['latest.yml'], 'manifests-linux-arm64': ['latest.yml'] }, /manifests-linux-arm64 may supply only/],
        [{ 'manifests-linux-x64': ['latest-linux-arm64.yml'] }, /may supply only latest-linux.yml/],
        [{ 'manifests-windows': ['latest.yml', 'latest.yml.sig'] }, /not latest.yml.sig/],
        [{ 'manifests-windows': ['electron-builder.yml'] }, /not electron-builder.yml/],
        [{ 'manifests-other': ['latest.yml'] }, /not the manifests of a build job this knows/],
        [{}, /holds no manifests/],
      ] as const) {
        expect(() => collectManifests(layout(files), out(), () => {}), JSON.stringify(files)).toThrow(why);
      }
      // A name from two jobs: none can, by the table, but a table that let it would still stop here.
      const twice = layout({ 'manifests-windows': ['latest.yml'] });
      mkdirSync(path.join(twice, 'manifests-macos'));
      expect(() => collectManifests(twice, out(), () => {})).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('offline, only the manifests the release run recorded are signed (review 3, L4)', async () => {
    const dir = release(['latest.yml', 'latest-mac.yml']);
    try {
      const hash = (name: string) => createHash('sha256').update(readFileSync(path.join(dir, name))).digest('hex');
      const list = `${hash('latest.yml')}  latest.yml\n${hash('latest-mac.yml')}  latest-mac.yml\n${'0'.repeat(64)}  latest.yml.sig\n`;
      expect(() => checkExpected(dir, list)).not.toThrow();
      // Git Bash's own sha256sum lines (binary marker) read the same.
      expect(() => checkExpected(dir, list.replace(/  /g, ' *'))).not.toThrow();
      // The draft's manifest changed after the run.
      writeFileSync(path.join(dir, 'latest-mac.yml'), 'version: 9.9.9\n');
      await expect(signFolder(dir, JSON.stringify(signer), pins([], [SIGNER]), quiet, { expect: list })).rejects.toThrow(/latest-mac.yml is not the file the release run recorded/);
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig'))).toEqual([]);
      // One added, one missing, a line that isn't one.
      expect(() => checkExpected(dir, `${hash('latest.yml')}  latest.yml\n`)).toThrow(/not the ones the release run recorded/);
      expect(() => checkExpected(dir, `${list}rm -rf /\n`)).toThrow(/isn't a sha256sum line/);
      // From the command line: refused, nothing signed; with the right list, signed.
      const keyFile = path.join(dir, 'key.json');
      writeFileSync(keyFile, JSON.stringify(signer));
      writeFileSync(path.join(dir, 'list'), list);
      const script = path.join(ROOT, 'scripts', 'sign-update-manifests.mjs');
      const sign = () => spawnSync(process.execPath, [script, 'sign', dir, '--tag', 'v1.2.0', '--expect', path.join(dir, 'list')], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, BULWARK_UPDATE_SIGNING_KEY_FILE: keyFile } });
      let result = sign();
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is not the file the release run recorded');
      copyFileSync(path.join(FIXTURE, 'latest.yml'), path.join(dir, 'latest-mac.yml'));
      result = sign();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('The manifests are the ones the release run recorded.');
      expect(readdirSync(dir).filter((name) => name.endsWith('.sig')).sort()).toEqual(['latest-mac.yml.sig', 'latest.yml.sig']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('one strict reader: no byte order mark, no member twice, the shipped file reads (review 4, L1)', () => {
    expect(UPDATE_PINS_PROBLEM).toBeNull();
    const text = JSON.stringify({ mode: 'require', keys: [SIGNER] });
    expect(parsePinsText(text, 'x')).toEqual({ mode: 'require', keys: [SIGNER] });
    expect(strictJson('{"a":[1,2.5e3,"x\\"y",true,null,{}],"b":{"c":-0}}')).toEqual(JSON.parse('{"a":[1,2.5e3,"x\\"y",true,null,{}],"b":{"c":-0}}'));
    expect(() => parsePinsText(`\ufeff${text}`, 'x')).toThrow(/byte order mark/);
    expect(() => parsePinsText('{"mode":"require","mode":"check-when-present","keys":[]}', 'x')).toThrow(/the member "mode" twice/);
    expect(() => parsePinsText(`{"mode":"require","keys":[{"name":"a","name":"b","alg":"${SIGNER.alg}","publicKey":"${SIGNER.publicKey}"}]}`, 'x')).toThrow(/the member "name" twice/);
    expect(() => parsePinsText('{"mode":"require","keys":[],"__proto__":{}}', 'x')).toThrow(/members it may not have: __proto__/);
    expect(() => parsePinsText('{"mode":"require","keys":[]} x', 'x')).toThrow(/more after the value/);
    expect(() => parsePinsText('{"mode":"require","keys":[],}', 'x')).toThrow(/not strict JSON/);
    // The build checks the file with this reader before it puts it in, and fails on a refusal.
    const build = readFileSync(path.join(ROOT, 'build.mjs'), 'utf8').replace(/\r\n/g, '\n');
    expect(build).toContain("reader.parsePinsText(pinsText, 'src/main/update-pins.json');");
    expect(build).toContain('__BULWARK_UPDATE_PINS__: JSON.stringify(pinsText)');
    expect(build).toMatch(/catch \(error\) \{\n\s+console\.error\(`The update keys can't be built in: \$\{error\.message\}`\);\n\s+process\.exit\(1\);/);
  });

  test('a pins file is parsed strictly, as data', () => {
    const good = { mode: 'require', keys: [SIGNER] };
    expect(parsePins(good, 'x')).toEqual(good);
    for (const [bad, why] of [
      [{ ...good, comment: 'x' }, /members it may not have/],
      [{ keys: [] }, /lacks mode/],
      [{ mode: 'strict', keys: [] }, /mode is/],
      [{ mode: 'require', keys: [SIGNER, PIN, { ...PIN, name: 'three' }] }, /at most 2/],
      [{ mode: 'require', keys: [{ ...SIGNER, extra: 1 }] }, /members it may not have/],
      [{ mode: 'require', keys: [{ ...SIGNER, name: 'has space' }] }, /name/],
      [{ mode: 'require', keys: [{ ...SIGNER, alg: 'ML DSA' }] }, /alg/],
      [{ mode: 'require', keys: [{ ...SIGNER, publicKey: 'A'.repeat(5000) }] }, /publicKey/],
      [{ mode: 'require', keys: [SIGNER, SIGNER] }, /same name/],
      [[], /not a JSON object/],
    ] as const) {
      expect(() => parsePins(bad, 'x'), JSON.stringify(bad).slice(0, 60)).toThrow(why);
    }
    expect(() => pinsFromText(' '.repeat(17 * 1024) + '{}', 'big')).toThrow(/larger than/);
    expect(() => pinsFromText('export const UPDATE_KEYS = []', 'code')).toThrow(/not strict JSON/);
  });

  test('the command line reads --pins as JSON only and never runs it', () => {
    const dir = release(['latest.yml']);
    try {
      const marker = path.join(dir, 'ran');
      const code = path.join(dir, 'pins.ts');
      writeFileSync(code, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'x');\nexport const UPDATE_KEYS = [];\n`);
      const script = path.join(ROOT, 'scripts', 'sign-update-manifests.mjs');
      const cli = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8' });
      let result = cli('verify', dir, '--tag', 'v1.2.0', '--pins', code);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain('is not strict JSON');
      expect(existsSync(marker)).toBe(false);
      // A JSON pins file decides in place of the tags, and says so.
      const json = path.join(dir, 'pins.json');
      writeFileSync(json, JSON.stringify({ mode: 'require', keys: [SIGNER] }));
      result = cli('verify', dir, '--tag', 'v1.2.0', '--pins', json);
      expect(result.status).toBe(1);
      expect(result.stdout).toContain(`pins: ${json} (run), deciding`);
      expect(result.stdout).toContain('pins: this checkout (nothing)');
      result = cli('pinned', '--tag', 'v1.2.0', '--pins', json);
      expect(result.stdout.trim()).toBe(String(1 + UPDATE_KEYS.length));
      expect(cli('pinned', '--tag', 'v1.2.0').stdout.trim()).toBe(String(UPDATE_KEYS.length));
      expect(cli('pinned').status).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
