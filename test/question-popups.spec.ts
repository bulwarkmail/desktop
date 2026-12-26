// No menu or picker lies over one of the app's own questions. Instance mode against a page of
// this test's own; no mail server.
import { createServer } from 'node:https';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { launch, removeProfile, shownPage, tempProfile } from './helpers';

const PORT = 3398;
const PAGE = '<!doctype html><title>Mail</title><input id="date" type="date"><input id="colour" type="color">';
type Bridge = {
  menu: { popup(items: unknown[], at?: unknown): Promise<string | null> };
  dialogs: { confirm(o: unknown): Promise<number> };
};

type Served = { server: ReturnType<typeof createServer>; profile: string };

async function start(): Promise<Served & { app: ElectronApplication; page: Page }> {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : PAGE);
  });
  await new Promise<void>((resolve) => server.listen(PORT, resolve));
  const profile = tempProfile('popups');
  const app = await launch(profile, `--instance=https://localhost:${PORT}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
  return { server, profile, app, page: await shownPage(app) };
}

async function stop({ server, profile, app }: Served & { app: ElectronApplication }): Promise<void> {
  await app.close().catch(() => {});
  removeProfile(profile);
  server.close();
}

/** Runs in the main window's page with no new activation, unlike evaluate(). */
const inMain = (app: ElectronApplication, code: string) =>
  app.evaluate(({ BrowserWindow }, source) => BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id)[0].webContents.executeJavaScript(source), code);

const PICK = `['date', 'colour'].map((id) => { try { document.getElementById(id).showPicker(); return id + ' opened'; } catch (error) { return error.name; } })`;

test('a menu closes when a question comes, none opens over it, and no picker does', async () => {
  const run = await start();
  const { app, page } = run;
  try {
    const menu = () =>
      page.evaluate(() => {
        const answer = (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.menu.popup([{ id: 'a', label: 'Reload' }], { x: 10, y: 10 });
        return Promise.race([answer.then(() => 'closed'), new Promise<string>((resolve) => setTimeout(() => resolve('open'), 2000))]);
      });
    const before = menu();
    await page.waitForTimeout(500);
    const asked = app.waitForEvent('window', (window) => window.url().startsWith('data:'));
    // evaluate() leaves the page the activation a picker needs.
    await page.evaluate(() => {
      void (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.dialogs.confirm({ message: 'From the app?', buttons: ['Allow', 'Deny'] });
    });
    const question = await asked;
    await expect(question.getByRole('button', { name: 'Allow' })).toBeEnabled();
    expect(await before).toBe('closed');
    expect(await inMain(app, PICK)).toEqual(['NotAllowedError', 'NotAllowedError']);
    // Last: evaluate() gives the page a new activation.
    expect(await menu()).toBe('closed');
  } finally {
    await stop(run);
  }
});

// Gone altogether, or swapped for one in which a list isn't drawn and so uses up nothing.
for (const [how, swap] of [
  ['takes its document away', 'root.remove()'],
  ['swaps its document for a drawing', "document.replaceChild(document.createElementNS('http://www.w3.org/2000/svg', 'svg'), root)"],
] as const) {
  test(`a page that ${how} gets no button on until its click is gone`, async () => {
    const run = await start();
    const { app, page } = run;
    try {
      const asked = app.waitForEvent('window', (window) => window.url().startsWith('data:'));
      await page.evaluate((code) => {
        const w = window as unknown as { bulwarkDesktop: Bridge; root: Element };
        w.root = document.documentElement;
        new Function('root', code)(w.root);
        void w.bulwarkDesktop.dialogs.confirm({ message: 'From the app?', buttons: ['Allow', 'Deny'] });
      }, swap);
      const question = await asked;
      await expect(question.getByRole('button', { name: 'Allow' })).toBeEnabled();
      expect(await inMain(app, `document.documentElement?.remove(); document.append(window.root); ${PICK}`)).toEqual(['NotAllowedError', 'NotAllowedError']);
    } finally {
      await stop(run);
    }
  });
}

test('a click in a second window gives that page nothing to open a picker with once the question is back', async () => {
  const run = await start();
  const { app, page } = run;
  try {
    const opened = app.waitForEvent('window', (window) => window.url().startsWith('https:'));
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { open(url: string, o: unknown): void } } }).bulwarkDesktop.windows.open('/settings', { name: 'second' }));
    const second = await opened;
    await second.locator('#date').waitFor();
    const asked = app.waitForEvent('window', (window) => window.url().startsWith('data:'));
    await inMain(app, `void window.bulwarkDesktop.dialogs.confirm({ message: 'From the app?', buttons: ['Allow', 'Deny'] })`);
    const question = await asked;
    const allow = question.getByRole('button', { name: 'Allow' });
    await expect(allow).toBeEnabled();
    const focus = (which: 'second' | 'question') =>
      app.evaluate(({ BrowserWindow }, to) => {
        const all = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
        const url = (w: Electron.BrowserWindow) => w.webContents.getURL();
        (to === 'question' ? all.find((w) => url(w).startsWith('data:'))! : all.filter((w) => url(w).startsWith('https:')).at(-1)!).focus();
      }, which);
    await focus('second');
    await second.mouse.click(5, 300);
    await focus('question');
    await expect(allow).toBeDisabled();
    await expect(allow).toBeEnabled();
    const picked = await app.evaluate(({ BrowserWindow }, code) =>
      BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL().startsWith('https:')).sort((a, b) => a.id - b.id).at(-1)!.webContents.executeJavaScript(code), PICK);
    expect(picked).toEqual(['NotAllowedError', 'NotAllowedError']);
  } finally {
    await stop(run);
  }
});

// "The page isn't responding" is such a question.
test('a page too busy to answer does not keep the question waiting', async () => {
  const run = await start();
  const { app, page } = run;
  try {
    const asked = app.waitForEvent('window', (window) => window.url().startsWith('data:'));
    await page.evaluate(() => {
      void (window as unknown as { bulwarkDesktop: Bridge }).bulwarkDesktop.dialogs.confirm({ message: 'From the app?', buttons: ['Allow', 'Deny'] });
      setTimeout(() => { const until = Date.now() + 25_000; while (Date.now() < until); });
    });
    const question = await asked;
    await expect(question.getByRole('button', { name: 'Allow' })).toBeEnabled({ timeout: 15_000 });
  } finally {
    await stop(run);
  }
});
