import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { ImportGrants, type ConfirmedFile } from '../src/main/import-files';

/** Reads of a confirmed file while its drive comes and goes. No Electron. */

const TEXT = 'From - Mon Jan 1 00:00:00 2024\r\nSubject: x\r\n\r\nx\r\n';

function confirmedMbox() {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'bw-import-')));
  const root = path.join(base, 'Mail');
  mkdirSync(root);
  const file: ConfirmedFile = { path: path.join(root, 'Inbox'), root, kind: 'mbox', name: 'Inbox', folder: ['Inbox'] };
  writeFileSync(file.path, TEXT);
  const grants = new ImportGrants('https://app.bulwark.localhost');
  const { url } = grants.add('job', file, { size: TEXT.length, lastModified: 0 });
  const read = () => grants.serve(new Request(url, { headers: { range: 'bytes=0-5' } }));
  const done = async () => {
    await grants.releaseAll();
    rmSync(base, { recursive: true, force: true });
  };
  return { root, grants, read, done };
}

test('a file out of reach for a moment may be asked for again, and reads once it is back', async () => {
  const { root, read, done } = confirmedMbox();
  try {
    renameSync(root, `${root}.away`);
    expect((await read()).status).toBe(503);
    // There, but not to be looked into: a different error on Linux and macOS than one that is gone.
    writeFileSync(root, '');
    expect((await read()).status).toBe(503);
    rmSync(root);
    renameSync(`${root}.away`, root);
    const answer = await read();
    expect(answer.status).toBe(206);
    expect(await answer.text()).toBe('From -');
  } finally {
    await done();
  }
});

test('a read that fails opens the file again the next time', async () => {
  const { grants, read, done } = confirmedMbox();
  try {
    expect((await read()).status).toBe(206);
    // The open file stops answering, as one on a network drive does after a lost connection.
    const [handle] = (Reflect.get(grants, 'handles') as Map<string, FileHandle>).values();
    await handle.close();
    expect((await read()).status).toBe(503);
    expect((await read()).status).toBe(206);
  } finally {
    await done();
  }
});

test('a Maildir folder out of reach may be asked for again, and one swapped for a link stays refused', async () => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'bw-import-')));
  const root = path.join(base, 'Mail');
  const box = path.join(root, 'Box');
  mkdirSync(path.join(box, 'cur'), { recursive: true });
  writeFileSync(path.join(box, 'cur', '1'), 'first');
  const grants = new ImportGrants('https://app.bulwark.localhost');
  const { url } = grants.add('job', { path: box, root, kind: 'maildir', name: 'Box', folder: ['Box'] }, { size: 5, lastModified: 0, entries: [{ name: '1', size: 5 }] });
  const read = () => grants.serve(new Request(`${url}/0`));
  try {
    renameSync(root, `${root}.away`);
    // Not a 404: the import would take the message for a deleted one and go on without it.
    expect((await read()).status).toBe(503);
    symlinkSync(`${root}.away`, root, 'junction');
    expect((await read()).status).toBe(403);
    unlinkSync(root);
    renameSync(`${root}.away`, root);
    expect(await (await read()).text()).toBe('first');
  } finally {
    await grants.releaseAll();
    rmSync(base, { recursive: true, force: true });
  }
});
