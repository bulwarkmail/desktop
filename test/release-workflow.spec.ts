import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';

/** What a run of the release workflow can do, read from its text: running it takes GitHub. */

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
  expect(sign).toContain("environment: ${{ contains(needs.prepare.outputs.version, '-') && 'beta' || 'release' }}");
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
  expect(sign).toContain('sha256sum *.yml > "$RUNNER_TEMP/manifests.sha256"');
  expect(step('Upload the manifest hashes')).toContain('name: signed-manifests');
  const release = job('release');
  const check = step('Check the manifests against what was signed');
  expect(check).toContain('sha256sum -c "$RUNNER_TEMP/signed/manifests.sha256"');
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
  expect(sign).toMatch(/\*\)\n\s+echo "::error title=Update signatures::The repository variable UPDATE_SIGNING/);
  // Unset: the script decides, and it fails without a key once one is pinned.
  expect(sign).toMatch(/""\) ;;/);
  expect(sign).toContain('node scripts/sign-update-manifests.mjs sign manifests --tag "v$VERSION" || status=$?');
  const publish = step('Publish');
  expect(publish).toContain('SIGNING_MODE: ${{ vars.UPDATE_SIGNING }}');
  const offline = publish.slice(publish.indexOf('if [ "$SIGNING_MODE" = offline ]'), publish.indexOf('gh release edit "$tag" --draft=false "${flags[@]}"'));
  expect(offline).toContain('exit 0');
  expect(offline).toContain('>> "$GITHUB_STEP_SUMMARY"');
  for (const line of ["gh release download $tag -R $GH_REPO -p '*.yml' -D manifests", 'node scripts/sign-update-manifests.mjs sign manifests --tag $tag', 'gh release upload $tag -R $GH_REPO manifests/*.yml.sig', 'node scripts/sign-update-manifests.mjs verify check --tag $tag', 'gh release edit $tag -R $GH_REPO --draft=false']) {
    expect(offline).toContain(line);
  }
  // The create and upload come first, the publish only outside offline.
  expect(publish.indexOf('gh release upload "$tag" release/* --clobber')).toBeLessThan(publish.indexOf('if [ "$SIGNING_MODE" = offline ]'));
  expect(job('verify-signatures')).toContain("if: vars.UPDATE_SIGNING != 'offline'");
});
