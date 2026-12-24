import { expect, test } from '@playwright/test';
import { closeIsForPage, enabledWhileLocked } from '../src/main/menu-text';

/** File > Close (Ctrl+W): the tab in front in a page with several, else the window. */

test('goes to the page that says it has tabs to close', () => {
  expect(closeIsForPage({ 'file.close': true }, false)).toBe(true);
  expect(closeIsForPage({ 'file.close': { enabled: true } }, false)).toBe(true);
});

test('closes the window for a page that says nothing: an older webmail, a message window, the last tab', () => {
  expect(closeIsForPage(undefined, false)).toBe(false);
  expect(closeIsForPage({}, false)).toBe(false);
  expect(closeIsForPage({ 'message.reply': true }, false)).toBe(false);
  expect(closeIsForPage({ 'file.close': false }, false)).toBe(false);
  expect(closeIsForPage({ 'file.close': { enabled: false } }, false)).toBe(false);
});

test('closes the window under the app lock, where it stays on offer', () => {
  expect(closeIsForPage({ 'file.close': true }, true)).toBe(false);
  expect(enabledWhileLocked({ id: 'file.close' })).toBe(true);
});
