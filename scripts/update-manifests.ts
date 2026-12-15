/**
 * What scripts/sign-update-manifests.mjs does, as functions the tests can call with pins of
 * their own (test/update-signature-unit.spec.ts).
 *
 * Which pins decide. electron-updater always offers the newest release, so an install on any
 * earlier release may update straight to this one: every release tag before this version counts,
 * stable and prerelease alike (a beta install runs either kind and takes either; a stable install
 * takes only stable releases, but a beta is taken by installs of both kinds). Each earlier release
 * that pins a key must pin the signing key. The pins are read from the tags as data
 * (`git show <tag>:src/main/update-pins.json`), never by running their code; a tag with no pins
 * file pins nothing, and its installs check nothing. A tag counts whether or not its release was
 * ever published: delete a tag whose run failed. The only way to leave installs behind is
 * `supportedFrom` in this checkout's pins file: releases before it no longer count, and their
 * installs install by hand, once. While no counted release pins anything (the first signed
 * release), this checkout's pins decide. A rerun finds the same earlier tags: only tags before its
 * own version count.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_PINS_FILE_BYTES, parsePinsText, VERSION_TAG, type PinnedUpdateKey, type UpdateSignatureMode } from '../src/main/update-pins';
import { compareVersions, isPrerelease } from '../src/main/update-rules';
import { checkManifest, readManifest, readSigningKey, RELEASE_MANIFEST_NAME, signManifest } from '../src/main/update-signature';

export type Say = (line: string) => void;

export const PINS_PATH = 'src/main/update-pins.json';

/** Keys pinned in one place, and which place: a tag, this checkout, or a file given by hand. */
export interface PinSet {
  source: string;
  keys: readonly PinnedUpdateKey[];
  /** The release tag these pins come from, if any. */
  tag?: string;
  /** This checkout's pins file's `supportedFrom`. */
  supportedFrom?: string;
  /** This checkout's pins file's `replaces`. */
  replaces?: readonly string[];
  /** The pins file's `mode`. */
  mode?: UpdateSignatureMode;
}

export interface Pins {
  /** The releases installs run now. */
  field: PinSet[];
  /** This checkout's. */
  checkout: PinSet;
  /** Every release tag of the checkout, when the field comes from git. */
  tags?: readonly string[];
}

/**
 * The field's releases that pin a key, split by this checkout's `supportedFrom`: those this release
 * serves, and those it leaves behind. A `supportedFrom` that names no earlier release tag stops it.
 */
export function supportedSets(pins: Pins): { supported: PinSet[]; stranded: PinSet[] } {
  const from = pins.checkout.supportedFrom;
  const pinning = pins.field.filter((set) => set.keys.length > 0);
  if (!from) return { supported: pinning, stranded: [] };
  if (pins.tags && !pins.tags.includes(from)) throw new Error(`supportedFrom in ${pins.checkout.source} is ${from}, which is not a release tag here`);
  const tagged = pins.field.filter((set) => set.tag);
  if ((pins.tags || tagged.length) && !tagged.some((set) => set.tag === from)) throw new Error(`supportedFrom in ${pins.checkout.source} is ${from}, which is not a release tag before this one`);
  const supported = pinning.filter((set) => !set.tag || compareVersions(set.tag, from) >= 0);
  const stranded = pinning.filter((set) => set.tag && compareVersions(set.tag, from) < 0);
  // Stable installs never take a prerelease, so a prerelease there leaves every stable install behind.
  const stable = stranded.filter((set) => set.tag && !isPrerelease(set.tag));
  if (isPrerelease(from) && stable.length) {
    throw new Error(`supportedFrom in ${pins.checkout.source} is the prerelease ${from}, which leaves the stable installs on ${stable.map((set) => set.tag).join(', ')} behind: stable installs never take a prerelease. Name a stable release`);
  }
  return { supported, stranded };
}

/** The sets that decide: every supported release that pins a key, or, while none does, this checkout's. */
export function decidingSets(pins: Pins): PinSet[] {
  const { supported } = supportedSets(pins);
  if (supported.length) return supported;
  return pins.checkout.keys.length ? [pins.checkout] : [];
}

/** How many different keys the deciding releases and this checkout pin: the release workflow requires signatures above zero. */
export function pinnedCount(pins: Pins): number {
  return new Set([...supportedSets(pins).supported, pins.checkout].flatMap((set) => set.keys.map((key) => key.publicKey))).size;
}

/**
 * Whether the pins can go on: the keys every supported release pins (a release made now must be
 * signed with one of them), and whether this checkout keeps one of them, so that the release
 * after this one can be signed for the same installs. A checkout that pins none of them stops it,
 * unless it names each of them in `replaces`: the stolen-key step, where this release is still
 * signed with the stolen key and pins only the new one, and the release after it moves
 * `supportedFrom` to this release. Gives the shared keys. While no supported release pins
 * anything (the first signed release), there is nothing to go on from.
 */
export function checkPins(pins: Pins): PinnedUpdateKey[] {
  const { supported } = supportedSets(pins);
  const replaces = pins.checkout.replaces ?? [];
  if (supported.length === 0) {
    if (replaces.length) throw new Error(`replaces in ${pins.checkout.source} names ${replaces.join(', ')}, but no supported release pins anything`);
    return [];
  }
  if (pins.checkout.keys.length === 0) {
    throw new Error(`${pins.checkout.source} pins no key while ${supported.map(describe).join(', ')} pin one: every install that took a release made from it would check nothing from then on`);
  }
  const shared = supported[0].keys.filter((key) => supported.every((set) => set.keys.some((other) => other.publicKey === key.publicKey)));
  if (shared.length === 0) {
    throw new Error(`No key is pinned by every supported release (${supported.map(describe).join(', ')}), so no release can be signed for all their installs. Leave the older ones behind on purpose with supportedFrom in ${PINS_PATH}`);
  }
  const stray = replaces.filter((name) => !shared.some((key) => key.name === name));
  if (stray.length) throw new Error(`replaces in ${pins.checkout.source} names ${stray.join(', ')}, which not every supported release pins: remove it`);
  const kept = shared.filter((key) => pins.checkout.keys.some((own) => own.publicKey === key.publicKey));
  if (kept.length && replaces.length) throw new Error(`replaces in ${pins.checkout.source} names ${replaces.join(', ')}, but this checkout still pins ${kept.map((key) => key.name).join(', ')}: replaces is only for a release that pins none of them`);
  if (kept.length === 0) {
    const unreplaced = shared.filter((key) => !replaces.includes(key.name));
    if (unreplaced.length) {
      throw new Error(`${pins.checkout.source} pins none of the keys every supported release pins (${shared.map((key) => key.name).join(', ')}). After a release made from it, no key could sign for its installs and the older ones together, and its own installs would trust only ${pins.checkout.keys.map((key) => key.name).join(', ') || 'nothing'}. Pin ${unreplaced.map((key) => key.name).join(', ')} again, or, if it is stolen, name it in replaces (see "Losing the key" in the README)`);
    }
  }
  return shared;
}

/**
 * The pins' fingerprint, for the gate outside the repository: the SHA-256, in hex, of
 *
 *   "bulwark-update-pins-v1\n" + "mode <mode>\n" + one "<alg> <publicKey>\n" line per key, sorted
 *
 * Only what the app acts on counts: the mode and the keys. Names, order, `supportedFrom` and
 * `replaces` don't change it.
 */
export function pinsFingerprint(pins: { mode?: UpdateSignatureMode; keys: readonly PinnedUpdateKey[] }): string {
  const lines = pins.keys.map((key) => `${key.alg} ${key.publicKey}\n`).sort();
  return createHash('sha256').update(`bulwark-update-pins-v1\nmode ${pins.mode ?? 'check-when-present'}\n${lines.join('')}`).digest('hex');
}

/**
 * The gate: the checkout's pins must have the fingerprint a repository admin set in the release
 * environment (UPDATE_PINS_SHA256), so that a merged change of keys or mode signs nothing until
 * the admin agrees. With nothing pinned (no key, "check-when-present") and no value set, there is
 * nothing to compare. Throws, saying what to set, otherwise.
 */
/**
 * The gate. `offline`: the run signs nothing (UPDATE_SIGNING is "offline"), so a missing or
 * different value is reported, not enforced; whoever signs by hand checks the pins. That is how
 * a hotfix on a line from before a key change gets out (the README's "A hotfix on an older line").
 */
export function checkGate(checkout: PinSet, value: string, say: Say, offline = false): void {
  const actual = pinsFingerprint(checkout);
  // GitHub keeps the value as typed: upper-case hex is the same fingerprint.
  const expected = value.trim().toLowerCase();
  const unpinned = checkout.keys.length === 0 && (checkout.mode ?? 'check-when-present') === 'check-when-present';
  let problem: string;
  if (!expected) {
    if (unpinned) {
      say('Nothing is pinned and UPDATE_PINS_SHA256 is not set: nothing to compare.');
      return;
    }
    problem = `${checkout.source} pins keys or requires signatures, but UPDATE_PINS_SHA256 is not set in this environment, so nothing is signed. A repository admin who has checked the pins sets it to ${actual}`;
  } else if (!/^[0-9a-f]{64}$/.test(expected)) {
    problem = `UPDATE_PINS_SHA256 is ${JSON.stringify(value)}, not a SHA-256 in hex (64 characters 0-9 and a-f): nothing is signed. This checkout's pins have the fingerprint ${actual}`;
  } else if (expected !== actual) {
    problem = `${checkout.source}'s pins have the fingerprint ${actual}, but UPDATE_PINS_SHA256 is ${expected}: the pins changed without a repository admin's agreement, so nothing is signed. If the change is right, the admin sets UPDATE_PINS_SHA256 to ${actual}. A hotfix on a release line from before a key change is signed offline, with the value left alone: see "A hotfix on an older line" in the README`;
  } else {
    say(`The pins have the fingerprint the environment expects (${actual}).`);
    return;
  }
  if (offline) {
    say(`Signing is offline (UPDATE_SIGNING), so this run signs nothing and the gate only reports: ${problem}. Whoever signs by hand checks that ${actual} is the fingerprint agreed for this release line before signing.`);
    return;
  }
  throw new Error(problem);
}

/** What the field holds, said once: the releases that pin keys, and how many pin nothing. */
function sayField(pins: Pins, say: Say): void {
  const { supported } = supportedSets(pins);
  const nothing = pins.field.filter((set) => set.keys.length === 0).length;
  for (const set of supported) say(`pins: ${describe(set)}`);
  if (nothing) say(`${nothing} earlier release(s) pin nothing: their installs check nothing`);
  say(`pins: ${describe(pins.checkout)}`);
}

/**
 * The releases before supportedFrom whose installs refuse what `key` signs: only those are left
 * behind (a release before it that pins the key too still takes the release).
 */
export function leftBehind(pins: Pins, key: string): PinSet[] {
  return supportedSets(pins).stranded.filter((set) => !set.keys.some((pinned) => pinned.publicKey === key));
}

function sayLeftBehind(pins: Pins, say: Say, key: string): void {
  const left = leftBehind(pins, key);
  if (left.length) say(`left behind by supportedFrom ${pins.checkout.supportedFrom}: ${left.map((set) => set.tag).join(', ')} (their installs install by hand, once)`);
}

/** Pins from text, with the reader the build and the app use (src/main/update-pins.ts). */
export function pinsFromText(text: string, source: string): PinSet {
  const pins = parsePinsText(text, source);
  return { source, keys: pins.keys, mode: pins.mode, ...(pins.supportedFrom === undefined ? {} : { supportedFrom: pins.supportedFrom }), ...(pins.replaces ? { replaces: pins.replaces } : {}) };
}

/** A pins file given by hand: JSON only, read as data. */
export function readPinsFile(file: string): PinSet {
  if (statSync(file).size > MAX_PINS_FILE_BYTES) throw new Error(`${file} is larger than a pins file can be`);
  return pinsFromText(readFileSync(file, 'utf8'), file);
}

/** Every release tag before `tag`, stable and prerelease, oldest first. Tags that aren't versions are left out. */
export function earlierTags(tags: readonly string[], tag: string): string[] {
  const version = tag.replace(/^v/, '');
  return tags.filter((name) => VERSION_TAG.test(name) && compareVersions(name, version) < 0).sort(compareVersions);
}

/** A git command's outcome: whether it ran and exited 0, and what it printed. */
export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
  /** What it printed, as bytes: `cat-file --batch` counts in bytes. */
  raw?: Buffer;
}
export type Git = (args: string[], input?: string) => GitResult;

/**
 * Git variables that would point git at another repository, other objects or other config than
 * the checkout's own: a hook exports GIT_DIR and, in a worktree, GIT_WORK_TREE and GIT_INDEX_FILE.
 * GIT_NO_LAZY_FETCH too, which makes a missing object in a partial clone read as absent.
 */
export const GIT_ENV_SCRUBBED = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_NO_LAZY_FETCH'];

/** The environment git runs in here: the variables above removed, and no replace objects. */
export function gitEnvironment(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of Object.keys(env)) {
    if (GIT_ENV_SCRUBBED.includes(name) || /^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(name)) delete env[name];
  }
  // refs/replace/* could put another blob in place of a tag's pins file.
  env.GIT_NO_REPLACE_OBJECTS = '1';
  return env;
}

/** `git` in `root`: the checkout the script comes from, never the folder it was started in, nor another one git's environment names. */
export function gitIn(root: string): Git {
  const env = gitEnvironment();
  return (args, input) => {
    try {
      const raw = execFileSync('git', args, { cwd: root, env, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
      return { ok: true, out: raw.toString('utf8'), err: '', raw };
    } catch (error) {
      const failed = error as { stderr?: unknown; message?: unknown };
      return { ok: false, out: '', err: String(failed.stderr || failed.message || error).trim() };
    }
  };
}

const FETCH_ADVICE = 'Use a full clone with its tags: git fetch --unshallow --tags (or git fetch --tags), in CI actions/checkout with fetch-depth: 0';

function ran(run: Git, args: string[], what: string, input?: string): string {
  const result = run(args, input);
  if (!result.ok) throw new Error(`git could not ${what}: ${result.err || 'it failed'}. ${FETCH_ADVICE}`);
  return result.out;
}

/**
 * The release tags (`v<version>`) of the checkout, read only when that is certain to be all of
 * them: a shallow clone, or one with no release tags at all, stops it, as does any git failure.
 */
export function releaseTags(run: Git): string[] {
  if (ran(run, ['rev-parse', '--is-shallow-repository'], 'tell whether this clone is shallow').trim() !== 'false') {
    throw new Error(`This clone is shallow, so the earlier releases' pins can't all be read. ${FETCH_ADVICE}`);
  }
  // A partial clone (--filter) lacks blobs: an old tag's pins file may be missing and read as none.
  // `git config --get-regexp` exits 1 with no output when nothing matches.
  const partial = run(['config', '--get-regexp', '^(extensions\\.partialclone|remote\\..*\\.promisor)$']);
  if (partial.out.trim()) {
    throw new Error(`This clone is partial (${partial.out.trim().split('\n')[0]}), so the earlier releases' pins files may be missing from it and can't all be read. Use a clone made without --filter. ${FETCH_ADVICE}`);
  }
  if (!partial.ok && partial.err) throw new Error(`git could not tell whether this clone is partial: ${partial.err}. ${FETCH_ADVICE}`);
  const tags = ran(run, ['tag', '--list', 'v*'], 'list the tags').split('\n').map((line) => line.trim()).filter((name) => VERSION_TAG.test(name));
  if (tags.length === 0) throw new Error(`This clone has no release tags (v<version>), so what installs in the field pin can't be known. ${FETCH_ADVICE}`);
  return tags;
}

/** One `cat-file --batch-check` line per input: object id, type and size, or null where git says "missing". */
function batchCheck(run: Git, inputs: string[], what: string): ({ oid: string; type: string; size: number } | null)[] {
  const lines = ran(run, ['cat-file', '--batch-check'], what, `${inputs.join('\n')}\n`).split('\n').filter((line) => line !== '');
  if (lines.length !== inputs.length) throw new Error(`git could not ${what}: it answered ${lines.length} lines for ${inputs.length} questions`);
  return lines.map((line, index) => {
    if (line === `${inputs[index]} missing`) return null;
    const match = /^([0-9a-f]{40,64}) (\w+) (\d+)$/.exec(line);
    if (!match) throw new Error(`git could not ${what}: ${line}`);
    return { oid: match[1], type: match[2], size: Number(match[3]) };
  });
}

/**
 * The pins of each tag, read with three git commands whatever the number of tags. "Pins nothing"
 * only from git's definite answer that a tag's tree has no pins file; a tag that isn't on a tree
 * (one on a blob, say), a pins path that isn't a file, a pins file that is too large or doesn't
 * read, and any git failure, stop it.
 */
export function pinsAtTags(run: Git, tags: readonly string[]): PinSet[] {
  if (tags.length === 0) return [];
  // Full ref names: a short name would resolve $GIT_DIR/<tag> and refs/<tag> before refs/tags/<tag>.
  const trees = batchCheck(run, tags.map((tag) => `refs/tags/${tag}^{tree}`), 'read the trees of the release tags');
  trees.forEach((tree, index) => {
    if (!tree || tree.type !== 'tree') throw new Error(`git could not read ${tags[index]} as a release: it doesn't point at a commit or tree. Delete the tag if it isn't a release. ${FETCH_ADVICE}`);
  });
  const files = batchCheck(run, tags.map((tag) => `refs/tags/${tag}:${PINS_PATH}`), 'look up the pins files of the release tags');
  const wanted = files.map((file, index) => {
    const where = `${tags[index]}:${PINS_PATH}`;
    if (!file) return null;
    if (file.type !== 'blob') throw new Error(`${where} is not a file`);
    if (file.size > MAX_PINS_FILE_BYTES) throw new Error(`${where} is larger than a pins file can be`);
    return file.oid;
  });
  const oids = [...new Set(wanted.filter((oid): oid is string => oid !== null))];
  const texts = new Map<string, string>();
  if (oids.length) {
    const result = run(['cat-file', '--batch'], `${oids.join('\n')}\n`);
    if (!result.ok || !result.raw) throw new Error(`git could not read the pins files: ${result.err || 'it failed'}. ${FETCH_ADVICE}`);
    let at = 0;
    for (const oid of oids) {
      const end = result.raw.indexOf(0x0a, at);
      const header = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(result.raw.subarray(at, end).toString('utf8'));
      if (end < 0 || !header || header[1] !== oid) throw new Error('git could not read the pins files: an unexpected answer');
      const size = Number(header[2]);
      texts.set(oid, result.raw.subarray(end + 1, end + 1 + size).toString('utf8'));
      at = end + 1 + size + 1;
    }
  }
  return tags.map((tag, index) => {
    const oid = wanted[index];
    if (oid === null) return { source: `${tag} (no pins file: pins nothing)`, keys: [], tag };
    return { ...pinsFromText(texts.get(oid)!, `${tag}:${PINS_PATH}`), tag };
  });
}

/**
 * The field's pins for the release `tag`, every earlier release tag's pins file, and the tags
 * themselves. With no release tag before `tag`, the tags are incomplete (the release's own tag
 * fetched alone, say), not the first release: that stops it.
 */
export function fieldFromGit(tag: string, run: Git): { field: PinSet[]; tags: string[] } {
  const tags = releaseTags(run);
  const earlier = earlierTags(tags, tag);
  if (earlier.length === 0) throw new Error(`This clone has no release tag before ${tag}, so what installs in the field pin can't be known. ${FETCH_ADVICE}`);
  return { field: pinsAtTags(run, earlier), tags };
}

function describe(set: PinSet): string {
  return `${set.source}${set.keys.length ? ` (${set.keys.map((key) => key.name).join(', ')})` : ' (nothing)'}`;
}

/**
 * Which build job may supply which manifests: the name of its manifests artifact in release.yml,
 * and its platform's suffix (electron-updater's Provider.getChannelFilePrefix). A job supplies
 * `<channel><suffix>.yml` for its own platform and architecture only.
 */
export const MANIFEST_SOURCES: Readonly<Record<string, string>> = {
  'manifests-windows': '',
  'manifests-macos': '-mac',
  'manifests-linux-x64': '-linux',
  'manifests-linux-arm64': '-linux-arm64',
};
const CHANNELS = ['latest', 'beta', 'rc', 'alpha'];
/** The manifests every release has, one per build job. */
export const REQUIRED_MANIFESTS: readonly string[] = Object.values(MANIFEST_SOURCES).map((suffix) => `latest${suffix}.yml`).sort();

/**
 * Copies the manifests from the build jobs' artifact folders in `input` (one folder per
 * artifact, as download-artifact leaves them unmerged) into `output`, refusing an artifact this
 * table doesn't know, a file a job may not supply, and anything that isn't a file. Gives the names.
 */
export function collectManifests(input: string, output: string, say: Say): string[] {
  if (existsSync(output) && readdirSync(output).length) throw new Error(`${output} isn't empty`);
  mkdirSync(output, { recursive: true });
  const from = new Map<string, string>();
  for (const artifact of readdirSync(input, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const suffix = MANIFEST_SOURCES[artifact.name];
    if (!artifact.isDirectory() || suffix === undefined) throw new Error(`${artifact.name} is not the manifests of a build job this knows (${Object.keys(MANIFEST_SOURCES).join(', ')})`);
    const allowed = CHANNELS.map((channel) => `${channel}${suffix}.yml`);
    for (const file of readdirSync(path.join(input, artifact.name), { withFileTypes: true })) {
      if (!file.isFile() || !allowed.includes(file.name)) throw new Error(`${artifact.name} may supply only ${allowed.join(', ')}, not ${file.name}`);
      // No name can come from two jobs: each job's names carry its own platform suffix.
      from.set(file.name, artifact.name);
      copyFileSync(path.join(input, artifact.name, file.name), path.join(output, file.name));
      say(`${file.name} from ${artifact.name}`);
    }
  }
  if (from.size === 0) throw new Error(`${input} holds no manifests`);
  // Every platform's, before anything is signed or public: a release without one is a release
  // that platform's installs never see.
  const missing = REQUIRED_MANIFESTS.filter((name) => !from.has(name));
  if (missing.length) throw new Error(`${input} lacks ${missing.join(', ')}: every release has every platform's manifest (MANIFEST_SOURCES)`);
  return [...from.keys()].sort();
}

/** The update manifests in a folder. Any other `*.yml` there is refused: it is not ours to sign. */
function manifestsIn(folder: string): string[] {
  const yml = readdirSync(folder).filter((name) => name.endsWith('.yml')).sort();
  const unknown = yml.filter((name) => !RELEASE_MANIFEST_NAME.test(name));
  if (unknown.length) throw new Error(`${folder} holds files that are not update manifests: ${unknown.join(', ')}. Only latest*.yml, beta*.yml, rc*.yml and alpha*.yml are signed`);
  if (yml.length === 0) throw new Error(`${folder} holds no update manifests (*.yml)`);
  return yml;
}

/**
 * Checks that the manifests in `folder` are exactly the ones a release run recorded (the
 * signed-manifests artifact's manifests.sha256, `sha256sum` lines): the same names, byte for
 * byte. Lines for `.sig` files are left aside; any line that isn't a sha256sum line stops it.
 */
export function checkExpected(folder: string, listText: string): void {
  const expected = new Map<string, string>();
  for (const line of listText.split(/\r?\n/).filter((text) => text.trim())) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!match) throw new Error(`The hash list has a line that isn't a sha256sum line: ${JSON.stringify(line.slice(0, 80))}`);
    if (match[2].endsWith('.yml')) expected.set(match[2], match[1]);
  }
  const present = readdirSync(folder).filter((name) => name.endsWith('.yml')).sort();
  const names = [...expected.keys()].sort();
  if (JSON.stringify(present) !== JSON.stringify(names)) throw new Error(`The manifests here (${present.join(', ') || 'none'}) are not the ones the release run recorded (${names.join(', ') || 'none'})`);
  for (const name of names) {
    const hash = createHash('sha256').update(readFileSync(path.join(folder, name))).digest('hex');
    if (hash !== expected.get(name)) throw new Error(`${name} is not the file the release run recorded: it changed after the run`);
  }
}

/**
 * Signs every update manifest in `folder` into `<manifest>.sig`. `keyText` is the key file's
 * text, or null when none is configured: then nothing is signed while nothing is pinned
 * anywhere, and it is an error once something is. The key must be pinned by every deciding
 * set; a key this checkout doesn't pin only gets a warning, since that is the stolen-key step.
 */
export async function signFolder(folder: string, keyText: string | null, pins: Pins, say: Say, options: { expect?: string } = {}): Promise<number> {
  if (options.expect !== undefined) {
    checkExpected(folder, options.expect);
    say('The manifests are the ones the release run recorded.');
  }
  sayField(pins, say);
  checkPins(pins);
  if (keyText === null) {
    if (pinnedCount(pins) > 0) throw new Error('No update signing key is configured, but keys are pinned: a release must be signed. Set BULWARK_UPDATE_SIGNING_KEY_FILE');
    say('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set): the update manifests go out unsigned.');
    return 0;
  }
  const manifests = manifestsIn(folder);
  const { secretKey, publicKey } = await readSigningKey(keyText);
  sayLeftBehind(pins, say, publicKey);
  try {
    const missing = decidingSets(pins).filter((set) => !set.keys.some((key) => key.publicKey === publicKey));
    if (missing.length) {
      throw new Error(`The signing key is not pinned by ${missing.map(describe).join(', ')}: installs there would refuse what it signs and be left behind. Sign with a key every supported release pins, or leave those releases behind on purpose with supportedFrom in ${PINS_PATH}`);
    }
    if (pins.checkout.replaces?.length) say(`This release pins only ${pins.checkout.keys.map((key) => key.name).join(', ')} and is signed with the key it replaces: the stolen-key step. The release after it sets supportedFrom to this one.`);
    const keys = [{ name: 'this key', alg: 'mldsa65-ed25519', publicKey }];
    for (const name of manifests) {
      const manifest = readFileSync(path.join(folder, name));
      const signature = await signManifest(secretKey, name, manifest);
      const verdict = await checkManifest({ mode: 'require', keys, fileName: name, manifest, signature });
      if (!verdict.ok) throw new Error(`The signature made for ${name} doesn't verify: ${verdict.reason}`);
      writeFileSync(path.join(folder, `${name}.sig`), signature);
      say(`signed ${name}`);
    }
  } finally {
    secretKey.fill(0);
  }
  say(`Signed ${manifests.length} manifest(s) with the key whose public key starts ${publicKey.slice(0, 24)}…`);
  return manifests.length;
}

/**
 * Checks every update manifest in `folder` against its `.sig` as an install in "require" would,
 * against every deciding set, and, given the release's tag, its version against it. This
 * checkout's verdict is reported as well when it doesn't decide. With nothing pinned anywhere
 * it says so and passes. Gives the names that failed.
 */
export async function verifyFolder(folder: string, pins: Pins, say: Say, options: { tag?: string; complete?: boolean } = {}): Promise<string[]> {
  const manifests = manifestsIn(folder);
  // A published release has every platform's manifest (electron-builder's GitHub provider writes
  // latest*.yml for betas too): one missing is a release some installs never see.
  const missing = options.complete ? REQUIRED_MANIFESTS.filter((name) => !manifests.includes(name)) : [];
  for (const name of missing) say(`MISSING ${name}: every release must have it (MANIFEST_SOURCES)`);
  const deciding = decidingSets(pins);
  for (const set of [...pins.field.filter((each) => each.keys.length > 0), pins.checkout]) say(`pins: ${describe(set)}${deciding.includes(set) ? ', deciding' : ''}`);
  checkPins(pins);
  if (deciding.length === 0) {
    say(`No update key is pinned anywhere: ${manifests.length} manifest(s) not checked.`);
    return missing;
  }
  const failed: string[] = [];
  for (const name of manifests) {
    let signature: string | null = null;
    try {
      signature = readFileSync(path.join(folder, `${name}.sig`), 'utf8');
    } catch {
      signature = null;
    }
    const manifest = readFileSync(path.join(folder, name));
    const { version } = readManifest(manifest.toString('utf8'));
    const problems: string[] = [];
    if (options.tag !== undefined && options.tag !== `v${version}`) problems.push(`it says version ${JSON.stringify(version)}, but the release's tag is ${options.tag}`);
    for (const set of deciding) {
      const verdict = await checkManifest({ mode: 'require', keys: set.keys, fileName: name, manifest, signature });
      if (!verdict.ok) problems.push(`${set.source}: ${verdict.reason}`);
    }
    if (problems.length) {
      say(`REFUSED ${name}: ${problems.join('; ')}`);
      failed.push(name);
    } else say(`ok ${name}`);
    if (!deciding.includes(pins.checkout) && pins.checkout.keys.length) {
      const own = await checkManifest({ mode: 'require', keys: pins.checkout.keys, fileName: name, manifest, signature });
      say(`  ${pins.checkout.source}: ${own.ok ? 'accepted too' : `not accepted (${own.reason}); expected only for the release that replaces a stolen key`}`);
    }
  }
  return [...missing, ...failed];
}
