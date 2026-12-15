/**
 * The keys update manifests are signed with, and how strictly the app holds updates to them.
 * They are data, in update-pins.json next to this file: the app takes them in at build time, and
 * scripts/sign-update-manifests.mjs reads that file, and the same file of earlier releases
 * (`git show <tag>:src/main/update-pins.json`), as data with parsePins below, never as code.
 * No crypto here: updater.ts reads this at start, and loads the verifier (update-check.cjs, from
 * update-signature.ts) only when a key is pinned.
 *
 * CI signs every release manifest (latest.yml, latest-mac.yml, latest-linux*.yml and the
 * beta*.yml of a prerelease) with `mldsa65-ed25519` and publishes `<manifest>.sig` next to it
 * (scripts/sign-update-manifests.mjs, the "Sign the update manifests" job in release.yml).
 * The app checks that signature on the exact bytes electron-updater then reads, before
 * electron-updater acts on them, and electron-updater checks the downloaded file against the
 * sha512 in the manifest as before.
 *
 * With no key pinned, nothing is fetched or checked: the app updates exactly as it did
 * before signatures existed. To switch signatures on, the owner takes three steps, each in
 * its own release unless said otherwise:
 *
 * 1. Publish signatures: make the key (`node scripts/sign-update-manifests.mjs keygen <file>`)
 *    and give it to the release workflow (see "Update signatures" in the README). Release once
 *    and check that every manifest on the release has a `.sig`. Nothing in the app changes.
 * 2. Pin the key: put the entry keygen printed into `keys` in update-pins.json and release.
 *    From then on a bad signature is refused, and a missing one is logged and accepted.
 * 3. Require it: set `mode` to "require" in update-pins.json, in the same release as step 2 or
 *    the one after; both are safe. A manifest without a valid signature is refused, and nothing
 *    downloads. An install many versions behind updates to the newest release, which carries
 *    the pin and its signature. From step 2 on, the release workflow fails a release whose
 *    manifests aren't signed with a key the installs in the field pin.
 *
 * Rotation and a stolen key: a new key reaches installs only through an update signed with a
 * key they pin. The signing script signs with a key the installs in the field pin (the pins of
 * the releases before this one), whatever this checkout pins, so both work as the README's
 * "Update signatures" describes; test/update-signature-unit.spec.ts walks them.
 *
 * Never pin a test key: test/update-signature-unit.spec.ts fails on the fixtures' keys.
 */

import pinsFile from './update-pins.json' with { type: 'json' };

/** 'check-when-present': a missing `.sig` is logged and accepted, a bad one refused. 'require': both refused. */
export type UpdateSignatureMode = 'check-when-present' | 'require';

export interface PinnedUpdateKey {
  /** The key's id: says which key verified, in updater.log and the script's output. */
  name: string;
  /** The algorithm id. Only `mldsa65-ed25519` verifies; a key with any other id never does. */
  alg: string;
  /** The composite public key (1984 bytes), canonical base64, as keygen prints it. */
  publicKey: string;
}

export interface UpdatePins {
  mode: UpdateSignatureMode;
  /** At most two: the current key and, during a rotation, the next one. Empty: nothing is checked. */
  keys: readonly PinnedUpdateKey[];
}

export const MAX_PINNED_KEYS = 2;
/** A pins file is never larger than this: two keys of 2648 base64 characters and their ids. */
export const MAX_PINS_FILE_BYTES = 16 * 1024;
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ALG_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_PUBLIC_KEY_CHARS = 4096;

function exactly(value: unknown, members: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} is not a JSON object`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((member) => !members.includes(member));
  if (unknown.length) throw new Error(`${where} has members it may not have: ${unknown.join(', ')}`);
  const missing = members.filter((member) => !(member in record));
  if (missing.length) throw new Error(`${where} lacks ${missing.join(', ')}`);
  return record;
}

/**
 * Pins as data, strictly: exactly `mode` and `keys`, each key exactly `name`, `alg` and
 * `publicKey`, at most two keys with different names, every value of a bounded size. Throws,
 * saying where and why, for anything else. The key itself is checked when it is used.
 */
export function parsePins(value: unknown, where: string): UpdatePins {
  const pins = exactly(value, ['mode', 'keys'], where);
  if (pins.mode !== 'check-when-present' && pins.mode !== 'require') throw new Error(`${where}: mode is ${JSON.stringify(pins.mode)}, not "check-when-present" or "require"`);
  if (!Array.isArray(pins.keys)) throw new Error(`${where}: keys is not a list`);
  if (pins.keys.length > MAX_PINNED_KEYS) throw new Error(`${where}: ${pins.keys.length} keys, at most ${MAX_PINNED_KEYS}`);
  const keys = pins.keys.map((entry, index) => {
    const key = exactly(entry, ['name', 'alg', 'publicKey'], `${where}: keys[${index}]`);
    if (typeof key.name !== 'string' || !KEY_NAME.test(key.name)) throw new Error(`${where}: keys[${index}].name must be 1 to 64 letters, digits, dots, dashes or underscores`);
    if (typeof key.alg !== 'string' || !ALG_ID.test(key.alg)) throw new Error(`${where}: keys[${index}].alg is not an algorithm id`);
    if (typeof key.publicKey !== 'string' || key.publicKey.length > MAX_PUBLIC_KEY_CHARS || !BASE64.test(key.publicKey)) throw new Error(`${where}: keys[${index}].publicKey is not base64 of a bounded size`);
    return { name: key.name, alg: key.alg, publicKey: key.publicKey };
  });
  if (new Set(keys.map((key) => key.name)).size !== keys.length) throw new Error(`${where}: two keys have the same name`);
  return { mode: pins.mode, keys };
}

const shipped = parsePins(pinsFile, 'src/main/update-pins.json');

export const UPDATE_SIGNATURE_MODE: UpdateSignatureMode = shipped.mode;
export const UPDATE_KEYS: readonly PinnedUpdateKey[] = shipped.keys;
