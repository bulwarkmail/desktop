import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';

// The print preview's page on its own, in headless Chromium: built the way build.mjs builds it,
// with main's preload replaced by a stand-in. The mail has three pages, and nothing is printed.

const PAGES = path.resolve(import.meta.dirname, '..', 'src', 'pages');

function builtPage(): string {
  const script = readFileSync(path.join(PAGES, 'print.js'), 'utf8').replace(/\r\n/g, '\n');
  const hash = createHash('sha256').update(script).digest('base64');
  return readFileSync(path.join(PAGES, 'print.html'), 'utf8')
    .replace("script-src 'self'", `script-src 'sha256-${hash}'`)
    .replace('<script src="print.js"></script>', () => `<script>${script}</script>`);
}

interface Main {
  /** Landscape pages wait for this. */
  finishLandscape?: () => void;
}

async function open(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const main = window as unknown as Main & { bulwarkPrint: unknown };
    // The PDF viewer isn't part of this: an empty page stands in for the pages. Not about:blank,
    // which the frame shows already and wouldn't load again.
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = () => createObjectURL(new Blob([''], { type: 'text/html' }));
    const choices = { destination: { kind: 'pdf' }, pages: '', copies: 1, landscape: false, color: true, paper: 'A4', margins: 'default', scale: 100, headerFooter: true, background: false };
    main.bulwarkPrint = {
      spec: async () => ({
        kind: 'html', lang: 'en', dir: 'ltr', printers: [], pdf: true, choices,
        text: { printPagesMany: '{count} pages', printPagesInvalid: '1 to {count}', printPreparing: 'Preparing', printSave: 'Save' },
        theme: { dark: false, colours: {}, font: 'sans-serif', radius: 8, radiusSmall: 6, fontSize: 16 },
      }),
      choicesFor: async () => choices,
      render: async (wanted: typeof choices) => {
        if (wanted.pages === '99') return { ok: false, error: 'pages', total: 3 };
        if (wanted.landscape) await new Promise<void>((resolve) => (main.finishLandscape = resolve));
        return { ok: true, pages: wanted.landscape ? 5 : 3, data: new Uint8Array() };
      },
      ready: () => {},
      run: async () => false,
    };
  });
  await page.goto(`data:text/html;charset=utf-8;base64,${Buffer.from(builtPage()).toString('base64')}`);
  await expect(page.locator('#count')).toHaveText('3 pages');
  await expect(page.locator('#go')).toBeEnabled();
  await expect(page.locator('#status')).toHaveText('');
}

test('a wrong page range taken back leaves no error, and the pages can be printed', async ({ page }) => {
  await open(page);
  await page.locator('#pages-mode').selectOption('custom');
  await page.locator('#pages').fill('99');
  await expect(page.locator('#pages-error')).toHaveText('1 to 3');
  await expect(page.locator('#go')).toBeDisabled();
  await page.locator('#pages').fill('');
  await expect(page.locator('#go')).toBeEnabled();
  await expect(page.locator('#pages-error')).toHaveText('');
  await expect(page.locator('#pages')).not.toHaveAttribute('aria-invalid');
});

test('pages made for a layout that was changed back are not shown', async ({ page }) => {
  await open(page);
  await page.locator('#layout').selectOption('landscape');
  await page.waitForFunction(() => typeof (window as unknown as Main).finishLandscape === 'function');
  await expect(page.locator('#status')).toHaveText('Preparing');
  await page.locator('#layout').selectOption('portrait');
  await expect(page.locator('#status')).toHaveText('');
  await page.evaluate(async () => {
    (window as unknown as Main).finishLandscape!();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await expect(page.locator('#count')).toHaveText('3 pages');
  await expect(page.locator('#go')).toBeEnabled();
});
