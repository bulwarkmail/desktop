import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { launchStandalone, removeOsTraces, removeProfile, tempProfile, type Launched } from './helpers';

/**
 * What the shell adds for calendar reminders, on the real app at its login page. The
 * webmail's side, with a real calendar: reminders-real.spec.ts.
 */

const win = process.platform === 'win32';

interface Toast { title: string; body: string; toastXml: string }

async function record(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow, Notification }) => {
    const g = globalThis as unknown as { __shown: Toast[] };
    g.__shown = [];
    Notification.isSupported = () => true;
    Notification.prototype.show = function show(this: Electron.Notification) {
      g.__shown.push({ title: this.title, body: this.body, toastXml: this.toastXml });
    };
    BrowserWindow.getFocusedWindow = () => null;
    (globalThis as unknown as { __bulwarkOs: { toasts: { setFocusAssistForTest: (v: string) => void } } }).__bulwarkOs.toasts.setFocusAssistForTest('off');
  });
}

const shown = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shown: Toast[] }).__shown);

type Os = { os: { notify: (n: unknown) => Promise<unknown>; setLocked: (l: boolean) => void } };

const notify = (page: Page, notification: unknown) =>
  page.evaluate((n) => (window as unknown as { bulwarkDesktop: Os }).bulwarkDesktop.os.notify(n), notification);

const REMINDER = {
  id: 'reminder:one',
  kind: 'reminder',
  title: 'Board meeting',
  body: 'In 10 min',
  context: JSON.stringify({ r: 'j1:uid:a:1' }),
  actions: [
    { id: 'join', label: 'Join' },
    { id: 'open', label: 'Open' },
    { id: 'snooze-5', label: '5 min' },
    { id: 'snooze-10', label: '10 min' },
    { id: 'snooze-15', label: '15 min' },
  ],
};

test.describe('reminder toasts', () => {
  let profile: string;
  let running: Launched;

  test.beforeEach(async () => {
    profile = tempProfile('rem');
    running = await launchStandalone(profile);
    await record(running.app);
    // Main counts as locked until the page says it's open, and this page has no build to say it.
    await running.page.evaluate(() => (window as unknown as { bulwarkDesktop: Os }).bulwarkDesktop.os.setLocked(false));
    await expect.poll(() => running.app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked)).toBe(false);
  });

  test.afterEach(async () => {
    await running?.app.close().catch(() => {});
    removeProfile(profile);
    removeOsTraces();
  });

  test('carries all five buttons, Open among them', async () => {
    test.skip(!win, 'Only Windows builds its own toast');
    expect(await notify(running.page, REMINDER)).toMatchObject({ shown: true });
    const [toast] = await shown(running.app);
    for (const label of ['Join', 'Open', '5 min', '10 min', '15 min']) expect(toast.toastXml).toContain(`content="${label}"`);
    // A button that goes by protocol, so it works with the app closed.
    expect(toast.toastXml.match(/activationType="protocol"/g)!.length).toBe(1 + 5);
    expect(toast.toastXml).toContain('Board meeting');
  });

  test('a focused pop-out does not swallow it, the focused main window does', async () => {
    const { app, page } = running;
    await app.evaluate(({ BrowserWindow }) => {
      const popOut = new BrowserWindow({ show: false });
      BrowserWindow.getFocusedWindow = () => popOut;
    });
    expect(await notify(page, { ...REMINDER, id: 'reminder:popout' })).toMatchObject({ shown: true });
    expect((await shown(app)).length).toBe(1);

    await app.evaluate(({ BrowserWindow }) => {
      const main = (globalThis as unknown as { __bulwarkOs: { hub: { ctx: { windows: { mainWindow: () => Electron.BrowserWindow } } } } }).__bulwarkOs.hub.ctx.windows.mainWindow();
      BrowserWindow.getFocusedWindow = () => main;
    });
    expect(await notify(page, { ...REMINDER, id: 'reminder:main' })).toMatchObject({ shown: false, reason: 'focused' });
    expect((await shown(app)).length).toBe(1);
  });

  test('a main window hidden in the tray does not count as in front', async () => {
    const { app, page } = running;
    await app.evaluate(({ BrowserWindow }) => {
      const main = (globalThis as unknown as { __bulwarkOs: { hub: { ctx: { windows: { mainWindow: () => Electron.BrowserWindow } } } } }).__bulwarkOs.hub.ctx.windows.mainWindow();
      main.hide();
      BrowserWindow.getFocusedWindow = () => main;
    });
    expect(await notify(page, { ...REMINDER, id: 'reminder:hidden' })).toMatchObject({ shown: true });
  });

  test('a locked app shows no title, no button and no key, and says it is a reminder', async () => {
    await running.page.evaluate(() => (window as unknown as { bulwarkDesktop: Os }).bulwarkDesktop.os.setLocked(true));
    await expect.poll(() => running.app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked)).toBe(true);
    expect(await notify(running.page, REMINDER)).toMatchObject({ shown: true });
    const [toast] = await shown(running.app);
    const all = `${toast.toastXml}${toast.title}${toast.body}`;
    expect(all).not.toContain('Board meeting');
    expect(all).not.toContain('Join');
    expect(all).not.toContain('uid');
    expect(all).toContain('You have a reminder');
    expect(all).not.toContain('new mail');
  });

  test('mail on a locked app still says mail', async () => {
    await running.page.evaluate(() => (window as unknown as { bulwarkDesktop: Os }).bulwarkDesktop.os.setLocked(true));
    await expect.poll(() => running.app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked)).toBe(true);
    await notify(running.page, { id: 'mail:1', title: 'Alice', body: 'Lunch', context: '' });
    const [toast] = await shown(running.app);
    expect(`${toast.toastXml}${toast.body}`).toContain('You have new mail');
  });

  test('pause and quiet hours hold a reminder back and say why, so the page can keep it', async () => {
    await running.page.evaluate(() => (window as unknown as { bulwarkDesktop: { os: { setPaused: (u: number) => void } } }).bulwarkDesktop.os.setPaused(Date.now() + 3_600_000));
    await expect.poll(() => running.app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { pausedUntil: () => number | null } } }).__bulwarkOs.hub.pausedUntil())).not.toBeNull();
    expect(await notify(running.page, REMINDER)).toEqual({ shown: false, reason: 'paused', playSound: false });
    const setQuiet = (enabled: boolean) => running.page.evaluate((quietHoursEnabled) => {
      const os = (window as unknown as { bulwarkDesktop: { os: { setSettings: (s: unknown) => Promise<unknown> } } }).bulwarkDesktop.os;
      const hour = (offset: number) => `${String((new Date().getHours() + offset + 24) % 24).padStart(2, '0')}:00`;
      return os.setSettings({ quietHoursEnabled, quietHoursStart: hour(-1), quietHoursEnd: hour(2) });
    }, enabled);
    await running.page.evaluate(() => (window as unknown as { bulwarkDesktop: { os: { setPaused: (u: null) => void } } }).bulwarkDesktop.os.setPaused(null));
    await setQuiet(true);
    expect(await notify(running.page, REMINDER)).toEqual({ shown: false, reason: 'quiet-hours', playSound: false });
    expect(await shown(running.app)).toEqual([]);
    await setQuiet(false);
    expect(await notify(running.page, REMINDER)).toMatchObject({ shown: true });
    expect(await notify(running.page, REMINDER)).toMatchObject({ reason: 'duplicate' });
  });

  test('a failed notification can be retried under the same ID', async () => {
    await running.app.evaluate(({ Notification }) => {
      const show = Notification.prototype.show;
      Notification.prototype.show = function (this: Electron.Notification) {
        Notification.prototype.show = show;
        this.emit('failed', {}, 'unavailable');
      };
    });
    expect(await notify(running.page, REMINDER)).toMatchObject({ shown: false, reason: 'failed' });
    expect(await notify(running.page, REMINDER)).toMatchObject({ shown: true });
    expect(await shown(running.app)).toHaveLength(1);
  });
});
