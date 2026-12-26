// A locked app hands no file to the clipboard or to a drag. Instance mode against a page of
// this test's own; no mail server.
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from 'node:https';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { launch, removeProfile, shownPage, tempProfile } from './helpers';

const PORT = 3399;
type Files = { name: string; data: Uint8Array }[];
type Bridge = {
  appLock: { enroll(proof: Uint8Array): Promise<boolean> };
  os: { copyFiles(files: Files): Promise<boolean>; startDrag(files: Files): Promise<boolean> };
  clipboard: { copyFile(name: string, data: ArrayBuffer): Promise<boolean> };
};

test('nothing is copied or dragged out of a locked app', async () => {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : '<!doctype html><title>Mail</title><p>Inbox</p>');
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  const profile = tempProfile('locked');
  const start = async () => {
    const app = await launch(profile, `--instance=https://localhost:${PORT}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
    return { app, page: await shownPage(app) };
  };
  const call = (page: Page, which: 'copy' | 'drag' | 'file') =>
    page.evaluate(async (way) => {
      const d = (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop;
      const files = [{ name: 'a.txt', data: new Uint8Array([1]) }];
      if (way === 'file') return d.clipboard.copyFile('a.txt', new ArrayBuffer(1));
      return way === 'copy' ? d.os.copyFiles(files) : d.os.startDrag(files);
    }, which);
  try {
    const first = await start();
    // Setting a lock up takes a real click.
    await first.page.mouse.click(5, 5);
    expect(await first.page.evaluate(() => (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.appLock.enroll(new Uint8Array(32)))).toBe(true);
    await first.app.close();
    // A new start with a lock set up is locked.
    const { app, page } = await start();
    try {
      const written = (folder: string) => {
        const at = path.join(profile, folder);
        return existsSync(at) ? readdirSync(at) : [];
      };
      expect(await call(page, 'copy')).toBe(false);
      expect(written('os-files')).toEqual([]);
      expect(await call(page, 'file')).toBe(false);
      expect(written('clipboard-files')).toEqual([]);
      expect(await call(page, 'drag')).toBe(false);
    } finally {
      await app.close().catch(() => {});
    }
  } finally {
    removeProfile(profile);
    server.close();
  }
});
