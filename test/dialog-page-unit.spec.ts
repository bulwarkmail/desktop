import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { readDialogRequest } from '../src/main/dialog-window-rules';

// The page of the shell's own questions, in headless Chromium: built the way build.mjs builds it,
// with main's preload replaced by a stand-in that keeps the answers.

const PAGES = path.resolve(import.meta.dirname, '..', 'src', 'pages');

function builtPage(): string {
  const script = readFileSync(path.join(PAGES, 'dialog.js'), 'utf8').replace(/\r\n/g, '\n');
  const hash = createHash('sha256').update(script).digest('base64');
  return readFileSync(path.join(PAGES, 'dialog.html'), 'utf8')
    .replace("script-src 'self'", `script-src 'sha256-${hash}'`)
    .replace('<script src="dialog.js"></script>', () => `<script>${script}</script>`);
}

test('the checkbox of a question can be reached and ticked with the keyboard', async ({ page }) => {
  const spec = readDialogRequest({
    id: 'q1',
    title: 'Choose a certificate',
    buttons: [{ label: 'Cancel', variant: 'secondary' }, { label: 'Use it' }],
    checkbox: { label: 'Remember for this server', checked: false },
  }, { shell: true });
  await page.addInitScript((given) => {
    const main = window as unknown as { answers: unknown[]; bulwarkDialog: unknown };
    main.answers = [];
    main.bulwarkDialog = { spec: async () => given, ready: async () => {}, answer: (value: unknown) => main.answers.push(value) };
  }, spec);
  await page.goto(`data:text/html;charset=utf-8;base64,${Buffer.from(builtPage()).toString('base64')}`);
  const action = page.getByRole('button', { name: 'Use it' });
  const checkbox = page.getByRole('checkbox', { name: 'Remember for this server' });
  await expect(action).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(checkbox).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Shift+Tab');
  await expect(action).toBeFocused();
  await page.keyboard.press('Enter');
  expect(await page.evaluate(() => (window as unknown as { answers: unknown[] }).answers)).toEqual([{ button: 1, checked: true }]);
});
