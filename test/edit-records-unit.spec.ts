// What the shell finds of an edited attachment on the disk, with no Electron.
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { keptWithoutRecord, readRecords, untrackedFiles, writeRecord, type SessionRecord } from '../src/main/edit-records';
import { EDIT_CHANGED_MAX_MS } from '../src/shared/edit-rules';

let folder: string;

test.beforeEach(() => {
  folder = mkdtempSync(path.join(tmpdir(), 'bulwark-edit-records-'));
  mkdirSync(path.join(folder, 'f'));
});

test.afterEach(() => rmSync(folder, { recursive: true, force: true }));

const record = (): SessionRecord => ({
  id: path.basename(folder), key: 'k', name: 'letter.docx', type: '', account: 'a', source: '', origin: 'https://mail.example',
  createdAt: 1, touchedAt: 1, baseHash: 'x', currentHash: 'y', version: 1,
});
const file = (name: string) => path.join(folder, 'f', name);

test('a record comes back as it was written, with nothing left beside it', async () => {
  await writeRecord(path.join(folder, 'session.json'), record());
  expect(readRecords(folder)).toEqual({ records: [record()], unreadable: false, damaged: false });
  expect(readdirSync(folder).sort()).toEqual(['f', 'session.json']);
});

test('a record that can\'t be read right now isn\'t taken for none', () => {
  // A folder of that name: reading it fails, and not because nothing is there.
  mkdirSync(path.join(folder, 'session.json'));
  expect(readRecords(folder)).toEqual({ records: [], unreadable: true, damaged: false });
});

test('a damaged record keeps the file next to it, for as long as a changed copy stays', () => {
  writeFileSync(path.join(folder, 'session.json'), '');
  const found = readRecords(folder);
  expect(found).toEqual({ records: [], unreadable: false, damaged: true });
  expect(keptWithoutRecord(folder, found, Date.now())).toBe(false);
  writeFileSync(file('letter.docx'), 'edited');
  expect(keptWithoutRecord(folder, found, Date.now())).toBe(true);
  const old = (Date.now() - EDIT_CHANGED_MAX_MS) / 1000 - 60;
  utimesSync(file('letter.docx'), old, old);
  expect(keptWithoutRecord(folder, found, Date.now())).toBe(false);
});

test('a folder that never had a record isn\'t kept', () => {
  writeFileSync(file('letter.docx'), 'edited');
  expect(keptWithoutRecord(folder, readRecords(folder), Date.now())).toBe(false);
});

test('a file saved under a new name is seen, a program\'s own files are not', () => {
  for (const name of ['Letter.docx', '~$letter.docx', 'letter.tmp', 'final.docx']) writeFileSync(file(name), 'x');
  writeFileSync(file('empty.docx'), '');
  expect(untrackedFiles(folder, ['letter.docx'], Date.now())).toEqual(['final.docx']);
});
