import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { gitEnvironment, gitIn, pinsAtTags, releaseTags, REQUIRED_MANIFESTS, type Git } from '../scripts/update-manifests';
import type { PinnedUpdateKey } from '../src/main/update-pins';
import { checkManifest, newSigningKey, type SigningKeyFile } from '../src/main/update-signature';

/**
 * The signing script's real command line against a real git history: a repository made here
 * (commits, tags, the pins file changing across them), with the script and the modules it
 * bundles committed into it, run from another folder as CI would. These tests never read the
 * tags of the clone that runs them.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const SCRIPT_FILES = [
  'scripts/sign-update-manifests.mjs',
  'scripts/update-manifests.ts',
  'src/main/update-signature.ts',
  'src/main/update-pins.ts',
  'src/main/update-rules.ts',
  'src/main/pqc/bytes.ts',
  'src/main/pqc/ids.ts',
  'src/main/pqc/signature.ts',
];
const PINS = 'src/main/update-pins.json';
const MANIFEST = path.join(ROOT, 'test', 'fixtures', 'update-signature', 'latest.yml');

let work: string;
let env: NodeJS.ProcessEnv;
let keyA: SigningKeyFile;
let keyB: SigningKeyFile;
let A: PinnedUpdateKey;
let B: PinnedUpdateKey;
const links: string[] = [];

test.beforeAll(async () => {
  work = mkdtempSync(path.join(tmpdir(), 'bulwark-history-'));
  // Identity and config through the environment only: nothing global is read or written.
  writeFileSync(path.join(work, 'gitconfig'), '');
  env = {
    // Nothing from a hook or a parent repository reaches the temporary ones.
    ...gitEnvironment(),
    GIT_CEILING_DIRECTORIES: work,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
    GIT_CONFIG_GLOBAL: path.join(work, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.BULWARK_UPDATE_SIGNING_KEY_FILE;
  keyA = await newSigningKey();
  keyB = await newSigningKey();
  A = { name: 'key-a', alg: keyA.alg, publicKey: keyA.publicKey };
  B = { name: 'key-b', alg: keyB.alg, publicKey: keyB.publicKey };
  writeFileSync(path.join(work, 'a.json'), JSON.stringify(keyA));
  writeFileSync(path.join(work, 'b.json'), JSON.stringify(keyB));
});

test.afterAll(() => {
  // The node_modules links first, so removing the folders never reaches through them.
  for (const link of links) if (existsSync(link)) unlinkSync(link);
  rmSync(work, { recursive: true, force: true });
});

let count = 0;

/** The script's files and a link to this checkout's node_modules, in `dir`. */
function installScript(dir: string): void {
  for (const file of SCRIPT_FILES) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    copyFileSync(path.join(ROOT, file), path.join(dir, file));
  }
  const link = path.join(dir, 'node_modules');
  symlinkSync(path.join(ROOT, 'node_modules'), link, 'junction');
  links.push(link);
}

type Pins = { mode?: string; keys: PinnedUpdateKey[]; [member: string]: unknown };

class History {
  readonly dir = path.join(work, `repo-${(count += 1)}`);

  constructor(pins: Pins | string | null) {
    mkdirSync(this.dir);
    this.git('init', '-q');
    // The link to node_modules stays out of the history, on every system: an exclude entry, not a
    // committed .gitignore, which would change what the script sees. `node_modules` without a
    // slash, since on Linux the link is a symlink, which `node_modules/` doesn't match.
    writeFileSync(path.join(this.dir, '.git', 'info', 'exclude'), 'node_modules\n');
    installScript(this.dir);
    // The next version, as check-pins reads it.
    writeFileSync(path.join(this.dir, 'package.json'), JSON.stringify({ version: '9.0.0' }));
    this.write(pins);
    this.git('add', '-A');
    this.git('commit', '-qm', 'start');
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  private write(pins: Pins | string | null): void {
    const file = path.join(this.dir, PINS);
    if (pins === null) {
      if (existsSync(file)) rmSync(file);
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof pins === 'string' ? pins : JSON.stringify({ mode: 'check-when-present', ...pins }, null, 2));
  }

  /** Commits the pins file as given (null: no pins file) and tags the commit when a tag is given. */
  release(pins: Pins | string | null, tag?: string): this {
    this.write(pins);
    this.git('add', '-A');
    this.git('commit', '-q', '--allow-empty', '-m', tag ?? 'change');
    if (tag) this.git('tag', tag);
    return this;
  }

  /** Sets package.json's version without committing, as on a branch for that release line. */
  version(version: string): this {
    writeFileSync(path.join(this.dir, 'package.json'), JSON.stringify({ version }));
    return this;
  }

  /** Changes the pins file without committing: what the next release is made from. */
  next(pins: Pins | string | null): this {
    this.write(pins);
    return this;
  }

  /** A clone of this history, with the script's node_modules link. */
  clone(...options: string[]): string {
    const target = path.join(work, `clone-${(count += 1)}`);
    execFileSync('git', ['clone', '-q', ...options, `file://${this.dir.replace(/\\/g, '/')}`, target], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const link = path.join(target, 'node_modules');
    symlinkSync(path.join(ROOT, 'node_modules'), link, 'junction');
    links.push(link);
    return target;
  }
}

/** A folder with the release's manifests, every platform's, as the signing job has them. */
function manifests(): string {
  const dir = path.join(work, `manifests-${(count += 1)}`);
  mkdirSync(dir);
  for (const name of REQUIRED_MANIFESTS) copyFileSync(MANIFEST, path.join(dir, name));
  return dir;
}

/** The script of the checkout `root`, started from a folder outside it. */
function cli(root: string, args: string[], key?: 'a' | 'b') {
  const outside = path.join(work, 'outside');
  mkdirSync(outside, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(root, 'scripts', 'sign-update-manifests.mjs'), ...args], {
    cwd: outside,
    encoding: 'utf8',
    env: key ? { ...env, BULWARK_UPDATE_SIGNING_KEY_FILE: path.join(work, `${key}.json`) } : env,
  });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

test('the temporary repository never commits its node_modules link, so a clone can make its own', () => {
  const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
  const tree = history.git('ls-tree', '-r', '--name-only', 'HEAD').split('\n');
  expect(tree.some((entry) => entry === 'node_modules' || entry.startsWith('node_modules/'))).toBe(false);
  expect(tree).not.toContain('.gitignore');
  expect(tree).toContain('scripts/sign-update-manifests.mjs');
  expect(existsSync(path.join(history.clone(), 'scripts', 'sign-update-manifests.mjs'))).toBe(true);
});

test.describe('the field is read from the checkout\'s own history, and only from certain evidence (review 4, M1)', () => {
  test('started from another folder, the script reads its own checkout\'s tags', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    // The folder it is started from is a repository too, with a tag of its own that pins nothing.
    const outside = path.join(work, 'outside');
    if (!existsSync(path.join(outside, '.git'))) {
      mkdirSync(outside, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: outside, env });
      execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'x'], { cwd: outside, env });
      execFileSync('git', ['tag', 'v0.9.0'], { cwd: outside, env });
    }
    expect(cli(history.dir, ['pinned', '--tag', 'v1.1.0']).out.trim()).toBe('1');
    const refused = cli(history.dir, ['sign', manifests(), '--tag', 'v1.1.0'], 'b');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('v1.0.0');
    expect(cli(history.dir, ['sign', manifests(), '--tag', 'v1.1.0'], 'a').status).toBe(0);
  });

  test('a clone without tags stops sign, pinned and verify, and says how to get them', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    const clone = history.clone('--no-tags');
    for (const args of [['pinned', '--tag', 'v1.1.0'], ['sign', manifests(), '--tag', 'v1.1.0'], ['verify', manifests(), '--tag', 'v1.1.0']]) {
      const result = cli(clone, args, 'a');
      expect(result.status, args[0]).toBe(1);
      expect(result.out).toContain('no release tags');
      expect(result.out).toContain('git fetch --tags');
    }
  });

  test('a shallow clone stops them', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A] }, 'v1.0.1');
    const clone = history.clone('--depth', '1');
    const result = cli(clone, ['pinned', '--tag', 'v1.1.0']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('This clone is shallow');
    expect(result.out).toContain('fetch-depth: 0');
  });

  test('a partial clone stops them, with lazy fetching switched off too: a missing pins file never reads as "pins nothing" (review 6, L1)', () => {
    // v1.0.0's pins file differs from the checked-out one, so a blobless clone lacks it.
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A, B] }, 'v1.0.1');
    history.git('config', 'uploadpack.allowFilter', 'true');
    const clone = history.clone('--filter=blob:none');
    expect(execFileSync('git', ['config', '--get', 'remote.origin.promisor'], { cwd: clone, env, encoding: 'utf8' }).trim()).toBe('true');
    for (const extra of [{}, { GIT_NO_LAZY_FETCH: '1' }]) {
      for (const args of [['pinned', '--tag', 'v1.1.0'], ['check-pins', '--tag', 'v1.1.0'], ['sign', manifests(), '--tag', 'v1.1.0']]) {
        const result = spawnSync(process.execPath, [path.join(clone, 'scripts', 'sign-update-manifests.mjs'), ...args], { cwd: work, encoding: 'utf8', env: { ...env, ...extra, BULWARK_UPDATE_SIGNING_KEY_FILE: path.join(work, 'a.json') } });
        const out = `${result.stdout}${result.stderr}`;
        expect(result.status, `${args[0]} ${JSON.stringify(extra)}: ${out}`).toBe(1);
        expect(out).toContain('This clone is partial');
        expect(out).not.toContain('pins nothing');
      }
    }
    // The script's git never sees the variable at all.
    expect(gitEnvironment({ GIT_NO_LAZY_FETCH: '1', PATH: 'x' })).toEqual({ PATH: 'x', GIT_NO_REPLACE_OBJECTS: '1' });
  });

  test('git\'s environment can\'t point the script at another repository (review 5, L3)', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [A, B] });
    const other = new History({ keys: [] }).release(null, 'v1.0.0');
    // As from a hook: GIT_DIR names another repository, whose only tag pins nothing.
    const outside = path.join(work, 'outside');
    mkdirSync(outside, { recursive: true });
    const result = spawnSync(process.execPath, [path.join(history.dir, 'scripts', 'sign-update-manifests.mjs'), 'sign', manifests(), '--tag', 'v1.1.0'], {
      cwd: outside,
      encoding: 'utf8',
      env: { ...env, GIT_DIR: path.join(other.dir, '.git'), GIT_WORK_TREE: other.dir, GIT_INDEX_FILE: path.join(other.dir, '.git', 'index'), BULWARK_UPDATE_SIGNING_KEY_FILE: path.join(work, 'b.json') },
    });
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain('not pinned by v1.0.0');
    expect(gitEnvironment({ GIT_DIR: 'x', GIT_CONFIG_KEY_0: 'a', GIT_CONFIG_VALUE_0: 'b', GIT_CONFIG_COUNT: '1', PATH: 'p' })).toEqual({ PATH: 'p', GIT_NO_REPLACE_OBJECTS: '1' });
  });

  test('a replace ref can\'t put another pins file in place of a tag\'s', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [A, B] });
    const blob = history.git('rev-parse', `v1.0.0:${PINS}`).trim();
    const fake = path.join(work, `fake-${(count += 1)}.json`);
    writeFileSync(fake, JSON.stringify({ mode: 'check-when-present', keys: [B] }));
    const replacement = history.git('hash-object', '-w', fake).trim();
    history.git('replace', blob, replacement);
    expect(sign(history.dir, 'v1.1.0', 'b').out).toContain('not pinned by v1.0.0');
  });

  test('a checkout git can\'t read stops them', () => {
    const plain = path.join(work, `plain-${(count += 1)}`);
    mkdirSync(plain);
    installScript(plain);
    writeFileSync(path.join(plain, PINS), JSON.stringify({ mode: 'check-when-present', keys: [] }));
    const result = cli(plain, ['pinned', '--tag', 'v1.1.0']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('git could not');
  });

  test('a tag whose pins file is broken or too large stops them, naming the tag', () => {
    const broken = new History({ keys: [A] }).release('{"mode":"require","keys":[', 'v1.0.0');
    let result = cli(broken.dir, ['pinned', '--tag', 'v1.1.0']);
    expect(result.status).toBe(1);
    expect(result.out).toContain(`v1.0.0:${PINS} is not strict JSON`);
    const huge = new History({ keys: [A] }).release(JSON.stringify({ mode: 'require', keys: [A] }) + ' '.repeat(5 * 1024 * 1024), 'v1.0.0');
    result = cli(huge.dir, ['pinned', '--tag', 'v1.1.0']);
    expect(result.status).toBe(1);
    expect(result.out).toContain(`v1.0.0:${PINS} is larger than a pins file can be`);
  });

  test('the first signed release: earlier tags have no pins file, so this checkout decides', () => {
    const history = new History(null).release(null, 'v1.0.0').next({ keys: [A] });
    expect(cli(history.dir, ['pinned', '--tag', 'v1.2.0']).out.trim()).toBe('1');
    expect(cli(history.dir, ['sign', manifests(), '--tag', 'v1.2.0'], 'b').status).toBe(1);
    const folder = manifests();
    expect(cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a').status).toBe(0);
    expect(cli(history.dir, ['verify', folder, '--tag', 'v1.2.0']).status).toBe(0);
    // The fixture manifest says 1.2.0: under another tag, verify refuses it.
    expect(cli(history.dir, ['verify', folder, '--tag', 'v1.3.0']).status).toBe(1);
  });

  test('a git that fails or answers nothing never reads as "no tags" or "pins nothing"', () => {
    const answers = (shallow: string, tags: { ok: boolean; out: string }, config = { ok: false, out: '', err: '' }): Git => (args) => {
      if (args[0] === 'rev-parse') return { ok: true, out: shallow, err: '' };
      if (args[0] === 'config') return config;
      if (args[0] === 'tag') return { ...tags, err: tags.ok ? '' : 'fatal: broken' };
      return { ok: false, out: '', err: 'unexpected' };
    };
    expect(() => releaseTags(answers('false\n', { ok: false, out: '' }))).toThrow(/git could not list the tags: fatal: broken/);
    expect(() => releaseTags(answers('false\n', { ok: true, out: '' }))).toThrow(/no release tags/);
    expect(() => releaseTags(answers('false\n', { ok: true, out: 'nightly\n' }))).toThrow(/no release tags/);
    expect(() => releaseTags(answers('true\n', { ok: true, out: 'v1.0.0\n' }))).toThrow(/shallow/);
    expect(() => releaseTags(answers('', { ok: true, out: 'v1.0.0\n' }))).toThrow(/shallow/);
    expect(releaseTags(answers('false\n', { ok: true, out: 'v1.0.0\nnightly\nv1.1.0-beta.1\n' }))).toEqual(['v1.0.0', 'v1.1.0-beta.1']);
    // Partial: a promisor remote or extensions.partialClone; a config git can't read stops it too (review 6, L1).
    const v1 = { ok: true, out: 'v1.0.0\n' };
    expect(() => releaseTags(answers('false\n', v1, { ok: true, out: 'extensions.partialclone origin\n', err: '' }))).toThrow(/This clone is partial \(extensions.partialclone origin\)/);
    expect(() => releaseTags(answers('false\n', v1, { ok: true, out: 'remote.origin.promisor true\n', err: '' }))).toThrow(/This clone is partial/);
    expect(() => releaseTags(answers('false\n', v1, { ok: false, out: '', err: 'fatal: bad config line 3' }))).toThrow(/could not tell whether this clone is partial: fatal: bad config line 3/);
  });

  test('a tag is read as refs/tags/<tag>, never as another ref of the same short name (review 6)', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [B] });
    // refs/v1.0.0 comes before refs/tags/v1.0.0 when git resolves the short name.
    history.git('update-ref', 'refs/v1.0.0', 'HEAD');
    expect(history.git('rev-parse', `v1.0.0:${PINS}`).trim()).toBe(history.git('rev-parse', `HEAD:${PINS}`).trim());
    expect(pinsAtTags(gitIn(history.dir), ['v1.0.0'])[0].keys.map((key) => key.publicKey)).toEqual([A.publicKey]);
  });

  test('the pins files are matched to their tags by object id, never by the order git answers in (review 6)', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [B] }, 'v1.1.0');
    const real = gitIn(history.dir);
    expect(pinsAtTags(real, ['v1.0.0', 'v1.1.0']).map((set) => set.keys[0].publicKey)).toEqual([A.publicKey, B.publicKey]);
    // The same git, asked for the two blobs the other way round: each answer is the other tag's file.
    const swapped: Git = (args, input) =>
      args[1] === '--batch' && input ? real(args, `${input.trim().split('\n').reverse().join('\n')}\n`) : real(args, input);
    expect(() => pinsAtTags(swapped, ['v1.0.0', 'v1.1.0'])).toThrow('git could not read the pins files: an unexpected answer');
  });
});

/** Signs a fresh copy of the release's manifests for `tag` with key `key`: the exit code and output. */
function sign(root: string, tag: string, key: 'a' | 'b') {
  return cli(root, ['sign', manifests(), '--tag', tag], key);
}

test.describe('every earlier release counts, until supportedFrom says otherwise (review 4, M2)', () => {
  test('a normal release: signed with the key every earlier release pins', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A] }, 'v1.1.0');
    expect(sign(history.dir, 'v1.2.0', 'a').status).toBe(0);
    const refused = sign(history.dir, 'v1.2.0', 'b');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('v1.0.0');
    expect(refused.out).toContain('v1.1.0');
  });

  test('an install that skipped a release is still served: an older release that pins only the old key counts', () => {
    // v1.1.0 pinned only B. An install on v1.0.0 that was off during v1.1.0 sees the next release
    // first: no key can sign for both, so nothing is signed until supportedFrom says who is left behind.
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [B] }, 'v1.1.0');
    const refused = sign(history.dir, 'v1.2.0', 'b');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('No key is pinned by every supported release (v1.0.0');
    history.next({ keys: [B], supportedFrom: 'v1.1.0' });
    expect(sign(history.dir, 'v1.2.0', 'b').status).toBe(0);
  });

  test('a newer tag that pins nothing hides no older one, published or not', () => {
    // v1.1.0: a run that failed, or a hotfix cut before the pins existed. Its tag counts until it is deleted.
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release(null, 'v1.1.0').next({ keys: [A, B] });
    const refused = sign(history.dir, 'v1.2.0', 'b');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('The signing key is not pinned by v1.0.0');
    expect(refused.out).toContain('1 earlier release(s) pin nothing');
    expect(cli(history.dir, ['pinned', '--tag', 'v1.2.0']).out.trim()).toBe('2');
  });

  test('a prerelease line: stable installs and beta installs both count, for a stable release and for a beta', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A, B] }, 'v1.1.0-beta.1');
    // The stable v1.1.0 serves installs on v1.0.0 (A only) too.
    expect(sign(history.dir, 'v1.1.0', 'b').out).toContain('not pinned by v1.0.0');
    expect(sign(history.dir, 'v1.1.0', 'a').status).toBe(0);
    history.release({ keys: [A, B] }, 'v1.1.0');
    // A beta after it: the stable installs on v1.0.0 and v1.1.0 count as much as the beta's.
    expect(sign(history.dir, 'v1.2.0-beta.1', 'b').out).toContain('not pinned by v1.0.0');
    expect(sign(history.dir, 'v1.2.0-beta.1', 'a').status).toBe(0);
  });

  test('a rotation in three steps, and the installs it leaves behind', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    // 1. Pin the new key next to the old one, and keep signing with the old one.
    history.next({ keys: [A, B] });
    expect(sign(history.dir, 'v1.1.0', 'b').status).toBe(1);
    expect(sign(history.dir, 'v1.1.0', 'a').status).toBe(0);
    history.release({ keys: [A, B] }, 'v1.1.0');
    // 2. Sign with the new key only together with supportedFrom: v1.1.0. Without it, refused.
    history.next({ keys: [A, B] });
    expect(sign(history.dir, 'v1.2.0', 'b').out).toContain('The signing key is not pinned by v1.0.0');
    history.next({ keys: [A, B], supportedFrom: 'v1.1.0' });
    const signed = sign(history.dir, 'v1.2.0', 'b');
    expect(signed.status, signed.out).toBe(0);
    expect(signed.out).toContain('left behind by supportedFrom v1.1.0: v1.0.0');
    history.release({ keys: [A, B], supportedFrom: 'v1.1.0' }, 'v1.2.0');
    // 3. Drop the old pin, whenever after that.
    history.next({ keys: [B], supportedFrom: 'v1.1.0' });
    expect(sign(history.dir, 'v1.3.0', 'b').status).toBe(0);
    history.release({ keys: [B], supportedFrom: 'v1.1.0' }, 'v1.3.0');
    // The old key signs nothing any more: v1.3.0's installs don't pin it.
    expect(sign(history.dir, 'v1.4.0', 'a').out).toContain('not pinned by v1.3.0');
  });

  test('a supportedFrom that names no earlier release stops it', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [A], supportedFrom: 'v1.0.5' });
    const result = sign(history.dir, 'v1.1.0', 'a');
    expect(result.status).toBe(1);
    expect(result.out).toContain('supportedFrom in this checkout is v1.0.5, which is not a release tag here');
  });
});

test.describe('a pins change is checked, not warned about (review 4, M3)', () => {
  const checkPins = (root: string) => cli(root, ['check-pins']);

  test('a stolen key: the release that replaces it, then the one after, and no step needs a warning ignored', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A] }, 'v1.1.0');
    // Pinning only the new key without saying why is refused, on the pull request and when signing.
    history.next({ keys: [B] });
    expect(checkPins(history.dir).status).toBe(1);
    expect(checkPins(history.dir).out).toContain('pins none of the keys every supported release pins (key-a)');
    expect(sign(history.dir, 'v1.2.0', 'a').status).toBe(1);
    // replaces is only for a release that pins none of the field's keys.
    history.next({ keys: [A, B], replaces: ['key-a'] });
    expect(checkPins(history.dir).out).toContain('but this checkout still pins key-a');
    // The stolen-key step: pin only the new key, name the stolen one in replaces, sign with the stolen one.
    history.next({ keys: [B], replaces: ['key-a'] });
    expect(checkPins(history.dir).status).toBe(0);
    expect(sign(history.dir, 'v1.2.0', 'b').status).toBe(1);
    const folder = manifests();
    const signed = cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a');
    expect(signed.status, signed.out).toBe(0);
    expect(signed.out).toContain('the stolen-key step');
    expect(signed.out).not.toMatch(/warning/i);
    // Installs on v1.0.0 and v1.1.0 take it: they pin key-a.
    const verified = cli(history.dir, ['verify', folder, '--tag', 'v1.2.0']);
    expect(verified.status, verified.out).toBe(0);
    history.release({ keys: [B], replaces: ['key-a'] }, 'v1.2.0');
    // The release after it: supportedFrom moves to v1.2.0, replaces goes, the new key signs.
    history.next({ keys: [B], replaces: ['key-a'] });
    expect(checkPins(history.dir).out).toContain('No key is pinned by every supported release');
    history.next({ keys: [B], supportedFrom: 'v1.2.0', replaces: ['key-a'] });
    expect(checkPins(history.dir).out).toContain('names key-a, which not every supported release pins: remove it');
    history.next({ keys: [B], supportedFrom: 'v1.2.0' });
    expect(checkPins(history.dir).status).toBe(0);
    expect(sign(history.dir, 'v1.3.0', 'a').out).toContain('not pinned by v1.2.0');
    const after = sign(history.dir, 'v1.3.0', 'b');
    expect(after.status, after.out).toBe(0);
    expect(after.out).not.toMatch(/warning/i);
  });

  test('a pins change to a key no supported release pins fails on the pull request, when signing and when verifying', async () => {
    // A paste error that still parses, or someone else's key in a "rotate the key" pull request.
    const stranger = await newSigningKey();
    const X = { name: 'key-x', alg: stranger.alg, publicKey: stranger.publicKey };
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [X] });
    expect(checkPins(history.dir).status).toBe(1);
    const folder = manifests();
    const refused = cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a');
    expect(refused.status).toBe(1);
    expect(refused.out).toContain('pins none of the keys every supported release pins (key-a)');
    // Signed by hand with the field's key, the release still doesn't pass verify.
    history.next({ keys: [A] });
    expect(cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a').status).toBe(0);
    history.next({ keys: [X] });
    expect(cli(history.dir, ['verify', folder, '--tag', 'v1.2.0']).status).toBe(1);
  });

  test('check-pins passes the ordinary cases, and needs the tags like the others', () => {
    const history = new History(null).release(null, 'v1.0.0').next({ keys: [] });
    expect(checkPins(history.dir).out).toContain('the next release is the first signed one');
    history.release({ keys: [A] }, 'v1.1.0').next({ keys: [A, B] });
    expect(checkPins(history.dir).out).toContain('can be signed for the installs in the field with key-a');
    expect(checkPins(history.clone('--no-tags')).out).toContain('no release tags');
  });
});

test('verify fails a release that lacks a platform\'s manifest (review 4, L2)', () => {
  const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
  const folder = manifests();
  expect(cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a').status).toBe(0);
  expect(cli(history.dir, ['verify', folder, '--tag', 'v1.2.0']).status).toBe(0);
  rmSync(path.join(folder, 'latest-mac.yml'));
  rmSync(path.join(folder, 'latest-mac.yml.sig'));
  const result = cli(history.dir, ['verify', folder, '--tag', 'v1.2.0']);
  expect(result.status).toBe(1);
  expect(result.out).toContain('MISSING latest-mac.yml');
  expect(REQUIRED_MANIFESTS).toEqual(['latest-linux-arm64.yml', 'latest-linux.yml', 'latest-mac.yml', 'latest.yml']);
});

test.describe('a pins change can\'t switch checking off (review 5, M1 a)', () => {
  test('keys emptied, with or without replaces, is refused by check-pins and sign', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    history.next({ keys: [], replaces: ['key-a'] });
    for (const result of [cli(history.dir, ['check-pins']), sign(history.dir, 'v1.1.0', 'a')]) {
      expect(result.status).toBe(1);
      expect(result.out).toContain('replaces needs a key in keys');
    }
    history.next({ keys: [] });
    for (const result of [cli(history.dir, ['check-pins']), sign(history.dir, 'v1.1.0', 'a')]) {
      expect(result.status).toBe(1);
      expect(result.out).toContain('this checkout pins no key while v1.0.0');
    }
  });

  test('replaces with no supported release that pins anything is refused', () => {
    const history = new History(null).release(null, 'v1.0.0').next({ keys: [B], replaces: ['key-a'] });
    const result = cli(history.dir, ['check-pins']);
    expect(result.status).toBe(1);
    expect(result.out).toContain('names key-a, but no supported release pins anything');
  });
});

test.describe('an incomplete set of tags is not a small field (review 5, L1)', () => {
  test('only the release\'s own tag fetched: refused, not "first signed release"', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A] }, 'v1.1.0').next({ keys: [A, B] });
    history.git('tag', 'v1.2.0');
    const clone = history.clone('--no-tags');
    execFileSync('git', ['fetch', '-q', 'origin', 'tag', 'v1.2.0'], { cwd: clone, env });
    const result = cli(clone, ['sign', manifests(), '--tag', 'v1.2.0'], 'b');
    expect(result.status).toBe(1);
    expect(result.out).toContain('no release tag before v1.2.0');
  });

  test('supportedFrom is checked against every tag, also when no earlier tag names it', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [A], supportedFrom: 'v1.1.0' });
    expect(cli(history.dir, ['check-pins']).out).toContain('is v1.1.0, which is not a release tag here');
    history.release({ keys: [A] }, 'v1.1.0').next({ keys: [A], supportedFrom: 'v1.1.0' });
    // v1.1.0 exists, but it is not before v1.0.5.
    expect(sign(history.dir, 'v1.0.5', 'a').out).toContain('is v1.1.0, which is not a release tag before this one');
  });
});

test.describe('the signing script in a repository that pins nothing yet (moved here from the guard spec, review 5, L2)', () => {
  const unpinned = () => new History({ keys: [] }).release({ keys: [] }, 'v1.0.0');
  const sigs = (dir: string) => readdirSync(dir).filter((name) => name.endsWith('.sig')).sort();

  test('without a key it signs nothing, says why and succeeds', () => {
    const folder = manifests();
    const result = cli(unpinned().dir, ['sign', folder, '--tag', 'v1.2.0']);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set)');
    expect(sigs(folder)).toEqual([]);
  });

  test('a key that is configured but not there fails the release', () => {
    const history = unpinned();
    const folder = manifests();
    const result = spawnSync(process.execPath, [path.join(history.dir, 'scripts', 'sign-update-manifests.mjs'), 'sign', folder, '--tag', 'v1.2.0'], { cwd: work, encoding: 'utf8', env: { ...env, BULWARK_UPDATE_SIGNING_KEY_FILE: path.join(work, 'no-such-key.json') } });
    expect(result.status).toBe(1);
    expect(sigs(folder)).toEqual([]);
  });

  test('only update manifests are signed: electron-builder.yml or any other *.yml stops it', () => {
    const history = unpinned();
    for (const other of ['electron-builder.yml', 'builder-debug.yml', '-x-linux.yml']) {
      const folder = manifests();
      copyFileSync(MANIFEST, path.join(folder, other));
      const result = cli(history.dir, ['sign', folder, '--tag', 'v1.2.0'], 'a');
      expect(result.status, other).toBe(1);
      expect(result.out).toContain(`not update manifests: ${other}`);
      expect(sigs(folder)).toEqual([]);
    }
  });

  test('with the key, every manifest gets a .sig the app accepts', async () => {
    const folder = manifests();
    const result = cli(unpinned().dir, ['sign', folder, '--tag', 'v1.2.0'], 'a');
    expect(result.status, result.out).toBe(0);
    expect(result.out).not.toContain(keyA.secretKey);
    expect(sigs(folder)).toEqual(REQUIRED_MANIFESTS.map((name) => `${name}.sig`).sort());
    for (const name of REQUIRED_MANIFESTS) {
      const signature = readFileSync(path.join(folder, `${name}.sig`), 'utf8');
      expect(await checkManifest({ mode: 'require', keys: [A], fileName: name, manifest: readFileSync(path.join(folder, name)), signature }), name).toMatchObject({ ok: true });
    }
  });

  test('offline: --expect signs only the manifests the release run recorded', () => {
    const history = unpinned();
    const folder = manifests();
    const hash = (name: string) => createHash('sha256').update(readFileSync(path.join(folder, name))).digest('hex');
    const list = path.join(work, `list-${(count += 1)}`);
    writeFileSync(list, REQUIRED_MANIFESTS.map((name) => `${hash(name)}  ${name}\n`).join(''));
    writeFileSync(path.join(folder, 'latest-mac.yml'), 'version: 9.9.9\n');
    let result = cli(history.dir, ['sign', folder, '--tag', 'v1.2.0', '--expect', list], 'a');
    expect(result.status).toBe(1);
    expect(result.out).toContain('is not the file the release run recorded');
    expect(sigs(folder)).toEqual([]);
    copyFileSync(MANIFEST, path.join(folder, 'latest-mac.yml'));
    result = cli(history.dir, ['sign', folder, '--tag', 'v1.2.0', '--expect', list], 'a');
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('The manifests are the ones the release run recorded.');
  });

  test('sign and pinned refuse --pins: they always read the field from the tags', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    const pins = path.join(work, `pins-${(count += 1)}.json`);
    writeFileSync(pins, JSON.stringify({ mode: 'check-when-present', keys: [B] }));
    for (const args of [['sign', manifests(), '--tag', 'v1.1.0', '--pins', pins], ['pinned', '--tag', 'v1.1.0', '--pins', pins]]) {
      const result = cli(history.dir, args, 'b');
      expect(result.status, args[0]).toBe(1);
      expect(result.out).toContain('--pins is only for verify and check-pins');
    }
  });
});

test('check-pins counts only the tags below the next version, as signing it would (review 5, L4)', () => {
  // A 1.2.x hotfix line after a rotation on 1.3: the branch still pins key-a.
  const history = new History({ keys: [A] })
    .release({ keys: [A] }, 'v1.2.0')
    .release({ keys: [A, B] }, 'v1.2.5')
    .release({ keys: [B], supportedFrom: 'v1.2.5' }, 'v1.3.0')
    .next({ keys: [A] })
    .version('1.2.6');
  const result = cli(history.dir, ['check-pins']);
  expect(result.status, result.out).toBe(0);
  expect(sign(history.dir, 'v1.2.6', 'a').status).toBe(0);
  // Counted against every tag (the main line's next version), the same pins fail.
  expect(cli(history.dir, ['check-pins', '--tag', 'v1.4.0']).status).toBe(1);
});

test('supportedFrom on a prerelease is refused while it would leave stable installs behind (review 5, M2)', () => {
  const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release({ keys: [A, B] }, 'v1.1.0-beta.70').next({ keys: [A, B], supportedFrom: 'v1.1.0-beta.70' });
  for (const result of [cli(history.dir, ['check-pins']), sign(history.dir, 'v1.1.0-beta.71', 'b')]) {
    expect(result.status).toBe(1);
    expect(result.out).toContain('is the prerelease v1.1.0-beta.70, which leaves the stable installs on v1.0.0 behind');
  }
  // A stable N is what step 2 names.
  history.release({ keys: [A, B] }, 'v1.1.0').next({ keys: [A, B], supportedFrom: 'v1.1.0' });
  expect(sign(history.dir, 'v1.2.0-beta.1', 'b').status).toBe(0);
});

test('a release tag on a blob stops them, and is never read as "pins nothing" (review 5, L6)', () => {
  const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').next({ keys: [A, B] });
  const blob = history.git('hash-object', '-w', path.join(history.dir, PINS)).trim();
  history.git('tag', 'v1.0.5', blob);
  for (const result of [cli(history.dir, ['check-pins']), sign(history.dir, 'v1.1.0', 'b'), cli(history.dir, ['pinned', '--tag', 'v1.1.0'])]) {
    expect(result.status).toBe(1);
    expect(result.out).toContain("git could not read v1.0.5 as a release: it doesn't point at a commit or tree");
  }
});

test.describe('what the script says (review 5, nits)', () => {
  test('left behind are only the releases that don\'t pin the signing key', () => {
    const history = new History({ keys: [A] })
      .release({ keys: [A] }, 'v1.0.0')
      .release({ keys: [A, B] }, 'v1.1.0-beta.1')
      .release({ keys: [A, B] }, 'v1.1.0')
      .next({ keys: [A, B], supportedFrom: 'v1.1.0' });
    const signed = sign(history.dir, 'v1.2.0', 'b');
    expect(signed.status, signed.out).toBe(0);
    expect(signed.out).toContain('left behind by supportedFrom v1.1.0: v1.0.0 (');
    expect(signed.out).not.toContain('v1.1.0-beta.1 (their');
  });

  test('a supportedFrom past every pinning release says so, not "first signed"', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0').release(null, 'v1.1.0').next({ keys: [B], supportedFrom: 'v1.1.0' });
    const result = cli(history.dir, ['check-pins']);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain('supportedFrom v1.1.0 leaves behind every release that pins a key (v1.0.0)');
    expect(result.out).not.toContain('first signed');
  });
});

test.describe('the gate outside the repository (review 5, M1 b)', () => {
  const gate = (root: string, expected?: string, signing?: string) =>
    spawnSync(process.execPath, [path.join(root, 'scripts', 'sign-update-manifests.mjs'), 'gate'], {
      cwd: work,
      encoding: 'utf8',
      env: { ...env, ...(expected === undefined ? {} : { BULWARK_UPDATE_PINS_SHA256: expected }), ...(signing === undefined ? {} : { BULWARK_UPDATE_SIGNING: signing }) },
    });
  const fingerprint = (root: string) => cli(root, ['pins-fingerprint']).out.trim();

  /**
   * The admin's line as the README has it (review 6, M2): the program between `<prefix>'` and
   * `' pins.json`. Single-quoted in sh, so it reaches the interpreter exactly as written.
   */
  const readmeLine = (prefix: string) => {
    const end = "' pins.json";
    const lines = readFileSync(path.join(ROOT, 'README.md'), 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith(prefix) && line.endsWith(end));
    // The checklist repeats the node line: every copy must be the same.
    expect(lines.length, `a line starting with ${prefix} in the README`).toBeGreaterThan(0);
    expect(new Set(lines).size, `every copy of the line starting with ${prefix} is the same`).toBe(1);
    const program = lines[0].slice(prefix.length, -end.length);
    expect(program).not.toContain("'");
    return program;
  };
  const adminFiles = () => [
    readFileSync(path.join(ROOT, PINS), 'utf8'),
    readFileSync(path.join(ROOT, 'test', 'fixtures', 'update-signature', 'pins-two-keys-require.json'), 'utf8'),
  ];

  test('nothing pinned and no value: passes, as today; a key or "require" without a value: fails', () => {
    const history = new History({ keys: [] }).release({ keys: [] }, 'v1.0.0');
    expect(gate(history.dir).status).toBe(0);
    history.next({ keys: [A] });
    let result = gate(history.dir);
    expect(result.status).toBe(1);
    expect(`${result.stdout}${result.stderr}`).toContain(`UPDATE_PINS_SHA256 is not set in this environment, so nothing is signed. A repository admin who has checked the pins sets it to ${fingerprint(history.dir)}`);
    history.next({ keys: [], mode: 'require' });
    expect(gate(history.dir).status).toBe(1);
  });

  test('the admin\'s value lets exactly those pins through; any change of keys or mode is stopped', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    const agreed = fingerprint(history.dir);
    expect(gate(history.dir, agreed).status).toBe(0);
    for (const changed of [{ keys: [B] }, { keys: [A, B] }, { keys: [A], mode: 'require' }, { keys: [B], replaces: ['key-a'] }]) {
      history.next(changed);
      const result = gate(history.dir, agreed);
      expect(result.status, JSON.stringify(changed)).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain('the pins changed without a repository admin\'s agreement, so nothing is signed');
      // Both values, so the admin sees which is which.
      expect(`${result.stdout}${result.stderr}`).toContain(`pins have the fingerprint ${fingerprint(history.dir)}, but UPDATE_PINS_SHA256 is ${agreed}:`);
      // And it says how an old-line hotfix gets out, where the README says it.
      expect(`${result.stdout}${result.stderr}`).toContain('A hotfix on a release line from before a key change is signed offline, with the value left alone: see "A hotfix on an older line" in the README');
    }
    expect(readFileSync(path.join(ROOT, 'README.md'), 'utf8')).toContain('**A hotfix on an older line.**');
    // A value that isn't a fingerprint at all: refused, with both values shown.
    history.next({ keys: [A] });
    const wrong = gate(history.dir, 'yes');
    expect(wrong.status).toBe(1);
    expect(`${wrong.stdout}${wrong.stderr}`).toContain(`UPDATE_PINS_SHA256 is "yes", not a SHA-256 in hex (64 characters 0-9 and a-f): nothing is signed. This checkout's pins have the fingerprint ${agreed}`);
    // Upper-case hex, as someone may paste it, is the same value (review 6).
    const upper = gate(history.dir, agreed.toUpperCase());
    expect(upper.status, upper.stdout + upper.stderr).toBe(0);
    expect(upper.stdout).toContain(`The pins have the fingerprint the environment expects (${agreed})`);
  });

  test('offline, the run signs nothing: a missing or different value is reported, not enforced; any other UPDATE_SIGNING enforces it', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    const agreed = fingerprint(history.dir);
    history.next({ keys: [A, B] });
    for (const expected of [agreed, undefined, 'yes']) {
      const result = gate(history.dir, expected, 'offline');
      expect(result.status, String(expected)).toBe(0);
      expect(result.stdout).toContain('Signing is offline (UPDATE_SIGNING), so this run signs nothing and the gate only reports:');
      expect(result.stdout).toContain(`checks that ${fingerprint(history.dir)} is the fingerprint agreed for this release line`);
    }
    for (const signing of ['', 'Offline', 'ci']) expect(gate(history.dir, agreed, signing).status, signing).toBe(1);
  });

  test('the admin\'s node line in the README prints the script\'s value, for the empty pins file and a two-key "require" file', () => {
    const program = readmeLine("node -e '");
    const seen = new Set<string>();
    for (const text of adminFiles()) {
      const file = path.join(work, `pins-${(count += 1)}.json`);
      writeFileSync(file, text);
      const admin = spawnSync(process.execPath, ['-e', program, file], { cwd: work, encoding: 'utf8' });
      expect(admin.status, admin.stderr).toBe(0);
      expect(admin.stdout).toBe(`${fingerprint(new History(text).dir)}\n`);
      seen.add(admin.stdout);
    }
    expect(seen.size).toBe(2);
  });

  test('the admin\'s python line in the README prints the script\'s value too', () => {
    const python = ['python3', 'python'].find((name) => /^Python 3\./.test(`${spawnSync(name, ['--version'], { encoding: 'utf8' }).stdout ?? ''}`));
    test.skip(!python, 'no Python 3 on this machine');
    const program = readmeLine("python3 -I -c '");
    for (const text of adminFiles()) {
      const file = path.join(work, `pins-${(count += 1)}.json`);
      writeFileSync(file, text);
      const admin = spawnSync(python as string, ['-I', '-c', program, file], { cwd: work, encoding: 'utf8' });
      expect(admin.status, admin.stderr).toBe(0);
      expect(admin.stdout.replace(/\r\n/g, '\n')).toBe(`${fingerprint(new History(text).dir)}\n`);
    }
  });

  // The admin's line in the README hashes the same text, so the form is fixed: these values are
  // literals, not computed by the code under test (review 6, mutation 12).
  test('the fingerprint\'s form is fixed: the empty pins file and the two-key test file give known values', () => {
    const [empty, twoKeys] = adminFiles();
    expect(JSON.parse(empty)).toEqual({ mode: 'check-when-present', keys: [] });
    expect(fingerprint(new History(empty).dir)).toBe('716edf01e16c2a28755d190cad3aa544069ceb76072f811ee088cf7e24b28d10');
    expect(fingerprint(new History(twoKeys).dir)).toBe('a15cd7af6ee5a9142b9be35e5ad0e69308d35cd539e053635d393e1dccbe109a');
  });

  test('the fingerprint is the keys and the mode only: names, order, supportedFrom and replaces don\'t change it', () => {
    const history = new History({ keys: [A, B] }).release({ keys: [A, B] }, 'v1.0.0');
    const base = fingerprint(history.dir);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    history.next({ keys: [B, A] });
    expect(fingerprint(history.dir)).toBe(base);
    history.next({ keys: [{ ...A, name: 'renamed' }, B], supportedFrom: 'v1.0.0' });
    expect(fingerprint(history.dir)).toBe(base);
    history.next({ keys: [A, B], mode: 'require' });
    expect(fingerprint(history.dir)).not.toBe(base);
  });

  test('check-pins prints the fingerprint, and says when the pins change what the admin must set', () => {
    const history = new History({ keys: [A] }).release({ keys: [A] }, 'v1.0.0');
    let result = cli(history.dir, ['check-pins']);
    expect(result.out).toContain(`Pins fingerprint: ${fingerprint(history.dir)}`);
    expect(result.out).not.toContain('The pins change');
    history.next({ keys: [A, B] });
    result = cli(history.dir, ['check-pins']);
    expect(result.status, result.out).toBe(0);
    expect(result.out).toContain(`The pins change against v1.0.0. After merging, a repository admin sets UPDATE_PINS_SHA256 in the beta and release environments to ${fingerprint(history.dir)}`);
  });
});
