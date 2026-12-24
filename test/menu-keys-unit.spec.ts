import { expect, test } from '@playwright/test';
import { keySetOf, menuKeys } from '../src/main/menu-keys';

/** The menu's keys per set and system: what Bulwark's were, and Thunderbird's without their collisions. */

const PLATFORMS = ['win32', 'linux', 'darwin'];

test('a page that says nothing, such as an older webmail, has Bulwark\'s keys', () => {
  expect(keySetOf(undefined)).toBe('bulwark');
  expect(keySetOf({ 'shortcuts.singleKeys': true })).toBe('bulwark');
  expect(keySetOf({ 'shortcuts.thunderbird': false })).toBe('bulwark');
  expect(keySetOf({ 'shortcuts.thunderbird': true })).toBe('thunderbird');
});

test('no key stands on two lines of a set', () => {
  for (const platform of PLATFORMS) {
    for (const set of ['bulwark', 'thunderbird'] as const) {
      const keys = Object.values(menuKeys(set, platform).chords);
      expect(keys.filter((key, i) => keys.indexOf(key) !== i), `${set} on ${platform}`).toEqual([]);
    }
  }
});

test('Thunderbird\'s set leaves its own keys to the page: find, search, edit as new, source, open, the Today view', () => {
  for (const platform of PLATFORMS) {
    const chords = Object.values(menuKeys('thunderbird', platform).chords).map((key) => key!.replace(/^(CmdOrCtrl|Cmd)\+/, 'Ctrl+'));
    for (const taken of ['Ctrl+F', 'Ctrl+Shift+F', 'Ctrl+E', 'Ctrl+U', 'Ctrl+O', 'Ctrl+1', 'Ctrl+2', 'Ctrl+3', 'Ctrl+4', 'F11', 'F8']) expect(chords, `${taken} on ${platform}`).not.toContain(taken);
    expect(menuKeys('thunderbird', platform).chords['message.forward']).toBe('CmdOrCtrl+L');
  }
});

test('Ctrl+Q quits on Linux, marks as read on Windows under Bulwark\'s keys, and does nothing there under Thunderbird\'s', () => {
  expect(menuKeys('bulwark', 'win32').chords).toMatchObject({ 'message.markRead': 'Ctrl+Q' });
  expect(menuKeys('bulwark', 'win32').chords['file.quit']).toBeUndefined();
  expect(menuKeys('bulwark', 'linux').chords['file.quit']).toBe('Ctrl+Q');
  expect(menuKeys('thunderbird', 'win32').chords['file.quit']).toBe('Ctrl+Shift+Q');
  expect(Object.values(menuKeys('thunderbird', 'win32').chords)).not.toContain('Ctrl+Q');
});
