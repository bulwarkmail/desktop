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
 * also has. Across releases the manifest's own `version` binds it: a stable copy never takes a
 * prerelease version, and an older version is never installed without the user's yes
 * (update-rules.ts judgeFeedVersion, acceptDownload). A manifest replayed from an older
 * release verifies and is then ignored there.
 */

import { fromBase64, toBase64, concatBytes, utf8 } from './pqc/bytes';
import { ALG_MLDSA65_ED25519, SIGNATURE_CONTEXTS } from './pqc/ids';
import { compositePublicKey, isAcceptableCompositePublicKey, signComposite, verifyComposite } from './pqc/signature';
import type { PinnedUpdateKey, UpdateSignatureMode } from './update-keys';
import { MANIFEST_REFUSED } from './update-rules';

export const MANIFEST_SIGNATURE_VERSION = 1;
const CONTEXT = SIGNATURE_CONTEXTS.desktopUpdateManifest;

/** What electron-updater fetches as a manifest: the last path segment of a request. */
export const MANIFEST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*\.yml$/;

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
export interface ManifestRequestOptions {
  protocol?: string | null;
  hostname?: string | null;
  port?: string | number | null;
  path?: string | null;
  headers?: Record<string, unknown> | null;
  [other: string]: unknown;
}

/** electron-updater's HTTP executor: every manifest it reads comes through `request`. */
export interface ManifestRequestExecutor {
  request(options: ManifestRequestOptions, cancellationToken?: unknown, data?: unknown): Promise<string | null | undefined>;
}

/** The manifest's file name, when a request fetches one. */
export function manifestNameOf(options: ManifestRequestOptions): string | null {
  const pathname = String(options.path ?? '').split(/[?#]/)[0];
  let last: string;
  try {
    last = decodeURIComponent(pathname.slice(pathname.lastIndexOf('/') + 1));
  } catch {
    return null;
  }
  return MANIFEST_NAME.test(last) ? last : null;
}

function signatureRequest(options: ManifestRequestOptions): ManifestRequestOptions {
  const full = String(options.path ?? '');
  const cut = full.search(/[?#]/);
  const path = cut === -1 ? `${full}.sig` : `${full.slice(0, cut)}.sig${full.slice(cut)}`;
  return { ...options, headers: options.headers ? { ...options.headers } : options.headers, path };
}

function isNotFound(error: unknown): boolean {
  return (error as { statusCode?: unknown } | null)?.statusCode === 404;
}

/** The error a refused manifest fails the check with: update-rules.ts manifestRefused knows it. */
export function manifestRefusal(reason: string): Error {
  return Object.assign(new Error(`Update refused: ${reason}. Nothing was downloaded.`), { code: MANIFEST_REFUSED });
}

export interface ManifestGuard {
  mode: UpdateSignatureMode;
  keys: readonly PinnedUpdateKey[];
  log: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/**
 * Makes every manifest electron-updater reads pass checkManifest first, on the same bytes it
 * then parses: the `.sig` is fetched through the same executor (GitHub only, every hop, as
 * updater.ts allows), and a refusal fails electron-updater's check, so nothing downloads.
 * Only a 404 counts as a missing `.sig`; any other failure fetching it fails the check, which
 * the next one tries again. With no key pinned it changes nothing and says false.
 */
export function guardManifestRequests(executor: ManifestRequestExecutor, guard: ManifestGuard): boolean {
  if (guard.keys.length === 0) return false;
  const request = executor.request.bind(executor);
  executor.request = async (options, cancellationToken, data) => {
    const body = await request(options, cancellationToken, data);
    const fileName = manifestNameOf(options);
    if (!fileName) return body;
    let signature: string | null;
    try {
      signature = (await request(signatureRequest(options), cancellationToken)) ?? '';
    } catch (error) {
      if (!isNotFound(error)) throw error;
      signature = null;
    }
    const verdict = await checkManifest({ mode: guard.mode, keys: guard.keys, fileName, manifest: utf8(body ?? ''), signature });
    if (!verdict.ok) {
      guard.log('error', `Update refused: ${verdict.reason}. Nothing was downloaded; this version keeps running.`);
      throw manifestRefusal(verdict.reason);
    }
    guard.log(verdict.key ? 'info' : 'warn', verdict.note);
    return body;
  };
  return true;
}
