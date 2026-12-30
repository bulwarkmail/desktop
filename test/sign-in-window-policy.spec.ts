// A plugin's and a sidebar app's sign-in at a provider the policy lets use the Windows sign-in:
// its 401 has to reach the sign-in window, also once the main window has signed in there.
// Needs that policy: the registry's stand-in root on Windows, elsewhere a policies.json whose
// AuthServerAllowlist names 127.0.0.1.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer, type Server } from 'node:https';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { POLICY_LINUX_FILE } from '../src/shared/policy-schema';
import { fakeOsIntegration, launch, removeProfile, shownPage, tempProfile } from './helpers';

const INSTANCE = 'https://localhost:3398';
const APP = 'https://127.0.0.1:3397';
const PROVIDER = 'https://127.0.0.1:3396';
const ROOT = `HKCU\\Software\\BulwarkTest\\Policies\\sign-in-${process.pid}`;
const windows = process.platform === 'win32';

function listed(): boolean {
  if (windows) return true;
  try {
    return JSON.parse(readFileSync(POLICY_LINUX_FILE, 'utf8')).AuthServerAllowlist === '127.0.0.1';
  } catch {
    return false;
  }
}
test.skip(!listed(), 'needs the AuthServerAllowlist policy');

const authorize = (back: string) => `${PROVIDER}/authorize?redirect_uri=${encodeURIComponent(back)}`;
const PAGE = `<!doctype html><title>Mail</title>
<script>const controls = window.bulwarkDesktop?.auth.claim();</script>
<button onclick="controls.pluginSignIn('${authorize(`${INSTANCE}/plugins/oauth/callback`)}')">Plugin</button>
<button onclick="controls.appSignIn('${APP}/')">App</button>
<iframe src="${APP}/"></iframe>`;

let servers: Server[] = [];
/** What reached the provider. */
let asked: string[] = [];
let profile = '';
let app: ElectronApplication;
let page: Page;

test.beforeEach(async () => {
  asked = [];
  const { certPem, keyPem } = generateCertificate('localhost');
  const serve = (port: number, answer: RequestListener) =>
    new Promise<Server>((resolve) => {
      const server = createServer({ cert: certPem, key: keyPem }, answer);
      server.listen(port, () => resolve(server));
    });
  servers = [
    await serve(3398, (req, res) => {
      const config = req.url!.startsWith('/api/config');
      res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
      res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : PAGE);
    }),
    await serve(3397, (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<a href="${authorize(`${APP}/complete`)}">Sign in</a>`);
    }),
    // Shown when nobody answers the 401, as a provider's page that falls back to its form.
    await serve(3396, (req, res) => {
      asked.push(req.url!);
      if (req.url!.startsWith('/token')) {
        res.writeHead(200, { 'access-control-allow-origin': '*' });
        res.end('token');
        return;
      }
      res.writeHead(401, { 'content-type': 'text/html', 'www-authenticate': 'Negotiate' });
      res.end('<h1>Provider</h1>');
    }),
  ];
  if (windows) spawnSync('reg.exe', ['add', `${ROOT}\\Machine`, '/v', 'AuthServerAllowlist', '/t', 'REG_SZ', '/d', '127.0.0.1', '/f'], { windowsHide: true });
  profile = tempProfile('sign-in-policy');
  app = await launch(profile, `--instance=${INSTANCE}/`, '--ignore-certificate-errors', '--bulwark-test-no-native', ...(windows ? [`--bulwark-test-policy-root=${ROOT}`] : []));
  page = await shownPage(app);
  await fakeOsIntegration(app);
});

test.afterEach(async () => {
  await app.close().catch(() => {});
  removeProfile(profile);
  if (windows) spawnSync('reg.exe', ['delete', ROOT, '/f'], { windowsHide: true });
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
});

for (const name of ['Plugin', 'App']) {
  for (const before of [false, true]) {
    test(`${name}: the provider shows${before ? ', after the main window signed in there' : ''}`, async () => {
      if (before) {
        await app.evaluate(async ({ BrowserWindow }, [provider, back]) => {
          const { webContents } = BrowserWindow.getAllWindows().find((window) => window.isVisible())!;
          await webContents.loadURL(provider).catch(() => {});
          await webContents.loadURL(back);
        }, [`${PROVIDER}/authorize`, `${INSTANCE}/`]);
        page = await shownPage(app);
      }
      const [window] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name }).click()]);
      if (name === 'App') await window.getByRole('link', { name: 'Sign in' }).click();
      await expect(window.getByText('Provider')).toBeVisible({ timeout: 5000 });
    });
  }
}

test('after the sign-in the page gets a plugin its token, and a frame still doesn\'t reach the provider', async () => {
  const [window] = await Promise.all([app.waitForEvent('window'), page.getByRole('button', { name: 'Plugin' }).click()]);
  await expect(window.getByText('Provider')).toBeVisible({ timeout: 5000 });
  // As the webmail's http.fetch does for a plugin: from an empty frame with a policy of its own.
  const token = async (url: string) => {
    const frame = document.createElement('iframe');
    frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; connect-src ${new URL(url).origin}">`;
    const loaded = new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
    document.body.append(frame);
    await loaded;
    return (frame.contentWindow as Window & typeof globalThis).fetch(url, { method: 'POST', credentials: 'omit' }).then((answer) => answer.text(), String);
  };
  expect(await page.evaluate(token, `${PROVIDER}/token`)).toBe('token');
  // Mail: an image in a frame of the page's origin that runs no script.
  await page.evaluate((provider) => {
    const mail = document.createElement('iframe');
    mail.setAttribute('sandbox', 'allow-same-origin');
    mail.srcdoc = `<img src="${provider}/token-mail">`;
    document.body.append(mail);
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    const worker = `fetch('${provider}/token-worker',{mode:'no-cors',credentials:'include'}).finally(()=>postMessage(1))`;
    frame.srcdoc = `<img src="${provider}/token-image"><script>
      const worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(worker)}])));
      const done = new Promise((resolve) => { worker.onmessage = resolve; });
      Promise.allSettled([fetch('${provider}/token-frame', { mode: 'no-cors', credentials: 'include' }), done]).then(() => parent.postMessage('done', '*'));
    </scr` + `ipt>`;
    const done = new Promise((resolve) => addEventListener('message', resolve, { once: true }));
    document.body.append(frame);
    return done;
  }, PROVIDER);
  expect(asked.filter((url) => url.startsWith('/token'))).toEqual(['/token']);
});
