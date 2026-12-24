import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { ACCOUNT, chooseConnection, ENT_PASSWORD, launch, removeProfile, requireAccount, SCREENSHOTS, STALWARTS, tempProfile } from './helpers';

// The whole first run, from the first window to the mail: the app's own pages, the sign-in and
// the webmail's two pages after it. Needs a webmail with them (BULWARK_TEST_WEBMAIL) and an
// instance running it (BULWARK_TEST_INSTANCE), with settings sync or without.

const INSTANCE = process.env.BULWARK_TEST_INSTANCE ?? '';
const ARGS = ['--ignore-certificate-errors', ...(JSON.parse(process.env.BULWARK_TEST_ARGS ?? '[]') as string[])];

const running: { app: ElectronApplication; profile: string }[] = [];
test.beforeAll(() => mkdirSync(SCREENSHOTS, { recursive: true }));
test.afterEach(async () => {
  for (const { app, profile } of running.splice(0)) {
    // A page's last save would wait for a route whose test is over, and the quit for the save.
    await app.context().unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await app.close().catch(() => {});
    removeProfile(profile);
  }
});

const statePath = (profile: string) => path.join(profile, 'shell-state.json');
const state = (profile: string) => JSON.parse(readFileSync(statePath(profile), 'utf8')) as { mode?: string; instanceUrl?: string; firstRun?: boolean };

async function start(name: string, options: { state?: object; args?: string[] } = {}): Promise<{ app: ElectronApplication; page: Page; profile: string }> {
  requireAccount();
  const profile = tempProfile(name);
  if (options.state) writeFileSync(statePath(profile), JSON.stringify(options.state));
  const app = await launch(profile, ...ARGS, ...(options.args ?? []));
  running.push({ app, profile });
  return { app, page: await app.firstWindow(), profile };
}

/** The window showing the webmail, once there is one. */
async function mailWindow(app: ElectronApplication): Promise<Page> {
  const find = () => app.windows().find((w) => !w.isClosed() && w.url().startsWith('https://'));
  await expect.poll(() => !!find(), { timeout: 60_000 }).toBe(true);
  return find()!;
}

/** What the server says about the account's stored settings: `none` is somebody new, `some` somebody who isn't. */
async function answerSettings(page: Page, has: 'none' | 'some'): Promise<void> {
  await page.context().route('**/api/settings', (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: has === 'some' ? { fontSize: 'medium', settingStamps: {} } : null }) })
    : route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' }));
  if (has === 'some') return;
  // The account's mailbox can hold settings too (the mobile app's): a server that offers no place
  // for them has none. From inside the page, as a route doesn't see the mail server's answers here.
  await page.addInitScript(() => {
    const ask = window.fetch;
    window.fetch = async (input, init) => {
      const response = await ask(input, init);
      const url = input instanceof Request ? input.url : String(input);
      if (!/\/(?:jmap\/session|\.well-known\/jmap)/.test(url) || !response.ok) return response;
      const text = (await response.text()).replaceAll('urn:ietf:params:jmap:metadata', 'urn:example:none');
      const changed = new Response(text, { status: response.status, headers: response.headers });
      Object.defineProperty(changed, 'url', { value: response.url });
      return changed;
    };
  });
  await page.reload();
}

async function signInAt(page: Page): Promise<void> {
  await page.locator('#username').waitFor({ timeout: 60_000 });
  if (await page.locator('#username').inputValue() !== ACCOUNT) await page.fill('#username', ACCOUNT);
  const endpoint = page.locator('#jmap-endpoint');
  const change = page.getByTestId('login-server-change');
  if (new URL(page.url()).origin === 'https://app.bulwark.localhost') {
    await page.locator('#password').focus();
    await expect(endpoint.or(change).first()).toBeVisible();
    if (!(await endpoint.isVisible())) await change.click();
    await endpoint.fill(STALWARTS[0].url);
  }
  await page.fill('#password', ENT_PASSWORD);
  await page.keyboard.press('Enter');
  await expect(page).not.toHaveURL(/\/login/, { timeout: 60_000 });
}

const dialog = (page: Page) => page.getByTestId('first-run');
const mailList = (page: Page) => page.locator('[data-tour="email-list"]').first();

/** Every page in light and dark, as the system would have it. */
async function shots(page: Page, name: string): Promise<void> {
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(1000);
    await page.screenshot({ path: path.join(SCREENSHOTS, `first-run-${name}-${colorScheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: 'light' });
}

test('with a Bulwark server: the choice, its address, the sign-in, light or dark, the layout, and then the mail', async () => {
  test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
  const { app, page: first, profile } = await start('first-server');
  await expect(first.locator('#choice-title')).toBeFocused();
  const size = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBounds());
  const before = await size();
  await shots(first, '1-choice');
  await first.keyboard.press('Enter');
  await shots(first, '2-server');
  await first.fill('#url', INSTANCE);
  await first.click('#server-continue');
  await first.locator('#privacy').waitFor();
  await shots(first, '3-privacy');
  // One window for every page, where it was.
  expect(await size()).toEqual(before);
  await first.click('#privacy-continue');

  const page = await mailWindow(app);
  await answerSettings(page, 'none');
  await signInAt(page);
  await expect(dialog(page)).toBeVisible({ timeout: 45_000 });
  // Nothing else greets meanwhile.
  await expect(page.locator('[data-welcome]')).toHaveCount(0);
  await expect(dialog(page).locator('input[value="system"]')).toBeChecked();
  const height = (await dialog(page).boundingBox())!.height;
  await shots(page, '4-theme');
  await dialog(page).locator('input[value="dark"]').check();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await dialog(page).locator('input[value="system"]').check();
  await page.keyboard.press('Enter');

  await expect(dialog(page).locator('input[value="default"]')).toBeChecked();
  expect(Math.abs((await dialog(page).boundingBox())!.height - height)).toBeLessThanOrEqual(1);
  await shots(page, '5-layout');
  // Twice the text size: the options scroll, the buttons stay in reach.
  await page.evaluate(() => document.documentElement.style.setProperty('--font-size-base', '200%'));
  await expect(dialog(page).locator('button[type="submit"]')).toBeInViewport({ ratio: 1 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'first-run-5-layout-200-percent.png') });
  await page.evaluate(() => document.documentElement.style.removeProperty('--font-size-base'));
  await dialog(page).locator('input[value="mountain-view"]').check();
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'first-run-5-layout-full-width.png') });
  await dialog(page).locator('input[value="tabs"]').check();
  await page.keyboard.press('Enter');

  await expect(dialog(page)).toHaveCount(0);
  await expect(page.locator('[data-pane-strip]').first()).toBeVisible({ timeout: 30_000 });
  await expect(mailList(page)).toBeVisible({ timeout: 30_000 });
  // One greeting at most: the welcome box, without the tour on top of it.
  await expect(page.locator('[data-welcome]')).toHaveCount(1);
  await page.waitForTimeout(1500);
  await expect(page.locator('[data-tour-layer]')).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'first-run-6-mail.png') });
  await expect.poll(() => state(profile)).toMatchObject({ mode: 'instance' });
  expect(state(profile).firstRun).toBeUndefined();
  await page.reload();
  await expect(mailList(page)).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(2500);
  await expect(dialog(page)).toHaveCount(0);
});

test('on its own: the choice, the email address, the sign-in, and both pages skipped', async () => {
  const { app, page: first } = await start('first-alone');
  await first.locator('#choice').waitFor();
  await chooseConnection(first, 'account');
  await shots(first, '2-account');
  await first.keyboard.type(ACCOUNT);
  await first.keyboard.press('Enter');
  await first.click('#privacy-continue');
  const page = await mailWindow(app);
  await expect(page).toHaveURL(/login_hint=/, { timeout: 60_000 });
  await signInAt(page);
  await expect(dialog(page)).toBeVisible({ timeout: 45_000 });
  const pages = await dialog(page).locator('[data-option-value="light"]').count() ? 2 : 1;
  for (let i = 0; i < pages; i++) await dialog(page).locator('button[type="button"]').last().click();
  await expect(dialog(page)).toHaveCount(0);
  await expect(mailList(page)).toBeVisible();
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);
});

test('an account with its settings is asked about the layout alone', async () => {
  test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
  const { app } = await start('first-known', { args: ['--bulwark-test-first-run', `--instance=${INSTANCE}`] });
  const page = await mailWindow(app);
  await answerSettings(page, 'some');
  await signInAt(page);
  await expect(dialog(page)).toBeVisible({ timeout: 45_000 });
  await expect(dialog(page).locator('input[value="tabs"]')).toBeVisible();
  await expect(dialog(page).locator('input[value="dark"]')).toHaveCount(0);
});

test('an app that was set up before asks nothing, whoever signs in', async () => {
  test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
  const { app } = await start('first-update', { state: { mode: 'instance', instanceUrl: `${INSTANCE}/`, privacy: { asked: true } } });
  const page = await mailWindow(app);
  await answerSettings(page, 'none');
  await signInAt(page);
  await expect(mailList(page)).toBeVisible({ timeout: 45_000 });
  await page.waitForTimeout(6000);
  await expect(dialog(page)).toHaveCount(0);
});

// BULWARK_TEST_OLD_INSTANCE: a server with a webmail from before the pages, such as 1.25.1.
test('an older webmail doesn\'t know the pages: the mail as always, and the next start has nothing left to ask', async () => {
  const old = process.env.BULWARK_TEST_OLD_INSTANCE ?? '';
  test.skip(!old, 'needs BULWARK_TEST_OLD_INSTANCE');
  const { app, page: first, profile } = await start('first-old');
  await chooseConnection(first, 'server');
  await first.fill('#url', old);
  await first.click('#server-continue');
  await first.click('#privacy-continue');
  const page = await mailWindow(app);
  expect(state(profile).firstRun).toBe(true);
  await signInAt(page);
  await expect(mailList(page)).toBeVisible({ timeout: 45_000 });
  await page.waitForTimeout(6000);
  await expect(dialog(page)).toHaveCount(0);
  await page.screenshot({ path: path.join(SCREENSHOTS, 'first-run-old-webmail.png') });
  // The update of that server months later asks nobody who has used the app since.
  await expect.poll(() => state(profile).firstRun).toBeUndefined();
});

// POLICY: what /etc/bulwark/policies.json holds, written as root before the run. One case per run.
test.describe('under the organisation\'s policy', () => {
  const policy = JSON.parse(process.env.POLICY || '{}') as Record<string, unknown>;
  const has = (key: string) => key in policy;

  test('a server it sets opens at once, with no page before it', async () => {
    test.skip(!has('InstanceUrl') || has('AllowStandalone'), 'needs POLICY with InstanceUrl');
    const { app } = await start('first-policy');
    const page = await mailWindow(app);
    await page.locator('#username').waitFor({ timeout: 60_000 });
    expect(app.windows()).toHaveLength(1);
  });

  test('without the app on its own, the address is the first page', async () => {
    test.skip(!has('AllowStandalone') || has('InstanceUrl'), 'needs POLICY with AllowStandalone');
    const { page } = await start('first-policy');
    await expect(page.locator('#server-title')).toBeFocused();
    await expect(page.locator('#server .step')).toHaveText('Step 1 of 2');
    await expect(page.locator('#server-back')).toHaveCount(0);
    await page.screenshot({ path: path.join(SCREENSHOTS, 'first-run-policy-server-only.png') });
  });

  test('a server it sets beside the app on its own: the choice when asked for, without an address to type', async () => {
    test.skip(!has('AllowStandalone') || !has('InstanceUrl'), 'needs POLICY with both');
    const { app, page } = await start('first-policy', { state: { askConnection: true, previousConnection: { mode: 'standalone' }, privacy: { asked: true } } });
    await expect(page.locator('#choose-alone')).toBeChecked();
    await page.check('#choose-server');
    await page.click('#choice-continue');
    const mail = await mailWindow(app);
    expect(new URL(mail.url()).origin).toBe(new URL(String(policy.InstanceUrl)).origin);
  });
});

test.describe('the choice, when the connection is changed', () => {
  for (const [name, previous, check] of [
    ['a server', { mode: 'instance', instanceUrl: 'https://mail.example.org/' }, async (page: Page) => {
      await expect(page.locator('#choose-server')).toBeChecked();
      await page.click('#choice-continue');
      await expect(page.locator('#url')).toHaveValue('https://mail.example.org/');
    }],
    ['the app on its own', { mode: 'standalone' }, async (page: Page) => {
      await expect(page.locator('#choose-alone')).toBeChecked();
    }],
  ] as const) {
    test(`starts from ${name}`, async () => {
      const { page } = await start('first-change', { state: { askConnection: true, previousConnection: previous, privacy: { asked: true } } });
      await page.locator('#choice').waitFor();
      await check(page);
    });
  }
});
