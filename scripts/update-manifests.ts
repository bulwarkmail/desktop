/**
 * What scripts/sign-update-manifests.mjs does, as functions the tests can call with pins of
 * their own (test/update-signature-unit.spec.ts).
 *
 * Which pins decide. A release is installed by the copies in the field, so their pins decide
 * whether it is signed right: the pins of the newest stable release before it (what stable
 * installs run) and of the newest release of any kind before it (what beta installs run), read
 * from the tags as data (`git show <tag>:src/main/update-pins.json`), never by running their
 * code. A tag from before update-pins.json existed pins nothing. While no earlier release pins
 * anything (the first signed release), this checkout's pins decide. A rerun of a release finds
 * the same earlier tags: only tags before its own version count. This checkout's pins are
 * always reported too: they are what installs expect from the release after this one.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_PINS_FILE_BYTES, parsePinsText, type PinnedUpdateKey } from '../src/main/update-pins';
import { compareVersions, isPrerelease } from '../src/main/update-rules';
import { checkManifest, readManifest, readSigningKey, RELEASE_MANIFEST_NAME, signManifest } from '../src/main/update-signature';

export type Say = (line: string) => void;

export const PINS_PATH = 'src/main/update-pins.json';
/** A release tag. */
export const VERSION_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** Keys pinned in one place, and which place: a tag, this checkout, or a file given by hand. */
export interface PinSet {
  source: string;
  keys: readonly PinnedUpdateKey[];
}

export interface Pins {
  /** The releases installs run now. */
  field: PinSet[];
  /** This checkout's. */
  checkout: PinSet;
}

/** The sets that decide: every field set that pins something, or, while none does, this checkout's. */
export function decidingSets(pins: Pins): PinSet[] {
  const field = pins.field.filter((set) => set.keys.length > 0);
  if (field.length) return field;
  return pins.checkout.keys.length ? [pins.checkout] : [];
}

/** How many different keys anything here pins: the release workflow requires signatures above zero. */
export function pinnedCount(pins: Pins): number {
  return new Set([...pins.field, pins.checkout].flatMap((set) => set.keys.map((key) => key.publicKey))).size;
}

/** Pins from text, with the reader the build and the app use (src/main/update-pins.ts). */
export function pinsFromText(text: string, source: string): PinSet {
  return { source, keys: parsePinsText(text, source).keys };
}

/** A pins file given by hand: JSON only, read as data. */
export function readPinsFile(file: string): PinSet {
  if (statSync(file).size > MAX_PINS_FILE_BYTES) throw new Error(`${file} is larger than a pins file can be`);
  return pinsFromText(readFileSync(file, 'utf8'), file);
}

/**
 * The tags whose installs take the release `tag`: the newest stable tag before it and the newest
 * tag of any kind before it (one tag when they are the same). Tags that aren't versions are left out.
 */
export function previousTags(tags: readonly string[], tag: string): string[] {
  const version = tag.replace(/^v/, '');
  const before = tags.filter((name) => VERSION_TAG.test(name) && compareVersions(name, version) < 0);
  const newest = (list: string[]) => list.reduce<string | null>((best, name) => (best === null || compareVersions(name, best) > 0 ? name : best), null);
  return [...new Set([newest(before.filter((name) => !isPrerelease(name))), newest(before)].filter((name): name is string => name !== null))];
}

/** A git command's outcome: whether it ran and exited 0, and what it printed. */
export interface GitResult {
  ok: boolean;
  out: string;
  err: string;
}
export type Git = (args: string[]) => GitResult;

/** `git` in `root`: the checkout the script comes from, never the folder it was started in. */
export function gitIn(root: string): Git {
  return (args) => {
    try {
      return { ok: true, out: execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }), err: '' };
    } catch (error) {
      const failed = error as { stderr?: unknown; message?: unknown };
      return { ok: false, out: '', err: String(failed.stderr || failed.message || error).trim() };
    }
  };
}

const FETCH_ADVICE = 'Use a full clone with its tags: git fetch --unshallow --tags (or git fetch --tags), in CI actions/checkout with fetch-depth: 0';

function ran(run: Git, args: string[], what: string): string {
  const result = run(args);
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
  const tags = ran(run, ['tag', '--list', 'v*'], 'list the tags').split('\n').map((line) => line.trim()).filter((name) => VERSION_TAG.test(name));
  if (tags.length === 0) throw new Error(`This clone has no release tags (v<version>), so what installs in the field pin can't be known. ${FETCH_ADVICE}`);
  return tags;
}

/**
 * One tag's pins. "Pins nothing" only from git's definite answer that the tag has no pins file;
 * a pins file that is too large or doesn't read, and any git failure, stop it.
 */
export function pinsAt(run: Git, tag: string): PinSet {
  const listed = ran(run, ['ls-tree', '--name-only', tag, '--', PINS_PATH], `read the tree of ${tag}`);
  if (listed.trim() === '') return { source: `${tag} (no pins file: pins nothing)`, keys: [] };
  const where = `${tag}:${PINS_PATH}`;
  const size = Number(ran(run, ['cat-file', '-s', where], `read the size of ${where}`).trim());
  if (!Number.isInteger(size) || size > MAX_PINS_FILE_BYTES) throw new Error(`${where} is larger than a pins file can be`);
  return pinsFromText(ran(run, ['show', where], `read ${where}`), where);
}

/** The field's pins for the release `tag`, from the earlier tags' pins files. */
export function fieldPins(tag: string, run: Git): PinSet[] {
  return previousTags(releaseTags(run), tag).map((previous) => pinsAt(run, previous));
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

/**
 * Copies the manifests from the build jobs' artifact folders in `input` (one folder per
 * artifact, as download-artifact leaves them unmerged) into `output`, refusing an artifact this
 * table doesn't know, a file a job may not supply, anything that isn't a file, and a name that
 * comes twice. Gives the names.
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
      const earlier = from.get(file.name);
      if (earlier) throw new Error(`${file.name} comes from both ${earlier} and ${artifact.name}`);
      from.set(file.name, artifact.name);
      copyFileSync(path.join(input, artifact.name, file.name), path.join(output, file.name));
      say(`${file.name} from ${artifact.name}`);
    }
  }
  if (from.size === 0) throw new Error(`${input} holds no manifests`);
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
  for (const set of [...pins.field, pins.checkout]) say(`pins: ${describe(set)}`);
  if (keyText === null) {
    if (pinnedCount(pins) > 0) throw new Error('No update signing key is configured, but keys are pinned: a release must be signed. Set BULWARK_UPDATE_SIGNING_KEY_FILE');
    say('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set): the update manifests go out unsigned.');
    return 0;
  }
  const manifests = manifestsIn(folder);
  const { secretKey, publicKey } = await readSigningKey(keyText);
  try {
    for (const set of decidingSets(pins)) {
      if (!set.keys.some((key) => key.publicKey === publicKey)) throw new Error(`The signing key is not pinned by ${describe(set)}: installs there would refuse what it signs`);
    }
    if (pins.checkout.keys.length && !pins.checkout.keys.some((key) => key.publicKey === publicKey)) {
      say(`WARNING: ${describe(pins.checkout)} doesn't pin the signing key. Installs that update to this release then take only its own keys. That is right for the release that replaces a stolen key, and wrong otherwise.`);
    }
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
export async function verifyFolder(folder: string, pins: Pins, say: Say, options: { tag?: string } = {}): Promise<string[]> {
  const manifests = manifestsIn(folder);
  const deciding = decidingSets(pins);
  for (const set of [...pins.field, pins.checkout]) say(`pins: ${describe(set)}${deciding.includes(set) ? ', deciding' : ''}`);
  if (deciding.length === 0) {
    say(`No update key is pinned anywhere: ${manifests.length} manifest(s) not checked.`);
    return [];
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
  return failed;
}
