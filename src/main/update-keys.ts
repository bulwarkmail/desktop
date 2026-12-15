/**
 * The keys update manifests are signed with, and how strictly the app holds updates to them.
 * No crypto here: updater.ts reads this at start, and loads the verifier (update-check.cjs,
 * from update-signature.ts) only when a key is pinned.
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
 * 2. Pin the key: put the public key that keygen printed into UPDATE_KEYS below and release.
 *    From then on a bad signature is refused, and a missing one is logged and accepted.
 * 3. Require it: set UPDATE_SIGNATURE_MODE to 'require', in the same release as step 2 or the
 *    one after; both are safe. A manifest without a valid signature is refused, and nothing
 *    downloads. An install many versions behind updates to the newest release, which carries
 *    the pin and its signature. From step 2 on, the release workflow fails a release whose
 *    published manifests aren't signed with a pinned key.
 *
 * Rotation: a new key reaches users only through an update signed with the old one. So pin
 * the new key next to the current one (two entries) in a release still signed with the old
 * key, wait until that release has gone out, then sign with the new key and drop the old one
 * from the list in a later release. A stolen key: sign one release with it that pins only the
 * new key. Losing the key, and what signatures don't stop: "Update signatures" in the README.
 *
 * Never pin a test key: test/update-signature-unit.spec.ts fails on the fixtures' keys.
 */

/** 'check-when-present': a missing `.sig` is logged and accepted, a bad one refused. 'require': both refused. */
export type UpdateSignatureMode = 'check-when-present' | 'require';

export interface PinnedUpdateKey {
  /** Says which key verified, in updater.log. */
  name: string;
  /** The algorithm id. Only `mldsa65-ed25519` verifies; a key with any other id never does. */
  alg: string;
  /** The composite public key (1984 bytes), canonical base64, as keygen prints it. */
  publicKey: string;
}

export const UPDATE_SIGNATURE_MODE: UpdateSignatureMode = 'check-when-present';

/** At most two: the current key and, during a rotation, the next one. Empty: nothing is checked. */
export const UPDATE_KEYS: readonly PinnedUpdateKey[] = [];
