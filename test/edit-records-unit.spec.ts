// What the shell finds of an edited attachment on the disk, with no Electron.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { keptWithoutRecord, moveRefused, readRecords, refusedFiles, untrackedFiles, writeRecord, type SessionRecord } from '../src/main/edit-records';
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

test('a second directory entry differing only by case is a separate save', () => {
  writeFileSync(file('letter.docx'), 'first');
  test.skip(existsSync(file('Letter.docx')), 'This folder ignores case.');
  writeFileSync(file('Letter.docx'), 'second');
  expect(untrackedFiles(folder, ['letter.docx'], Date.now())).toEqual(['Letter.docx']);
  expect(untrackedFiles(folder, ['letter.docx', 'Letter.docx'], Date.now())).toEqual([]);
});

test('a long name, a space before the extension or a sign at the start is still a file to offer', async () => {
  const names = [`${'x'.repeat(120)}.docx`, 'report .docx', '#1 plan.docx', '$budget.xlsx'];
  for (const name of names) writeFileSync(file(name), 'x');
  expect(untrackedFiles(folder, [], Date.now()).sort()).toEqual([...names].sort());
  expect(refusedFiles(folder, [], Date.now())).toEqual([]);
  // And its record is one after a restart.
  for (const [index, name] of names.entries()) await writeRecord(path.join(folder, `session-${index}.json`), { ...record(), id: String(index), folder: path.basename(folder), name });
  const found = readRecords(folder);
  expect(found.damaged).toBe(false);
  expect(found.records.map(({ name }) => name).sort()).toEqual([...names].sort());
});

/** Saved long enough ago to be finished. */
function saved(name: string, text = name): void {
  mkdirSync(path.dirname(file(name)), { recursive: true });
  writeFileSync(file(name), text);
  const then = Date.now() / 1000 - 60;
  utimesSync(file(name), then, then);
}

test('a file of a type Edit leaves out is found, also in a folder, and a program\'s own files are not', () => {
  for (const name of ['letter.docx', 'final.docx', 'report.xlsm', 'letter.html', 'letter_files/image001.png', '~$report.xlsm', 'letter.tmp', '5D7A2C00', '.cache/x.html', 'desktop.ini']) saved(name);
  writeFileSync(file('empty.xlsm'), '');
  expect(refusedFiles(folder, ['letter.docx'], Date.now()).sort()).toEqual(['letter.html', 'letter_files/image001.png', 'report.xlsm']);
});

test.describe('moving files that can\'t be offered to Documents', () => {
  const inDocuments = (documents: string) => Object.fromEntries(readdirSync(documents, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => [entry.name, readFileSync(path.join(entry.parentPath, entry.name), 'utf8')]));
  const free = { held: async () => false, wanted: () => true };

  test('they are there and gone here, one saved a moment ago or held by a program stays', async () => {
    const documents = path.join(folder, 'documents');
    for (const name of ['report.xlsm', 'letter_files/image001.png', 'open.xlsm']) saved(name);
    writeFileSync(file('writing.xlsm'), 'half');
    const names = refusedFiles(folder, [], Date.now());
    const moved = await moveRefused(folder, names, documents, { ...free, held: async (source) => source === file('open.xlsm') });
    expect(moved.count).toBe(2);
    expect(inDocuments(moved.folder)).toEqual({ 'report.xlsm': 'report.xlsm', 'image001.png': 'letter_files/image001.png' });
    expect(refusedFiles(folder, [], Date.now()).sort()).toEqual(['open.xlsm', 'writing.xlsm']);
  });

  test('one of the same name from before stays as it is', async () => {
    const documents = path.join(folder, 'documents');
    for (const text of ['first', 'second']) {
      saved('report.xlsm', text);
      await moveRefused(folder, ['report.xlsm'], documents, free);
    }
    expect(inDocuments(documents)).toEqual({ 'report.xlsm': 'first', 'report (2).xlsm': 'second' });
  });

  test('no copy stays when the files are wiped meanwhile', async () => {
    const documents = path.join(folder, 'documents');
    saved('report.xlsm');
    let asked = 0;
    // Wanted when it starts, not any more once it's copied.
    const moved = await moveRefused(folder, ['report.xlsm'], documents, { ...free, wanted: () => (asked += 1) === 1 });
    expect(moved.count).toBe(0);
    expect(inDocuments(documents)).toEqual({});
    expect(existsSync(file('report.xlsm'))).toBe(true);
  });
});
