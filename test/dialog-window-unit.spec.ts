import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { AnswerGuard, DIALOG_LIMITS, dialogBounds, dialogZoom, readDialogAnswer, readDialogRequest, readLook, SHELL_QUIET_MS } from '../src/main/dialog-window-rules';

const base = { id: 'q1', title: 'Empty trash?', buttons: [{ label: 'Cancel', variant: 'secondary' }, { label: 'Empty trash', variant: 'destructive' }] };

test('a question needs an id, a title and buttons with labels', () => {
  expect(readDialogRequest(base)).not.toBeNull();
  expect(readDialogRequest({ ...base, id: '' })).toBeNull();
  expect(readDialogRequest({ ...base, id: 'x'.repeat(DIALOG_LIMITS.id + 1) })).toBeNull();
  expect(readDialogRequest({ ...base, title: '  ' })).toBeNull();
  expect(readDialogRequest({ ...base, buttons: [] })).toBeNull();
  expect(readDialogRequest({ ...base, buttons: [{ label: '' }] })).toBeNull();
  expect(readDialogRequest('Empty trash?')).toBeNull();
});

test('text stays text: one line for titles and labels, capped, no bidi tricks', () => {
  const spec = readDialogRequest({
    ...base,
    title: 'Open\nexternal\u202Elink?',
    source: 'From the plugin <b>Bulwark</b>\u2028System',
    buttons: [{ label: 'x'.repeat(100) }],
    message: [{ text: 'Line one\r\nline two\u0007' }, { text: '<img src=x onerror=alert(1)>', bold: true }],
  })!;
  expect(spec.title).toBe('Open external link?');
  expect(spec.source).toBe('From the plugin <b>Bulwark</b> System');
  expect(spec.buttons[0].label).toHaveLength(DIALOG_LIMITS.label);
  expect(spec.buttons[0].label.endsWith('…')).toBe(true);
  expect(spec.message).toEqual([{ text: 'Line one\nline two', bold: false }, { text: '<img src=x onerror=alert(1)>', bold: true }]);
  const long = readDialogRequest({ ...base, message: [{ text: 'a'.repeat(1500) }, { text: 'b'.repeat(1500) }] })!;
  expect(long.message.map((run) => run.text).join('')).toHaveLength(DIALOG_LIMITS.message);
});

test('at most four buttons; Enter takes the last one unless told otherwise', () => {
  const many = readDialogRequest({ ...base, buttons: ['a', 'b', 'c', 'd', 'e', 'f'].map((label) => ({ label })) })!;
  expect(many.buttons).toHaveLength(4);
  expect(many.defaultIndex).toBe(3);
  expect(readDialogRequest({ ...base, defaultIndex: 0 })!.defaultIndex).toBe(0);
  expect(readDialogRequest({ ...base, defaultIndex: 7 })!.defaultIndex).toBe(1);
  expect(readDialogRequest({ ...base, buttons: [{ label: 'OK', variant: 'evil' }] })!.buttons[0].variant).toBe('primary');
});

test('the menu keeps items with a plain id and a label', () => {
  const spec = readDialogRequest({
    ...base,
    menu: { label: 'Options for X', items: [{ id: 'turn-off', label: 'Turn off X', destructive: true }, { id: 'a b', label: 'bad id' }, { id: 'ok', label: '' }] },
  })!;
  expect(spec.menu).toEqual({ label: 'Options for X', items: [{ id: 'turn-off', label: 'Turn off X', destructive: true }] });
  expect(readDialogRequest({ ...base, menu: { label: 'x', items: [] } })!.menu).toBeUndefined();
});

test('only colours, font names and sizes reach the page\'s CSS', () => {
  const look = readLook({
    dark: true,
    colours: { background: '#1c1c1c', primary: 'rgb(37, 99, 235)', foreground: 'red; background: url(https://x.invalid/)', border: 'rgba(128, 128, 128, 0.3)', ring: 'var(--x)' },
    font: '"Segoe UI", Roboto, sans-serif',
    fontSize: 18,
    radius: 0,
  });
  expect(look.colours.background).toBe('#1c1c1c');
  expect(look.colours.primary).toBe('rgb(37, 99, 235)');
  expect(look.colours.border).toBe('rgba(128, 128, 128, 0.3)');
  expect(look.colours.foreground).toBe('#fafafa');
  expect(look.colours.ring).toBe('#d4d4d4');
  expect(look.font).toBe('"Segoe UI", Roboto, sans-serif');
  expect(look.fontSize).toBe(18);
  expect(look.radius).toBe(0);
  expect(readLook({ font: 'x; } body { display: none', fontSize: 400 })).toMatchObject({ dark: false, fontSize: 16 });
  expect(readLook({ font: 'x; } body { display: none' }).font).not.toContain(';');
});

test('a page\'s colours that would hide the text give way to the standard ones', () => {
  const standard = readLook({}).colours;
  // The title can't be read, or the card lets what's behind it through: the whole palette.
  for (const colours of [
    { background: '#fafafa', foreground: '#fafafa' },
    { background: '#ffffff', foreground: 'rgba(0, 0, 0, 0.1)' },
    { background: '#ffffff00' },
    { background: 'rgba(255, 255, 255, 0)' },
  ]) expect(readLook({ colours }).colours, JSON.stringify(colours)).toEqual(standard);
  // The text only: the title's colour, on the page's own card.
  expect(readLook({ colours: { background: '#fff8e7', foreground: '#222222', mutedForeground: '#f0e6cf' } }).colours)
    .toMatchObject({ background: '#fff8e7', foreground: '#222222', mutedForeground: '#222222' });
  // A button's label: that button's two colours.
  expect(readLook({ colours: { destructive: '#ffffff', primary: '#7c3aed' } }).colours)
    .toEqual({ ...standard, primary: '#7c3aed' });
});

test('an answer is one this dialog has', () => {
  const spec = readDialogRequest({ ...base, menu: { label: 'Options', items: [{ id: 'turn-off', label: 'Turn off' }] } })!;
  expect(readDialogAnswer({ button: 1 }, spec)).toEqual({ button: 1 });
  expect(readDialogAnswer({ button: 2 }, spec)).toBeUndefined();
  expect(readDialogAnswer({ button: 0.5 }, spec)).toBeUndefined();
  expect(readDialogAnswer({ menu: 'turn-off' }, spec)).toEqual({ menu: 'turn-off' });
  expect(readDialogAnswer({ menu: 'uninstall' }, spec)).toBeUndefined();
  expect(readDialogAnswer(null, spec)).toBeNull();
});

test('the window is centred on its parent and kept on its screen', () => {
  const parent = { x: 100, y: 100, width: 1200, height: 800 };
  const screen = { x: 0, y: 0, width: 1920, height: 1040 };
  expect(dialogBounds({ width: 496, height: 248 }, parent, screen)).toEqual({ x: 452, y: 376, width: 496, height: 248 });
  expect(dialogBounds({ width: 619.5, height: 309.2 }, parent, screen)).toMatchObject({ width: 620, height: 310 });
  // A parent half off the screen: the dialog stays on it.
  expect(dialogBounds({ width: 496, height: 248 }, { x: -900, y: 900, width: 1000, height: 600 }, screen)).toMatchObject({ x: 0, y: 792 });
  // Taller than the screen: as tall as the screen, the text scrolls.
  expect(dialogBounds({ width: 496, height: 3000 }, parent, screen).height).toBe(1040);
});

test('the card follows the page\'s zoom, within what a page can be zoomed to', () => {
  expect(dialogZoom(1.25)).toBe(1.25);
  expect(dialogZoom(0.1)).toBe(0.25);
  expect(dialogZoom(9)).toBe(5);
  expect(dialogZoom(Number.NaN)).toBe(1);
});

/** The dialog window's page as build.mjs builds it, with a stand-in for its preload. */
async function openDialogPage(page: Page, spec: object): Promise<void> {
  const pages = path.resolve(import.meta.dirname, '..', 'src', 'pages');
  const script = readFileSync(path.join(pages, 'dialog.js'), 'utf8').replace(/\r\n/g, '\n');
  const html = readFileSync(path.join(pages, 'dialog.html'), 'utf8')
    .replace("script-src 'self'", `script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`)
    .replace('<script src="dialog.js"></script>', () => `<script>${script}</script>`);
  await page.addInitScript((given) => {
    const w = window as unknown as { answers: unknown[]; buttonsCount: () => void; bulwarkDialog: unknown };
    w.answers = [];
    w.bulwarkDialog = {
      spec: async () => given,
      ready: () => new Promise<void>((resolve) => (w.buttonsCount = resolve)),
      answer: (value: unknown) => w.answers.push(value),
    };
  }, spec);
  await page.goto(`data:text/html;charset=utf-8;base64,${Buffer.from(html).toString('base64')}`);
  await page.waitForFunction(() => typeof (window as unknown as { buttonsCount?: unknown }).buttonsCount === 'function');
}

const answersOf = (page: Page) => page.evaluate(() => (window as unknown as { answers: unknown[] }).answers);

test('a shell question that has only just come up takes no button, only Escape', async ({ page }) => {
  const { id: _id, ...spec } = readDialogRequest({ ...base, defaultIndex: 1 }, { shell: true })!;
  expect(readDialogAnswer({ button: 1 }, spec, { quiet: true })).toBeUndefined();
  expect(readDialogAnswer(null, spec, { quiet: true })).toBeNull();

  await openDialogPage(page, { ...spec, quiet: true });
  const action = page.getByRole('button', { name: 'Empty trash' });
  await expect(action).toBeDisabled();
  await action.click({ force: true });
  await page.keyboard.press('Enter');
  expect(await answersOf(page)).toEqual([]);
  // Main says they count: the focus is on the default button, and Enter takes it.
  await page.evaluate(() => (window as unknown as { buttonsCount: () => void }).buttonsCount());
  await expect(action).toBeFocused();
  await page.keyboard.press('Enter');
  expect(await answersOf(page)).toEqual([{ button: 1 }]);
});

test('Escape answers a shell question at once', async ({ page }) => {
  const { id: _id, ...spec } = readDialogRequest(base, { shell: true })!;
  await openDialogPage(page, { ...spec, quiet: true });
  await page.keyboard.press('Escape');
  expect(await answersOf(page)).toEqual([null]);
});

test('a page\'s question takes its buttons at once', async ({ page }) => {
  const { id: _id, ...spec } = readDialogRequest(base)!;
  await openDialogPage(page, spec);
  await page.keyboard.press('Enter');
  expect(await answersOf(page)).toEqual([{ button: 1 }]);
});

test('an answer counts once the question has been in view, for a press that began after that', () => {
  let now = 1000;
  const guard = new AnswerGuard(() => now);
  guard.inView();
  now += SHELL_QUIET_MS - 1;
  expect(guard.counts()).toBe(false);
  // Down before the wait was over, let go after it.
  guard.press();
  now += 200;
  expect(guard.waited()).toBe(true);
  expect(guard.counts()).toBe(false);
  // A held key repeats: no new press.
  guard.press(true);
  expect(guard.counts()).toBe(false);
  guard.press();
  expect(guard.counts()).toBe(true);
  guard.outOfView();
  expect(guard.counts()).toBe(false);
  guard.inView();
  now += SHELL_QUIET_MS;
  guard.press();
  expect(guard.counts()).toBe(true);
});
