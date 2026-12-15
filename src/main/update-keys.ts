/**
 * The keys update manifests are signed with, and how strictly the app holds updates to them.
 * They are data, in update-pins.json next to this file: build.mjs checks it and puts its text into
 * the app, and scripts/sign-update-manifests.mjs reads that file, and the same file of earlier
 * releases (`git show <tag>:src/main/update-pins.json`), with the same reader (update-pins.ts),
 * never as code.
 * No crypto here: updater.ts reads this at start, and loads the verifier (update-check.cjs, from
 * update-signature.ts) only when a key is pinned.
 *
 * CI signs every release manifest (latest.yml, latest-mac.yml, latest-linux*.yml and the
 * beta*.yml of a prerelease) with `mldsa65-ed25519` and publishes `<manifest>.sig` next to it
 * (scripts/sign-update-manifests.mjs, the "Sign the update manifests" job in release.yml).
 * The app checks that signature on the exact bytes electron-updater then reads, before
 * electron-updater acts on them, and electron-updater checks the downloaded file against the
 * sha512 in the manifest as before.
 *
 * With no key pinned, nothing is fetched or checked: the app updates exactly as it did
 * before signatures existed. To switch signatures on, the owner takes three steps, each in
 * its own release unless said otherwise:
 *
 * 1. Publish signatures: make the key (`node scripts/sign-update-manifests.mjs keygen <file>`)
 *    and give it to the release workflow (see "Update signatures" in the README). Release once
 *    and check that every manifest on the release has a `.sig`. Nothing in the app changes.
 * 2. Pin the key: put the entry keygen printed into `keys` in update-pins.json and release.
 *    From then on a bad signature is refused, and a missing one is logged and accepted.
 * 3. Require it: set `mode` to "require" in update-pins.json, in the same release as step 2 or
 *    the one after; both are safe. A manifest without a valid signature is refused, and nothing
 *    downloads. An install many versions behind updates straight to the newest release, which
 *    the signing script signs with a key every earlier release pins, unless `supportedFrom`
 *    leaves that install behind. From step 2 on, the release workflow fails a release whose
 *    manifests aren't signed with a key the installs in the field pin.
 *
 * Rotation and a stolen key: a new key reaches installs only through an update signed with a
 * key they pin, and every earlier release counts (scripts/update-manifests.ts). Leaving older
 * installs behind takes `supportedFrom` in update-pins.json. The README's "Update signatures"
 * has both procedures; test/update-history-unit.spec.ts walks them against a git history.
 *
 * Never pin a test key: test/update-signature-unit.spec.ts fails on the fixtures' keys.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parsePinsText, type PinnedUpdateKey, type UpdatePins, type UpdateSignatureMode } from './update-pins';

export type { PinnedUpdateKey, UpdatePins, UpdateSignatureMode } from './update-pins';

/** update-pins.json's text, put in by build.mjs, which checks it and fails the build if it is broken. */
declare const __BULWARK_UPDATE_PINS__: string | undefined;

/** The file itself where the source runs without a build (the unit specs). */
function shippedText(): string {
  if (typeof __BULWARK_UPDATE_PINS__ === 'string') return __BULWARK_UPDATE_PINS__;
  return readFileSync(fileURLToPath(new URL('./update-pins.json', import.meta.url)), 'utf8');
}

let shipped: UpdatePins = { mode: 'require', keys: [] };
let problem: string | null = null;
try {
  shipped = parsePinsText(shippedText(), 'src/main/update-pins.json');
} catch (error) {
  // The build refuses such a file. Should one reach the app anyway, updates are refused and say
  // why (updater.ts), and the app still starts: never "nothing pinned", never a crash.
  problem = error instanceof Error ? error.message : String(error);
}

/** Why this build's pins can't be read; null when they can. */
export const UPDATE_PINS_PROBLEM: string | null = problem;
export const UPDATE_SIGNATURE_MODE: UpdateSignatureMode = shipped.mode;
export const UPDATE_KEYS: readonly PinnedUpdateKey[] = shipped.keys;
