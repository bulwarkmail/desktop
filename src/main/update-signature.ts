/**
 * Signatures on update manifests, both ends: scripts/sign-update-manifests.mjs signs with this
 * module, and the app checks with it (update-keys.ts says how strictly). Built on its own into
 * dist/update-check.cjs, which updater.ts loads only when a key is pinned.
 *
 * `<manifest>.sig` is JSON: `{ "v": 1, "alg": "mldsa65-ed25519", "signature": "<base64>" }`.
 * The signature is the webmail's composite (src/main/pqc, RFC 10073 MLDSA65-Ed25519, both
 * halves must verify) under the context `bulwark-desktop-update-manifest-v1`, over
 *
 *   UTF-8(manifest file name) || "\n" || the manifest's bytes
 *
 * The file name is in the signed bytes so a signature can't be moved to another manifest of the
 * same release: latest.yml's to latest-mac.yml, or latest.yml's to the beta.yml a prerelease
 * also has. Across releases the manifest's own `version` binds it: it must be the tag the
 * manifest was fetched under (guardUpdateRequests), a stable copy never takes a prerelease
 * version, and an older version is never installed without the user's yes (update-rules.ts
 * judgeFeedVersion, acceptDownload). Members of the `.sig` this version doesn't know are ignored,
 * so a later format can add some under the same `v`. A `.sig` over 16 KB is refused unread.
 */

import { EventEmitter } from 'node:events';
import { fromBase64, toBase64, concatBytes, utf8 } from './pqc/bytes';
import { ALG_MLDSA65_ED25519, SIGNATURE_CONTEXTS } from './pqc/ids';
import { compositePublicKey, isAcceptableCompositePublicKey, signComposite, verifyComposite } from './pqc/signature';
import type { PinnedUpdateKey, UpdateSignatureMode } from './update-pins';
import { MANIFEST_REFUSED } from './update-rules';

export const MANIFEST_SIGNATURE_VERSION = 1;
const CONTEXT = SIGNATURE_CONTEXTS.desktopUpdateManifest;

/** What electron-updater fetches as a manifest: the last path segment of a request. */
export const MANIFEST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.yml$/;

/** The manifests electron-builder writes for our targets and channels: all the signing script signs. */
export const RELEASE_MANIFEST_NAME = /^(latest|beta|rc|alpha)(-mac|-linux(-arm64)?)?\.yml$/;

const MAX_SIGNATURE_FILE = 16 * 1024;

/** The bytes a signature covers. */
export function manifestMessage(fileName: string, manifest: Uint8Array): Uint8Array {
  if (!MANIFEST_NAME.test(fileName)) throw new TypeError(`${JSON.stringify(fileName)} is not a manifest file name`);
  return concatBytes(utf8(`${fileName}\n`), manifest);
}

/** The text of `<fileName>.sig`. */
export async function signManifest(secretKey: Uint8Array, fileName: string, manifest: Uint8Array): Promise<string> {
  const signature = await signComposite(secretKey, manifestMessage(fileName, manifest), CONTEXT);
  return `${JSON.stringify({ v: MANIFEST_SIGNATURE_VERSION, alg: ALG_MLDSA65_ED25519, signature: toBase64(signature) })}\n`;
}

/** A signing key file's contents: the algorithm id travels with the key. */
export interface SigningKeyFile {
  alg: typeof ALG_MLDSA65_ED25519;
  /** ML-DSA-65 seed || Ed25519 private key, 64 bytes, base64. */
  secretKey: string;
  /** For the person who pins it: what the secret key gives. */
  publicKey: string;
}

export async function newSigningKey(): Promise<SigningKeyFile> {
  const secretKey = crypto.getRandomValues(new Uint8Array(64));
  return { alg: ALG_MLDSA65_ED25519, secretKey: toBase64(secretKey), publicKey: toBase64(await compositePublicKey(secretKey)) };
}

/** The secret key from a key file's text. Throws, saying why, for anything else. */
export async function readSigningKey(text: string): Promise<{ secretKey: Uint8Array; publicKey: string }> {
  let file: Partial<SigningKeyFile>;
  try {
    file = JSON.parse(text) as Partial<SigningKeyFile>;
  } catch {
    throw new Error('The signing key file is not JSON');
  }
  if (!file || typeof file !== 'object') throw new Error('The signing key file is not a JSON object');
  if (file.alg !== ALG_MLDSA65_ED25519) throw new Error(`The signing key's algorithm is ${JSON.stringify(file.alg)}, not ${ALG_MLDSA65_ED25519}`);
  const secretKey = fromBase64(String(file.secretKey ?? ''));
  if (secretKey.length !== 64) throw new Error('The signing key is not 64 bytes');
  const publicKey = toBase64(await compositePublicKey(secretKey));
  if (file.publicKey !== undefined && file.publicKey !== publicKey) throw new Error("The key file's publicKey is not the secret key's");
  return { secretKey, publicKey };
}

export type ManifestVerdict =
  | { ok: true; /** Which pinned key verified; none when unchecked. */ key?: string; note: string }
  | { ok: false; reason: string };

export interface ManifestCheck {
  mode: UpdateSignatureMode;
  keys: readonly PinnedUpdateKey[];
  fileName: string;
  manifest: Uint8Array;
  /** The `.sig` file's text, or null when the release has none. */
  signature: string | null;
}

/** Whether electron-updater may act on a manifest. */
export async function checkManifest({ mode, keys, fileName, manifest, signature }: ManifestCheck): Promise<ManifestVerdict> {
  if (keys.length === 0) return { ok: true, note: 'no update key pinned, not checked' };
  if (!MANIFEST_NAME.test(fileName)) return { ok: false, reason: `${JSON.stringify(fileName)} is not a manifest file name` };
  if (signature === null) {
    return mode === 'require'
      ? { ok: false, reason: `${fileName} has no signature (${fileName}.sig is missing from the release)` }
      : { ok: true, note: `${fileName} has no signature, accepted until signatures are required` };
  }
  if (signature.length > MAX_SIGNATURE_FILE) return { ok: false, reason: `${fileName}.sig is larger than a signature can be` };
  let parsed: { v?: unknown; alg?: unknown; signature?: unknown };
  try {
    parsed = JSON.parse(signature) as typeof parsed;
  } catch {
    return { ok: false, reason: `${fileName}.sig is not JSON` };
  }
  if (!parsed || typeof parsed !== 'object') return { ok: false, reason: `${fileName}.sig is not a JSON object` };
  if (parsed.v !== MANIFEST_SIGNATURE_VERSION) return { ok: false, reason: `${fileName}.sig has format version ${JSON.stringify(parsed.v)}, this app reads ${MANIFEST_SIGNATURE_VERSION}` };
  // An id this build doesn't know is refused, never read as another scheme.
  if (parsed.alg !== ALG_MLDSA65_ED25519) return { ok: false, reason: `${fileName}.sig uses the algorithm ${JSON.stringify(parsed.alg)}, which this app doesn't accept` };
  let bytes: Uint8Array;
  try {
    bytes = fromBase64(String(parsed.signature));
  } catch {
    return { ok: false, reason: `${fileName}.sig's signature is not canonical base64` };
  }
  const message = manifestMessage(fileName, manifest);
  for (const key of keys) {
    if (key.alg !== ALG_MLDSA65_ED25519) continue;
    let publicKey: Uint8Array;
    try {
      publicKey = fromBase64(key.publicKey);
    } catch {
      continue;
    }
    if (await verifyComposite(publicKey, message, bytes, CONTEXT)) return { ok: true, key: key.name, note: `${fileName} is signed with the key ${key.name}` };
  }
  return { ok: false, reason: `${fileName}'s signature doesn't verify with ${keys.length === 1 ? 'the pinned key' : 'any pinned key'}` };
}

/** Whether a pin would ever verify: the build checks its list with this (test/update-signature-unit.spec.ts). */
export async function isUsablePin(key: PinnedUpdateKey): Promise<boolean> {
  if (key.alg !== ALG_MLDSA65_ED25519 || !key.name) return false;
  try {
    return await isAcceptableCompositePublicKey(fromBase64(key.publicKey));
  } catch {
    return false;
  }
}

/** builder-util-runtime's request options, as far as this reads and copies them. */
export interface UpdateRequestOptions {
  protocol?: string | null;
  hostname?: string | null;
  host?: string | null;
  port?: string | number | null;
  path?: string | null;
  headers?: Record<string, unknown> | null;
  [other: string]: unknown;
}

/**
 * electron-updater's HTTP executor. `request` reads the feed and the manifests, `download` the
 * installer, `downloadToBuffer` the blockmaps, and `createRequest` is under all three and also
 * makes the differential download's range requests.
 */
export interface UpdateExecutor {
  request(options: UpdateRequestOptions, cancellationToken?: unknown, data?: unknown): Promise<string | null | undefined>;
  download?(url: URL, destination: string, options: { sha512?: string | null; [other: string]: unknown }): Promise<string>;
  downloadToBuffer?(url: URL, options: { [other: string]: unknown }): Promise<Buffer>;
  createRequest?(options: UpdateRequestOptions, callback: (response: unknown) => void): unknown;
}

function urlOf(options: UpdateRequestOptions): URL | null {
  try {
    const host = options.hostname ?? options.host ?? '';
    const port = options.port ? `:${options.port}` : '';
    return new URL(`${options.protocol ?? 'https:'}//${host}${port}${options.path ?? '/'}`);
  } catch {
    return null;
  }
}

/** A request's place, without query or fragment: what the lists below compare. */
function placeOf(url: URL): string {
  return `${url.host.toLowerCase()}${url.pathname}`;
}

function decodedSegment(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** The manifest's file name, when a request fetches one by its name alone. */
export function manifestNameOf(options: UpdateRequestOptions): string | null {
  const pathname = String(options.path ?? '').split(/[?#]/)[0];
  const last = decodedSegment(pathname.slice(pathname.lastIndexOf('/') + 1));
  return last && MANIFEST_NAME.test(last) ? last : null;
}

/**
 * The manifest names this copy can ask for: the channels the app follows (stable is `latest`;
 * beta also reads `beta` and `rc` releases) with electron-updater's platform suffix
 * (Provider.getChannelFilePrefix).
 */
export function expectedManifestNames(platform: string, arch: string): string[] {
  const suffix = platform === 'linux' ? `-linux${arch === 'x64' ? '' : `-${arch}`}` : platform === 'darwin' ? '-mac' : '';
  return ['latest', 'beta', 'rc'].map((channel) => `${channel}${suffix}.yml`);
}

function unquote(value: string): string {
  const text = value.trim();
  return /^(['"]).*\1$/.test(text) ? text.slice(1, -1) : text;
}

/** `version` and the files with their sha512, as electron-builder writes a manifest. Anything else reads as nothing. */
export function readManifest(text: string): { version: string | null; files: { url: string; sha512: string }[] } {
  let version: string | null = null;
  const files: { url: string; sha512: string }[] = [];
  let current: { url: string; sha512?: string } | null = null;
  let topPath: string | null = null;
  let topSha: string | null = null;
  const close = () => {
    if (current?.sha512) files.push({ url: current.url, sha512: current.sha512 });
    current = null;
  };
  for (const line of text.split(/\r?\n/)) {
    let match: RegExpExecArray | null;
    if ((match = /^\s*-\s+url:\s*(.+)$/.exec(line))) {
      close();
      current = { url: unquote(match[1]) };
    } else if (current && (match = /^\s+sha512:\s*(.+)$/.exec(line))) {
      current.sha512 = unquote(match[1]);
    } else if (/^\S/.test(line)) {
      close();
      if ((match = /^version:\s*(.+)$/.exec(line))) version = unquote(match[1]);
      else if ((match = /^path:\s*(.+)$/.exec(line))) topPath = unquote(match[1]);
      else if ((match = /^sha512:\s*(.+)$/.exec(line))) topSha = unquote(match[1]);
    }
  }
  close();
  if (topPath && topSha) files.push({ url: topPath, sha512: topSha });
  return { version, files };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 404;
}

/** The error a refused update fails the check or the download with: update-rules.ts manifestRefused knows it. */
export function manifestRefusal(reason: string, recoverable = false): Error {
  return Object.assign(new Error(`Update refused: ${reason}.${recoverable ? '' : ' Nothing was downloaded.'}`), { code: MANIFEST_REFUSED });
}

/**
 * A request that was never sent and fails with `error` once its caller has had the chance to
 * listen, as a request that loses its connection does, and only once. Aborted or destroyed
 * before that, it stays quiet, as an aborted request does: whoever aborted it reports why. Its
 * other methods do nothing.
 */
export function refusedRequest(error: Error): EventEmitter {
  const request = new EventEmitter();
  let ended = false;
  for (const name of ['end', 'write', 'setHeader', 'removeHeader', 'followRedirect', 'setTimeout']) {
    (request as unknown as Record<string, () => EventEmitter>)[name] = () => request;
  }
  for (const name of ['abort', 'destroy']) {
    (request as unknown as Record<string, () => EventEmitter>)[name] = () => {
      ended = true;
      return request;
    };
  }
  setImmediate(() => {
    if (ended) return;
    ended = true;
    // With nobody listening, an `error` event would throw: the refusal is logged already.
    if (request.listenerCount('error') > 0) request.emit('error', error);
  });
  return request;
}

export interface UpdateGuardSettings {
  mode: UpdateSignatureMode;
  keys: readonly PinnedUpdateKey[];
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** The GitHub repository updates come from. */
  owner: string;
  repo: string;
  /** What electron-updater picks the manifest name by. */
  platform: string;
  arch: string;
  /** The running version: the differential download fetches its blockmap too. */
  currentVersion: string;
  /** Where the feed and the manifests are: GitHub, or a test build's own feed. */
  origin?: string;
}

export interface UpdateGuard {
  /** Forgets what earlier checks verified: call it before each check. */
  startCheck(): void;
}

/**
 * Once a key is pinned, electron-updater's executor answers only the requests this can name,
 * and refuses and logs every other one:
 *
 * - the releases feed and GitHub's "latest release" (`request`);
 * - a manifest of a name this copy expects (expectedManifestNames), under
 *   `/releases/download/<tag>/`, which must pass checkManifest on the bytes electron-updater
 *   then parses and say the tag's version; and its `.sig`;
 * - a download of a file a manifest verified in this check names, with that manifest's sha512
 *   (`download`);
 * - the new and the running version's blockmap of such a file (`downloadToBuffer`);
 * - underneath all of them (`createRequest`): the places above, the differential download's range
 *   requests to a verified file, and the hops GitHub redirects downloads to on
 *   `*.githubusercontent.com` (updater.ts lets no other host through, on any hop). Downloads and
 *   blockmaps follow a redirect with a new request, which comes through here. The differential
 *   download's single-range requests follow theirs on the same request (`followRedirect`), which
 *   is checked here as well. Requests that let Electron follow by itself (the feed, the
 *   manifests, and a multi-range request, which neither provider the app uses ever sends) are
 *   seen only by the session's host filter; what they return is checked, the manifests by their
 *   signature and every byte of a download by the verified sha512.
 *
 * The feed and the manifests are matched with their origin (`origin`, GitHub by default), the
 * files with their host. A refusal under `createRequest` happens inside electron-updater's
 * redirect listener, where a throw would reach no one: it gives a request that fails with the
 * refusal instead, which electron-updater's error handler passes to the download's promise.
 *
 * A refusal fails electron-updater's check or download, so nothing installs. GitHubProvider
 * reads a prerelease's own manifest first and falls back to `latest.yml` on any error: a
 * refusal earlier in the same check is thrown again then, so it can't fall back quietly.
 * Only a 404 counts as a missing `.sig`; any other failure fetching it fails the check, which
 * the next one tries again. With no key pinned it changes nothing and gives null.
 */
export function guardUpdateRequests(executor: UpdateExecutor, settings: UpdateGuardSettings): UpdateGuard | null {
  const { mode, keys, log, owner, repo } = settings;
  if (keys.length === 0) return null;
  const origin = new URL(settings.origin ?? 'https://github.com').origin;
  const base = `/${owner}/${repo}`;
  const feeds = new Set([`${base}/releases.atom`, `${base}/releases/latest`, `/api/v3/repos/${owner}/${repo}/releases/latest`]);
  const downloadPath = new RegExp(`^${escapeRegExp(base)}/releases/download/([^/]+)/([^/]+)$`);
  const expected = new Set(expectedManifestNames(settings.platform, settings.arch));

  /** Manifests and their signatures asked for in this check. */
  let manifests = new Set<string>();
  /** Files verified manifests name, with their sha512. */
  let files = new Map<string, string>();
  let blockmaps = new Set<string>();
  let refusal: Error | null = null;

  /** Logs the refusal and remembers it for the rest of this check. */
  /**
   * Logs the refusal and remembers it for the rest of this check. A recoverable one (a blockmap, a
   * redirect hop, a range request) may only end the differential download: electron-updater then
   * downloads the whole installer, so the log doesn't say nothing came down.
   */
  const refusalOf = (reason: string, recoverable = false): Error => {
    const error = manifestRefusal(reason, recoverable);
    log('error', recoverable
      ? `Update request refused: ${reason}. electron-updater may download the whole installer instead, which is checked the same way; if that is refused too, nothing is installed.`
      : `Update refused: ${reason}. Nothing was downloaded; this version keeps running.`);
    refusal ??= error;
    return error;
  };
  const refuse = (reason: string): never => {
    throw refusalOf(reason);
  };
  const isFeed = (url: URL) => url.origin === origin && feeds.has(url.pathname);
  /** A place this check may reach, on any hop. */
  const known = (url: URL) => {
    const place = placeOf(url);
    return isFeed(url) || manifests.has(place) || files.has(place) || blockmaps.has(place) || url.hostname.toLowerCase().endsWith('.githubusercontent.com');
  };

  /**
   * A request that follows a redirect itself (`followRedirect`, after its `redirect` event) goes
   * only where this check may: anywhere else, it is aborted and fails with the refusal.
   */
  const guardFollowRedirect = (request: unknown): unknown => {
    const target = request as { prependListener?: EventEmitter['prependListener']; followRedirect?: () => void; abort?: () => void; emit?: EventEmitter['emit']; listenerCount?: EventEmitter['listenerCount'] };
    if (typeof target?.followRedirect !== 'function' || typeof target.prependListener !== 'function') return request;
    let next: string | null = null;
    target.prependListener('redirect', (...args: unknown[]) => {
      next = typeof args[2] === 'string' ? args[2] : null;
    });
    const follow = target.followRedirect.bind(target);
    target.followRedirect = () => {
      let url: URL | null = null;
      try {
        url = next === null ? null : new URL(next);
      } catch {
        url = null;
      }
      if (url && known(url)) return follow();
      const error = refusalOf(`a redirect to ${next ?? 'nowhere'} is not one the updater follows`, true);
      // Not followed: the request ends here, so nothing of it keeps running (Electron would also
      // cancel a manual redirect nobody follows, but only on its own schedule).
      target.abort?.();
      setImmediate(() => {
        // With nobody listening, an `error` event would throw: the refusal is logged already.
        if ((target.listenerCount?.('error') ?? 0) > 0) target.emit?.('error', error);
      });
    };
    return request;
  };

  const record = (manifestUrl: URL, text: string, version: string) => {
    for (const file of readManifest(text).files) {
      let url: URL;
      try {
        url = /^[a-z][a-z0-9+.-]*:/i.test(file.url) ? new URL(file.url) : new URL(file.url.replace(/ /g, '-'), manifestUrl);
      } catch {
        continue;
      }
      files.set(placeOf(url), file.sha512);
      // electron-updater's getBlockMapFiles: the new file's, and the running version's by name.
      blockmaps.add(`${placeOf(url)}.blockmap`);
      const old = new URL(url.href);
      old.pathname = url.pathname.replace(new RegExp(escapeRegExp(version), 'g'), settings.currentVersion);
      blockmaps.add(`${placeOf(old)}.blockmap`);
    }
  };

  const request = executor.request.bind(executor);
  executor.request = async (options, cancellationToken, data) => {
    const url = urlOf(options);
    if (!url) return refuse(`a request without an address (${JSON.stringify(options.path ?? null)})`);
    if (isFeed(url)) return request(options, cancellationToken, data);
    const match = url.origin === origin ? downloadPath.exec(url.pathname) : null;
    const tag = match ? decodedSegment(match[1]) : null;
    const name = match ? decodedSegment(match[2]) : null;
    if (!match || tag === null || name === null || !name.endsWith('.yml')) return refuse(`${url.href} is not a request the updater makes`);
    if (!expected.has(name)) {
      // GitHubProvider falls back to latest*.yml after this: the refusal stands for the whole check.
      return refuse(`${url.href} is not an update manifest for this system (${[...expected].join(', ')})`);
    }
    try {
      return await checked(url, options, tag, name, cancellationToken, data);
    } catch (error) {
      // A refusal earlier in this check outlives whatever GitHubProvider fell back to.
      throw refusal ?? error;
    }
  };

  const checked = async (url: URL, options: UpdateRequestOptions, tag: string, name: string, cancellationToken: unknown, data: unknown) => {
    const sigOptions: UpdateRequestOptions = { ...options, headers: options.headers ? { ...options.headers } : options.headers, path: String(options.path).replace(/^([^?#]*)/, '$1.sig') };
    manifests.add(placeOf(url));
    manifests.add(`${placeOf(url)}.sig`);
    const body = await request(options, cancellationToken, data);
    let signature: string | null;
    try {
      signature = (await request(sigOptions, cancellationToken)) ?? '';
    } catch (error) {
      if (!isNotFound(error)) {
        log('warn', `${name}.sig could not be fetched, so this check fails: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
      signature = null;
    }
    const text = body ?? '';
    const verdict = await checkManifest({ mode, keys, fileName: name, manifest: utf8(text), signature });
    if (!verdict.ok) return refuse(verdict.reason);
    // The signed version must be the release's own, so an old manifest can't stand in under a new tag.
    const { version } = readManifest(text);
    if (!version || tag !== `v${version}`) return refuse(`${name} says version ${JSON.stringify(version)}, but was published under the tag ${tag}`);
    log(verdict.key ? 'info' : 'warn', verdict.note);
    if (refusal) throw refusal;
    record(url, text, version);
    return body;
  };

  if (executor.download) {
    const download = executor.download.bind(executor);
    executor.download = async (url, destination, options) => {
      const sha512 = files.get(placeOf(url));
      if (!sha512) return refuse(`${url.href} is not a file a verified manifest names`);
      if (options.sha512 !== sha512) return refuse(`${url.href} was asked for with another checksum than its manifest's`);
      return download(url, destination, options);
    };
  }
  if (executor.downloadToBuffer) {
    const downloadToBuffer = executor.downloadToBuffer.bind(executor);
    executor.downloadToBuffer = async (url, options) => {
      if (!blockmaps.has(placeOf(url))) throw refusalOf(`${url.href} is not the blockmap of a file a verified manifest names`, true);
      return downloadToBuffer(url, options);
    };
  }
  if (executor.createRequest) {
    const createRequest = executor.createRequest.bind(executor);
    executor.createRequest = (options, callback) => {
      const url = urlOf(options);
      if (!url || !known(url)) return refusedRequest(refusalOf(`${url?.href ?? 'a request without an address'} is not a request the updater makes`, true));
      return guardFollowRedirect(createRequest(options, callback));
    };
  }

  return {
    startCheck() {
      manifests = new Set();
      files = new Map();
      blockmaps = new Set();
      refusal = null;
    },
  };
}
