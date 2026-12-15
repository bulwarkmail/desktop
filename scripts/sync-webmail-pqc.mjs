// Copies the webmail's composite signature scheme (lib/pqc) and its vector file into
// src/main/pqc, so the update signatures this repo makes and checks are the webmail's format
// byte for byte (src/main/update-signature.ts).
//
//   node scripts/sync-webmail-pqc.mjs <path to a webmail checkout>
//
// The copies are not edited by hand: run this again after the webmail changes them. It
// records the webmail's hashes in src/main/pqc/webmail-hashes.json, and
// test/webmail-pqc-copy-unit.spec.ts fails when a copy no longer matches them. The webmail
// keeps the same hashes in lib/pqc/__tests__/desktop-copy.test.ts, which fails there when
// lib/pqc changes, so a change on either side can't go unnoticed.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const webmailArg = process.argv[2];
if (!webmailArg) {
  console.error('Usage: node scripts/sync-webmail-pqc.mjs <path to a webmail checkout>');
  process.exit(2);
}
const webmail = path.resolve(webmailArg);
if (!existsSync(path.join(webmail, 'lib', 'pqc', 'signature.ts'))) throw new Error(`${webmail} has no lib/pqc/signature.ts`);

const out = path.resolve(import.meta.dirname, '..', 'src', 'main', 'pqc');
const FILES = ['bytes.ts', 'ids.ts', 'signature.ts'];
const FIXTURE = '__tests__/fixtures/mldsa65-ed25519.bulwark.json';
const HASHES = path.join(out, 'webmail-hashes.json');

// LF line endings, so a Windows checkout with CRLF hashes the same.
const lfHash = (text) => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex');
const header = (name) =>
  `// Copied from the webmail (bulwarkmail/webmail, lib/pqc/${name}; its hash is in webmail-hashes.json)\n// by scripts/sync-webmail-pqc.mjs. Do not edit; sync again instead.\n`;

const before = existsSync(HASHES) ? JSON.parse(readFileSync(HASHES, 'utf8')) : { files: {} };
const files = {};
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const name of FILES) {
  const source = readFileSync(path.join(webmail, 'lib', 'pqc', name), 'utf8');
  // They import only each other (./x) and @noble, so they copy as they are.
  if (/from\s+["']@\//.test(source) || /import\(["']@\//.test(source)) throw new Error(`lib/pqc/${name} imports from outside lib/pqc`);
  writeFileSync(path.join(out, name), `${header(name)}${source}`);
  files[`lib/pqc/${name}`] = lfHash(source);
}
const fixture = readFileSync(path.join(webmail, 'lib', 'pqc', FIXTURE), 'utf8');
writeFileSync(path.join(out, path.basename(FIXTURE)), fixture);
files[`lib/pqc/${FIXTURE}`] = lfHash(fixture);
writeFileSync(HASHES, `${JSON.stringify({ files }, null, 2)}\n`);

const changed = Object.keys(files).filter((file) => before.files[file] !== files[file]);
console.log(`synced lib/pqc (${FILES.join(', ')}) and its composite vectors into src/main/pqc`);
console.log(changed.length ? `changed since the last sync: ${changed.join(', ')}` : 'nothing changed since the last sync');
if (changed.length) console.log('Put the new hashes from src/main/pqc/webmail-hashes.json into the webmail\'s lib/pqc/__tests__/desktop-copy.test.ts.');
