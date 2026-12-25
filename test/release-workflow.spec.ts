import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { MANIFEST_SOURCES } from '../scripts/update-manifests';

/**
 * What a run of the release workflow can do, read from its text: running it takes GitHub. The
 * shell steps that guard publishing are also run here, with bash, on files laid out as the
 * artifacts would be.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const workflow = readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');

function step(name: string): string {
  const start = workflow.indexOf(`- name: ${name}\n`);
  if (start === -1) throw new Error(`no step named ${name}`);
  const next = workflow.indexOf('\n      - name: ', start + 1);
  return workflow.slice(start, next === -1 ? undefined : next);
}

test('a release needs the helper checked and its crates audited', () => {
  const checks = workflow.split('\n').filter((line) => line.includes('test/native.spec.ts -g "what the binary"'));
  expect(checks.length, 'Windows, macOS and Linux').toBe(3);
  expect(workflow).toContain('run: cargo audit');
  expect(/needs: \[[^\]]*audit-native[^\]]*\]\n\s+if: needs\.prepare\.outputs\.publish/.test(workflow)).toBe(true);
  expect(workflow).not.toContain('rustup toolchain install stable');
});

test('only a push publishes: a manual run on a tag only builds', () => {
  const lines = step('Read versions').split('\n').filter((line) => line.includes('publish=true'));
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) expect(line).toContain('"$EVENT_NAME" = "push"');
});

// An update on Windows downloads only the blocks that changed: electron-updater needs the new
// installer's blockmap and the old one's, both on the release.
test('Windows publishes a blockmap next to each installer, and the build makes them', () => {
  const upload = workflow.slice(workflow.indexOf('name: release-windows'));
  const paths = upload.slice(0, upload.indexOf('if-no-files-found'));
  expect(paths).toContain('release/*.exe.blockmap');
  // The publish step uploads all of it, and the provenance covers the blockmaps too.
  expect(step('Publish')).toContain('gh release upload "$tag" release/* --clobber');
  expect(step('Attest build provenance')).toContain('release/*.blockmap');
  const config = readFileSync(path.join(ROOT, 'electron-builder.yml'), 'utf8');
  expect(config).toMatch(/^ {2}differentialPackage: true$/m);
});

function job(name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  if (start === -1) throw new Error(`no job named ${name}`);
  const next = workflow.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
  return next === -1 ? workflow.slice(start) : workflow.slice(start, start + 1 + next);
}

test('the jobs that build the installers install from the lockfile, with no cache in between', () => {
  for (const name of ['windows', 'macos', 'linux']) {
    expect(job(name), name).toContain('run: npm ci');
    expect(job(name), name).not.toMatch(/^\s+cache:|actions\/cache/m);
  }
});

test('the arm64 Linux build takes fpm and all it needs from the lock file', () => {
  const tools = step('Install build tools');
  expect(tools).toMatch(/BUNDLE_FROZEN=true BUNDLE_GEMFILE="\$PWD\/build\/linux-fpm\/Gemfile" bundle install/);
  expect(workflow).not.toContain('gem install');
  const lock = readFileSync(path.join(ROOT, 'build', 'linux-fpm', 'Gemfile.lock'), 'utf8').replace(/\r\n/g, '\n');
  expect(lock).toMatch(/^ {2}fpm \(= 1\.16\.0\)$/m);
  expect(lock).toMatch(/^ {2}fpm \(1\.16\.0\) sha256=[0-9a-f]{64}$/m);
});

// The update manifests' signatures (src/main/update-keys.ts): signed by a job that holds the key
// and no write token, and the release waits for it and publishes the .sig files.
test('a job of its own signs the update manifests, and the release waits for it', () => {
  const sign = job('sign-manifests');
  expect(sign).toContain('node scripts/sign-update-manifests.mjs sign manifests --tag "v$VERSION"');
  // The earlier releases' tags are there: their pins decide.
  expect(sign).toContain('fetch-depth: 0');
  expect(job('verify-signatures')).toContain('fetch-depth: 0');
  expect(sign).toContain('pattern: manifests-*');
  expect(sign).toMatch(/permissions:\n\s+contents: read\n/);
  expect(sign).not.toMatch(/contents: write|id-token|GITHUB_TOKEN/);
  expect(sign).toContain("environment: ${{ github.ref == 'refs/heads/main' && 'beta' || 'release' }}");
  expect(sign).toContain('npm ci --ignore-scripts');
  expect(sign).not.toContain('cache: npm');
  // The key only in the step that signs, and gone at its end.
  expect(workflow.split('secrets.BULWARK_UPDATE_SIGNING_KEY').length).toBe(2);
  expect(step('Sign the update manifests')).toContain('rm -f "$RUNNER_TEMP/update-signing-key.json"');
  expect(step('Upload signatures')).toContain('name: release-signatures');
  expect(job('release')).toMatch(/needs: \[[^\]]*sign-manifests[^\]]*\]/);
  // Every build job hands its manifests over.
  for (const name of ['manifests-windows', 'manifests-macos', 'manifests-linux-${{ matrix.arch }}']) expect(workflow).toContain(`name: ${name}\n`);
  expect(job('release')).toContain('pattern: release-*');
  expect(step('Publish')).toContain('gh release upload "$tag" release/* --clobber');
});

// With a key pinned in the app, a release that went out unsigned must not pass unnoticed: the
// published manifests are checked as installs download them, by a read-only job.
test('the published release is verified against the pinned keys', () => {
  const verify = job('verify-signatures');
  expect(verify).toMatch(/needs: \[[^\]]*release[^\]]*\]/);
  expect(verify).toMatch(/permissions:\n\s+contents: read\n/);
  expect(verify).not.toMatch(/contents: write|id-token|secrets\.BULWARK/);
  expect(verify).toContain(`gh release download "v$VERSION" -p '*.yml' -p '*.yml.sig'`);
  expect(verify).toContain('node scripts/sign-update-manifests.mjs verify "$RUNNER_TEMP/published"');
  // The release job itself still runs no checked-out code.
  expect(job('release')).not.toContain('actions/checkout');
});

// Before anything is public, in plain shell: the manifests about to go out are the ones the
// signing job recorded, and with a key pinned each has its .sig (review 2, L2).
test('the release job checks the manifests against what was signed before it creates the release', () => {
  const sign = job('sign-manifests');
  expect(sign).toContain('node scripts/sign-update-manifests.mjs pinned --tag "v$VERSION"');
  expect(step('Record what was signed')).toContain('sha256sum --text -- "${files[@]}" > "$RUNNER_TEMP/manifests.sha256"');
  expect(step('Upload the manifest hashes')).toContain('name: signed-manifests');
  const release = job('release');
  const check = step('Check the manifests against what was signed');
  expect(check).toContain('sha256sum -c --strict -- "$list"');
  expect(check).toContain('diff -u "$RUNNER_TEMP/signed.txt" "$RUNNER_TEMP/publishing.txt"');
  expect(check).toContain('PINNED: ${{ needs.sign-manifests.outputs.pinned }}');
  expect(check).toMatch(/if \[ ! -f "\$manifest\.sig" \]/);
  // In that order, and with nothing checked out.
  expect(release.indexOf('Check the manifests against what was signed')).toBeLessThan(release.indexOf('gh release create'));
  expect(release.indexOf('name: signed-manifests')).toBeLessThan(release.indexOf('Check the manifests against what was signed'));
  expect(release).not.toContain('actions/checkout');
  // It only prints the offline steps for the maintainer; it runs none of them.
  expect(release).not.toMatch(/^\s+(node|npm|npx) /m);
  expect(job('verify-signatures')).toContain('verify "$RUNNER_TEMP/published" --tag "v$VERSION"');
});

// Offline custody is a choice, made with a repository variable: the release then stays a draft
// for the maintainer to sign. A missing secret alone is never taken as that choice (review 2, M2).
test('offline signing leaves a draft and says what to do; only the variable chooses it', () => {
  const sign = step('Sign the update manifests');
  expect(sign).toContain('SIGNING_MODE: ${{ vars.UPDATE_SIGNING }}');
  expect(sign).toMatch(/offline\)\n\s+echo "UPDATE_SIGNING is offline[^\n]*"\n\s+exit 0/);
  expect(sign).toMatch(/\*\)\n\s+echo "::error title=Update signatures::The variable UPDATE_SIGNING/);
  // Unset: the script decides, and it fails without a key once one is pinned.
  expect(sign).toMatch(/""\) ;;/);
  expect(sign).toContain('node scripts/sign-update-manifests.mjs sign manifests --tag "v$VERSION" || status=$?');
  const publish = step('Publish');
  expect(publish).toContain('SIGNING_MODE: ${{ vars.UPDATE_SIGNING }}');
  const offline = publish.slice(publish.indexOf('if [ "$SIGNING_MODE" = offline ]'), publish.indexOf('gh release edit "$tag" --draft=false "${flags[@]}"'));
  expect(offline).toContain('exit 0');
  // The run's hash list, where the maintainer gets it, and the steps that check the draft against it (review 3, L4).
  expect(offline).toContain('cat "$RUNNER_TEMP/signed/manifests.sha256"');
  for (const line of ['git fetch --unshallow --tags || git fetch --tags', 'npm ci --ignore-scripts', 'gh run download $GITHUB_RUN_ID -R $GH_REPO -n signed-manifests -D expected', '--tag $tag --expect expected/manifests.sha256']) {
    expect(offline).toContain(line);
  }
  expect(offline.indexOf('-n signed-manifests')).toBeLessThan(offline.indexOf('sign manifests'));
  // The tag completeness check, the same lines as the README's, before signing (review 6).
  const readme = readFileSync(path.join(import.meta.dirname, '..', 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const completeness = readme.split('\n').map((line) => line.trim().replace(/\s+#.*$/, '')).filter((line) => line === 'git fetch --tags --force' || line.startsWith('diff <(git ls-remote'));
  expect(completeness).toHaveLength(2);
  expect(offline).toContain('echo "git fetch --tags --force"');
  expect(offline).toContain(`echo '${completeness[1]}'`);
  expect(offline.indexOf(completeness[1])).toBeLessThan(offline.indexOf('sign manifests'));
  expect(offline).toContain('>> "$GITHUB_STEP_SUMMARY"');
  for (const line of ["gh release download $tag -R $GH_REPO -p '*.yml' -D manifests", 'node scripts/sign-update-manifests.mjs sign manifests --tag $tag', 'gh release upload $tag -R $GH_REPO manifests/*.yml.sig', 'node scripts/sign-update-manifests.mjs verify check --tag $tag', 'gh release edit $tag -R $GH_REPO --draft=false']) {
    expect(offline).toContain(line);
  }
  // The create and upload come first, the publish only outside offline.
  expect(publish.indexOf('gh release upload "$tag" release/* --clobber')).toBeLessThan(publish.indexOf('if [ "$SIGNING_MODE" = offline ]'));
  // UPDATE_SIGNING is a variable of the environment, so offline for a hotfix in release leaves the
  // betas alone: every job that reads it runs in an environment, and verify only follows a publish
  // (review 6, M2).
  for (const name of ['sign-manifests', 'release']) expect(job(name)).toContain("environment: ${{ github.ref == 'refs/heads/main' && 'beta' || 'release' }}");
  expect(job('verify-signatures')).not.toContain('vars.UPDATE_SIGNING');
  expect(job('verify-signatures')).toContain("if: needs.release.outputs.published == 'true'");
  expect(job('release')).toContain('published: ${{ steps.publish.outputs.published }}');
  expect(publish).toMatch(/gh release edit "\$tag" --draft=false "\$\{flags\[@\]\}"\n\s+echo "published=true" >> "\$GITHUB_OUTPUT"/);
  expect(offline).not.toContain('published=true');
  // The gate learns that the run signs nothing.
  expect(step('Compare the pins with the environment\'s fingerprint')).toContain('BULWARK_UPDATE_SIGNING: ${{ vars.UPDATE_SIGNING }}');
});

/** bash: Git's on Windows (never WSL's), the system's elsewhere; null when there is none. */
function bash(): string | null {
  if (process.platform !== 'win32') return 'bash';
  try {
    const exec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
    const candidate = path.resolve(exec, '..', '..', '..', 'bin', 'bash.exe');
    return existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/** The step's `run:` script, as GitHub hands it to bash. */
function script(name: string): string {
  const text = step(name);
  const lines = text.slice(text.indexOf('        run: |\n') + '        run: |\n'.length).split('\n');
  return lines.filter((line) => line.startsWith('          ') || line === '').map((line) => line.slice(10)).join('\n');
}

/** Runs a step's script in `cwd` with RUNNER_TEMP and the given environment; its exit code and output. */
function runStep(name: string, cwd: string, runnerTemp: string, env: Record<string, string> = {}) {
  const result = spawnSync(bash()!, ['-e', '-o', 'pipefail', '-c', script(name)], { cwd, encoding: 'utf8', env: { ...process.env, RUNNER_TEMP: runnerTemp, ...env } });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test.describe('the steps that guard publishing, run with bash (review 3, L2)', () => {
  test.skip(!bash(), 'needs bash');
  let work: string;
  test.beforeEach(() => {
    work = mkdtempSync(path.join(tmpdir(), 'bulwark-release-steps-'));
  });
  test.afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  /** artifacts/<name>/<file> as download-artifact leaves them unmerged. */
  function artifacts(files: Record<string, Record<string, string>>): void {
    for (const [artifact, content] of Object.entries(files)) {
      mkdirSync(path.join(work, 'artifacts', artifact), { recursive: true });
      for (const [name, text] of Object.entries(content)) writeFileSync(path.join(work, 'artifacts', artifact, name), text);
    }
  }

  /** The signing job's list, for these files. */
  function signedList(files: Record<string, string>): void {
    mkdirSync(path.join(work, 'signed'), { recursive: true });
    writeFileSync(path.join(work, 'signed', 'manifests.sha256'), Object.entries(files).map(([name, text]) => `${sha(text)}  ${name}\n`).join(''));
  }

  const signed = { 'latest.yml': 'version: 1.2.0\n', 'latest.yml.sig': '{"v":1}\n', 'latest-mac.yml': 'version: 1.2.0\nmac\n', 'latest-mac.yml.sig': '{"v":1,"m":1}\n' };
  const assembled = () => runStep('Put the release together', work, work);
  const check = (env: Record<string, string>) => runStep('Check the manifests against what was signed', path.join(work, 'release'), work, env);

  test('the artifacts are put together, and a name that comes twice stops it', () => {
    artifacts({ 'release-windows': { 'latest.yml': signed['latest.yml'], 'a.exe': 'x' }, 'release-macos': { 'latest-mac.yml': signed['latest-mac.yml'] }, 'release-signatures': { 'latest.yml.sig': signed['latest.yml.sig'], 'latest-mac.yml.sig': signed['latest-mac.yml.sig'] } });
    expect(assembled().status).toBe(0);
    expect(readFileSync(path.join(work, 'release', 'latest.yml.sig'), 'utf8')).toBe(signed['latest.yml.sig']);
    rmSync(path.join(work, 'release'), { recursive: true });
    // A build job that brings its own latest.yml.sig.
    artifacts({ 'release-linux-arm64': { 'latest.yml.sig': 'garbage' } });
    const result = assembled();
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('latest.yml.sig comes from more than one build artifact');
  });

  test('only plain names, compared without case, and nothing that looks like a manifest without being named one (review 4, L2)', () => {
    for (const [artifact, name] of [['release-linux-arm64', 'latest.YML'], ['release-linux-arm64', 'latest.yml.SIG'], ['release-linux-arm64', 'latest.yml '], ['release-linux-arm64', 'Latest.yml'], ['release-macos', 'a b.zip'], ['release-macos', 'latest.yaml']] as const) {
      rmSync(path.join(work, 'artifacts'), { recursive: true, force: true });
      rmSync(path.join(work, 'release'), { recursive: true, force: true });
      artifacts({ 'release-windows': { 'latest.yml': signed['latest.yml'] }, [artifact]: { [name]: 'x' } });
      const result = assembled();
      expect(result.status, name).not.toBe(0);
    }
    // A folder inside an artifact, even with a plain name.
    rmSync(path.join(work, 'artifacts'), { recursive: true, force: true });
    rmSync(path.join(work, 'release'), { recursive: true, force: true });
    artifacts({ 'release-windows': { 'latest.yml': signed['latest.yml'] } });
    mkdirSync(path.join(work, 'artifacts', 'release-windows', 'notes'));
    const folder = assembled();
    expect(folder.status).not.toBe(0);
    expect(folder.out).toContain('is not a file with a plain name');
    rmSync(path.join(work, 'artifacts'), { recursive: true, force: true });
    rmSync(path.join(work, 'release'), { recursive: true, force: true });
    artifacts({ 'release-windows': { 'latest.yml': signed['latest.yml'], 'Bulwark-Setup-1.2.0-x64.exe': 'x' }, 'release-macos': { 'latest-mac.yml': signed['latest-mac.yml'] } });
    expect(assembled().status).toBe(0);
  });

  test('what goes out must be what was recorded after signing, .sig files included', () => {
    artifacts({ 'release-windows': { 'latest.yml': signed['latest.yml'], 'latest-mac.yml': signed['latest-mac.yml'] }, 'release-signatures': { 'latest.yml.sig': signed['latest.yml.sig'], 'latest-mac.yml.sig': signed['latest-mac.yml.sig'] } });
    signedList(signed);
    expect(assembled().status).toBe(0);
    expect(check({ PINNED: '1', SIGNING_MODE: '' }).status).toBe(0);
    // A .sig with other bytes than were recorded.
    writeFileSync(path.join(work, 'release', 'latest.yml.sig'), 'garbage');
    let result = check({ PINNED: '1', SIGNING_MODE: '' });
    expect(result.status).not.toBe(0);
    writeFileSync(path.join(work, 'release', 'latest.yml.sig'), signed['latest.yml.sig']);
    // A .sig that wasn't recorded at all.
    writeFileSync(path.join(work, 'release', 'beta.yml.sig'), 'x');
    result = check({ PINNED: '1', SIGNING_MODE: '' });
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('are not the ones the signing job recorded');
    rmSync(path.join(work, 'release', 'beta.yml.sig'));
    // A manifest changed after signing.
    writeFileSync(path.join(work, 'release', 'latest-mac.yml'), 'version: 9.9.9\n');
    expect(check({ PINNED: '1', SIGNING_MODE: '' }).status).not.toBe(0);
  });

  test('with one key pinned, a manifest without a .sig stops it; offline, it may', () => {
    const unsigned = { 'latest.yml': signed['latest.yml'] };
    artifacts({ 'release-windows': unsigned });
    signedList(unsigned);
    expect(assembled().status).toBe(0);
    const result = check({ PINNED: '1', SIGNING_MODE: '' });
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('latest.yml has no signature');
    expect(check({ PINNED: '0', SIGNING_MODE: '' }).status).toBe(0);
    expect(check({ PINNED: '1', SIGNING_MODE: 'offline' }).status).toBe(0);
  });

  test('a pin count that is missing or not a number stops the release (review 3, L5)', () => {
    const unsigned = { 'latest.yml': signed['latest.yml'] };
    artifacts({ 'release-windows': unsigned });
    signedList(unsigned);
    expect(assembled().status).toBe(0);
    for (const pinned of ['', 'abc', '-1', '1 ']) {
      const result = check({ PINNED: pinned, SIGNING_MODE: 'offline' });
      expect(result.status, JSON.stringify(pinned)).not.toBe(0);
      expect(result.out).toContain('The signing job gave no count of pinned keys');
    }
  });

  test('the signing job fails when it can\'t count the pinned keys, and never writes an empty count', () => {
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    const output = path.join(work, 'output');
    for (const [fake, ok] of [['echo 2', true], ['exit 1', false], ['echo two', false], ['echo', false]] as const) {
      writeFileSync(path.join(bin, 'node'), `#!/bin/sh\n${fake}\n`, { mode: 0o755 });
      writeFileSync(output, '');
      const result = runStep('Read the pinned keys', work, work, { VERSION: '1.2.0', GITHUB_OUTPUT: output, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
      expect(result.status === 0, `${fake}: ${result.out}`).toBe(ok);
      expect(readFileSync(output, 'utf8')).toBe(ok ? 'pinned=2\n' : '');
    }
  });

  test('a stable release below the highest stable tag is not made Latest (review 5, L5)', () => {
    const bin = path.join(work, 'bin');
    mkdirSync(bin);
    const calls = path.join(work, 'gh-calls');
    // gh: the repository's tags for `api`, and every other call written down.
    writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = api ]; then [ -n "$API_FAILS" ] && exit 1; printf '%s\\n' $TAGS; exit 0; fi\necho "$*" >> "${calls.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
    mkdirSync(path.join(work, 'release'));
    writeFileSync(path.join(work, 'notes.md'), 'notes');
    const run = (version: string, tags: string, extra: Record<string, string> = {}) => {
      writeFileSync(calls, '');
      return runStep('Publish', work, work, { VERSION: version, TAGS: tags, SHA: 'abc', GH_REPO: 'o/r', SIGNING_MODE: '', GITHUB_STEP_SUMMARY: path.join(work, 'summary'), GITHUB_OUTPUT: path.join(work, 'output'), PATH: `${bin}${path.delimiter}${process.env.PATH}`, ...extra });
    };
    const publish = (version: string, tags: string) => {
      const result = run(version, tags);
      expect(result.status, result.out).toBe(0);
      return readFileSync(calls, 'utf8').split('\n').find((line) => line.startsWith('release create')) ?? '';
    };
    // No stable tag above it, or no tags at all: Latest, quietly.
    expect(publish('1.0.0', '')).not.toContain('--latest=false');
    expect(publish('1.0.0', 'nightly v1.0.0-beta.3')).not.toContain('--latest=false');
    // A failed tags lookup fails the step and creates nothing, never a Latest hotfix (review 6, L2).
    const failed = run('1.2.1', 'v1.3.0', { API_FAILS: '1' });
    expect(failed.status).not.toBe(0);
    expect(readFileSync(calls, 'utf8')).toBe('');
    expect(publish('1.2.1', 'v1.3.0 v1.2.0 v1.3.0-beta.2')).toContain('--latest=false');
    expect(publish('1.3.1', 'v1.3.0 v1.2.0 v1.4.0-beta.1')).not.toContain('--latest=false');
    expect(publish('1.10.0', 'v1.9.0 v1.2.0')).not.toContain('--latest=false');
    expect(publish('1.4.0-beta.2', 'v1.3.0')).toContain('--prerelease --latest=false');
  });

  test('the signing job records the manifests and their .sig files after signing', () => {
    mkdirSync(path.join(work, 'manifests'));
    for (const [name, text] of Object.entries(signed)) writeFileSync(path.join(work, 'manifests', name), text);
    expect(runStep('Record what was signed', path.join(work, 'manifests'), work).status).toBe(0);
    const recorded = readFileSync(path.join(work, 'manifests.sha256'), 'utf8').trim().split('\n').sort();
    expect(recorded).toEqual(Object.entries(signed).map(([name, text]) => `${sha(text)}  ${name}`).sort());
  });
});

test('the table of who may supply which manifest names every build job, and only those', () => {
  const jobs = ['manifests-windows', 'manifests-macos', ...['x64', 'arm64'].map((arch) => `manifests-linux-${arch}`)];
  expect(Object.keys(MANIFEST_SOURCES).sort()).toEqual(jobs.sort());
  expect(workflow).toContain('name: manifests-windows\n');
  expect(workflow).toContain('name: manifests-macos\n');
  expect(workflow).toContain('name: manifests-linux-${{ matrix.arch }}\n');
  expect(workflow).toMatch(/arch: x64\n[\s\S]*arch: arm64\n/);
  const sign = job('sign-manifests');
  expect(sign).toContain('node scripts/sign-update-manifests.mjs collect manifests-in manifests');
  // Nothing merged: each artifact in its own folder, in both jobs.
  expect(sign).not.toContain('merge-multiple');
  expect(job('release')).not.toContain('merge-multiple');
  // The list is written after signing.
  expect(sign.indexOf('- name: Record what was signed')).toBeGreaterThan(sign.indexOf('- name: Sign the update manifests'));
});

// Every pull request runs the specs that need no Electron window: these assertions among them.
test('the Check workflow runs this spec and the updater rules, not only the *-unit specs (review 3, L3)', () => {
  const check = readFileSync(path.join(ROOT, '.github', 'workflows', 'check.yml'), 'utf8').replace(/\r\n/g, '\n');
  expect(check).toContain('npx playwright test unit.spec.ts updater-rules.spec.ts release-workflow.spec.ts');
  // A pins change is checked against the tags before it is merged (review 4, M3).
  expect(check).toContain('run: node scripts/sign-update-manifests.mjs check-pins');
  expect(check).toContain('fetch-depth: 0');
  expect(check).toContain('node build.mjs --test');
});

// The shell steps of the jobs that sign, publish and verify stop at the first failure, a failure
// inside a pipe included (review 3, nit).
test('every multi-line shell step of the signing, release and verify jobs runs with set -euo pipefail', () => {
  for (const name of ['sign-manifests', 'release', 'verify-signatures']) {
    const text = job(name);
    const steps = text.split('\n      - name: ').slice(1);
    for (const each of steps) {
      if (!each.includes('        run: |\n')) continue;
      const title = each.slice(0, each.indexOf('\n'));
      if (name === 'release' && ['Checksum installers', 'Write the release notes'].includes(title)) continue;
      expect(each, `${name}: ${title}`).toContain('        shell: bash\n');
      expect(each.slice(each.indexOf('        run: |\n')), `${name}: ${title}`).toMatch(/^        run: \|\n          set -euo pipefail\n/);
    }
  }
});

// A merged pins change signs nothing until a repository admin sets the new fingerprint in the
// environment (review 5, M1 b): before the signing step, in the job that betas run too.
test('the signing job compares the pins with the fingerprint the environment holds, before it signs', () => {
  const sign = job('sign-manifests');
  const gate = step('Compare the pins with the environment\'s fingerprint');
  expect(gate).toContain('BULWARK_UPDATE_PINS_SHA256: ${{ vars.UPDATE_PINS_SHA256 }}');
  expect(gate).toContain('node scripts/sign-update-manifests.mjs gate');
  expect(sign.indexOf("- name: Compare the pins with the environment's fingerprint")).toBeGreaterThan(-1);
  expect(sign.indexOf("- name: Compare the pins with the environment's fingerprint")).toBeLessThan(sign.indexOf('- name: Sign the update manifests'));
  // The same job, in the beta and the release environment alike: there is no path around it.
  expect(sign).toContain("environment: ${{ github.ref == 'refs/heads/main' && 'beta' || 'release' }}");
  expect(gate).not.toMatch(/\bif:/);
});

// The beta environment, with the signing key, is reached only from a push to main; a stable tag
// goes to release, which has reviewers; a beta tag pushed by hand is refused (review 6, H1).
test('only a push to main reaches the beta environment; a hand-pushed beta tag is refused', () => {
  for (const name of ['sign-manifests', 'release']) {
    expect(job(name), name).toContain("    environment: ${{ github.ref == 'refs/heads/main' && 'beta' || 'release' }}\n");
  }
  expect(workflow.match(/environment: /g)).toHaveLength(2);
  // The pushes that publish: branch main and v* tags only.
  expect(workflow).toMatch(/on:\n  push:\n    branches:\n      - main\n    tags:\n      - "v\*"\n/);
  const versions = step('Read versions');
  const tagBranch = versions.slice(versions.indexOf('if [ "$REF_TYPE" = "tag" ]; then'), versions.indexOf('          else\n'));
  expect(tagBranch).toMatch(/case "\$version" in\n\s+\*-\*\)\n\s+echo "::error title=Beta tag pushed by hand::[^\n]*"\n\s+exit 1/);
});

// GitHub keeps one waiting job per group and cancels it for a newer one: a stable release shares
// its group with no beta.
test('a stable release waits for no beta to publish, and no beta takes its place', () => {
  expect(job('release')).toContain("    concurrency:\n      group: publish-${{ github.ref_type == 'tag' && github.ref || 'beta' }}-${{ github.repository }}\n      cancel-in-progress: false\n");
});

// Everything the signing step runs is code-owned, not a list that can miss a file (review 6, M1).
test('CODEOWNERS names the owner for the whole tree', () => {
  const owners = readFileSync(path.join(ROOT, '.github', 'CODEOWNERS'), 'utf8').replace(/\r\n/g, '\n');
  const rules = owners.split('\n').filter((line) => line.trim() && !line.startsWith('#'));
  expect(rules).toEqual(['* @rathlinus']);
});
