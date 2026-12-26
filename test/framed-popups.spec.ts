// What a page framed in the app (an inline sidebar app) gets from window.open. Instance mode
// against two servers of this test's own; no mail server.
import { createServer } from 'node:https';
import { expect, test } from '@playwright/test';
import { generateCertificate } from '../src/main/cert';
import { launch, removeProfile, shownPage, tempProfile } from './helpers';

const APP = 3398;
const FRAMED = 3397;

function serve(port: number, body: string) {
  const { certPem, keyPem } = generateCertificate('localhost');
  const server = createServer({ cert: certPem, key: keyPem }, (req, res) => {
    const config = req.url!.startsWith('/api/config');
    res.writeHead(200, { 'content-type': config ? 'application/json' : 'text/html' });
    res.end(config ? JSON.stringify({ appName: 'Bulwark', jmapServerUrl: 'https://mail.invalid' }) : body);
  });
  return new Promise<typeof server>((resolve) => server.listen(port, () => resolve(server)));
}

// The sandbox the webmail gives an inline app.
const PAGE = `<!doctype html><title>Mail</title><iframe src="https://127.0.0.1:${FRAMED}/" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox"></iframe>`;
// On load, by itself: no click.
const FRAME = `<!doctype html><script>
  open('', 'bulwark-dialog-x');
  open('', 'bulwark-print-x');
  const blank = open('about:blank', 'x', 'width=440,height=360');
  blank.document.title = 'Bulwark';
</script>
<iframe sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" srcdoc="<script>open('about:blank', 'y').document.title = 'Bulwark'</script>"></iframe>
<iframe src="data:text/html,<script>open('about:blank', 'z').document.title = 'Bulwark'</script>"></iframe>`;

test('a framed page gets no window of the app\'s, and its blank one carries its host', async () => {
  const servers = [await serve(APP, PAGE), await serve(FRAMED, FRAME)];
  const profile = tempProfile('framed');
  const app = await launch(profile, `--instance=https://localhost:${APP}/`, '--ignore-certificate-errors', '--bulwark-test-no-native');
  try {
    await shownPage(app);
    const popups = () =>
      app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.webContents.getURL() === 'about:blank').map((w) => w.getTitle()));
    // The frame's own, the sandboxed srcdoc's and the data: frame's: none with a host but the first.
    const theirs = Array(3).fill(`127.0.0.1:${FRAMED}`);
    await expect.poll(popups, { timeout: 30_000 }).toEqual(theirs);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(await popups()).toEqual(theirs);
  } finally {
    await app.close().catch(() => {});
    removeProfile(profile);
    for (const server of servers) server.close();
  }
});
