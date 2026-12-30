import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// The first-run page on its own, in headless Chromium: built the way build.mjs builds it,
// with main's preload replaced by a stand-in that records what the page asks for.

const ROOT = path.resolve(import.meta.dirname, '..');
const STRINGS = JSON.parse(readFileSync(path.join(ROOT, 'src/pages/welcome-strings.json'), 'utf8')) as Record<string, Record<string, string>>;
const text = STRINGS.en;

function builtPage(): string {
  const strings = JSON.stringify(STRINGS);
  const script = readFileSync(path.join(ROOT, 'src/pages/welcome.js'), 'utf8').replace(/\r\n/g, '\n').replace('__WELCOME_STRINGS__', () => strings);
  const hash = createHash('sha256').update(script).digest('base64');
  return readFileSync(path.join(ROOT, 'src/pages/welcome.html'), 'utf8')
    .replace("script-src 'self'", `script-src 'sha256-${hash}'`)
    .replace('<script src="welcome.js"></script>', () => `<script>${script}</script>`);
}

interface Options {
  /** What main answers to a choice. */
  answer?: { ok: boolean; error?: string; host?: string; next?: string };
  /** Of what main tells the page: the rest is a first run with everything open. */
  options?: Record<string, unknown>;
}

async function open(page: Page, options: Options = {}): Promise<void> {
  await page.addInitScript((opts: Options) => {
    const calls: unknown[] = [];
    (window as unknown as { calls: unknown[] }).calls = calls;
    (window as unknown as { bulwarkWelcome: unknown }).bulwarkWelcome = {
      options: { allowStandalone: true, mode: 'instance', instanceUrl: null, urlLocked: false, page: null, askTelemetry: true, askCrashReports: true, ...opts.options },
      choose: async (choice: unknown) => {
        calls.push(['choose', choice]);
        return opts.answer ?? { ok: true, next: 'privacy' };
      },
      answerPrivacy: async (answers: unknown) => {
        calls.push(['answerPrivacy', answers ?? null]);
        return { ok: true };
      },
      openLink: (name: string) => calls.push(['openLink', name]),
    };
  }, options);
  await page.setViewportSize({ width: 600, height: 640 });
  await page.goto(`data:text/html;charset=utf-8;base64,${Buffer.from(builtPage()).toString('base64')}`);
  await page.locator('form:visible').waitFor();
}

const calls = (page: Page) => page.evaluate(() => (window as unknown as { calls: unknown[] }).calls);
const shown = (page: Page) => page.locator('form:visible').getAttribute('id');
const step = (page: Page) => page.locator('form:visible .step').textContent();

test.use({ locale: 'en-US' });

test.describe('the first-run pages', () => {
  test('ask for the choice first, with a server chosen, and Enter goes on to its address', async ({ page }) => {
    await open(page);
    expect(await shown(page)).toBe('choice');
    await expect(page.locator('#choice-title')).toHaveText(text.choiceTitle);
    await expect(page.locator('#choice-title')).toBeFocused();
    await expect(page.locator('#choose-server')).toBeChecked();
    expect(await step(page)).toBe('Step 1 of 3');
    await page.keyboard.press('Enter');
    expect(await shown(page)).toBe('server');
    await expect(page.locator('#server-title')).toBeFocused();
    expect(await step(page)).toBe('Step 2 of 3');
    // Typing goes into the field without a click on it first.
    await page.keyboard.type('mail.example.org');
    await expect(page.locator('#url')).toHaveValue('mail.example.org');
    await page.keyboard.press('Enter');
    await expect(page.locator('#privacy-title')).toBeFocused();
    expect(await step(page)).toBe('Step 3 of 3');
    await page.keyboard.press('Enter');
    expect(await calls(page)).toEqual([['choose', { mode: 'instance', url: 'mail.example.org' }], ['answerPrivacy', { telemetry: false, crashReports: false }]]);
  });

  test('the arrows reach the other choice, and Enter on it goes to the email address', async ({ page }) => {
    await open(page);
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#choose-server')).toBeFocused();
    await page.keyboard.press('ArrowDown');
    await expect(page.locator('#choose-alone')).toBeChecked();
    await page.keyboard.press('Enter');
    expect(await shown(page)).toBe('account');
    await page.keyboard.type('sam@example.org');
    await page.keyboard.press('Enter');
    await expect(page.locator('#privacy')).toBeVisible();
    expect(await calls(page)).toEqual([['choose', { mode: 'standalone', email: 'sam@example.org' }]]);
  });

  test('Back and edits cancel a check before a repeat setup commits the address', async ({ page }) => {
    await open(page, { options: { askTelemetry: false, askCrashReports: false } });
    await page.click('#choice-continue');
    await page.evaluate(() => {
      const w = window as unknown as { finishCheck(): void; bulwarkWelcome: { choose(): Promise<unknown> } };
      w.bulwarkWelcome.choose = () => new Promise((resolve) => {
        w.finishCheck = () => resolve({ ok: true, next: 'finish' });
      });
    });
    const answer = () => page.evaluate(() => (window as unknown as { finishCheck(): void }).finishCheck());
    await page.fill('#url', 'mail.example.org');
    await page.click('#server-continue');
    await page.click('#server-back');
    await answer();
    expect(await calls(page)).toEqual([]);
    await page.click('#choice-continue');
    await page.click('#server-continue');
    await page.fill('#url', 'other.example.org');
    await answer();
    expect(await calls(page)).toEqual([]);
    await page.click('#server-continue');
    await answer();
    expect(await calls(page)).toEqual([['answerPrivacy', null]]);
  });

  for (const privacy of [true, false]) {
    test('a failed save lets the user retry ' + (privacy ? 'the privacy answers' : 'the connection'), async ({ page }) => {
      await open(page, { options: { askTelemetry: privacy, askCrashReports: privacy }, answer: { ok: true, next: privacy ? 'privacy' : 'finish' } });
      await page.click('#choice-continue');
      await page.fill('#url', 'mail.example.org');
      if (privacy) {
        await page.click('#server-continue');
        await page.check('#telemetry');
      }
      await page.evaluate(() => {
        const { bulwarkWelcome: bridge } = window as unknown as { bulwarkWelcome: { answerPrivacy: (answers: unknown) => Promise<unknown> } };
        const retry = bridge.answerPrivacy;
        bridge.answerPrivacy = async () => {
          bridge.answerPrivacy = retry;
          throw new Error('disk full');
        };
      });
      const button = page.locator(privacy ? '#privacy-continue' : '#server-continue');
      await button.click();
      await expect(button).toBeEnabled({ timeout: 2000 });
      await expect(page.getByRole('alert').filter({ hasText: text.saveError })).toBeVisible({ timeout: 2000 });
      await button.click();
      expect((await calls(page)).at(-1)).toEqual(['answerPrivacy', privacy ? { telemetry: true, crashReports: false } : null]);
    });
  }

  test('Back works on every page and keeps what was typed and ticked', async ({ page }) => {
    await open(page);
    await page.click('#choice-continue');
    await page.fill('#url', 'mail.example.org');
    await page.click('#server-continue');
    await page.check('#telemetry');
    await page.click('#privacy-back');
    expect(await shown(page)).toBe('server');
    await expect(page.locator('#url')).toHaveValue('mail.example.org');
    await page.click('#server-back');
    await page.check('#choose-alone');
    await page.click('#choice-continue');
    await page.fill('#email', 'sam@example.org');
    await page.click('#account-continue');
    await expect(page.locator('#telemetry')).toBeChecked();
    await page.click('#privacy-back');
    await expect(page.locator('#email')).toHaveValue('sam@example.org');
    await page.click('#account-back');
    await expect(page.locator('#choose-alone')).toBeChecked();
  });

  test('Gmail and the like: what works, and a Learn more that names a page, never an address', async ({ page }) => {
    await open(page, { answer: { ok: false, error: 'no_jmap' }, options: { mode: 'standalone' } });
    await page.click('#choice-continue');
    await page.fill('#email', 'sam@gmail.com');
    await page.click('#account-continue');
    await expect(page.locator('#email-error-text')).toHaveText(text.noJmap);
    await expect(page.locator('#email')).toBeFocused();
    await page.click('#email-error-link');
    expect(await calls(page)).toContainEqual(['openLink', 'providers']);
    // Not a dead end: the field takes another address, and the line goes.
    await page.fill('#email', 'sam@example.org');
    await expect(page.locator('#email-error')).toBeHidden();
    await expect(page.locator('#email')).not.toHaveAttribute('aria-invalid', 'true');
  });

  test("a web address in the email field leads to the server's page, with it filled in", async ({ page }) => {
    await open(page, { answer: { ok: false, error: 'web_address' }, options: { mode: 'standalone' } });
    await page.click('#choice-continue');
    await page.fill('#email', 'mail.example.com');
    await page.click('#account-continue');
    await expect(page.locator('#email-error-text')).toHaveText(text.webAddress);
    await page.click('#email-error-link');
    await expect(page.locator('#url')).toHaveValue('mail.example.com');
    await page.click('#server-back');
    await expect(page.locator('#choose-server')).toBeChecked();
    // The old line under Email is gone.
    await page.check('#choose-alone');
    await page.click('#choice-continue');
    await expect(page.locator('#email-error')).toBeHidden();
  });

  test('a sign-in on another host is named and asked about, and only the next Continue goes on anyway', async ({ page }) => {
    await open(page, { answer: { ok: false, error: 'sign_in_elsewhere', host: 'login.example.net' } });
    await page.click('#choice-continue');
    await page.fill('#url', 'mail.example.org');
    await page.click('#server-continue');
    await expect(page.locator('#url-question')).toHaveText(text.signInElsewhere.replace('{host}', 'login.example.net'));
    await expect(page.locator('#server-continue')).toHaveText(text.continueAnyway);
    await expect(page.locator('#url-error')).toBeHidden();
    await page.click('#server-continue');
    // Another address is a new question.
    await page.fill('#url', 'webmail.example.org');
    await expect(page.locator('#url-question')).toBeHidden();
    await expect(page.locator('#server-continue')).toHaveText(text.continueLabel);
    await page.click('#server-continue');
    expect(await calls(page)).toEqual([
      ['choose', { mode: 'instance', url: 'mail.example.org' }],
      ['choose', { mode: 'instance', url: 'mail.example.org', anyway: true }],
      ['choose', { mode: 'instance', url: 'webmail.example.org' }],
    ]);
  });

  test('leave out what is answered already', async ({ page }) => {
    // Only a server is allowed: its address is the first page, with nothing to go back to.
    await open(page, { options: { allowStandalone: false } });
    expect(await shown(page)).toBe('server');
    await expect(page.locator('#server-back')).toHaveCount(0);
    expect(await step(page)).toBe('Step 1 of 2');
  });

  test('a server the organisation set needs no address, and one page alone counts no steps', async ({ page }) => {
    await open(page, { answer: { ok: true, next: 'finish' }, options: { urlLocked: true, instanceUrl: 'https://mail.example.org/', askTelemetry: false, askCrashReports: false } });
    expect(await step(page)).toBe('');
    await page.check('#choose-alone');
    expect(await step(page)).toBe('Step 1 of 2');
    await page.check('#choose-server');
    await page.click('#choice-continue');
    expect(await calls(page)).toEqual([['choose', { mode: 'instance', url: 'https://mail.example.org/' }], ['answerPrivacy', null]]);
  });

  test("open on what is set now, and on the web address for \"Use my organisation's Bulwark instead\"", async ({ page }) => {
    await open(page, { options: { mode: 'standalone' } });
    await expect(page.locator('#choose-alone')).toBeChecked();
    await page.goto('about:blank');
    await open(page, { options: { page: 'org', instanceUrl: 'https://mail.example.org/' } });
    expect(await shown(page)).toBe('server');
    await expect(page.locator('#url')).toHaveValue('https://mail.example.org/');
    await page.click('#server-back');
    expect(await shown(page)).toBe('choice');
  });

  test('stay whole at twice the text size: nothing sticks out sideways, and the buttons are in reach', async ({ page }) => {
    await open(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    for (const next of ['#choice-continue', '#server-continue', '#privacy-continue']) {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), next).toBe(true);
      await expect(page.locator(next)).toBeInViewport({ ratio: 1 });
      // The middle scrolls, the window doesn't: the buttons stay where they are.
      expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight), next).toBe(true);
      const middle = page.locator('form:visible .page');
      await middle.evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await expect(page.locator(next)).toBeInViewport({ ratio: 1 });
      await expect(middle.locator('label').last()).toBeInViewport();
      if (next === '#server-continue') await page.fill('#url', 'mail.example.org');
      await page.click(next);
    }
  });
});

test.describe('the first-run pages in every language', () => {
  for (const code of Object.keys(STRINGS)) {
    test(`${code}: fit the window with a line to spare, as fonts differ from system to system`, async ({ browser }) => {
      const context = await browser.newContext({ locale: code });
      const page = await context.newPage();
      await open(page);
      await expect(page.locator('html')).toHaveAttribute('lang', code);
      for (const next of ['#choice-continue', '#server-continue', '#privacy-continue']) {
        const left = await page.locator('form:visible .page').evaluate((el) => {
          const last = el.lastElementChild!.getBoundingClientRect().bottom + parseFloat(getComputedStyle(el).paddingBottom);
          return el.getBoundingClientRect().bottom - last;
        });
        expect(left, `room left above ${next}`).toBeGreaterThanOrEqual(21);
        if (next !== '#privacy-continue') await page.click(next);
      }
      await context.close();
    });
  }
});
