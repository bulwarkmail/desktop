#!/usr/bin/env node
// Signs and checks the release's update manifests, for the app's check (src/main/update-keys.ts).
// Pins are data: this checkout's src/main/update-pins.json, the same file of earlier releases
// (read with `git show <tag>:src/main/update-pins.json`), or a JSON file given with --pins.
// Nothing a caller names is ever run. Which pins decide: scripts/update-manifests.ts, and
// "Update signatures" in the README.
//
//   node scripts/sign-update-manifests.mjs sign <folder> --tag v<version> [--expect <hash list>]
//       Signs every update manifest in the folder (latest*.yml, beta*.yml, rc*.yml, alpha*.yml;
//       any other *.yml there, electron-builder.yml included, is refused) into <manifest>.sig,
//       and checks each signature before it says done. The key comes from the file that
//       BULWARK_UPDATE_SIGNING_KEY_FILE names. Without that variable it signs nothing and
//       succeeds while nothing is pinned anywhere; once something is, that is an error, and so
//       is a key the installs in the field don't pin. With --expect, the manifests must first be
//       exactly the ones in that hash list (the release run's signed-manifests artifact), or it
//       signs nothing: for offline signing, where the draft could have changed since the run.
//
//   node scripts/sign-update-manifests.mjs verify <folder> --tag v<version> [--pins <file>]
//       Checks each update manifest in the folder against its .sig, as an install in "require"
//       would, with the pins of the releases installs run now, and its version against the tag.
//       Says which pins it used, and whether this checkout's would accept it too. A release must
//       have every platform's latest*.yml (MANIFEST_SOURCES); one missing fails it.
//
//   node scripts/sign-update-manifests.mjs pinned --tag v<version>
//       Prints how many keys the field's and this checkout's pins hold together, for the release
//       workflow. Fails rather than print anything else.
//
//   node scripts/sign-update-manifests.mjs check-pins [--tag v<version>] [--pins <file>]
//       Checks this checkout's src/main/update-pins.json against the release tags below the next
//       version (package.json's, or --tag), as signing it would: a key every supported release
//       pins must exist, and this checkout must
//       keep one of them (or name it in `replaces`, the stolen-key step). The Check workflow runs
//       it on every pull request; it needs the full history and the tags, like sign and verify.
//
//   node scripts/sign-update-manifests.mjs pins-fingerprint
//       Prints the fingerprint of this checkout's pins (pinsFingerprint in scripts/update-manifests.ts):
//       what a repository admin sets as UPDATE_PINS_SHA256 after checking a pins change.
//
//   node scripts/sign-update-manifests.mjs gate
//       Compares that fingerprint with BULWARK_UPDATE_PINS_SHA256 (the environment's
//       UPDATE_PINS_SHA256, in CI) and fails unless they match. With nothing pinned and no value
//       set, it passes. The release workflow runs it before signing, for betas and stable alike.
//       With BULWARK_UPDATE_SIGNING=offline (the environment's UPDATE_SIGNING) the run signs
//       nothing, so it only reports a difference: the one who signs by hand checks the pins.
//
//   node scripts/sign-update-manifests.mjs collect <artifacts folder> <manifests folder>
//       Copies the build jobs' manifests into one folder for signing. Each job may supply only
//       the manifests of its own platform and architecture (MANIFEST_SOURCES in
//       scripts/update-manifests.ts), and a name only once; anything else stops it.
//
//   node scripts/sign-update-manifests.mjs keygen <new key file>
//       Makes a new key pair, writes the key file (one line of JSON, readable by its owner only)
//       and prints the entry to pin in src/main/update-pins.json. Refuses to overwrite a file.
//
// --pins <file> (verify and check-pins only) takes a pins file (the JSON of
// src/main/update-pins.json) in place of the earlier tags' pins, for a check by hand. Without it, git reads the tags of the checkout this script is in (not of the folder
// it is started from), and a shallow clone, one without release tags, or any git failure stops it.
//
// CI signs in the sign-manifests job of release.yml, checks before publishing in the release job,
// and verifies the published release in the verify-signatures job. For an offline key, a person
// runs it by hand (see "Update signatures" in the README). The code is scripts/update-manifests.ts
// and src/main/update-signature.ts, the module the app checks with, bundled here by esbuild.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEY_VARIABLE = 'BULWARK_UPDATE_SIGNING_KEY_FILE';

/** This checkout's own code, never a file the caller names. */
async function load() {
  const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-sign-'));
  try {
    const outfile = path.join(dir, 'update-manifests.mjs');
    await build({
      stdin: {
        contents: "export * from './update-manifests';\nexport { newSigningKey } from '../src/main/update-signature';\n",
        resolveDir: path.join(ROOT, 'scripts'),
        loader: 'ts',
      },
      outfile,
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      logLevel: 'warning',
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function folderArgument(folder) {
  if (!folder || !existsSync(folder)) throw new Error(`Give the folder with the manifests${folder ? ` (${folder} doesn't exist)` : ''}`);
  return folder;
}

/** The value after `--name`, if given. */
function option(args, name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  if (!args[at + 1] || args[at + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[at + 1];
}

/**
 * The field's pins (earlier tags, or --pins) and this checkout's, all read as data. --pins only
 * where `pinsAllowed`: verify and check-pins. Signing and the count always read the tags.
 */
function pinsFor(lib, args, pinsAllowed = false) {
  const tag = option(args, '--tag');
  if (!tag || !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(tag)) throw new Error('Give the release with --tag v<version>');
  const pinsFile = option(args, '--pins');
  if (pinsFile && !pinsAllowed) throw new Error('--pins is only for verify and check-pins: signing and the count of pinned keys always read the field from the tags');
  const { field, tags } = pinsFile ? { field: [lib.readPinsFile(pinsFile)], tags: undefined } : lib.fieldFromGit(tag, lib.gitIn(ROOT));
  const checkout = { ...lib.readPinsFile(path.join(ROOT, lib.PINS_PATH)), source: 'this checkout' };
  return { tag, pins: { field, checkout, tags } };
}

async function keygen(file) {
  if (!file) throw new Error('Usage: node scripts/sign-update-manifests.mjs keygen <new key file>');
  if (existsSync(file)) throw new Error(`${file} exists already: a key file is never overwritten`);
  const { newSigningKey } = await load();
  const key = await newSigningKey();
  writeFileSync(file, `${JSON.stringify(key)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`Wrote the new signing key to ${file}. Keep it secret; it is not printed here.`);
  console.log('Pin this public key in src/main/update-pins.json (keys):');
  console.log(`  { "name": "<an id, such as 2027-1>", "alg": "${key.alg}", "publicKey": "${key.publicKey}" }`);
}

try {
  const args = process.argv.slice(2);
  // `<folder>` alone is `sign <folder>`.
  const [command, argument] = ['sign', 'verify', 'pinned', 'keygen', 'collect', 'check-pins', 'pins-fingerprint', 'gate'].includes(args[0]) ? args : ['sign', ...args];
  const say = (line) => console.log(line);
  const ownPins = (lib) => ({ ...lib.readPinsFile(path.join(ROOT, lib.PINS_PATH)), source: 'this checkout' });
  if (command === 'pins-fingerprint') {
    const lib = await load();
    say(lib.pinsFingerprint(ownPins(lib)));
  } else if (command === 'gate') {
    const lib = await load();
    lib.checkGate(ownPins(lib), (process.env.BULWARK_UPDATE_PINS_SHA256 ?? '').trim(), say, (process.env.BULWARK_UPDATE_SIGNING ?? '').trim() === 'offline');
  } else if (command === 'check-pins') {
    const lib = await load();
    const pinsFile = option(args, '--pins');
    // The next release is the version in package.json (a beta of it sorts below it): only tags
    // below it count, as they will when it is signed. --tag names another.
    const next = option(args, '--tag') ?? `v${JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version}`;
    const { field, tags } = pinsFile ? { field: [lib.readPinsFile(pinsFile)], tags: undefined } : lib.fieldFromGit(next, lib.gitIn(ROOT));
    const checkout = { ...lib.readPinsFile(path.join(ROOT, lib.PINS_PATH)), source: 'this checkout' };
    const shared = lib.checkPins({ field, checkout, tags });
    const { stranded } = lib.supportedSets({ field, checkout, tags });
    // What the admin's value must become when this change is merged.
    const fingerprint = lib.pinsFingerprint(checkout);
    say(`Pins fingerprint: ${fingerprint}`);
    const newest = [...field].reverse().find((set) => set.tag);
    if (!pinsFile && newest && lib.pinsFingerprint(newest) !== fingerprint) {
      say(`The pins change against ${newest.tag}. After merging, a repository admin sets UPDATE_PINS_SHA256 in the beta and release environments to ${fingerprint}; until then nothing is signed.`);
    }
    if (shared.length) say(`The next release can be signed for the installs in the field with ${shared.map((key) => key.name).join(' or ')}.`);
    else if (stranded.length) say(`supportedFrom ${checkout.supportedFrom} leaves behind every release that pins a key (${stranded.map((set) => set.tag).join(', ')}): the next release is held to this checkout's pins alone.`);
    else say('No earlier release pins a key: the next release is the first signed one, and this checkout decides.');
  } else if (command === 'collect') {
    const lib = await load();
    if (!args[2]) throw new Error('Usage: node scripts/sign-update-manifests.mjs collect <artifacts folder> <manifests folder>');
    lib.collectManifests(folderArgument(argument), args[2], say);
  } else if (command === 'keygen') {
    await keygen(argument);
  } else if (command === 'pinned') {
    const lib = await load();
    const count = lib.pinnedCount(pinsFor(lib, args).pins);
    if (!Number.isInteger(count) || count < 0) throw new Error('Could not count the pinned keys');
    console.log(String(count));
  } else if (command === 'verify') {
    const lib = await load();
    const folder = folderArgument(argument);
    const { tag, pins } = pinsFor(lib, args, true);
    const failed = await lib.verifyFolder(folder, pins, say, { tag, complete: true });
    if (failed.length) throw new Error(`${failed.length} manifest(s) the installs in the field would refuse: ${failed.join(', ')}`);
  } else {
    const lib = await load();
    const folder = folderArgument(argument);
    const keyFile = process.env[KEY_VARIABLE];
    if (keyFile && !existsSync(keyFile)) throw new Error(`${KEY_VARIABLE} names a file that doesn't exist`);
    const expectFile = option(args, '--expect');
    const expected = expectFile === undefined ? undefined : readFileSync(expectFile, 'utf8');
    await lib.signFolder(folder, keyFile ? readFileSync(keyFile, 'utf8') : null, pinsFor(lib, args).pins, say, { expect: expected });
  }
} catch (error) {
  console.error(`::error title=Update signatures::${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
