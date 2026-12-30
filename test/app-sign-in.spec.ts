// Signing in to an inline sidebar app whose provider refuses to be framed (Mattermost with Entra
// ID, #1), as the webmail asks for it. Instance mode against three servers of this test's own.
import type { RequestListener } from 'node:http';
import { createServer, type Server } from 'node:https';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { fakeOsIntegration, launch, opened, removeProfile, shownPage, tempProfile } from './helpers';

const INSTANCE = 'https://localhost:3398';
const APP = 'https://127.0.0.1:3397';
const PROVIDER = 'https://127.0.0.1:3396';

function serve(port: number, answer: RequestListener): Promise<Server> {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, answer);
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

/** The webmail's page: the app's frame, and a click that asks the shell for `address`. */
const PAGE = `<!doctype html><title>Mail</title>
<script>
  const controls = window.bulwarkDesktop?.auth.claim();
  const ask = (address) => controls.appSignIn(address).then((ok) => { document.getElementById('answer').textContent = String(ok); });
</script>
<button onclick="ask('${APP}/')">Sign in</button>
<button onclick="ask('${PROVIDER}/')">Elsewhere</button>
<output id="answer"></output>
<iframe src="${APP}/" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe>`;

const instance: RequestListener = (req, res) => {
  const config = req.url!.startsWith('/api/config');
  res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html', 'content-security-policy': `frame-src ${APP}` });
  res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : PAGE);
};

const chat: RequestListener = (req, res) => {
  if (req.url === '/oauth/login') {
    res.writeHead(302, { location: `${PROVIDER}/authorize?redirect_uri=${encodeURIComponent(`${APP}/oauth/complete`)}` });
    res.end();
  } else if (req.url === '/oauth/complete') {
    res.writeHead(302, { location: '/', 'set-cookie': 'chat=1; Path=/; Secure; HttpOnly; SameSite=None' });
    res.end();
  } else {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.headers.cookie?.includes('chat=1') ? '<h1>Signed in</h1>' : '<h1>Signed out</h1><a href="/oauth/login">Entra ID</a> <a href="https://help.example.org/">Help</a>');
  }
};

const provider: RequestListener = (_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' });
  res.end(`<h1>Provider</h1><a href="${APP}/oauth/complete">Continue</a>`);
};

let servers: Server[] = [];
let profile = '';
let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  servers = [await serve(3398, instance), await serve(3397, chat), await serve(3396, provider)];
  profile = tempProfile('app-sign-in');
  app = await launch(profile, `--instance=${INSTANCE}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
  page = await shownPage(app);
  await fakeOsIntegration(app);
  await expect(page.frameLocator('iframe').getByText('Signed out')).toBeVisible();
});

test.afterEach(async () => {
  await app.close().catch(() => {});
  removeProfile(profile);
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

async function signInWindow(): Promise<Page> {
  const [window] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: 'Sign in' }).click()]);
  await expect(window.getByText('Signed out')).toBeVisible();
  return window;
}

/** From the app's own page over the provider and back; the window goes by itself. */
async function throughProvider(window: Page): Promise<void> {
  await window.getByRole('link', { name: 'Entra ID' }).click();
  await expect(window.getByText('Provider')).toBeVisible();
  await Promise.all([window.waitForEvent('close'), window.getByRole('link', { name: 'Continue' }).click()]);
}

test('the app signs in in a window of its own, which closes, and its frame is signed in', async () => {
  const window = await signInWindow();
  expect(await window.evaluate(() => typeof (globalThis as unknown as { bulwarkDesktop?: unknown }).bulwarkDesktop)).toBe('undefined');
  await throughProvider(window);
  await expect(page.frameLocator('iframe').getByText('Signed in')).toBeVisible();
  expect(await opened(app)).toEqual([]);
});

test('also after the frame went to the provider by itself, and was stopped', async () => {
  await page.frameLocator('iframe').getByRole('link', { name: 'Entra ID' }).click();
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.webContents.mainFrame.frames.some((f) => f.origin === 'null')))).toBe(true);
  await throughProvider(await signInWindow());
  // Setting the address again is the webmail's part (#1924 there).
  await page.evaluate(() => {
    const frame = document.querySelector('iframe')!;
    frame.src = frame.getAttribute('src')!;
  });
  await expect(page.frameLocator('iframe').getByText('Signed in')).toBeVisible();
});

test('asked twice there is one window, and its links elsewhere go to the browser', async () => {
  const window = await signInWindow();
  const count = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  const before = await count();
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.locator('#answer')).toHaveText('true');
  // Not awaited, and the window not asked again: Playwright waits for the navigation, which the app stops.
  void window.getByRole('link', { name: 'Help' }).click().catch(() => {});
  await expect.poll(() => opened(app)).toEqual(['https://help.example.org/']);
  expect(await count()).toBe(before);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()))).toContain(`${APP}/`);
});

test('an address the page does not frame is refused', async () => {
  await page.getByRole('button', { name: 'Elsewhere' }).click();
  await expect(page.locator('#answer')).toHaveText('false');
});
