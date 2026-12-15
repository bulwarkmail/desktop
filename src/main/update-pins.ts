/**
 * The one reader of src/main/update-pins.json, for the build (build.mjs), the app (update-keys.ts)
 * and the signing script (scripts/update-manifests.ts): text in, checked pins out, or an error
 * that says where and why. No crypto, no file access.
 *
 * The text is read strictly: no byte order mark, no member twice in one object (JSON.parse would
 * keep the last one, a reviewer reads the first), standard JSON otherwise.
 */

import { fromBase64 } from './pqc/bytes';
import { ALG_MLDSA65_ED25519 } from './pqc/ids';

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
  /**
   * The oldest release (its tag) whose installs a release made from this file still serves: the
   * signing script holds the release to the pins of every release from there on, and installs on
   * older releases are left behind (they refuse it and install by hand, once). Absent: every
   * release since the first that pinned a key. Read by the signing script only; the app ignores it.
   */
  supportedFrom?: string;
  /**
   * The names of keys the earlier releases pin that this file deliberately pins no more: only for
   * the release that replaces a stolen key (it is still signed with that key, so every install
   * takes it, and pins only the new one). Read by the signing script only.
   */
  replaces?: readonly string[];
}

/** A release tag. */
export const VERSION_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

export const MAX_PINNED_KEYS = 2;
/** A pins file is never larger than this: two keys of 2648 base64 characters and their ids. */
export const MAX_PINS_FILE_BYTES = 16 * 1024;
const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** The only algorithm a pin may name: the one the app verifies, and its public key's length (ML-DSA-65 1952 + Ed25519 32). */
const PINNABLE_ALG = ALG_MLDSA65_ED25519;
const PUBLIC_KEY_BYTES = 1952 + 32;
const MAX_PUBLIC_KEY_CHARS = 4096;

/** JSON with no byte order mark and no member twice in an object. Throws, saying where. */
export function strictJson(text: string): unknown {
  if (text.charCodeAt(0) === 0xfeff) throw new Error('starts with a byte order mark');
  let at = 0;
  const fail = (why: string): never => {
    throw new Error(`${why} at character ${at}`);
  };
  const space = () => {
    while (at < text.length && ' \t\n\r'.includes(text[at])) at += 1;
  };
  const string = (): string => {
    const start = at;
    at += 1;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) fail('an unfinished string');
    at += 1;
    try {
      return JSON.parse(text.slice(start, at)) as string;
    } catch {
      return fail('a string that is not JSON');
    }
  };
  const value = (): unknown => {
    space();
    const c = text[at];
    if (c === '{') {
      at += 1;
      const members = new Map<string, unknown>();
      space();
      if (text[at] === '}') {
        at += 1;
        return {};
      }
      for (;;) {
        space();
        if (text[at] !== '"') fail('a member name expected');
        const name = string();
        if (members.has(name)) fail(`the member ${JSON.stringify(name)} twice`);
        space();
        if (text[at] !== ':') fail('":" expected');
        at += 1;
        members.set(name, value());
        space();
        if (text[at] === ',') {
          at += 1;
          continue;
        }
        if (text[at] === '}') {
          at += 1;
          // Own properties for every name, "__proto__" included, so the checks below see it.
          return Object.fromEntries(members);
        }
        fail('"," or "}" expected');
      }
    }
    if (c === '[') {
      at += 1;
      const items: unknown[] = [];
      space();
      if (text[at] === ']') {
        at += 1;
        return items;
      }
      for (;;) {
        items.push(value());
        space();
        if (text[at] === ',') {
          at += 1;
          continue;
        }
        if (text[at] === ']') {
          at += 1;
          return items;
        }
        fail('"," or "]" expected');
      }
    }
    if (c === '"') return string();
    const literal = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
    literal.lastIndex = at;
    const match = literal.exec(text);
    if (!match) return fail('a value expected');
    at += match[0].length;
    return JSON.parse(match[0]);
  };
  const result = value();
  space();
  if (at !== text.length) fail('more after the value');
  return result;
}

function exactly(value: unknown, required: string[], optional: string[], where: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where} is not a JSON object`);
  const record = value as Record<string, unknown>;
  const unknown = Object.keys(record).filter((member) => !required.includes(member) && !optional.includes(member));
  if (unknown.length) throw new Error(`${where} has members it may not have: ${unknown.join(', ')}`);
  const missing = required.filter((member) => !Object.prototype.hasOwnProperty.call(record, member));
  if (missing.length) throw new Error(`${where} lacks ${missing.join(', ')}`);
  return record;
}

/**
 * Pins as data, strictly: exactly `mode` and `keys` (and `supportedFrom` and `replaces`, if
 * given), each key exactly `name`, `alg` (only the algorithm the app verifies) and `publicKey`
 * (canonical base64 of exactly that algorithm's key length), at most two keys with different
 * names and different public keys. Throws, saying where and why, for anything else.
 */
export function parsePins(value: unknown, where: string): UpdatePins {
  const pins = exactly(value, ['mode', 'keys'], ['supportedFrom', 'replaces'], where);
  if (pins.supportedFrom !== undefined && (typeof pins.supportedFrom !== 'string' || !VERSION_TAG.test(pins.supportedFrom))) {
    throw new Error(`${where}: supportedFrom must be a release tag (v<version>)`);
  }
  if (pins.mode !== 'check-when-present' && pins.mode !== 'require') throw new Error(`${where}: mode is ${JSON.stringify(pins.mode)}, not "check-when-present" or "require"`);
  if (!Array.isArray(pins.keys)) throw new Error(`${where}: keys is not a list`);
  if (pins.keys.length > MAX_PINNED_KEYS) throw new Error(`${where}: ${pins.keys.length} keys, at most ${MAX_PINNED_KEYS}`);
  const keys = pins.keys.map((entry, index) => {
    const key = exactly(entry, ['name', 'alg', 'publicKey'], [], `${where}: keys[${index}]`);
    if (typeof key.name !== 'string' || !KEY_NAME.test(key.name)) throw new Error(`${where}: keys[${index}].name must be 1 to 64 letters, digits, dots, dashes or underscores`);
    if (key.alg !== PINNABLE_ALG) throw new Error(`${where}: keys[${index}].alg is ${JSON.stringify(key.alg)}; the app verifies only ${PINNABLE_ALG}`);
    if (typeof key.publicKey !== 'string' || key.publicKey.length > MAX_PUBLIC_KEY_CHARS) throw new Error(`${where}: keys[${index}].publicKey is not base64 of a bounded size`);
    let length = -1;
    try {
      length = fromBase64(key.publicKey).length;
    } catch {
      throw new Error(`${where}: keys[${index}].publicKey is not canonical base64`);
    }
    if (length !== PUBLIC_KEY_BYTES) throw new Error(`${where}: keys[${index}].publicKey is ${length} bytes; a ${PINNABLE_ALG} public key is ${PUBLIC_KEY_BYTES}`);
    return { name: key.name, alg: key.alg, publicKey: key.publicKey };
  });
  if (new Set(keys.map((key) => key.name)).size !== keys.length) throw new Error(`${where}: two keys have the same name`);
  if (new Set(keys.map((key) => key.publicKey)).size !== keys.length) throw new Error(`${where}: two keys have the same publicKey`);
  let replaces: string[] | undefined;
  if (pins.replaces !== undefined) {
    if (!Array.isArray(pins.replaces) || pins.replaces.length === 0 || pins.replaces.length > MAX_PINNED_KEYS || pins.replaces.some((name) => typeof name !== 'string' || !KEY_NAME.test(name)) || new Set(pins.replaces).size !== pins.replaces.length) {
      throw new Error(`${where}: replaces must list 1 to ${MAX_PINNED_KEYS} different key names`);
    }
    replaces = pins.replaces as string[];
    // Replacing keys with no key would switch signature checking off for every install that takes it.
    if (keys.length === 0) throw new Error(`${where}: replaces needs a key in keys to replace them with`);
  }
  return { mode: pins.mode, keys, ...(pins.supportedFrom === undefined ? {} : { supportedFrom: pins.supportedFrom }), ...(replaces ? { replaces } : {}) };
}

/** A pins file's text, read strictly and checked: what the build, the app and the script all use. */
export function parsePinsText(text: string, where: string): UpdatePins {
  if (new TextEncoder().encode(text).length > MAX_PINS_FILE_BYTES) throw new Error(`${where} is larger than a pins file can be`);
  let value: unknown;
  try {
    value = strictJson(text);
  } catch (error) {
    throw new Error(`${where} is not strict JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  return parsePins(value, where);
}
