import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { chooseConnection, fakeOsIntegration, launch, opened, removeProfile, SCREENSHOTS, shownPage, tempProfile, waitForLogin } from './helpers';

const ROOT = path.resolve(import.meta.dirname, '..');
const STRINGS = JSON.parse(readFileSync(path.join(ROOT, 'src/pages/welcome-strings.json'), 'utf8')) as Record<string, Record<string, string>>;

// The system language as Chromium is told it, and the page's language it should pick.
const LANGUAGES: Array<[string, string]> = [['en-US', 'en'], ['de-DE', 'de'], ['fr-FR', 'fr'], ['ar', 'ar'], ['nn-NO', 'nn']];

for (const setup of [true, false]) {
  test(`a second launch restores the minimized ${setup ? 'connection chooser' : 'startup error'}`, async () => {
    const profile = tempProfile('focus-on-launch');
    const app = await launch(profile, ...(setup ? [] : ['--standalone', '--bulwark-test-no-port']));
    try {
      await shownPage(app);
      const state = () => app.evaluate(({ BrowserWindow }) => {
        const w = BrowserWindow.getAllWindows()[0];
        return { visible: w.isVisible(), minimized: w.isMinimized() };
      });
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize());
      // Headless Linux without a window manager ignores minimize(); fall back to hide().
      const canMinimize = await expect.poll(async () => (await state()).minimized, { timeout: 1500 }).toBe(true).then(() => true, () => false);
      if (!canMinimize) {
        await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
        await expect.poll(async () => (await state()).visible).toBe(false);
      }
      await app.evaluate(({ app: electronApp }) => electronApp.emit('second-instance', {}, ['bulwark'], ''));
      await expect.poll(state).toEqual({ visible: true, minimized: false });
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });
}

test.describe('the first run, as people see it', () => {
  for (const [lang, code] of LANGUAGES) {
    test(`in ${lang}: the choice, both ways on, and why an address is wrong, in one window that keeps its size`, async () => {
      const text = STRINGS[code];
      const profile = tempProfile(`welcome-${code}`);
      // Last --lang wins over the helper's en-US.
      const app = await launch(profile, `--lang=${lang}`);
      try {
        // Learn more goes to a list here, never to a browser.
        await fakeOsIntegration(app);
        const page = await shownPage(app);
        const bounds = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
        const before = await bounds();
        await expect(page.locator('html')).toHaveAttribute('lang', code);
        await expect(page.locator('html')).toHaveAttribute('dir', ['ar', 'fa', 'he'].includes(code) ? 'rtl' : 'ltr');
        await expect(page.locator('#choice-title')).toHaveText(text.choiceTitle);
        await expect(page.locator('#choice-title')).toBeFocused();
        await expect(page.locator('#choose-server')).toBeChecked();
        await expect(page.locator('body')).not.toContainText(/JMAP|Stalwart|Fastmail/, { useInnerText: true });
        await page.screenshot({ path: path.join(SCREENSHOTS, `welcome-1-choice-${code}.png`) });

        await chooseConnection(page, 'server');
        // No browser bubble: a plain text field, and the app's own words.
        await expect(page.locator('#url')).toHaveAttribute('type', 'text');
        for (const [typed, error] of [['sam@gmail.com', text.noJmap], ['sam@example.org', text.email], ['http://mail.example.org', text.insecure]]) {
          await page.fill('#url', typed);
          await expect(page.locator('#url-error')).toBeHidden();
          await page.click('#server-continue');
          await expect(page.locator('#url-error-text')).toHaveText(error);
          await expect(page.locator('#url')).toHaveAttribute('aria-invalid', 'true');
        }
        await page.screenshot({ path: path.join(SCREENSHOTS, `welcome-2-server-${code}.png`) });
        await page.click('#server-back');

        await chooseConnection(page, 'account');
        await page.fill('#email', 'sam@gmail.com');
        await page.click('#account-continue');
        await expect(page.locator('#email-error-text')).toHaveText(text.noJmap);
        await page.click('#email-error-link');
        await expect.poll(() => opened(app)).toEqual(['https://bulwarkmail.org/docs/getting-started/introduction']);
        await page.fill('#email', 'sam');
        await page.click('#account-continue');
        await expect(page.locator('#email-error-text')).toHaveText(text.emailInvalid);
        await page.screenshot({ path: path.join(SCREENSHOTS, `welcome-2-account-${code}.png`) });
        // A web address there leads to the server's page, with it filled in.
        await page.fill('#email', 'mail.example.com');
        await page.click('#account-continue');
        await page.click('#email-error-link');
        await expect(page.locator('#url')).toHaveValue('mail.example.com');
        await page.click('#server-back');

        await chooseConnection(page, 'account');
        await page.fill('#email', 'sam@example.org');
        await page.click('#account-continue');
        await page.locator('#privacy').waitFor();
        await expect(page.locator('#telemetry-text')).not.toContainText('Node');
        await page.screenshot({ path: path.join(SCREENSHOTS, `welcome-3-privacy-${code}.png`) });
        await page.click('#privacy-back');
        await expect(page.locator('#email')).toHaveValue('sam@example.org');
        // Choosing again still reaches the last page.
        await page.click('#account-continue');
        await page.locator('#privacy').waitFor();
        // The headings name the pages; the window stays "Bulwark", as the taskbar shows it, and where it is.
        expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getTitle()))).toEqual(['Bulwark']);
        expect(await bounds()).toEqual(before);
      } finally {
        await app.close();
        removeProfile(profile);
      }
    });
  }
});

// settings-p3-1, desktop-p3-7: the address is typed once. The sign-in page that opens after
// the first screen has it, and the caret waits in the password field. Needs a webmail build
// that reads login_hint (BULWARK_TEST_WEBMAIL, or ./webmail once it has one).
test('the address typed on the first screen is on the sign-in page, with the caret in the password field', async () => {
  const profile = tempProfile('welcome-hint');
  const app = await launch(profile);
  try {
    const first = await shownPage(app);
    await chooseConnection(first, 'account');
    await first.fill('#email', 'alice@example.org');
    await first.click('#account-continue');
    await first.click('#privacy-continue');
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()).find((url) => url.includes('/login')) ?? ''), { timeout: 90_000 })
      .toContain('login_hint=alice%40example.org');
    const page = app.windows().find((w) => w.url().includes('/login')) ?? (await shownPage(app));
    await waitForLogin(page);
    await expect(page.locator('#username')).toHaveValue('alice@example.org');
    await expect(page.locator('#password')).toBeFocused();
  } finally {
    await app.close();
    removeProfile(profile);
  }
});
