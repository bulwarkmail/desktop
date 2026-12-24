import { expect, test } from '@playwright/test';
import { closeIsForPage, enabledWhileLocked, pageShowsTabs } from '../src/main/menu-text';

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

test('the lines for tabs are there for a page that shows tabs, also before one was closed', () => {
  expect(pageShowsTabs({ 'tabs.reopen': false })).toBe(true);
  expect(pageShowsTabs({ 'tabs.reopen': true })).toBe(true);
  expect(pageShowsTabs({ 'message.reply': true })).toBe(false);
  expect(pageShowsTabs(undefined)).toBe(false);
});
