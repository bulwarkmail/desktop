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

/** The webmail's page: the app's frame, at `start`, and a click that asks the shell for `address`. */
const mailPage = (start: string) => `<!doctype html><title>Mail</title>
<script>
  const controls = window.bulwarkDesktop?.auth.claim();
  const ask = (address) => controls.appSignIn(address).then((ok) => { document.getElementById('answer').textContent = String(ok); });
</script>
<button onclick="ask('${APP}/')">Sign in</button>
<button onclick="ask('${PROVIDER}/')">Elsewhere</button>
<output id="answer"></output>
<iframe src="${APP}${start}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe>`;

const instance: RequestListener = (req, res) => {
  const config = req.url!.startsWith('/api/config');
  res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html', 'content-security-policy': `frame-src ${APP}` });
  res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : mailPage(req.url === '/?right-away' ? '/oauth/login' : '/'));
};

/** The app. Its links sign in by the provider and come back to the path they name. */
const chat: RequestListener = (req, res) => {
  const { pathname, searchParams } = new URL(req.url!, APP);
  const html = (body: string, headers = {}) => {
    res.writeHead(200, { 'content-type': 'text/html', ...headers });
    res.end(body);
  };
  const cookie = { 'set-cookie': 'chat=1; Path=/; Secure; HttpOnly; SameSite=None' };
  if (pathname === '/oauth/login') {
    const back = `${APP}${searchParams.get('back') ?? '/oauth/complete'}`;
    res.writeHead(302, { location: `${PROVIDER}/authorize?redirect_uri=${encodeURIComponent(back)}` });
    res.end();
  } else if (pathname === '/oauth/complete') {
    res.writeHead(302, { location: '/', ...cookie });
    res.end();
  } else if (pathname === '/oauth/script') {
    // Two pages, each shorter than the window waits, both together longer.
    html('<h1>One moment</h1><script>setTimeout(() => location.replace("/oauth/script-2"), 1500)</script>');
  } else if (pathname === '/oauth/script-2') {
    html('<h1>One more</h1><script>setTimeout(() => location.replace("/oauth/complete"), 1500)</script>');
  } else if (pathname === '/oauth/code') {
    html('<h1>Second factor</h1><input aria-label="Code"><a href="/oauth/complete">Confirm</a>');
  } else {
    const links = `<a href="/oauth/login">Entra ID</a> <a href="/oauth/login?back=/oauth/script">By script</a> <a href="/oauth/login?back=/oauth/code">With code</a>
      <a href="${PROVIDER}/">Provider's page</a> <a href="https://help.example.org/">Help</a>`;
    html(req.headers.cookie?.includes('chat=1') ? '<h1>Signed in</h1>' : `<h1>Signed out</h1>${links}`);
  }
};

const provider: RequestListener = (req, res) => {
  const { pathname, searchParams } = new URL(req.url!, PROVIDER);
  if (pathname === '/instance') {
    res.writeHead(302, { location: `${INSTANCE}/mail?code=secret#token=secret` });
    res.end();
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY' });
  res.end(`<h1>Provider</h1><a href="${searchParams.get('redirect_uri')}">Continue</a> <a href="/instance">Mail</a>`);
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

/** From the app's own page to the provider and back to the app. */
async function throughProvider(window: Page, link = 'Entra ID'): Promise<void> {
  await window.getByRole('link', { name: link }).click();
  await expect(window.getByText('Provider')).toBeVisible();
  await window.getByRole('link', { name: 'Continue' }).click();
}

/** The same, and the window goes by itself. */
async function signInThere(window: Page, link?: string): Promise<void> {
  await Promise.all([window.waitForEvent('close'), throughProvider(window, link)]);
}

const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()));
const stuckFrame = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().some((w) => w.webContents.mainFrame.frames.some((f) => f.origin === 'null')));

test('the app signs in in a window of its own, which closes, and its frame is signed in', async () => {
  const window = await signInWindow();
  expect(await window.evaluate(() => typeof (globalThis as unknown as { bulwarkDesktop?: unknown }).bulwarkDesktop)).toBe('undefined');
  await signInThere(window);
  await expect(page.frameLocator('iframe').getByText('Signed in')).toBeVisible();
  expect(await opened(app)).toEqual([]);
});

test('also after the frame went to the provider by itself, and was stopped', async () => {
  await page.frameLocator('iframe').getByRole('link', { name: 'Entra ID' }).click();
  await expect.poll(stuckFrame).toBe(true);
  await signInThere(await signInWindow());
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
  expect(await urls()).toContain(`${APP}/`);
});

test('an address the page does not frame is refused', async () => {
  await page.getByRole('button', { name: 'Elsewhere' }).click();
  await expect(page.locator('#answer')).toHaveText('false');
});

test('an app that goes to its provider right away can be signed in to', async () => {
  await page.goto(`${INSTANCE}/?right-away`);
  await expect.poll(stuckFrame).toBe(true);
  await signInThere(await signInWindow());
});

test('where a frame goes by itself is no app of the page\'s', async () => {
  await page.frameLocator('iframe').getByRole('link', { name: 'Provider\'s page' }).click();
  await expect.poll(stuckFrame).toBe(true);
  await page.getByRole('button', { name: 'Elsewhere' }).click();
  await expect(page.locator('#answer')).toHaveText('false');
});

test('an app that finishes the sign-in with a script gets the time for it', async () => {
  await signInThere(await signInWindow(), 'By script');
  await expect(page.frameLocator('iframe').getByText('Signed in')).toBeVisible();
});

for (const by of ['click', 'key']) {
  test(`a ${by} on the app's page after the provider leaves the window open`, async () => {
    const window = await signInWindow();
    await throughProvider(window, 'With code');
    await expect(window.getByText('Second factor')).toBeVisible();
    if (by === 'click') await window.getByLabel('Code').click();
    else await window.keyboard.press('1');
    await window.waitForTimeout(3000);
    await window.getByRole('link', { name: 'Confirm' }).click();
    await expect(window.getByText('Signed in')).toBeVisible();
    await window.waitForTimeout(3000);
    expect(window.isClosed()).toBe(false);
    await window.close();
    await expect(page.frameLocator('iframe').getByText('Signed in')).toBeVisible();
  });
}

test('the instance never shows in the window, also while the sign-in runs', async () => {
  const window = await signInWindow();
  await window.getByRole('link', { name: 'Entra ID' }).click();
  await expect(window.getByText('Provider')).toBeVisible();
  void window.getByRole('link', { name: 'Mail' }).click().catch(() => {});
  // The browser gets the address without what the provider put into it.
  await expect.poll(() => opened(app)).toEqual([`${INSTANCE}/mail`]);
  expect((await urls()).filter((url) => url.startsWith(INSTANCE))).toHaveLength(1);
});

test('a minimized window comes back when asked again', async () => {
  test.skip(process.platform === 'linux', 'not every desktop says that a window is minimized');
  await signInWindow();
  const minimized = () => app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.isMinimized(), `${APP}/`);
  await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.minimize(), `${APP}/`);
  await expect.poll(minimized).toBe(true);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect.poll(minimized).toBe(false);
});

test('a frame that crashed meanwhile throws nothing in main', async () => {
  await signInWindow();
  const thrown = await app.evaluate(async ({ BrowserWindow }, url) => {
    const errors: string[] = [];
    process.prependListener('uncaughtException', (error) => errors.push(String(error)));
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!;
    const frame = window.getParentWindow()!.webContents.mainFrame.frames[0];
    process.kill(frame.osProcessId, 'SIGKILL');
    while (!frame.detached && !frame.isDestroyed()) await new Promise((resolve) => setTimeout(resolve, 20));
    window.destroy();
    await new Promise((resolve) => setTimeout(resolve, 500));
    return errors;
  }, `${APP}/`);
  expect(thrown).toEqual([]);
});
