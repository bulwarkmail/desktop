import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { SIGNATURE_CONTEXTS, type SignatureContext } from '../src/main/pqc/ids';
import { verifyComposite } from '../src/main/pqc/signature';

/**
 * src/main/pqc is the webmail's lib/pqc, copied by scripts/sync-webmail-pqc.mjs, which records
 * the webmail's hashes in webmail-hashes.json. This recomputes them over the copies: a failure
 * means a copy was edited by hand. Sync again instead.
 */

const PQC = path.resolve(import.meta.dirname, '..', 'src', 'main', 'pqc');
const recorded = (JSON.parse(readFileSync(path.join(PQC, 'webmail-hashes.json'), 'utf8')) as { files: Record<string, string> }).files;
const lfHash = (text: string) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const HEADER = /^\/\/ Copied from the webmail \([^\n]*\n\/\/ by scripts\/sync-webmail-pqc\.mjs\.[^\n]*\n/;

/** The webmail's text of a copied file: the copy without the header the sync script puts on top. */
function webmailText(name: string): string {
  const text = readFileSync(path.join(PQC, name), 'utf8').replace(/\r\n/g, '\n');
  if (!name.endsWith('.ts')) return text;
  expect(text, `${name} has lost the sync header`).toMatch(HEADER);
  return text.replace(HEADER, '');
}

for (const name of ['bytes.ts', 'ids.ts', 'signature.ts']) {
  test(`${name} is the webmail's lib/pqc/${name}, byte for byte`, () => {
    expect(lfHash(webmailText(name)), 'run node scripts/sync-webmail-pqc.mjs <webmail checkout>').toBe(recorded[`lib/pqc/${name}`]);
  });
}

test("the composite vectors are the webmail's", () => {
  expect(lfHash(webmailText('mldsa65-ed25519.bulwark.json'))).toBe(recorded['lib/pqc/__tests__/fixtures/mldsa65-ed25519.bulwark.json']);
});

test('nothing in the copy that the hash list does not name', () => {
  expect(readdirSync(PQC).filter((file) => file !== 'webmail-hashes.json').sort()).toEqual(['bytes.ts', 'ids.ts', 'mldsa65-ed25519.bulwark.json', 'signature.ts']);
  expect(Object.keys(recorded).sort()).toEqual([
    'lib/pqc/__tests__/fixtures/mldsa65-ed25519.bulwark.json',
    'lib/pqc/bytes.ts',
    'lib/pqc/ids.ts',
    'lib/pqc/signature.ts',
  ]);
});

const hex = (text: string) => Uint8Array.from(Buffer.from(text, 'hex'));

test("the copy verifies the webmail's composite vector and refuses what it must", async () => {
  const vectors = JSON.parse(readFileSync(path.join(PQC, 'mldsa65-ed25519.bulwark.json'), 'utf8')) as {
    contexts: string[];
    publicKey: string;
    message: string;
    context: string;
    signature: string;
    mustFail: { name: string; publicKey: string; message: string; context: string; signature: string }[];
  };
  expect(Object.values(SIGNATURE_CONTEXTS)).toEqual(vectors.contexts);
  expect(vectors.contexts).toContain('bulwark-desktop-update-manifest-v1');
  expect(await verifyComposite(hex(vectors.publicKey), hex(vectors.message), hex(vectors.signature), vectors.context as SignatureContext)).toBe(true);
  for (const entry of vectors.mustFail) {
    expect(await verifyComposite(hex(entry.publicKey), hex(entry.message), hex(entry.signature), entry.context as SignatureContext), entry.name).toBe(false);
  }
});
