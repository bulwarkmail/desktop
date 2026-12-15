#!/usr/bin/env node
// Signs the release's update manifests, for the app's check (src/main/update-keys.ts).
//
//   node scripts/sign-update-manifests.mjs <folder>
//       Signs every *.yml in the folder (latest.yml, latest-mac.yml, latest-linux*.yml, and a
//       prerelease's beta*.yml; not builder-debug.yml) into <manifest>.sig next to it, and
//       checks each signature before it says done. The key comes from the file that
//       BULWARK_UPDATE_SIGNING_KEY_FILE names. Without that variable it signs nothing, says so
//       and succeeds, so a release without a key goes out as before. Set to a file that
//       isn't there, or holds no usable key, it fails.
//
//   node scripts/sign-update-manifests.mjs keygen <new key file>
//       Makes a new key pair, writes the key file (readable by its owner only) and prints the
//       public key to pin in src/main/update-keys.ts. Refuses to overwrite a file.
//
// CI runs the first form in the "Sign the update manifests" job of release.yml. For an
// offline key, a person runs it by hand on the release's manifests and uploads the .sig files
// (see "Update signatures" in the README). The signing code is src/main/update-signature.ts,
// the same module the app checks with, bundled here by esbuild.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..');
const KEY_VARIABLE = 'BULWARK_UPDATE_SIGNING_KEY_FILE';
const NOT_MANIFESTS = new Set(['builder-debug.yml']);

async function loadSigning() {
  const dir = mkdtempSync(path.join(tmpdir(), 'bulwark-sign-'));
  try {
    const outfile = path.join(dir, 'update-signature.mjs');
    await build({ entryPoints: [path.join(ROOT, 'src', 'main', 'update-signature.ts')], outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' });
    return await import(pathToFileURL(outfile).href);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function keygen(file) {
  if (!file) throw new Error('Usage: node scripts/sign-update-manifests.mjs keygen <new key file>');
  if (existsSync(file)) throw new Error(`${file} exists already: a key file is never overwritten`);
  const { newSigningKey } = await loadSigning();
  const key = await newSigningKey();
  writeFileSync(file, `${JSON.stringify(key, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  console.log(`Wrote the new signing key to ${file}. Keep it secret; it is not printed here.`);
  console.log('Pin this public key in src/main/update-keys.ts (UPDATE_KEYS):');
  console.log(`  { name: '<a name, such as 2027-1>', alg: '${key.alg}', publicKey: '${key.publicKey}' },`);
}

async function sign(folder) {
  if (!folder || !existsSync(folder)) throw new Error(`Usage: node scripts/sign-update-manifests.mjs <folder with the manifests>${folder ? ` (${folder} doesn't exist)` : ''}`);
  const keyFile = process.env[KEY_VARIABLE];
  if (!keyFile) {
    console.log(`No update signing key is configured (${KEY_VARIABLE} is not set): the update manifests go out unsigned.`);
    return;
  }
  if (!existsSync(keyFile)) throw new Error(`${KEY_VARIABLE} names a file that doesn't exist`);
  const manifests = readdirSync(folder).filter((name) => name.endsWith('.yml') && !NOT_MANIFESTS.has(name)).sort();
  if (manifests.length === 0) throw new Error(`${folder} holds no update manifests (*.yml)`);
  const { readSigningKey, signManifest, checkManifest } = await loadSigning();
  const { secretKey, publicKey } = await readSigningKey(readFileSync(keyFile, 'utf8'));
  const keys = [{ name: 'this key', alg: 'mldsa65-ed25519', publicKey }];
  try {
    for (const name of manifests) {
      const manifest = readFileSync(path.join(folder, name));
      const signature = await signManifest(secretKey, name, manifest);
      const verdict = await checkManifest({ mode: 'require', keys, fileName: name, manifest, signature });
      if (!verdict.ok) throw new Error(`The signature made for ${name} doesn't verify: ${verdict.reason}`);
      writeFileSync(path.join(folder, `${name}.sig`), signature);
      console.log(`signed ${name}`);
    }
  } finally {
    secretKey.fill(0);
  }
  console.log(`Signed ${manifests.length} manifest(s) with the key whose public key starts ${publicKey.slice(0, 24)}…`);
}

try {
  if (process.argv[2] === 'keygen') await keygen(process.argv[3]);
  else await sign(process.argv[2]);
} catch (error) {
  console.error(`::error title=Update signatures::${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
