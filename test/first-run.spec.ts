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
async function answerSettings(app: ElectronApplication, page: Page, has: 'none' | 'some'): Promise<void> {
  await page.context().route('**/api/settings', (route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ settings: has === 'some' ? { fontSize: 'medium', settingStamps: {} } : null }) })
    : route.fulfill({ status: 200, contentType: 'application/json', body: '{"success":true}' }));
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
    await page.waitForTimeout(350);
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
  await answerSettings(app, page, 'none');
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
  await answerSettings(app, page, 'some');
  await signInAt(page);
  await expect(dialog(page)).toBeVisible({ timeout: 45_000 });
  await expect(dialog(page).locator('input[value="tabs"]')).toBeVisible();
  await expect(dialog(page).locator('input[value="dark"]')).toHaveCount(0);
});

test('an app that was set up before asks nothing, whoever signs in', async () => {
  test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
  const { app } = await start('first-update', { state: { mode: 'instance', instanceUrl: `${INSTANCE}/`, privacy: { asked: true } } });
  const page = await mailWindow(app);
  await answerSettings(app, page, 'none');
  await signInAt(page);
  await expect(mailList(page)).toBeVisible({ timeout: 45_000 });
  await page.waitForTimeout(6000);
  await expect(dialog(page)).toHaveCount(0);
});

test('a webmail that doesn\'t know the pages: the mail as always, and nobody is asked after an update', async () => {
  test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
  const { app, profile } = await start('first-old', { args: ['--bulwark-test-first-run', `--instance=${INSTANCE}`] });
  const page = await mailWindow(app);
  // An older webmail doesn't look for this part of the bridge. The page here is held off it.
  await page.context().route('**/*first-run*', (route) => route.abort());
  await answerSettings(app, page, 'none');
  expect(await page.evaluate(() => (window as unknown as { bulwarkDesktop: { version: number; firstRun: { due(): Promise<boolean> } } }).bulwarkDesktop.firstRun.due())).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { bulwarkDesktop: { version: number } }).bulwarkDesktop.version)).toBe(1);
  await signInAt(page);
  // The first sign-in ends it for the next start, whether or not the page asked.
  await expect.poll(() => state(profile).firstRun, { timeout: 45_000 }).toBeUndefined();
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
