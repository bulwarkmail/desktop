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
//   node scripts/sign-update-manifests.mjs verify <folder>
//       Checks each update manifest in the folder against its .sig and the keys the app pins,
//       as an install in "require" would. Fails when one has no valid signature while a key is
//       pinned; with none pinned it says so and passes.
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

async function load() {
  const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-sign-'));
  try {
    const outfile = path.join(dir, 'update-manifests.mjs');
    await build({
      stdin: {
        contents: "export * from './update-manifests';\nexport { newSigningKey } from '../src/main/update-signature';\nexport { UPDATE_KEYS } from '../src/main/update-keys';\n",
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

try {
  const [command, argument] = process.argv.slice(2);
  if (command === 'keygen') {
    await keygen(argument);
  } else if (command === 'verify') {
    const { verifyFolder, UPDATE_KEYS } = await load();
    const failed = await verifyFolder(folderArgument(argument), UPDATE_KEYS, (line) => console.log(line));
    if (failed.length) throw new Error(`${failed.length} manifest(s) without a valid signature while a key is pinned: ${failed.join(', ')}`);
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
