// What outlasts a run takes a click main saw, not the page's word for one. Instance mode
// against a page of this test's own; no mail server.
import { createServer } from 'node:https';
import { expect, test } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { fakeOsIntegration, launch, prompts, removeProfile, shownPage, tempProfile } from './helpers';

const PORT = 3397;
type Bridge = {
  appLock: { enroll(proof: Uint8Array): Promise<boolean> };
  os: { setSettings(patch: unknown): Promise<{ settings?: { startAtLogin: boolean }; startAtLogin?: boolean }> };
  dialogs: { showWindow(name: string): Promise<boolean> };
};

test('a setting that lasts needs a real click, also one made in a dialog window', async () => {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : '<!doctype html><title>Mail</title><p>Inbox</p>');
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  const profile = tempProfile('clicks');
  const app = await launch(profile, `--instance=https://localhost:${PORT}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
  try {
    const page = await shownPage(app);
    // The second button: no.
    await fakeOsIntegration(app, 1);
    // evaluate() counts as a gesture to the page, and as no input at all to main.
    const enroll = () => page.evaluate(() => (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.appLock.enroll(new Uint8Array(32)));
    const autostart = () =>
      page.evaluate(async () => {
        const status = await (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.os.setSettings({ startAtLogin: true });
        return (status.settings ?? status).startAtLogin;
      });
    expect(await autostart()).toBe(false);
    const shortcut = await page.evaluate(async () => {
      const status = await (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.os.setSettings({ showShortcut: 'CommandOrControl+Alt+J' });
      return (status as { settings?: { showShortcut: string | null } }).settings?.showShortcut;
    });
    expect(shortcut).toBeNull();

    // A click in a dialog window of the page's counts for the page.
    const opened = app.waitForEvent('window');
    await page.evaluate(() => {
      const dialog = window.open('', 'bulwark-dialog-clicks')!;
      dialog.document.body.innerHTML = '<button style="width:200px;height:200px">Save</button>';
      void (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.dialogs.showWindow('bulwark-dialog-clicks');
    });
    const dialog = await opened;
    await dialog.locator('button').click();
    expect(await enroll()).toBe(true);
    expect(await prompts(app)).toEqual([]);
  } finally {
    await app.close().catch(() => {});
    removeProfile(profile);
    server.close();
  }
});

test('setting up a lock without a click is the user\'s to allow', async () => {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : '<!doctype html><title>Mail</title><p>Inbox</p>');
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  const profile = tempProfile('clicks');
  const app = await launch(profile, `--instance=https://localhost:${PORT}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
  try {
    const page = await shownPage(app);
    await fakeOsIntegration(app, 1);
    expect(await page.evaluate(() => (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.appLock.enroll(new Uint8Array(32)))).toBe(false);
    expect(await prompts(app)).toHaveLength(1);
  } finally {
    await app.close().catch(() => {});
    removeProfile(profile);
    server.close();
  }
});
