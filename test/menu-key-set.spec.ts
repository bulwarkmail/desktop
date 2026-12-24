import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { fakeOsIntegration, launchStandalone, removeProfile, requireAccount, signIn, STALWARTS, tempProfile } from './helpers';

/**
 * The menu under Thunderbird's keys, on a real webmail: it changes when the page's setting
 * does, and Bulwark's keys come back with it. Needs a webmail build that reports
 * `shortcuts.thunderbird` (BULWARK_TEST_WEBMAIL) and a test account, as menu-sections.spec.ts.
 */

const SERVER = (STALWARTS.find((server) => server.label === process.env.BULWARK_TEST_SERVER) ?? STALWARTS[0]).url;
const IDS = ['message.forward', 'message.archive', 'edit.search', 'file.open', 'go.mail', 'go.nextMessage'];

const keys = (app: ElectronApplication): Promise<Record<string, string | null>> => app.evaluate(({ Menu }, ids) => {
  const menu = Menu.getApplicationMenu()!;
  return Object.fromEntries(ids.map((id) => [id, (menu.getMenuItemById(id) as unknown as { accelerator?: string } | null)?.accelerator ?? null]));
}, IDS);

/** The setting as a theme leaves it, read at the next load. */
async function useKeys(page: Page, keySet: 'bulwark' | 'thunderbird'): Promise<void> {
  await page.addInitScript((value) => {
    const stored = localStorage.getItem('settings-storage');
    if (!stored) return;
    const all = JSON.parse(stored);
    all.state.keySet = value;
    localStorage.setItem('settings-storage', JSON.stringify(all));
  }, keySet);
  await page.reload();
}

test.describe('the menu follows the set of keys', () => {
  test.skip(process.platform === 'darwin', 'the keys below are those of Windows and Linux');
  let profile = '';
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    requireAccount();
    profile = tempProfile('menu-key-set');
    ({ app, page } = await launchStandalone(profile));
    await fakeOsIntegration(app);
    await signIn(page, SERVER);
  });

  test.afterAll(async () => {
    await app?.close().catch(() => {});
    removeProfile(profile);
  });

  test('Bulwark\'s, Thunderbird\'s, and Bulwark\'s again', async () => {
    const bulwark = { 'message.forward': 'Ctrl+F', 'message.archive': 'E', 'edit.search': 'Ctrl+E', 'file.open': 'CmdOrCtrl+O', 'go.mail': 'Ctrl+1', 'go.nextMessage': 'J' };
    await expect.poll(() => keys(app)).toEqual(bulwark);
    await useKeys(page, 'thunderbird');
    await expect.poll(() => keys(app)).toEqual({ 'message.forward': 'CmdOrCtrl+L', 'message.archive': 'A', 'edit.search': null, 'file.open': null, 'go.mail': null, 'go.nextMessage': 'F' });
    await useKeys(page, 'bulwark');
    await expect.poll(() => keys(app)).toEqual(bulwark);
  });
});
