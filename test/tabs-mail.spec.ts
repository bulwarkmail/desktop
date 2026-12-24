import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { ACCOUNT, dialogHost, ENT_PASSWORD, expectMailShown, fakeOsIntegration, launch, prompts, removeProfile, requireAccount, SCREENSHOTS, shownPage, tempProfile, waitForLogin } from './helpers';
import { clickMenuItem, menuItem, pageWith, recordMenus } from './native-helpers';

/**
 * The webmail with tabs in the app's window, on an instance that has them, with an office
 * editor for the document window:
 *   BULWARK_TEST_INSTANCE=https://… BULWARK_TEST_ACCOUNT=… IT_ENT_PASSWORD=… npx playwright test test/tabs-mail.spec.ts
 * BULWARK_TEST_ARGS, a JSON list, adds switches: for an instance on a throwaway certificate.
 */
const INSTANCE = process.env.BULWARK_TEST_INSTANCE ?? '';
const ARGS = JSON.parse(process.env.BULWARK_TEST_ARGS || '[]') as string[];

test.skip(!INSTANCE, 'needs BULWARK_TEST_INSTANCE');
test.describe.configure({ mode: 'serial' });

let profile = '';
let app: ElectronApplication;
let page: Page;

const tab = (name: string | RegExp) => page.locator('[data-pane-strip] [role="tab"]', { hasText: name });
const tabs = () => page.locator('[data-pane-strip] [role="tab"]').allInnerTexts();
const windowUrls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).map((w) => new URL(w.webContents.getURL()).pathname));

test.beforeAll(async () => {
  requireAccount();
  profile = tempProfile('tabs');
  app = await launch(profile, `--instance=${INSTANCE}`, ...ARGS);
  page = await shownPage(app);
  await fakeOsIntegration(app);
  await recordMenus(app);
  await waitForLogin(page);
  await page.fill('#username', ACCOUNT);
  await page.fill('#password', ENT_PASSWORD);
  await page.keyboard.press('Enter');
  await expectMailShown(page);
  // This device's own settings, read by the page as it starts: written while it runs, it
  // would put its own back as it goes.
  await page.addInitScript(() => {
    // Nothing is stored until a setting changes.
    const stored = JSON.parse(localStorage.getItem('settings-storage') ?? '{"state":{},"version":18}');
    if (stored.state.proInterface) return;
    Object.assign(stored.state, { proInterface: true, settingsSyncDisabled: true, tourCompleted: true });
    localStorage.setItem('settings-storage', JSON.stringify(stored));
  });
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(tab('Mail')).toBeVisible({ timeout: 60_000 });
});

test.afterAll(async () => {
  await app?.close().catch(() => {});
  removeProfile(profile);
});

test('the tab strip is the top row, and nothing of it is under the window\'s buttons', async () => {
  const row = await page.evaluate(() => {
    const overlay = (navigator as unknown as { windowControlsOverlay?: { visible: boolean; getTitlebarAreaRect: () => DOMRect } }).windowControlsOverlay;
    const strip = document.querySelector('[data-pane-strip]')!.getBoundingClientRect();
    const rights = [...document.querySelectorAll('[data-pane-strip] button, [data-pane-strip] [role="tab"]')].filter((el) => (el as HTMLElement).offsetParent).map((el) => el.getBoundingClientRect().right);
    const area = overlay?.visible ? overlay.getTitlebarAreaRect() : null;
    return { top: strip.top, right: Math.max(...rights), area: area && { left: area.left, right: area.right } };
  });
  await page.screenshot({ path: path.join(SCREENSHOTS, 'desktop-tabs.png') });
  // Without the buttons over the page (a native frame), the system's own title bar is above.
  test.skip(!row.area, 'this system draws its own title bar');
  expect(row.top).toBe(0);
  expect(row.right).toBeLessThanOrEqual(row.area!.right);
});

test('Message > Reply answers the message in the Mail tab', async () => {
  await page.locator('[data-tour="email-list"] [data-row-key]').first().click();
  await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled, { timeout: 30_000 }).toBe(true);
  await clickMenuItem(app, 'message.reply');
  await expect(page.getByTestId('email-composer')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('email-composer').locator('[contenteditable="true"]').first().click();
  await page.keyboard.press('Escape');
});

test('File > Close closes the tab in front, and never the window while others are open', async () => {
  await page.locator('[data-tour="nav-files"], nav [aria-label="Files"]').first().click();
  await expect(tab('Files')).toBeVisible();
  await page.locator('[data-tour="nav-calendar"], nav [aria-label="Calendar"]').first().click();
  await expect(tab('Calendar')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(async () => (await menuItem(app, 'file.close'))?.enabled).toBe(true);
  await clickMenuItem(app, 'file.close');
  await expect(tab('Calendar')).toHaveCount(0);
  // Back where the user was before.
  await expect(tab('Files')).toHaveAttribute('aria-selected', 'true');
  await tab('Mail').first().click();
  await clickMenuItem(app, 'file.close');
  await page.waitForTimeout(1000);
  expect(await tabs()).toEqual(expect.arrayContaining([expect.stringMatching(/Mail/), expect.stringMatching(/Files/)]));
  expect(await windowUrls()).toHaveLength(1);
});

test('the tab commands of the menu: next, previous, reopen', async () => {
  await clickMenuItem(app, 'tabs.reopen');
  await expect(tab('Calendar')).toHaveAttribute('aria-selected', 'true');
  await clickMenuItem(app, 'tabs.next');
  await expect(tab('Mail').first()).toHaveAttribute('aria-selected', 'true');
  await clickMenuItem(app, 'tabs.previous');
  await expect(tab('Calendar')).toHaveAttribute('aria-selected', 'true');
  await clickMenuItem(app, 'file.close');
});

test('a document moves to a window of its own, which has no more rights than a message window', async () => {
  const name = `Window ${Date.now().toString(36)}.odt`;
  await tab('Files').click();
  await page.getByRole('button', { name: 'New', exact: true }).first().click();
  await page.getByRole('menuitem', { name: /New file/ }).click();
  const dialog = await dialogHost(app, page, '[role="radiogroup"]');
  await dialog.waitForTimeout(500);
  await dialog.getByRole('textbox').first().fill(name);
  // The dialog's window can be gone before the key is let go.
  await dialog.keyboard.press('Enter').catch(() => {});
  await expect(tab(name)).toBeVisible({ timeout: 30_000 });
  await tab(name).click({ button: 'right' });
  await page.getByRole('menuitem', { name: /new window/ }).click();
  const doc = await pageWith(app, '/popout/document');
  await expect.poll(() => new URL(doc.url()).searchParams.get('kind'), { timeout: 30_000 }).toBe('file');
  await expect(doc.locator(`iframe[title="${name}"]`)).toBeVisible({ timeout: 60_000 });
  await expect(tab(name)).toHaveCount(0);

  const kinds = await page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { list: () => Promise<{ type: string }[]> } } }).bulwarkDesktop.windows.list());
  expect(kinds.map((w) => w.type).sort()).toEqual(['document', 'main']);
  const rights = await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/popout/document'))!;
    const prefs = (window.webContents as unknown as { getLastWebPreferences: () => Record<string, unknown> }).getLastWebPreferences();
    return { sandbox: prefs.sandbox, contextIsolation: prefs.contextIsolation, nodeIntegration: prefs.nodeIntegration };
  });
  expect(rights).toEqual({ sandbox: true, contextIsolation: true, nodeIntegration: false });
  await doc.screenshot({ path: path.join(SCREENSHOTS, 'desktop-document-window.png') });

  // Text in it is saved before the window goes, and nothing asks.
  const editor = doc.frameLocator(`iframe[title="${name}"]`);
  await editor.locator('#document-canvas').click({ position: { x: 400, y: 200 }, force: true, timeout: 60_000 });
  await doc.waitForTimeout(1500);
  await doc.keyboard.type('Typed in the app', { delay: 30 });
  await doc.waitForTimeout(1000);
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/popout/document'))!.close(); });
  await expect.poll(windowUrls, { timeout: 20_000 }).toHaveLength(1);
  expect(await prompts(app)).toEqual([]);
});
