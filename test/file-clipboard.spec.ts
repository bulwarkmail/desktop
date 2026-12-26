// "Copy file" on Linux, on the real clipboard. Only in CI, where it is nobody's own.
import { createServer } from 'node:https';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { launch, removeProfile, shownPage, tempProfile } from './helpers';

const PORT = 3396;

test('files copied out of the app can be pasted in a Linux file manager', async () => {
  test.skip(process.platform !== 'linux' || !process.env.CI, 'changes the clipboard of the session');
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : '<!doctype html><title>Mail</title><p>Inbox</p>');
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  const profile = tempProfile('file-clipboard');
  try {
    const app = await launch(profile, `--instance=https://localhost:${PORT}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
    try {
      const page = await shownPage(app);
      const copied = await page.evaluate(() => {
        const { os } = (window as unknown as { bulwarkDesktop: { os: { copyFiles(files: { name: string; data: Uint8Array }[]): Promise<boolean> } } }).bulwarkDesktop;
        return os.copyFiles([{ name: 'a b.txt', data: new TextEncoder().encode('hello') }]);
      });
      expect(copied).toBe(true);
      const list = await app.evaluate(async ({ clipboard }) => {
        const [item] = await clipboard.read();
        return (await item.getType('text/uri-list') as Blob).text();
      });
      expect(list).toMatch(/^file:\/\/\/.*\/a%20b\.txt\r\n$/);
      expect(readFileSync(fileURLToPath(list.trim()), 'utf8')).toBe('hello');
    } finally {
      await app.close().catch(() => {});
    }
  } finally {
    removeProfile(profile);
    server.close();
  }
});
