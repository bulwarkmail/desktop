/**
 * What scripts/sign-update-manifests.mjs does, as functions the tests can call with pins of
 * their own (test/update-signature-unit.spec.ts). The script passes the app's own pins
 * (src/main/update-keys.ts), so it signs and checks against exactly what installs accept.
 */

import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { PinnedUpdateKey } from '../src/main/update-keys';
import { checkManifest, readManifest, readSigningKey, RELEASE_MANIFEST_NAME, signManifest } from '../src/main/update-signature';

export type Say = (line: string) => void;

/** The update manifests in a folder. Any other `*.yml` there is refused: it is not ours to sign. */
function manifestsIn(folder: string): string[] {
  const yml = readdirSync(folder).filter((name) => name.endsWith('.yml')).sort();
  const unknown = yml.filter((name) => !RELEASE_MANIFEST_NAME.test(name));
  if (unknown.length) throw new Error(`${folder} holds files that are not update manifests: ${unknown.join(', ')}. Only latest*.yml, beta*.yml, rc*.yml and alpha*.yml are signed`);
  if (yml.length === 0) throw new Error(`${folder} holds no update manifests (*.yml)`);
  return yml;
}

/**
 * Signs every update manifest in `folder` into `<manifest>.sig`. `keyText` is the key file's
 * text, or null when none is configured: then nothing is signed while nothing is pinned, and it
 * is an error once something is.
 */
export async function signFolder(folder: string, keyText: string | null, pins: readonly PinnedUpdateKey[], say: Say): Promise<number> {
  if (keyText === null) {
    if (pins.length > 0) throw new Error('No update signing key is configured, but the app pins one: a release must be signed. Set BULWARK_UPDATE_SIGNING_KEY_FILE');
    say('No update signing key is configured (BULWARK_UPDATE_SIGNING_KEY_FILE is not set): the update manifests go out unsigned.');
    return 0;
  }
  const manifests = manifestsIn(folder);
  const { secretKey, publicKey } = await readSigningKey(keyText);
  try {
    if (pins.length > 0 && !pins.some((pin) => pin.publicKey === publicKey)) throw new Error("The signing key is not one the app pins (src/main/update-keys.ts): installs would refuse what it signs");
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
 * Checks every update manifest in `folder` against its `.sig` and the pins, as an install in
 * "require" would, and, given the release's tag, each manifest's version against it, as the app
 * does. With nothing pinned there is nothing to hold them to: it says so and passes. Gives the
 * names that failed.
 */
export async function verifyFolder(folder: string, pins: readonly PinnedUpdateKey[], say: Say, options: { tag?: string; pinsFrom?: string } = {}): Promise<string[]> {
  const manifests = manifestsIn(folder);
  const from = options.pinsFrom ?? 'this checkout';
  if (pins.length === 0) {
    say(`No update key is pinned (pins from ${from}): ${manifests.length} manifest(s) not checked.`);
    return [];
  }
  say(`Checking against ${pins.length} pinned key(s) from ${from}: ${pins.map((pin) => pin.name).join(', ')}`);
  const failed: string[] = [];
  for (const name of manifests) {
    let signature: string | null = null;
    try {
      signature = readFileSync(path.join(folder, `${name}.sig`), 'utf8');
    } catch {
      signature = null;
    }
    const manifest = readFileSync(path.join(folder, name));
    const verdict = await checkManifest({ mode: 'require', keys: pins, fileName: name, manifest, signature });
    const { version } = readManifest(manifest.toString('utf8'));
    if (!verdict.ok) {
      say(`REFUSED ${name}: ${verdict.reason}`);
      failed.push(name);
    } else if (options.tag !== undefined && options.tag !== `v${version}`) {
      say(`REFUSED ${name}: it says version ${JSON.stringify(version)}, but the release's tag is ${options.tag}`);
      failed.push(name);
    } else say(`ok ${name}: ${verdict.note}`);
  }
  return failed;
}
