#!/usr/bin/env node
// Signs and checks the release's update manifests, for the app's check (src/main/update-keys.ts).
//
//   node scripts/sign-update-manifests.mjs <folder>
//       Signs every update manifest in the folder (latest*.yml, beta*.yml, rc*.yml, alpha*.yml;
//       any other *.yml there, electron-builder.yml included, is refused) into <manifest>.sig,
//       and checks each signature before it says done. The key comes from the file that
//       BULWARK_UPDATE_SIGNING_KEY_FILE names. Without that variable it signs nothing and
//       succeeds while the app pins no key; once the app pins one, that is an error, and so is
//       a key the app doesn't pin.
//
//   node scripts/sign-update-manifests.mjs verify <folder> [--tag v<version>] [--pins <file>]
//       Checks each update manifest in the folder against its .sig and the keys the app pins,
//       as an install in "require" would, and with --tag its version against the release's tag.
//       Fails when one has no valid signature while a key is pinned; with none pinned it says so
//       and passes. The pins are this checkout's src/main/update-keys.ts, or the copy of it that
//       --pins names (`git show v<version>:src/main/update-keys.ts > pins.ts`); it says which.
//
//   node scripts/sign-update-manifests.mjs pinned
//       Prints how many keys the app pins, for the release workflow.
//
//   node scripts/sign-update-manifests.mjs keygen <new key file>
//       Makes a new key pair, writes the key file (one line of JSON, readable by its owner
//       only) and prints the public key to pin in src/main/update-keys.ts. Refuses to
//       overwrite a file.
//
// CI signs in the "Sign the update manifests" job of release.yml and verifies the published
// release at the end of the release job. For an offline key, a person runs it by hand (see
// "Update signatures" in the README). The code is scripts/update-manifests.ts and
// src/main/update-signature.ts, the module the app checks with, bundled here by esbuild.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEY_VARIABLE = 'BULWARK_UPDATE_SIGNING_KEY_FILE';

async function load(pinsFile) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-sign-'));
  try {
    const outfile = path.join(dir, 'update-manifests.mjs');
    const pins = pinsFile ? JSON.stringify(path.resolve(pinsFile).replace(/\\/g, '/')) : "'../src/main/update-keys'";
    await build({
      stdin: {
        contents: `export * from './update-manifests';\nexport { newSigningKey } from '../src/main/update-signature';\nexport { UPDATE_KEYS } from ${pins};\n`,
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

async function keygen(file) {
  if (!file) throw new Error('Usage: node scripts/sign-update-manifests.mjs keygen <new key file>');
  if (existsSync(file)) throw new Error(`${file} exists already: a key file is never overwritten`);
  const { newSigningKey } = await load();
  const key = await newSigningKey();
  writeFileSync(file, `${JSON.stringify(key)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`Wrote the new signing key to ${file}. Keep it secret; it is not printed here.`);
  console.log('Pin this public key in src/main/update-keys.ts (UPDATE_KEYS):');
  console.log(`  { name: '<a name, such as 2027-1>', alg: '${key.alg}', publicKey: '${key.publicKey}' },`);
}

/** The value after `--name`, if given. */
function option(args, name) {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  if (!args[at + 1] || args[at + 1].startsWith('--')) throw new Error(`${name} needs a value`);
  return args[at + 1];
}

try {
  const args = process.argv.slice(2);
  const [command, argument] = args;
  if (command === 'keygen') {
    await keygen(argument);
  } else if (command === 'pinned') {
    const { UPDATE_KEYS } = await load();
    console.log(String(UPDATE_KEYS.length));
  } else if (command === 'verify') {
    const pinsFile = option(args, '--pins');
    if (pinsFile && !existsSync(pinsFile)) throw new Error(`--pins names a file that doesn't exist`);
    const { verifyFolder, UPDATE_KEYS } = await load(pinsFile);
    const failed = await verifyFolder(folderArgument(argument), UPDATE_KEYS, (line) => console.log(line), { tag: option(args, '--tag'), pinsFrom: pinsFile });
    if (failed.length) throw new Error(`${failed.length} manifest(s) without a valid signature or with the wrong version while a key is pinned: ${failed.join(', ')}`);
  } else {
    const folder = folderArgument(command);
    const keyFile = process.env[KEY_VARIABLE];
    if (keyFile && !existsSync(keyFile)) throw new Error(`${KEY_VARIABLE} names a file that doesn't exist`);
    const { signFolder, UPDATE_KEYS } = await load();
    await signFolder(folder, keyFile ? readFileSync(keyFile, 'utf8') : null, UPDATE_KEYS, (line) => console.log(line));
  }
} catch (error) {
  console.error(`::error title=Update signatures::${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
