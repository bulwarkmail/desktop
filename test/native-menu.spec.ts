import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { appPathOfDeepLink, deepLinkFromArgv, deepLinkWindowKey, LinkRateLimit, parseDeepLink } from '../src/main/deep-link';
import { AltTracker } from '../src/main/features/window-input';
import { assignMnemonics, barItemsOf, escapeMenuLabel, findBarItem, holdsOsMenuLine, labelParts, lineMnemonics, linkAddressLabel, linkOffersOpen, mailAddress, pageBarMayRun, pdfFileName, pickSpellLanguages, safeFileName, safeImageName, shownAccelerator, tidySeparators, toMenuTemplate, windowMenuNames, type BarSourceItem } from '../src/main/menu-text';
import { LABEL_KEY } from '../src/main/label-keys';
import { accentHex, highContrastColours } from '../src/main/chrome-colours';
import { nextInCycle, sumAnswers } from '../src/main/window-logic';
import { nextZoomLevel, ZoomController } from '../src/main/zoom';
import { closeDictionaryDownloads, DEAD_DICTIONARY_URL } from '../src/main/spellcheck';
import { APP_ORIGIN, fakeOsIntegration, launch, opened, shownPage, launchStandalone, prompts, removeProfile, tempProfile, waitForLogin } from './helpers';
import { clickMenuItem, lastMenu, menuCount, menuItem, pageWith, pickNext, recordMenus, type SeenItem } from './native-helpers';
import { startHostileInstance, type HostileInstance } from './support/hostile-instance-2';
import { startEditMenuInstance, type EditMenuInstance } from './support/edit-menu-instance';
import { startInputInstance, type InputInstance } from './support/input-instance';

test.describe('the pure parts', () => {
  test('a deep link is parsed down to a message or a folder', () => {
    // A real login id: generateAccountId in the webmail's lib/account-utils.ts.
    const login = 'ent-alice@example.org@stalwart-1.internal.bulwarkmail.org';
    expect(parseDeepLink(`bulwark://message/abc-123?account=${encodeURIComponent(login)}&owner=o1`)).toEqual({ kind: 'message', emailId: 'abc-123', account: login, owner: 'o1' });
    expect(parseDeepLink(`bulwark://message/abc-123?account=${login}`)).toEqual({ kind: 'message', emailId: 'abc-123', account: login, owner: undefined });
    expect(parseDeepLink(`bulwark://message/${encodeURIComponent(login)}/abc-123`)).toEqual({ kind: 'message', emailId: 'abc-123', account: login, owner: undefined });
    expect(parseDeepLink(`bulwark://message/${login}/abc-123`)).toEqual({ kind: 'message', emailId: 'abc-123', account: login, owner: undefined });
    expect(parseDeepLink('bulwark://folder/sent')).toEqual({ kind: 'folder', folder: 'sent' });
    expect(parseDeepLink('bulwark://mailbox/b3x')).toEqual({ kind: 'folder', folder: 'b3x' });
  });

  test('anything else from outside is refused', () => {
    for (const bad of [
      'bulwark://message/../../api/admin',
      'bulwark://message/a/b',
      'bulwark://message/',
      'bulwark://settings/x',
      'bulwark://message/a%2Fb',
      'bulwark://folder/%2e%2e',
      'https://example.com/message/a',
      'bulwark://message/a b',
      `bulwark://message/${'x'.repeat(3000)}`,
      42,
    ]) {
      expect(parseDeepLink(bad), String(bad)).toBeNull();
    }
    // A hostile query doesn't come along, and a login that isn't one isn't taken for it.
    expect(parseDeepLink('bulwark://message/a?account=../x')).toEqual({ kind: 'message', emailId: 'a', account: undefined, owner: undefined });
    expect(parseDeepLink('bulwark://message/a?account=a1')).toEqual({ kind: 'message', emailId: 'a', account: undefined, owner: undefined });
    expect(parseDeepLink('bulwark://message/a%40b%2F..%2Fc/d')).toBeNull();
    expect(parseDeepLink('bulwark://message/nologin/d')).toBeNull();
  });

  test('a link only ever becomes the app\'s own pop-out or folder address', () => {
    expect(appPathOfDeepLink({ kind: 'message', emailId: 'a1', account: 'u@h' })).toBe('/popout/message/a1?account=u%40h&via=link');
    expect(appPathOfDeepLink({ kind: 'folder', folder: 'sent' })).toBe('/mail/folder/sent');
  });

  test('every message a link opens says it came from one: it may show, not act', () => {
    expect(appPathOfDeepLink({ kind: 'message', emailId: 'a1' })).toContain('via=link');
  });

  test('a message link takes the window the app opened for that message in that account', () => {
    expect(deepLinkWindowKey({ kind: 'message', emailId: 'a1', account: 'u@h.example', owner: 'team' })).toBe('bulwark-message-a1-u_h_example-team');
    expect(deepLinkWindowKey({ kind: 'message', emailId: 'a1', account: 'u@h.example' })).toBe('bulwark-message-a1-u_h_example');
    expect(deepLinkWindowKey({ kind: 'message', emailId: 'a1' })).toBe('bulwark-message-a1');
  });

  test('links are rate limited: a page firing them in a loop gets five', () => {
    const limit = new LinkRateLimit();
    const results = Array.from({ length: 7 }, () => limit.allow(1000));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(limit.allow(1000 + 10_001)).toBe(true);
  });

  test('a hostile image keeps nothing but its base name, and its type decides the extension', () => {
    expect(safeImageName('invoice.exe', 'image/png')).toBe('invoice.png');
    expect(safeImageName('..\\..\\evil.bat', 'image/jpeg; charset=x')).toBe('_.._evil.jpg');
    expect(safeImageName('con.txt', 'image/gif')).toBe('_con.gif');
    expect(safeImageName('', 'image/webp')).toBe('attachment.webp');
    // Not an image, whatever it's called: nothing to save.
    expect(safeImageName('photo.png', 'application/x-msdownload')).toBeNull();
    expect(safeImageName('photo.png', 'text/html')).toBeNull();
    expect(safeImageName('photo.png', '')).toBeNull();
  });

  test('a link gets Open and Copy only if the OS can open it and it leaves the app', () => {
    const origin = 'https://app.bulwark.localhost';
    expect(linkOffersOpen('https://example.org/a', origin)).toBe(true);
    expect(linkOffersOpen('mailto:a@example.org', origin)).toBe(true);
    expect(linkOffersOpen(`${origin}/settings`, origin)).toBe(false);
    expect(linkOffersOpen(`blob:${origin}/abc`, origin)).toBe(false);
    expect(linkOffersOpen('file:///C:/Windows/win.ini', origin)).toBe(false);
    expect(linkOffersOpen('javascript:alert(1)', origin)).toBe(false);
    expect(linkOffersOpen('https://user:pw@example.org/', origin)).toBe(false);
  });

  test('Copy address decodes only the recipients and keeps literal plus signs', () => {
    expect(mailAddress('mailto:team%2Bsales%40example.org?subject=Hello')).toBe('team+sales@example.org');
    expect(mailAddress('mailto:?To=a+b%40example.org&to=c%40example.org&body=text')).toBe('a+b@example.org, c@example.org');
    expect(mailAddress('mailto:a%40example.org?to=b%2B1%40example.org')).toBe('a@example.org, b+1@example.org');
    expect(mailAddress('mailto:bad%zz@example.org')).toBe('bad%zz@example.org');
    expect(mailAddress('not-a-url')).toBe('not-a-url');
  });

  test('a link menu shows its address, with the host whole however long the rest is (#10)', () => {
    expect(linkAddressLabel('https://example.org/a?b=1')).toBe('https://example.org/a?b=1');
    expect(linkAddressLabel('mailto:a@example.org')).toBe('mailto:a@example.org');
    expect(linkAddressLabel('https://ex.org/a&b')).toBe('https://ex.org/a&&b');
    const long = linkAddressLabel(`https://login.example.org/${'x'.repeat(200)}`);
    expect(long).toHaveLength(70);
    expect(long.startsWith('https://login.example.org/xx')).toBe(true);
    expect(long.endsWith('…')).toBe(true);
    const host = `${'a'.repeat(80)}.example.org`;
    expect(linkAddressLabel(`https://${host}/path`)).toBe(`https://${host}…`);
  });

  test('the menu bar gets a letter for Alt in any language, none twice', () => {
    expect(assignMnemonics(['&File', '&Edit'])).toEqual(['&File', '&Edit']);
    expect(assignMnemonics(['Datei', 'Bearbeiten', 'Ansicht', 'Nachricht', 'Gehe zu', 'Fenster', 'Hilfe'])).toEqual(['&Datei', '&Bearbeiten', '&Ansicht', '&Nachricht', '&Gehe zu', '&Fenster', '&Hilfe']);
    expect(assignMnemonics(['Fichier', 'Fenêtre'])).toEqual(['&Fichier', 'F&enêtre']);
    expect(assignMnemonics(['ファイル', '編集'])).toEqual(['&ファイル', '&編集']);
  });

  test('the drawn bar gets each menu line with its key, state, shortcut and Alt letter', () => {
    const line = (label: string, extra: Partial<BarSourceItem> = {}): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...extra });
    const items = barItemsOf([
      line('New message', { accelerator: 'CmdOrCtrl+N', id: 'file.newMessage' }),
      line('', { type: 'separator' }),
      line('', { type: 'separator' }),
      line('Hidden', { visible: false }),
      line('Notes', { enabled: false }),
      line('Undo', { role: 'undo', getDefaultRoleAccelerator: () => 'CommandOrControl+Z' }),
      line('R&&D', {}),
      line('Reading pane', { submenu: { items: [line('On the right', { type: 'radio', checked: true }), line('Off', { type: 'radio' })] } }),
      line('Always show the menu bar', { type: 'checkbox', checked: true }),
      line('', { type: 'separator' }),
    ], '2');
    expect(items.map((item) => [item.key, item.label, item.type])).toEqual([
      ['2/0', 'New message', 'normal'],
      ['2/1', '', 'separator'],
      ['2/4', 'Notes', 'normal'],
      ['2/5', 'Undo', 'normal'],
      ['2/6', 'R&D', 'normal'],
      ['2/7', 'Reading pane', 'submenu'],
      ['2/8', 'Always show the menu bar', 'checkbox'],
    ]);
    expect(items[0].accelerator).toBe('CmdOrCtrl+N');
    expect(items[0].id, 'the page draws its icon by it').toBe('file.newMessage');
    expect(items[3].id, 'a role line is named by its role').toBe('role.undo');
    expect(items[3].accelerator, 'a role shows its own key').toBe('CommandOrControl+Z');
    expect(items[2].enabled).toBe(false);
    expect(items[6].checked).toBe(true);
    expect(items[5].items?.map((item) => [item.key, item.label, item.checked])).toEqual([['2/7/0', 'On the right', true], ['2/7/1', 'Off', false]]);
    // r is taken by R&D, so Reading pane gets its e.
    expect(items.filter((item) => item.type !== 'separator').map((item) => item.label[item.mnemonic ?? -1])).toEqual(['N', 'o', 'U', 'R', 'e', 'A']);
  });

  test('a pick finds the same line only while it still says the same', () => {
    const plain = (label: string): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false });
    const menus: BarSourceItem[] = [{ ...plain('File'), type: 'submenu', submenu: { items: [plain('New message'), plain('Window && more')] } }];
    expect(findBarItem(menus, '0/0', 'New message')?.label).toBe('New message');
    expect(findBarItem(menus, '0/1', 'Window & more')?.label).toBe('Window && more');
    expect(findBarItem(menus, '0/0', 'Delete'), 'the menu changed under it').toBeNull();
    expect(findBarItem(menus, '0', 'File'), 'a menu is not a command').toBeNull();
    expect(findBarItem(menus, '0/9', 'New message')).toBeNull();
    expect(findBarItem(menus, '../0', 'New message')).toBeNull();
  });

  test('a line of the bar has one key: other spellings of its place name nothing', () => {
    const plain = (label: string, role?: string): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...(role ? { role } : {}) });
    const menus: BarSourceItem[] = [
      { ...plain('File'), type: 'submenu', submenu: { items: [plain('New message')] } },
      { ...plain('Edit'), type: 'submenu', submenu: { items: [plain('Undo'), plain('Redo'), plain('Cut'), plain('Copy'), plain('Paste', 'paste'), plain('Select all')] } },
    ];
    expect(findBarItem(menus, '1/4', 'Paste')?.label).toBe('Paste');
    const spellings = ['01/4', '1/04', '1/4.0', '+1/4', ' 1/4', '1/4 ', '1/4e0', '1/0x4', '1/0b100', '1/0o4', '1.0/4', '1/4.', '1/+4', '\t1/4', '1/4\n', '1//4', '1/4/', '/1/4', '1/-0', '1/99999999999999999999'];
    expect(spellings.filter((key) => findBarItem(menus, key, 'Paste') !== null)).toEqual([]);
    // The keys `barItemsOf` hands out are the ones that are read.
    const drawn = barItemsOf(menus[1].submenu!.items, '1');
    expect(drawn.map((line) => findBarItem(menus, line.key, line.label)?.label)).toEqual(['Undo', 'Redo', 'Cut', 'Copy', 'Paste', 'Select all']);
  });

  test('Paste is the OS menu\'s line: the page\'s bar gets it greyed with its key, and the menu that has it is known', () => {
    const line = (label: string, extra: Partial<BarSourceItem> = {}): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...extra });
    const edit = [
      line('Undo', { role: 'undo' }),
      line('Cut', { role: 'cut' }),
      line('Copy', { role: 'copy' }),
      line('Paste', { role: 'paste', getDefaultRoleAccelerator: () => 'CommandOrControl+V' }),
      line('Paste and Match Style', { role: 'pasteAndMatchStyle' }),
      line('Select all', { role: 'selectAll' }),
      line('Search mail', { id: 'edit.search' }),
    ];
    for (const role of ['paste', 'Paste', 'pasteAndMatchStyle', 'pasteandmatchstyle']) expect(pageBarMayRun({ role }), role).toBe(false);
    for (const role of ['undo', 'redo', 'cut', 'copy', 'selectAll']) expect(pageBarMayRun({ role }), role).toBe(true);
    expect(pageBarMayRun({}), 'a command of the app\'s own').toBe(true);
    const drawn = barItemsOf(edit, '1');
    expect(drawn.map((item) => [item.label, item.enabled])).toEqual([['Undo', true], ['Cut', true], ['Copy', true], ['Paste', false], ['Paste and Match Style', false], ['Select all', true], ['Search mail', true]]);
    expect(drawn[3].accelerator, 'the key stays next to it').toBe('CommandOrControl+V');
    expect(holdsOsMenuLine(edit)).toBe(true);
    expect(holdsOsMenuLine(edit.filter((item) => !/paste/i.test(item.role ?? '')))).toBe(false);
    expect(holdsOsMenuLine([line('More', { submenu: { items: [line('Paste', { role: 'paste' })] } })]), 'in a submenu').toBe(true);
    expect(holdsOsMenuLine([line('Paste', { role: 'paste', visible: false })]), 'a hidden line is in no menu').toBe(false);
  });

  test('the page\'s bar runs a role only when it is known to bring nothing into the page: any other is the OS menu\'s', () => {
    const line = (label: string, extra: Partial<BarSourceItem> = {}): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...extra });
    for (const role of ['undo', 'redo', 'cut', 'copy', 'selectAll', 'selectall', 'togglefullscreen', 'close', 'quit', 'about']) expect(pageBarMayRun({ role }), role).toBe(true);
    // Roles Electron has that no menu here uses, and one it doesn't have yet.
    for (const role of ['startSpeaking', 'stopSpeaking', 'services', 'shareMenu', 'recentDocuments', 'toggleSpellChecker', 'showSubstitutions', 'reload', 'forceReload', 'toggleDevTools', 'delete', 'aRoleOfLater']) {
      expect(pageBarMayRun({ role }), role).toBe(false);
    }
    for (const none of [{}, { role: null }, { role: '' }]) expect(pageBarMayRun(none), 'a line of the app\'s own').toBe(true);
    const menu = [line('Undo', { role: 'undo' }), line('Share', { role: 'shareMenu' }), line('Zoom in', { id: 'view.zoomIn' })];
    expect(barItemsOf(menu, '2').map((item) => [item.label, item.enabled])).toEqual([['Undo', true], ['Share', false], ['Zoom in', true]]);
    expect(holdsOsMenuLine(menu)).toBe(true);
    expect(holdsOsMenuLine([menu[0], menu[2]])).toBe(false);
  });

  test('more spellings of a line\'s key name nothing either: other digits, empty parts, a trailing slash, a huge index, a null byte', () => {
    const plain = (label: string, role?: string): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...(role ? { role } : {}) });
    const menus: BarSourceItem[] = [
      { ...plain('File'), type: 'submenu', submenu: { items: [plain('New message')] } },
      { ...plain('Edit'), type: 'submenu', submenu: { items: [plain('Undo', 'undo'), plain('Redo', 'redo'), plain('Cut', 'cut'), plain('Copy', 'copy'), plain('Paste', 'paste'), plain('Select all', 'selectAll')] } },
    ];
    const spellings = ['１/４', '1/٤', '1//4', '/1/4', '1/4/', '1/4\u0000', '1/4\r', '1/-0', '-0/4', '1/4/0', '0001/4', '1/4.0e0', '1/00000000000004', '1/9999999999', '1 /4', '1/ 4', '1/4 '];
    expect(spellings.filter((key) => findBarItem(menus, key, 'Paste') !== null)).toEqual([]);
  });

  test('Paste and its variants are never the page bar\'s, in any case and however deep, and a menu that has one is known', () => {
    const line = (label: string, extra: Partial<BarSourceItem> = {}): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...extra });
    const sub = (label: string, items: BarSourceItem[]): BarSourceItem => line(label, { type: 'submenu', submenu: { items } });
    for (const role of ['paste', 'Paste', 'PASTE', 'pasteAndMatchStyle', 'PasteAndMatchStyle', 'pasteandmatchstyle', 'PASTEANDMATCHSTYLE']) {
      expect.soft(pageBarMayRun({ role }), role).toBe(false);
    }
    const nested = [sub('More', [sub('Deeper', [line('Paste', { role: 'paste' })])]), line('Other')];
    expect(holdsOsMenuLine(nested), 'Paste two submenus down').toBe(true);
    const drawn = barItemsOf(nested, '3');
    expect(drawn[0].items![0].items![0]).toMatchObject({ label: 'Paste', enabled: false });
    expect(drawn[0].enabled, 'the submenu itself still opens').toBe(true);
    expect(holdsOsMenuLine([line('New message'), line('Zoom in'), line('Close', { role: 'close' }), line('Exit', { role: 'quit' })]), 'a menu with no such line').toBe(false);
  });

  test('every role Electron has that is not on the list is refused, in any case; a line with no role is the app\'s own', () => {
    // Electron's roles (MenuItem role in its docs), and a few it doesn't have.
    const electronRoles = ['undo', 'redo', 'cut', 'copy', 'paste', 'pasteAndMatchStyle', 'delete', 'selectAll', 'reload', 'forceReload', 'toggleDevTools',
      'resetZoom', 'zoomIn', 'zoomOut', 'toggleSpellChecker', 'togglefullscreen', 'window', 'minimize', 'close', 'help', 'about', 'services', 'hide',
      'hideOthers', 'unhide', 'quit', 'showSubstitutions', 'toggleSmartQuotes', 'toggleSmartDashes', 'toggleTextReplacement', 'startSpeaking',
      'stopSpeaking', 'zoom', 'front', 'appMenu', 'fileMenu', 'editMenu', 'viewMenu', 'shareMenu', 'recentDocuments', 'toggleTabBar',
      'selectNextTab', 'selectPreviousTab', 'showAllTabs', 'mergeAllWindows', 'clearRecentDocuments', 'moveTabToNewWindow', 'windowMenu',
      'showDefinitionForSelection'];
    const allowed = new Set(['undo', 'redo', 'cut', 'copy', 'selectall', 'togglefullscreen', 'close', 'quit', 'about']);
    const wrong: string[] = [];
    for (const role of [...electronRoles, 'futureRole', 'paste ', ' undo', 'undo\u0000']) {
      for (const spelled of [role, role.toUpperCase(), role.toLowerCase()]) {
        const want = allowed.has(spelled.toLowerCase());
        if (pageBarMayRun({ role: spelled }) !== want) wrong.push(`${spelled}: ${!want}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(pageBarMayRun({}), 'no role').toBe(true);
    expect(pageBarMayRun({ role: null }), 'role null').toBe(true);
    expect(pageBarMayRun({ role: '' }), 'role empty').toBe(true);
  });

  test('a role reached through a submenu is found by its key and still refused, and greyed in the bar', () => {
    const line = (label: string, role?: string): BarSourceItem => ({ label, type: 'normal', enabled: true, visible: true, checked: false, ...(role ? { role } : {}) });
    const sub = (label: string, items: BarSourceItem[]): BarSourceItem => ({ ...line(label), type: 'submenu', submenu: { items } });
    const menus: BarSourceItem[] = [
      sub('File', [line('New message'), sub('Import', [line('Mail'), line('Reload', 'reload'), line('Tools', 'ToggleDevTools')])]),
      // The Develop menu the app adds when developer tools are on: no id, so not in the bar's list, but reachable by its place.
      sub('Develop', [line('Reload', 'reload'), line('Toggle Developer Tools', 'toggleDevTools')]),
    ];
    for (const [key, label] of [['0/1/1', 'Reload'], ['0/1/2', 'Tools'], ['1/0', 'Reload'], ['1/1', 'Toggle Developer Tools']]) {
      const found = findBarItem(menus, key, label);
      expect.soft(found?.label, `${key} is found`).toBe(label);
      expect.soft(found ? pageBarMayRun(found) : null, `${key} (${found?.role}) may not run`).toBe(false);
    }
    const drawn = barItemsOf(menus[0].submenu!.items, '0');
    expect(drawn[1].items!.map((item) => [item.label, item.enabled])).toEqual([['Mail', true], ['Reload', false], ['Tools', false]]);
  });

  test('a label reads as text, with its marked letter', () => {
    expect(labelParts('&File')).toEqual({ text: 'File', mnemonic: 0 });
    expect(labelParts('Fi&le')).toEqual({ text: 'File', mnemonic: 2 });
    expect(labelParts('R&&D')).toEqual({ text: 'R&D', mnemonic: -1 });
    expect(lineMnemonics(['Open', 'Over', '…', 'Ölen'])).toEqual([0, 1, -1, 0]);
  });

  test('the page may translate the tray as it does the menus', () => {
    for (const key of ['trayNewMessage', 'trayOpen', 'trayExit', 'trayPause', 'menuShowMenuBar', 'menuExit']) expect(LABEL_KEY.test(key), key).toBe(true);
  });

  test('a menu the page built shows the keys the page answers, apart from the label, never registered', () => {
    expect(shownAccelerator('D', 'win32')).toBe('D');
    expect(shownAccelerator('Shift+I', 'linux')).toBe('Shift+I');
    expect(shownAccelerator('Ctrl+Shift+Enter', 'win32')).toBe('Ctrl+Shift+Enter');
    expect(shownAccelerator('Delete', 'win32')).toBe('Delete');
    // A Mac menu shows only keys it runs itself.
    expect(shownAccelerator('D', 'darwin')).toBeUndefined();
    for (const bad of ['Ctrl+Alt+Shift+Super+X', 'Day', 'Ctrl+', '<b>D</b>', 'D'.repeat(41), 42, null]) {
      expect(shownAccelerator(bad, 'win32'), String(bad)).toBeUndefined();
    }
    const [day, week] = toMenuTemplate([{ id: 'd', label: 'Day', accelerator: 'D' }, { id: 'w', label: 'Week', accelerator: 'not a key' }], () => {});
    if (process.platform !== 'darwin') expect(day).toMatchObject({ label: 'Day', accelerator: 'D', registerAccelerator: false });
    expect(week.accelerator).toBeUndefined();
  });

  test('no two lines in a row where a hidden line stood between them, and none at an end', () => {
    const sep = { type: 'separator' };
    const shown = (label: string): { label: string; type?: string; visible?: boolean } => ({ label });
    const hidden = (label: string) => ({ label, visible: false });
    const labels = (items: { type?: string; label?: string }[]) => items.map((item) => item.type === 'separator' ? '-' : item.label);
    expect(labels(tidySeparators([shown('Refresh'), hidden('F5'), sep, hidden('Reading pane'), sep, shown('Zoom in')]))).toEqual(['Refresh', 'F5', '-', 'Reading pane', 'Zoom in']);
    expect(labels(tidySeparators([sep, shown('A'), sep, sep, shown('B'), sep, hidden('C')]))).toEqual(['A', '-', 'B', 'C']);
    const [withSub] = tidySeparators([{ label: 'Sub', submenu: [sep, shown('x'), sep] }]);
    expect(labels(withSub.submenu as { label?: string }[])).toEqual(['x']);
  });

  test('Window menu names: as the page gives them, cut with an ellipsis, numbered when two read alike, only kinds while locked', () => {
    const kinds = { main: 'Bulwark', message: 'Message', composer: 'New message', settings: 'Settings' };
    const subject = 'Invoice 2026-118 (3) - alice@example.org - Bulwark';
    const list = [
      { type: 'main', title: subject, menuName: 'Inbox - alice@example.org' },
      { type: 'message', title: subject, menuName: 'Invoice 2026-118 (3)' },
      { type: 'message', title: 'x', menuName: 'Invoice 2026-118 (3)' },
      { type: 'composer', title: 'New message - a@example.org - Bulwark', menuName: 'New message' },
      { type: 'composer', title: '', menuName: '' },
      { type: 'message', title: 'An older page' },
      { type: 'message', title: '', menuName: 'A subject that goes on and on and on, far longer than any menu should be' },
    ];
    const names = windowMenuNames(list, kinds);
    expect(names.slice(0, 6)).toEqual(['Inbox - alice@example.org', 'Invoice 2026-118 (3)', 'Invoice 2026-118 (3) (2)', 'New message', 'New message (2)', 'An older page']);
    expect(Array.from(names[6]).length).toBeLessThanOrEqual(50);
    expect(names[6].endsWith('…')).toBe(true);
    expect(new Set(names).size).toBe(names.length);
    expect(windowMenuNames(list.slice(0, 2), kinds, true)).toEqual(['Bulwark', 'Message']);
  });

  test('a second launch finds its link among the arguments', () => {
    expect(deepLinkFromArgv(['bulwark.exe', '--flag', 'bulwark://folder/inbox'])).toEqual({ kind: 'folder', folder: 'inbox' });
    expect(deepLinkFromArgv(['bulwark.exe', '--flag'])).toBeNull();
  });

  test('Alt alone toggles the strip, Alt plus a letter opens that menu, AltGr types', () => {
    const entries = [{ id: 'file', label: 'File', mnemonic: 'f' }, { id: 'edit', label: 'Edit', mnemonic: 'e' }];
    const down = (key: string, extra = {}) => ({ type: 'keyDown' as const, key, alt: false, control: false, meta: false, shift: false, ...extra });
    const up = (key: string, extra = {}) => ({ ...down(key, extra), type: 'keyUp' as const });

    const alone = new AltTracker();
    expect(alone.feed(down('Alt', { alt: true }), entries).type).toBe('none');
    expect(alone.feed(up('Alt'), entries).type).toBe('toggle');

    const letter = new AltTracker();
    letter.feed(down('Alt', { alt: true }), entries);
    expect(letter.feed(down('f', { alt: true }), entries)).toEqual({ type: 'open', id: 'file' });
    expect(letter.feed(up('Alt'), entries).type).toBe('none');

    // AltGr arrives as Ctrl+Alt on Windows: someone typing @ on a German keyboard.
    const altGr = new AltTracker();
    expect(altGr.feed(down('Alt', { alt: true, control: true }), entries).type).toBe('none');
    expect(altGr.feed(down('q', { alt: true, control: true }), entries).type).toBe('none');
    expect(altGr.feed(up('Alt', { control: true }), entries).type).toBe('none');

    // Something else in between: no strip.
    const chord = new AltTracker();
    chord.feed(down('Alt', { alt: true }), entries);
    chord.feed(down('Tab', { alt: true }), entries);
    expect(chord.feed(up('Alt'), entries).type).toBe('none');
  });

  test('Ctrl+` goes round the windows', () => {
    expect(nextInCycle([1, 2, 3], 1, 1)).toBe(2);
    expect(nextInCycle([1, 2, 3], 3, 1)).toBe(1);
    expect(nextInCycle([1, 2, 3], 1, -1)).toBe(3);
    expect(nextInCycle([1], 1, 1)).toBeNull();
    expect(nextInCycle([], undefined, 1)).toBeNull();
    expect(nextInCycle([4, 5], undefined, 1)).toBe(4);
  });

  test('saving answers add up: a failure, or a page out of time, counts as unsaved', () => {
    expect(sumAnswers([{ failed: 1 }, { failed: 0 }, {}])).toEqual({ failed: 1, unsent: 0, documents: [] });
    expect(sumAnswers([{ timedOut: true }])).toEqual({ failed: 1, unsent: 0, documents: [] });
    expect(sumAnswers([{ unsent: 2 }, { unsent: 2 }])).toEqual({ failed: 0, unsent: 2, documents: [] });
  });

  test('zoom stays in range and 0 resets', () => {
    expect(nextZoomLevel(0, 1)).toBe(0.5);
    expect(nextZoomLevel(5, 1)).toBe(5);
    expect(nextZoomLevel(-3, -1)).toBe(-3);
    expect(nextZoomLevel(2, 0)).toBe(0);
  });

  test('the page reads the zoom in per cent', () => {
    const at = (zoomLevel: number) => new ZoomController({ data: { zoomLevel } } as never).percent();
    expect([0, 0.5, 1, -1].map(at)).toEqual([100, 110, 120, 83]);
  });

  test('names are safe for a menu and a file', () => {
    expect(escapeMenuLabel('R&D')).toBe('R&&D');
    expect(pdfFileName('Re: a/b <c>?')).toBe('Re a b c.pdf');
    expect(pdfFileName('...')).toBe('Bulwark.pdf');
    expect(safeFileName('..\\..\\evil.exe')).toBe('_.._evil.exe');
    expect(safeFileName('')).toBe('attachment');
    const pdf = pdfFileName('字'.repeat(120));
    expect(pdf).toMatch(/^字+\.pdf$/);
    expect(Buffer.byteLength(`${pdf} (1000)`)).toBeLessThanOrEqual(255);
    const saved = safeFileName(`${'𠮷'.repeat(100)}.png`);
    expect(saved).toMatch(/^𠮷+\.png$/u);
    expect(Buffer.byteLength(`${saved} (1000)`)).toBeLessThanOrEqual(255);
  });

  test('spellcheck takes the closest dictionary there is', () => {
    expect(pickSpellLanguages(['de', 'en-GB'], ['en-US', 'en-GB', 'de-DE'])).toEqual(['de-DE', 'en-GB']);
    expect(pickSpellLanguages(['xx'], ['en-US'])).toEqual([]);
    expect(pickSpellLanguages(['de', 'de-AT'], ['de-DE'])).toEqual(['de-DE']);
  });

  test('colours: the OS accent and a contrast theme', () => {
    expect(accentHex('0078d4ff')).toBe('#0078d4');
    expect(accentHex('nonsense')).toBeNull();
    expect(highContrastColours('#000000', '#ffff00', false)).toEqual({ background: '#000000', symbol: '#ffff00', dark: true });
    expect(highContrastColours(null, null, true).background).toBe('#000000');
    expect(highContrastColours(null, null, false).symbol).toBe('#000000');
  });
});

test.describe('the app menu and windows', () => {
  let profile = '';
  let app: ElectronApplication;
  let page: Page;

  test.beforeAll(async () => {
    profile = tempProfile('menu');
    ({ app, page } = await launchStandalone(profile));
    await fakeOsIntegration(app);
    await recordMenus(app);
    await waitForLogin(page);
  });

  test.afterAll(async () => {
    await app.close();
    removeProfile(profile);
  });

  const setState = (state: Record<string, unknown>, on: Page = page) =>
    on.evaluate((value) => (window as unknown as { bulwarkDesktop: { menu: { setState: (s: unknown) => void } } }).bulwarkDesktop.menu.setState(value), state);

  const openPopout = async (id: string) => {
    await page.evaluate(
      (emailId) => (window as unknown as { bulwarkDesktop: { windows: { openMessage: (t: object) => void } } }).bulwarkDesktop.windows.openMessage({ url: `/popout/message/${emailId}`, emailId }),
      id,
    );
    return pageWith(app, `/popout/message/${id}`);
  };

  test('has the app\'s menus, in order, and nothing that reloads or opens developer tools', async () => {
    const tree = await app.evaluate(({ Menu }) => {
      type Item = { label: string; role?: string; submenu?: { items: Item[] } };
      const walk = (items: Item[]): { label: string; role?: string; children?: unknown }[] =>
        items.map((item) => ({ label: item.label, role: item.role, children: item.submenu ? walk(item.submenu.items) : undefined }));
      return walk(Menu.getApplicationMenu()!.items as unknown as Item[]);
    });
    expect(tree.map((item) => item.label.replace('&', ''))).toEqual(['File', 'Edit', 'View', 'Message', 'Go', 'Window', 'Help']);
    const roles = JSON.stringify(tree);
    expect(roles).not.toMatch(/reload/i);
    expect(roles).not.toMatch(/toggledevtools/i);
    expect(roles).not.toContain('Develop');
  });

  test('chords are real accelerators', async () => {
    expect(await menuItem(app, 'file.newMessage')).toMatchObject({ accelerator: 'CmdOrCtrl+N' });
    expect((await menuItem(app, 'file.newMessage'))?.registerAccelerator).not.toBe(false);
    expect(await menuItem(app, 'view.zoomIn')).toMatchObject({ accelerator: 'CmdOrCtrl+Plus' });
    expect(await menuItem(app, 'window.cycle')).toMatchObject({ accelerator: 'Ctrl+`' });
  });

  test('the page\'s menu bar gets the app menu, runs its items, and the controls fit the bar\'s row', async () => {
    test.skip(process.platform === 'darwin', 'macOS has the system bar');
    type Bar = {
      menus: () => Promise<{ id: string; label: string; items: { key: string; label: string; type: string; checked?: boolean; accelerator?: string }[] }[]>;
      run: (key: string, label: string) => void;
      report: (report: { height: number; active: boolean }) => void;
    };
    const menus = await page.evaluate(() => (window as unknown as { bulwarkDesktop: { menu: { bar: Bar } } }).bulwarkDesktop.menu.bar.menus());
    expect(menus.map((m) => m.label)).toEqual(['File', 'Edit', 'View', 'Message', 'Go', 'Window', 'Help']);
    const file = menus.find((m) => m.id === 'file')!;
    expect(file.items.find((i) => i.label === 'New message')?.accelerator).toBe('CmdOrCtrl+N');
    const view = menus.find((m) => m.id === 'view')!;
    const always = view.items.find((i) => i.label === 'Always show the menu bar')!;
    expect(always).toMatchObject({ type: 'checkbox', checked: false });
    // A line runs only on the click that picked it, which main sees reach the window.
    const pick = async (key: string, label: string) => {
      await page.mouse.click(4, 300);
      await page.evaluate(([k, l]) => (window as unknown as { bulwarkDesktop: { menu: { bar: Bar } } }).bulwarkDesktop.menu.bar.run(k, l), [key, label]);
    };
    // A line whose text changed since is refused.
    await pick(always.key, 'Something else');
    await page.waitForTimeout(300);
    expect((await menuItem(app, 'view.menuBar'))?.checked).toBe(false);
    await pick(always.key, always.label);
    await expect.poll(async () => (await menuItem(app, 'view.menuBar'))?.checked).toBe(true);
    await pick(always.key, always.label);
    await expect.poll(async () => (await menuItem(app, 'view.menuBar'))?.checked).toBe(false);

    const controlsHeight = () => page.evaluate(() => (navigator as unknown as { windowControlsOverlay: { getTitlebarAreaRect: () => DOMRect } }).windowControlsOverlay.getTitlebarAreaRect().height);
    // Back to the toolbar's height once the always-shown bar has gone again.
    await expect.poll(controlsHeight).toBeGreaterThan(40);
    const tall = await controlsHeight();
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { menu: { bar: Bar } } }).bulwarkDesktop.menu.bar.report({ height: 32, active: true }));
    await expect.poll(controlsHeight).toBe(32);
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { menu: { bar: Bar } } }).bulwarkDesktop.menu.bar.report({ height: 0, active: false }));
    await expect.poll(controlsHeight).toBe(tall);
  });

  test('Settings is in File, where Windows and Linux mail apps have it, and Windows says Exit', async () => {
    test.skip(process.platform === 'darwin', 'the app menu has them on a Mac');
    expect(await menuItem(app, 'file.settings')).toMatchObject({ accelerator: 'Ctrl+,' });
    expect(await menuItem(app, 'help.settings')).toBeNull();
    expect((await menuItem(app, 'file.quit'))?.label).toBe(process.platform === 'win32' ? 'Exit' : 'Quit');
    // The keys the page has for spam and the shortcut list, as people type them.
    expect(await menuItem(app, 'message.spam')).toMatchObject({ accelerator: '!' });
    expect(await menuItem(app, 'help.shortcuts')).toMatchObject({ accelerator: '?' });
    expect((await menuItem(app, 'view.menuBar'))?.type).toBe('checkbox');
  });

  test('Ctrl+F forwards with a message selected, and searches without one', async () => {
    test.skip(process.platform === 'darwin', 'a Mac keeps Cmd+F for finding');
    const seen: string[] = [];
    await page.exposeFunction('__menuSeen', (id: string) => { seen.push(id); });
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { menu: { onCommand(l: (id: string) => void): void } } }).bulwarkDesktop.menu.onCommand((id) => (window as unknown as { __menuSeen(id: string): void }).__menuSeen(id)));
    const enabled = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('edit.forwardOrSearch')?.enabled ?? null);
    await setState({ 'message.forward': true, 'edit.search': true });
    await expect.poll(enabled).toBe(true);
    await clickMenuItem(app, 'edit.forwardOrSearch');
    await expect.poll(() => seen.at(-1)).toBe('message.forward');
    await setState({ 'message.forward': false, 'edit.search': true });
    await expect.poll(async () => (await menuItem(app, 'message.forward'))?.enabled).toBe(false);
    await clickMenuItem(app, 'edit.forwardOrSearch');
    await expect.poll(() => seen.at(-1)).toBe('edit.search');
    // A composer: neither, so the key is the editor's.
    await setState({ 'message.forward': false, 'edit.search': false });
    await expect.poll(enabled).toBe(false);
    await setState({});
  });

  // desktop-p3-14: on a starred message the item still said "Star".
  test('Star says Remove star while the message is starred', async () => {
    await setState({ 'message.star': { enabled: true, checked: true } });
    await expect.poll(async () => (await menuItem(app, 'message.star'))?.label).toBe('Remove star');
    expect(await menuItem(app, 'message.star')).toMatchObject({ enabled: true });
    await setState({ 'message.star': { enabled: true, checked: false } });
    await expect.poll(async () => (await menuItem(app, 'message.star'))?.label).toBe('Star');
    await setState({});
  });

  // desktop-p3-16: Ctrl+E in Settings read "Search mail" and searched mail.
  test('Edit > Search names the settings search in Settings', async () => {
    await setState({ 'section.settings': true, 'edit.search': true });
    await expect.poll(async () => (await menuItem(app, 'edit.search'))?.label).toBe('Search settings');
    await setState({});
    await expect.poll(async () => (await menuItem(app, 'edit.search'))?.label).toBe('Search mail');
  });

  // desktop-p3-15: in month view none of Day, Week, Month and Agenda was ticked.
  test('Calendar\'s views are ticked as the page says, also when the menu is built in that view', async () => {
    const views = ['day', 'week', 'month', 'agenda'];
    const state = (current: string) => ({ 'section.calendar': true, ...Object.fromEntries(views.map((view) => [`view.calendar.${view}`, { enabled: true, checked: view === current }])) });
    const ticked = () => app.evaluate(({ Menu }, ids) => ids.filter((id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.checked), views.map((view) => `view.calendar.${view}`));
    await setState(state('month'));
    await expect.poll(ticked).toEqual(['view.calendar.month']);
    await setState(state('agenda'));
    await expect.poll(ticked).toEqual(['view.calendar.agenda']);
    await setState(state('day'));
    await expect.poll(ticked).toEqual(['view.calendar.day']);
    await setState({});
    // Back in Mail, with its Message menu, for the tests after this one.
    await expect.poll(() => menuItem(app, 'message.star')).not.toBeNull();
  });

  test('single keys only show: the page has them, and knows when someone types', async () => {
    const star = await menuItem(app, 'message.star');
    expect(star).toMatchObject({ accelerator: 'S', registerAccelerator: false });
    await setState({ 'shortcuts.singleKeys': false });
    await expect.poll(async () => (await menuItem(app, 'message.star'))?.accelerator).toBeFalsy();
    // Delete is no character key, so that setting leaves it on, and the chords stay.
    expect(await menuItem(app, 'message.delete')).toMatchObject({ accelerator: 'Delete', registerAccelerator: false });
    expect(await menuItem(app, 'message.reply')).toMatchObject({ accelerator: 'CmdOrCtrl+R' });
    await setState({});
    await expect.poll(async () => (await menuItem(app, 'message.star'))?.accelerator).toBe('S');
  });

  test('the keys Outlook users press: chords that run, and Ctrl+Q marks as read on Windows', async () => {
    test.skip(process.platform === 'darwin', 'a Mac keeps its own keys');
    const registered = async (id: string, accelerator: string) => {
      const item = await menuItem(app, id);
      expect(item, id).toMatchObject({ accelerator });
      expect(item?.registerAccelerator, id).not.toBe(false);
    };
    await registered('message.reply', 'CmdOrCtrl+R');
    await registered('message.replyAll', 'CmdOrCtrl+Shift+R');
    await registered('message.forwardAlt', 'Ctrl+Shift+F');
    // Ctrl+F shows on Forward and runs through a hidden line: Forward, or search where there's nothing to forward.
    expect(await menuItem(app, 'message.forward')).toMatchObject({ accelerator: 'Ctrl+F', registerAccelerator: false });
    await registered('edit.forwardOrSearch', 'Ctrl+F');
    await registered('message.markUnread', 'Ctrl+U');
    await registered('edit.search', 'Ctrl+E');
    await registered('view.refresh', 'F9');
    await registered('view.refreshAlt', 'F5');
    await registered('file.newMessageAlt', 'Ctrl+Shift+M');
    await registered('go.mail', 'Ctrl+1');
    await registered('go.calendar', 'Ctrl+2');
    await registered('go.contacts', 'Ctrl+3');
    await registered('go.files', 'Ctrl+4');
    if (process.platform === 'win32') {
      await registered('message.markRead', 'Ctrl+Q');
      expect((await menuItem(app, 'file.quit'))?.accelerator).toBeFalsy();
    } else {
      expect(await menuItem(app, 'file.quit')).toMatchObject({ accelerator: 'Ctrl+Q' });
    }
    // A hidden twin follows the command it stands for.
    await setState({ 'file.newMessage': false });
    await expect.poll(async () => (await menuItem(app, 'file.newMessageAlt'))?.enabled).toBe(false);
    await setState({ 'file.newMessage': true });
    await expect.poll(async () => (await menuItem(app, 'file.newMessageAlt'))?.enabled).toBe(true);
    await setState({});
  });

  test('the menus follow the part of the app on screen, and a composer adds its own lines', async () => {
    const topLabels = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.filter((item) => item.visible).map((item) => item.label.replace('&', '')));
    const visible = (id: string) => app.evaluate(({ Menu }, wanted) => Menu.getApplicationMenu()?.getMenuItemById(wanted)?.visible ?? null, id);
    expect(await menuItem(app, 'file.newEvent')).not.toBeNull();
    expect(await menuItem(app, 'file.newContact')).not.toBeNull();
    expect(await menuItem(app, 'file.newTask')).not.toBeNull();
    expect(await menuItem(app, 'file.import')).not.toBeNull();

    await setState({ 'section.calendar': true, 'view.calendar.week': { enabled: true, checked: true }, 'edit.search': true });
    await expect.poll(topLabels).not.toContain('Message');
    expect(await menuItem(app, 'view.calendar.week')).toMatchObject({ type: 'radio', checked: true, enabled: true });
    if (process.platform !== 'darwin') expect(await menuItem(app, 'view.calendar.day')).toMatchObject({ accelerator: 'D', registerAccelerator: false });
    expect(await visible('view.readingPane')).toBe(false);
    expect((await menuItem(app, 'edit.search'))?.label).toBe('Search events');

    await setState({ 'compose.send': true, 'compose.saveDraft': true, 'compose.attach': true });
    await expect.poll(topLabels).toContain('Message');
    expect(await menuItem(app, 'compose.send')).toMatchObject({ label: 'Send', enabled: true });
    if (process.platform !== 'darwin') expect(await menuItem(app, 'compose.send')).toMatchObject({ accelerator: 'CmdOrCtrl+Enter', registerAccelerator: false });
    expect(await menuItem(app, 'compose.saveDraft')).toMatchObject({ accelerator: 'CmdOrCtrl+S', enabled: true });
    expect(await menuItem(app, 'compose.attach')).toMatchObject({ label: 'Attach files…', enabled: true });
    expect(await visible('view.readingPane')).toBe(true);

    await setState({});
    await expect.poll(async () => menuItem(app, 'compose.send')).toBeNull();
    expect(await topLabels()).toContain('Message');
  });

  test('outside Mail the View menu has no two lines in a row where Reading pane is hidden', async () => {
    const viewLines = () => app.evaluate(({ Menu }) => {
      const view = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'View')!;
      return view.submenu!.items.filter((item) => item.visible).map((item) => item.type);
    });
    await setState({ 'section.settings': true });
    try {
      await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('view.readingPane')?.visible ?? false)).toBe(false);
      expect((await viewLines()).join(',')).not.toContain('separator,separator');
      expect((await viewLines())[0]).not.toBe('separator');
    } finally {
      await setState({});
      // Mail again before the next test reads the menus.
      await expect.poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById('view.readingPane')?.visible ?? false)).toBe(true);
    }
  });

  test('View and Go fit the screen: Refresh reloads Calendar, Contacts and Files, and Go leaves mail out there', async () => {
    const lines = (menu: string) => app.evaluate(({ Menu }, wanted) => {
      const top = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === wanted)!;
      return top.submenu!.items.filter((item) => item.visible).map((item) => (item.type === 'separator' ? '-' : item.id || item.label));
    }, menu);
    const searchLabels = { calendar: 'Search events', contacts: 'Search contacts', files: 'Search files' } as const;
    const goMail = ['go.inbox', 'go.sent', 'go.drafts', 'go.nextMessage', 'go.previousMessage', 'go.nextUnread'];
    try {
      for (const section of ['calendar', 'contacts', 'files'] as const) {
        await setState({ [`section.${section}`]: true, 'view.refresh': true, 'go.today': true, 'go.nextPeriod': true, 'go.previousPeriod': true });
        // The menu is built anew for each part of the app: wait for that part's search line.
        await expect.poll(async () => (await menuItem(app, 'edit.search'))?.label).toBe(searchLabels[section]);
        await expect.soft.poll(async () => (await menuItem(app, 'view.refresh'))?.label, { message: section, timeout: 5_000 }).toBe('Refresh');
        expect.soft(await menuItem(app, 'view.refresh'), section).toMatchObject({ enabled: true });
        if (process.platform !== 'darwin') expect.soft(await menuItem(app, 'view.refresh'), section).toMatchObject({ accelerator: 'F9' });
        const go = await lines('Go');
        for (const id of goMail) expect.soft(go, `${section} ${id}`).not.toContain(id);
        const calendarGo = ['go.today', 'go.nextPeriod', 'go.previousPeriod'];
        for (const id of calendarGo) {
          if (section === 'calendar') expect.soft(go, `${section} ${id}`).toContain(id);
          else expect.soft(go, `${section} ${id}`).not.toContain(id);
        }
        for (const menu of ['View', 'Go']) {
          const shown = await lines(menu);
          expect.soft(shown.join(','), `${section} ${menu}`).not.toContain('-,-');
          expect.soft(shown[0], `${section} ${menu}`).not.toBe('-');
          expect.soft(shown[shown.length - 1], `${section} ${menu}`).not.toBe('-');
        }
      }
      if (process.platform !== 'darwin') expect.soft(await menuItem(app, 'go.today')).toBeNull();
      await setState({ 'section.calendar': true, 'go.today': true, 'go.nextPeriod': true, 'go.previousPeriod': true });
      await expect.poll(async () => (await menuItem(app, 'go.today'))?.label).toBe('Today');
      if (process.platform !== 'darwin') expect(await menuItem(app, 'go.today')).toMatchObject({ accelerator: 'T', registerAccelerator: false, enabled: true });
      expect(await menuItem(app, 'go.nextPeriod')).toMatchObject({ label: 'Next period', enabled: true });
      expect(await menuItem(app, 'go.previousPeriod')).toMatchObject({ label: 'Previous period', enabled: true });
      // Mail keeps its own: check for new mail, and the folders and messages in Go.
      await setState({ 'view.refresh': true });
      await expect.poll(async () => (await menuItem(app, 'view.refresh'))?.label).toBe('Check for new mail');
      const mailGo = await lines('Go');
      for (const id of goMail) expect(mailGo).toContain(id);
      expect(mailGo).not.toContain('go.today');
    } finally {
      await setState({});
    }
  });

  test('Window > Minimise has no Ctrl+M off a Mac: Windows apps don\'t minimise on it', async () => {
    test.skip(process.platform === 'darwin', 'a Mac minimises on Cmd+M');
    const minimise = await app.evaluate(({ Menu }) => {
      const windowMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Window')!;
      const item = windowMenu.submenu!.items[0];
      return { label: item.label, role: item.role ?? null, accelerator: item.accelerator ?? null, roleKey: (item as unknown as { getDefaultRoleAccelerator?: () => string | null }).getDefaultRoleAccelerator?.() ?? null };
    });
    expect(minimise).toMatchObject({ label: 'Minimize', role: null, accelerator: null, roleKey: null });
  });

  test('each part of the app searches itself, only Mail has a Message menu, and File > Import has each app\'s import', async () => {
    // Every top-level menu, hidden or not: a hidden one can still take a letter or show in a native bar.
    const allLabels = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.map((item) => item.label.replace('&', '')));
    const imports = { 'file.import': true, 'file.importCalendar': true, 'file.importContacts': true };
    const searches = { mail: 'Search mail', calendar: 'Search events', contacts: 'Search contacts', files: 'Search files', settings: 'Search mail' } as const;
    for (const [section, label] of Object.entries(searches)) {
      await setState({ [`section.${section}`]: true, 'edit.search': true, ...imports });
      await expect.soft.poll(async () => (await menuItem(app, 'edit.search'))?.label, { message: section, timeout: 5_000 }).toBe(label);
      expect.soft(await menuItem(app, 'edit.search'), section).toMatchObject({ enabled: true });
      if (section === 'mail') expect.soft(await allLabels()).toContain('Message');
      else expect.soft(await allLabels(), section).not.toContain('Message');
      expect.soft(await menuItem(app, 'message.reply'), section).toEqual(section === 'mail' ? expect.anything() : null);
    }

    const importMenu = await app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('file.importMenu');
      return item ? { label: item.label, lines: item.submenu?.items.map((line) => ({ id: line.id, label: line.label, enabled: line.enabled })) } : null;
    });
    expect.soft(importMenu).toEqual({
      label: 'Import',
      lines: [
        { id: 'file.import', label: 'Mail…', enabled: true },
        { id: 'file.importCalendar', label: 'Calendar…', enabled: true },
        { id: 'file.importContacts', label: 'Contacts…', enabled: true },
      ],
    });
    // An older page that doesn't know the calendar and contacts import leaves them grey.
    await setState({ 'file.import': true });
    await expect.poll(async () => (await menuItem(app, 'file.importCalendar'))?.enabled).toBe(false);
    expect(await menuItem(app, 'file.import')).toMatchObject({ enabled: true });

    await page.evaluate(() => {
      const g = window as unknown as { __imports: string[]; bulwarkDesktop: { menu: { onCommand: (l: (id: string) => void) => void } } };
      g.__imports = [];
      g.bulwarkDesktop.menu.onCommand((id) => { if (id.startsWith('file.import')) g.__imports.push(id); });
    });
    await setState(imports);
    await expect.poll(async () => (await menuItem(app, 'file.importContacts'))?.enabled).toBe(true);
    await clickMenuItem(app, 'file.importCalendar');
    await clickMenuItem(app, 'file.importContacts');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __imports: string[] }).__imports)).toEqual(['file.importCalendar', 'file.importContacts']);
    await setState({});
  });

  test('Settings opens in the main window, as the rail\'s button does: no second window', async () => {
    test.skip(process.platform === 'darwin', 'the app menu has it on a Mac');
    // What the shell sends the main window, read on the shell's side: a listener in the page would outlive this test.
    await app.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const g = globalThis as unknown as { __sent: unknown[][]; __send?: typeof webContents.send };
      g.__sent = [];
      g.__send = webContents.send.bind(webContents);
      webContents.send = ((channel: string, ...args: unknown[]) => {
        g.__sent.push([channel, ...args]);
        g.__send!(channel, ...args);
      }) as typeof webContents.send;
    });
    try {
      await setState({ 'file.settings': true });
      await expect.poll(async () => (await menuItem(app, 'file.settings'))?.enabled).toBe(true);
      await clickMenuItem(app, 'file.settings');
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __sent: unknown[][] }).__sent.map((args) => args[1]))).toContain('go.settings');
      expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    } finally {
      await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as { __send?: (channel: string, ...args: unknown[]) => void };
        if (g.__send) BrowserWindow.getAllWindows()[0].webContents.send = g.__send;
      });
      await setState({});
    }
  });

  test('File > Add account… and Change connection… go to the page of the main window, which asks first: no restart from the menu', async () => {
    test.skip(process.platform === 'darwin', 'the app menu has them on a Mac');
    await app.evaluate(({ BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const g = globalThis as unknown as { __sent: unknown[][]; __send?: typeof webContents.send; __quits: number };
      g.__sent = [];
      g.__quits = 0;
      g.__send = webContents.send.bind(webContents);
      webContents.send = ((channel: string, ...args: unknown[]) => {
        g.__sent.push([channel, ...args]);
        g.__send!(channel, ...args);
      }) as typeof webContents.send;
    });
    try {
      expect((await menuItem(app, 'file.addAccount'))?.label).toBe('Add account…');
      await setState({ 'file.addAccount': true, 'file.switchMode': true });
      await expect.poll(async () => (await menuItem(app, 'file.addAccount'))?.enabled).toBe(true);
      await clickMenuItem(app, 'file.addAccount');
      await clickMenuItem(app, 'file.switchMode');
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __sent: unknown[][] }).__sent.map((args) => args[1]))).toEqual(expect.arrayContaining(['file.addAccount', 'file.switchMode']));
      // Nothing quit: still the one app window. A page that asks (this branch's webmail)
      // adds its question window, a data: page; an older one asks nothing here.
      const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()));
      await page.waitForTimeout(1000);
      expect((await urls()).filter((url) => !url.startsWith('data:'))).toHaveLength(1);
      await app.evaluate(({ BrowserWindow }) => {
        for (const w of BrowserWindow.getAllWindows()) if (w.webContents.getURL().startsWith('data:')) w.destroy();
      });
    } finally {
      await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as { __send?: (channel: string, ...args: unknown[]) => void };
        if (g.__send) BrowserWindow.getAllWindows()[0].webContents.send = g.__send;
      });
      await setState({});
    }
  });

  test('items go on and off with what the page reports', async () => {
    expect((await menuItem(app, 'message.reply'))?.enabled).toBe(false);
    await setState({ 'message.reply': true, 'view.layout.horizontal': { enabled: true, checked: true } });
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(true);
    await expect.poll(async () => (await menuItem(app, 'view.layout.horizontal'))?.checked).toBe(true);
    await setState({ 'message.reply': false });
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(false);
  });

  test('a page that never reports has no page commands, which is an older instance', async () => {
    expect((await menuItem(app, 'message.delete'))?.enabled).toBe(false);
    expect((await menuItem(app, 'file.newWindow'))?.enabled).toBe(true);
  });

  test('a command reaches the page in the focused window', async () => {
    await page.evaluate(() => {
      const g = window as unknown as { __commands: string[]; bulwarkDesktop: { menu: { onCommand: (l: (id: string) => void) => void } } };
      g.__commands = [];
      g.bulwarkDesktop.menu.onCommand((id) => g.__commands.push(id));
    });
    await setState({ 'message.reply': true });
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(true);
    await clickMenuItem(app, 'message.reply');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __commands: string[] }).__commands)).toEqual(['message.reply']);
  });

  test('zoom: the keys\' items step it on every window and it\'s stored', async () => {
    const other = await openPopout('zoom1');
    await clickMenuItem(app, 'view.zoomIn');
    const levels = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getZoomLevel()));
    await expect.poll(levels).toEqual([0.5, 0.5]);
    await clickMenuItem(app, 'view.zoomOut');
    await clickMenuItem(app, 'view.zoomOut');
    await expect.poll(levels).toEqual([-0.5, -0.5]);
    await clickMenuItem(app, 'view.zoomReset');
    await expect.poll(levels).toEqual([0, 0]);
    await clickMenuItem(app, 'view.zoomIn');
    await other.close();
  });

  test('Ctrl+wheel goes the same way as the menu', async () => {
    const before = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel());
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].webContents.emit('zoom-changed', {}, 'in');
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel())).toBe(before + 0.5);
    await clickMenuItem(app, 'view.zoomReset');
  });

  test('no reload on F5 or Ctrl+R, and no developer tools', async () => {
    await page.evaluate(() => {
      (window as unknown as { __stillHere: boolean }).__stillHere = true;
    });
    await page.keyboard.press('F5');
    await page.keyboard.press('Control+R');
    await page.keyboard.press('Control+Shift+R');
    await page.keyboard.press('Control+Shift+I');
    await page.keyboard.press('F12');
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => (window as unknown as { __stillHere?: boolean }).__stillHere)).toBe(true);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isDevToolsOpened())).toBe(false);
  });

  test('the mouse\'s back button goes through the app\'s history, and only that', async () => {
    const start = page.url();
    await page.evaluate(() => history.pushState(null, '', '/en/login?step=2'));
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].emit('app-command', {}, 'browser-backward');
    });
    await expect.poll(() => page.url()).toBe(start);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].emit('app-command', {}, 'browser-forward');
    });
    await expect.poll(() => page.url()).toContain('step=2');
    await page.goBack();
    // A pop-out has no history: nothing happens, and nothing throws.
    const other = await openPopout('back1');
    const url = other.url();
    await app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.emit('app-command', {}, 'browser-backward');
    });
    await other.waitForTimeout(300);
    expect(other.url()).toBe(url);
    await other.close();
  });

  test('the Window menu lists what\'s open and picks one', async () => {
    const other = await openPopout('list1');
    const list = () => app.evaluate(({ Menu }) => {
      const windowMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Window');
      return windowMenu!.submenu!.items.filter((item) => item.id?.startsWith('window.focus.')).map((item) => item.label);
    });
    await expect.poll(list).toHaveLength(2);
    // A title with & must show as one, not turn the next letter into a mnemonic.
    // Set again each time: the page sets its own title as it loads.
    await expect.poll(async () => {
      await other.evaluate(() => {
        document.title = 'A & B';
      });
      return (await list()).some((label) => label === 'A && B');
    }).toBe(true);
    const focused = await app.evaluate(({ Menu, BrowserWindow }) => {
      const seen: number[] = [];
      const original = BrowserWindow.prototype.focus;
      BrowserWindow.prototype.focus = function focus(this: Electron.BrowserWindow) {
        seen.push(this.id);
        return original.call(this);
      };
      const windowMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Window')!;
      windowMenu.submenu!.items.find((item) => item.label === 'A && B')!.click();
      BrowserWindow.prototype.focus = original;
      return seen;
    });
    expect(focused).toHaveLength(1);
    await other.close();
  });

  test('a page that names its window is listed by that name, not by its title', async () => {
    const other = await openPopout('named1');
    const list = () => app.evaluate(({ Menu }) => {
      const windowMenu = Menu.getApplicationMenu()!.items.find((item) => item.label.replace('&', '') === 'Window');
      return windowMenu!.submenu!.items.filter((item) => item.id?.startsWith('window.focus.')).map((item) => item.label);
    });
    // Set again each time: the page names itself as it loads, and a new page starts unnamed.
    await expect.poll(async () => {
      await other.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { setMenuName(name: string): void } } }).bulwarkDesktop.windows.setMenuName('Quarterly budget'));
      return (await list()).includes('Quarterly budget');
    }).toBe(true);
    await other.close();
  });

  test('Next Window focuses another window', async () => {
    const other = await openPopout('cycle1');
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => w.isVisible())), { timeout: 30_000 }).toBe(true);
    const seen = await app.evaluate(({ Menu, BrowserWindow }) => {
      const ids: number[] = [];
      const original = BrowserWindow.prototype.focus;
      BrowserWindow.prototype.focus = function focus(this: Electron.BrowserWindow) {
        ids.push(this.id);
        return original.call(this);
      };
      Menu.getApplicationMenu()!.getMenuItemById('window.cycle')!.click();
      BrowserWindow.prototype.focus = original;
      return ids;
    });
    expect(seen).toHaveLength(1);
    await other.close();
  });

  test('a page\'s report goes with the page: loading another starts over', async () => {
    await setState({ 'message.reply': true });
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(true);
    // A page that reports nothing: the old report mustn't live on under it.
    const before = page.url();
    await page.goto(new URL('/api/health/live', before).toString());
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(false);
    await page.goto(before);
    await waitForLogin(page);
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.enabled).toBe(false);
  });

  test('New Window is a second main window, cascaded from the first', async () => {
    await clickMenuItem(app, 'file.newWindow');
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().every((w) => w.isVisible())), { timeout: 30_000 }).toBe(true);
    const bounds = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.getBounds()));
    expect(bounds[0].x).not.toBe(bounds[1].x);
    await app.evaluate(({ BrowserWindow }) => {
      // The newest: the list isn't in the order they opened.
      BrowserWindow.getAllWindows().sort((x, y) => y.id - x.id)[0].close();
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  });

  test('Save as PDF prints what the print CSS makes of the page, and names it after the window', async () => {
    const savePdf = async () => {
      const target = path.join(tmpdir(), `bulwark-test-${Date.now()}-${Math.random().toString(36).slice(2)}.pdf`);
      await app.evaluate(({ dialog, Menu, BrowserWindow }, file) => {
        const g = globalThis as unknown as { __save: { defaultPath?: string } };
        dialog.showSaveDialog = (async (...args: unknown[]) => {
          g.__save = args[args.length - 1] as { defaultPath?: string };
          return { canceled: false, filePath: file };
        }) as typeof dialog.showSaveDialog;
        const window = BrowserWindow.getAllWindows()[0];
        window.setTitle('A/B report');
        // The menu acts on the focused window, and the one before it has just closed.
        window.focus();
        Menu.getApplicationMenu()!.getMenuItemById('file.savePdf')!.click();
      }, target);
      await expect.poll(() => existsSync(target) && readFileSync(target).subarray(0, 5).toString(), { timeout: 30_000 }).toBe('%PDF-');
      // Written in one go, but give it a moment to be whole.
      await page.waitForTimeout(200);
      const size = readFileSync(target).length;
      rmSync(target, { force: true });
      return size;
    };
    // A lot of text that the print CSS takes away, as app/print.css takes the app away.
    await page.evaluate(() => {
      const bulk = document.createElement('div');
      bulk.id = 'not-for-paper';
      bulk.textContent = Array.from({ length: 4000 }, (_, i) => `line${i * 7919}`).join(' ');
      document.body.appendChild(bulk);
    });
    const withBulk = await savePdf();
    await page.evaluate(() => {
      const style = document.createElement('style');
      style.id = 'print-rule';
      style.textContent = '@media print { #not-for-paper { display: none !important; } }';
      document.head.appendChild(style);
    });
    const printed = await savePdf();
    expect(printed).toBeLessThan(withBulk * 0.9);
    expect(await app.evaluate(() => (globalThis as unknown as { __save: { defaultPath?: string } }).__save.defaultPath)).toBe('A B report.pdf');
    await page.evaluate(() => {
      document.getElementById('not-for-paper')?.remove();
      document.getElementById('print-rule')?.remove();
    });
  });

  test('Print and Save as PDF are off under the device policy, and refuse if called anyway', async () => {
    await setState({ 'file.print': false, 'file.savePdf': false });
    await expect.poll(async () => (await menuItem(app, 'file.print'))?.enabled).toBe(false);
    expect((await menuItem(app, 'file.savePdf'))?.enabled).toBe(false);
    const called = await app.evaluate(({ Menu, BrowserWindow, dialog }) => {
      const g = { asked: 0, printed: 0 };
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const print = webContents.print;
      webContents.print = (() => { g.printed += 1; }) as typeof webContents.print;
      const save = dialog.showSaveDialog;
      dialog.showSaveDialog = (async () => { g.asked += 1; return { canceled: true, filePath: '' }; }) as typeof dialog.showSaveDialog;
      const menu = Menu.getApplicationMenu()!;
      // A disabled item's click is what the accelerator can't reach; go round it.
      (menu.getMenuItemById('file.print') as unknown as { enabled: boolean }).enabled = true;
      (menu.getMenuItemById('file.savePdf') as unknown as { enabled: boolean }).enabled = true;
      menu.getMenuItemById('file.print')!.click();
      menu.getMenuItemById('file.savePdf')!.click();
      webContents.print = print;
      dialog.showSaveDialog = save;
      return g;
    });
    expect(called).toEqual({ asked: 0, printed: 0 });
    await setState({});
  });

  test('Print goes to the OS\'s print dialog, with the page\'s colours', async () => {
    await setState({});
    await expect.poll(async () => (await menuItem(app, 'file.print'))?.enabled).toBe(true);
    const options = await app.evaluate(({ Menu, BrowserWindow }) => {
      const { webContents } = BrowserWindow.getAllWindows()[0];
      const print = webContents.print;
      let seen: unknown = null;
      webContents.print = ((value: unknown) => { seen = value; }) as typeof webContents.print;
      Menu.getApplicationMenu()!.getMenuItemById('file.print')!.click();
      webContents.print = print;
      return seen;
    });
    expect(options).toMatchObject({ printBackground: true });
    expect((options as { silent?: boolean }).silent).not.toBe(true);
  });

  test('Ctrl+P in a bare preview prints the preview, not the window behind it', async () => {
    const printed = await app.evaluate(({ BrowserWindow, Menu }) => {
      const preview = new BrowserWindow({ show: false });
      const original = BrowserWindow.getFocusedWindow;
      BrowserWindow.getFocusedWindow = () => preview;
      const seen: string[] = [];
      preview.webContents.print = (() => { seen.push('preview'); }) as typeof preview.webContents.print;
      const main = BrowserWindow.getAllWindows().find((w) => w !== preview)!;
      const mainPrint = main.webContents.print;
      main.webContents.print = (() => { seen.push('main'); }) as typeof main.webContents.print;
      Menu.getApplicationMenu()!.getMenuItemById('file.print')!.click();
      BrowserWindow.getFocusedWindow = original;
      main.webContents.print = mainPrint;
      preview.destroy();
      return seen;
    });
    expect(printed).toEqual(['preview']);
  });

  test('the menus take the page\'s translations, and keep English for the rest', async () => {
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { shell: { setLanguages: (l: object) => void } } }).bulwarkDesktop.shell.setLanguages({
      ui: 'fr',
      labels: { menuReply: 'Répondre', menuFile: 'Fichier', evil: 'x', windowNames: 'x', menuForward: 42 },
    }));
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.label).toBe('Répondre');
    expect((await menuItem(app, 'message.forward'))?.label).toBe('Forward');
    const names = await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.map((item) => item.label));
    expect(names[0]).toBe('&Fichier');
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { shell: { setLanguages: (l: object) => void } } }).bulwarkDesktop.shell.setLanguages({ ui: 'en' }));
    await expect.poll(async () => (await menuItem(app, 'message.reply'))?.label).toBe('Reply');
  });

  test.describe('right-click', () => {
    test('a real right-click in a field gets cut, copy, paste', async () => {
      const count = await menuCount(app);
      await page.fill('#username', 'someone');
      await page.click('#username', { button: 'right' });
      await expect.poll(() => menuCount(app)).toBeGreaterThan(count);
      const labels = (await lastMenu(app))!.map((item: SeenItem) => item.label);
      expect(labels).toEqual(expect.arrayContaining(['Cut', 'Copy', 'Paste', 'Select all']));
    });

    test('nothing on bare chrome, where a native app shows nothing', async () => {
      const count = await menuCount(app);
      await page.evaluate(() => getSelection()?.removeAllRanges());
      await page.mouse.click(4, 300, { button: 'right' });
      await page.waitForTimeout(400);
      expect(await menuCount(app)).toBe(count);
    });

    const contextMenuAt = (params: Record<string, unknown>) => app.evaluate(({ BrowserWindow }, p) => {
      const base = { x: 1, y: 1, linkURL: '', linkText: '', srcURL: '', pageURL: '', frameURL: '', selectionText: '', mediaType: 'none', hasImageContents: false, isEditable: false, misspelledWord: '', dictionarySuggestions: [], editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: false, canUndo: false, canRedo: false, canDelete: false, canEditRichly: false } };
      BrowserWindow.getAllWindows()[0].webContents.emit('context-menu', {}, { ...base, ...p });
    }, params);

    test('a misspelled word has suggestions and goes in the dictionary', async () => {
      await pickNext(app, 'Add "teh" to dictionary');
      await contextMenuAt({ isEditable: true, misspelledWord: 'teh', dictionarySuggestions: ['the', 'tea'], editFlags: { canPaste: true } });
      const labels = (await lastMenu(app))!.map((item) => item.label);
      expect(labels.slice(0, 2)).toEqual(['the', 'tea']);
      expect(labels).toContain('Paste');
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.session.listWordsInSpellCheckerDictionary())).toContain('teh');
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.session.removeWordFromSpellCheckerDictionary('teh'));
    });

    test('Open Link goes to the page, past its checks, when the page has them', async () => {
      await page.evaluate(() => {
        const w = window as unknown as { __links: string[]; bulwarkDesktop: { menu: { onCommand: (l: (id: string) => void) => void } } };
        w.__links = [];
        w.bulwarkDesktop.menu.onCommand((id) => w.__links.push(id));
      });
      await setState({ 'link.check': true });
      await pickNext(app, 'Open link');
      await contextMenuAt({ linkURL: 'https://example.org/open', linkText: 'click here' });
      await expect.poll(() => page.evaluate(() => (window as unknown as { __links: string[] }).__links.at(-1))).toBe(`link.open:${JSON.stringify({ url: 'https://example.org/open', text: 'click here' })}`);
      // And the page's own path does the rest, once.
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened.at(-1))).toBe('https://example.org/open');
      await setState({});
    });

    test('an older page with no such path: straight to the browser, by the same rules', async () => {
      await setState({});
      await pickNext(app, 'Open link');
      await contextMenuAt({ linkURL: 'https://example.org/open2' });
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened.at(-1))).toBe('https://example.org/open2');
    });

    test('Copy Link copies', async () => {
      await pickNext(app, 'Copy link');
      await contextMenuAt({ linkURL: 'https://example.org/a?b=1' });
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('https://example.org/a?b=1');
      // The address comes first, to read before opening (#10).
      expect((await lastMenu(app))![0]).toMatchObject({ id: 'context.linkAddress', label: 'https://example.org/a?b=1', enabled: false });
    });

    test('selected text gets Copy, Select all and Search mail, and the search goes to the page', async () => {
      await page.evaluate(() => {
        const w = window as unknown as { __searches: string[]; bulwarkDesktop: { menu: { onCommand: (l: (id: string) => void) => void } } };
        w.__searches = [];
        w.bulwarkDesktop.menu.onCommand((id) => {
          if (id.startsWith('mail.searchText:')) w.__searches.push(id);
        });
      });
      await setState({ 'mail.searchText': true });
      const label = 'Search mail for "Are you free at 12? Sam"';
      await pickNext(app, label);
      await contextMenuAt({ selectionText: 'Are you free at 12?\n\nSam', editFlags: { canCopy: true, canSelectAll: true } });
      const seen = (await lastMenu(app))!;
      expect(seen.map((item) => (item.type === 'separator' ? '-' : item.label))).toEqual(['Copy', 'Select all', '-', label]);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __searches: string[] }).__searches.at(-1))).toBe(`mail.searchText:${JSON.stringify('Are you free at 12? Sam')}`);
      // A long selection is quoted short; the search gets more of it.
      await pickNext(app, '');
      await contextMenuAt({ selectionText: 'word '.repeat(80), editFlags: { canCopy: true, canSelectAll: true } });
      const long = (await lastMenu(app))!.at(-1)!.label;
      expect(long.length).toBeLessThan(60);
      expect(long).toContain('…');
      await setState({});
    });

    test('selected text on a page with no mail search: no Search entry', async () => {
      await setState({});
      await contextMenuAt({ selectionText: 'Sam', editFlags: { canCopy: true, canSelectAll: true } });
      expect((await lastMenu(app))!.map((item) => item.label)).toEqual(['Copy', 'Select all']);
    });

    test('no link section for a link inside the app, or a blob', async () => {
      for (const linkURL of [`${APP_ORIGIN}/settings`, `blob:${APP_ORIGIN}/abc`, 'file:///C:/Windows/win.ini', 'javascript:alert(1)']) {
        const count = await menuCount(app);
        await contextMenuAt({ linkURL });
        await page.waitForTimeout(100);
        expect(await menuCount(app), linkURL).toBe(count);
      }
    });

    test('Save Image: the type decides, whatever the sender called it', async () => {
      const run = (filename: string, mime: string) => app.evaluate(({ BrowserWindow, session }, [name, type, partition]) => {
        const { webContents } = BrowserWindow.getAllWindows()[0];
        const original = webContents.downloadURL;
        webContents.downloadURL = (() => {}) as typeof webContents.downloadURL;
        const url = `https://mail.example.org/${Math.random()}`;
        const seen: { cancelled: boolean; options?: { defaultPath?: string } } = { cancelled: false };
        (globalThis as unknown as { __pick: string }).__pick = 'Save image…';
        webContents.emit('context-menu', {}, { x: 1, y: 1, linkURL: '', linkText: '', srcURL: url, pageURL: '', frameURL: '', selectionText: '', mediaType: 'image', hasImageContents: true, isEditable: false, misspelledWord: '', dictionarySuggestions: [], editFlags: {} });
        webContents.session.emit('will-download', {}, {
          getURL: () => url,
          getFilename: () => name,
          getMimeType: () => type,
          cancel: () => { seen.cancelled = true; },
          setSaveDialogOptions: (options: { defaultPath?: string }) => { seen.options = options; },
        });
        webContents.downloadURL = original;
        void session;
        void partition;
        return seen;
      }, [filename, mime, ''] as const);
      expect((await run('invoice.exe', 'image/png')).options?.defaultPath).toBe('invoice.png');
      expect((await run('..\\..\\evil.bat', 'image/jpeg')).options?.defaultPath).toBe('_.._evil.jpg');
      const notAnImage = await run('photo.png', 'application/x-msdownload');
      expect(notAnImage.cancelled).toBe(true);
      expect(notAnImage.options).toBeUndefined();
    });

    test('a mail address copies as an address', async () => {
      await pickNext(app, 'Copy address');
      await contextMenuAt({ linkURL: 'mailto:someone%40example.org?subject=x' });
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('someone@example.org');
    });

    test('a link with a scheme the OS shouldn\'t run stays closed', async () => {
      await pickNext(app, 'Open link');
      const before = await app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened.length);
      await contextMenuAt({ linkURL: 'file:///C:/Windows/win.ini' });
      await page.waitForTimeout(150);
      expect(await app.evaluate(() => (globalThis as unknown as { __opened: string[] }).__opened.length)).toBe(before);
    });

    test('an image: Save and Copy, unless the organisation turned downloads off', async () => {
      await contextMenuAt({ mediaType: 'image', hasImageContents: true, srcURL: `${APP_ORIGIN}/x.png` });
      expect((await lastMenu(app))!.map((item) => item.label)).toEqual(['Save image…', 'Copy image']);
      const count = await menuCount(app);
      await setState({ 'policy.download': false });
      await expect.poll(() => app.evaluate(() => true)).toBe(true);
      await page.waitForTimeout(100);
      await contextMenuAt({ mediaType: 'image', hasImageContents: true, srcURL: `${APP_ORIGIN}/x.png` });
      await page.waitForTimeout(150);
      // Nothing left to offer: no menu at all.
      expect(await menuCount(app)).toBe(count);
      await setState({});
    });
  });

  test.describe('a menu the page built', () => {
    const popup = (items: unknown[], at?: unknown) =>
      page.evaluate(([list, point]) => (window as unknown as { bulwarkDesktop: { menu: { popup: (i: unknown, a: unknown) => Promise<string | null> } } }).bulwarkDesktop.menu.popup(list, point), [items, at] as const);

    test('shows what it was given and answers with what was picked, also from a submenu', async () => {
      await pickNext(app, 'Inbox');
      const picked = await popup([
        { id: 'a', label: 'Reply' },
        { type: 'separator' },
        { label: 'Move to', submenu: [{ id: 'b', label: 'Inbox' }, { id: 'c', label: 'R&D' }] },
        { id: 'd', label: 'Later', enabled: false },
        { id: 'e', label: 'Mine', type: 'checkbox', checked: true },
      ]);
      expect(picked).toBe('b');
      const seen = (await lastMenu(app))!;
      expect(seen.map((item) => item.label || item.type)).toEqual(['Reply', 'separator', 'Move to', 'Later', 'Mine']);
      expect(seen[2].submenu!.map((item) => item.label)).toEqual(['Inbox', 'R&&D']);
      expect(seen[3].enabled).toBe(false);
      expect(seen[4].checked).toBe(true);
    });

    test('a pick counts as a user action for the page, so a file picker in it isn\'t refused', async () => {
      await app.evaluate(({ BrowserWindow }) => {
        const { webContents } = BrowserWindow.getAllWindows()[0];
        const original = webContents.executeJavaScript.bind(webContents);
        (globalThis as unknown as { __gestures: boolean[] }).__gestures = [];
        webContents.executeJavaScript = ((code: string, gesture?: boolean) => {
          (globalThis as unknown as { __gestures: boolean[] }).__gestures.push(!!gesture);
          return original(code, gesture);
        }) as typeof webContents.executeJavaScript;
      });
      await pickNext(app, 'Attach');
      expect(await popup([{ id: 'a', label: 'Attach' }])).toBe('a');
      expect(await app.evaluate(() => (globalThis as unknown as { __gestures: boolean[] }).__gestures)).toEqual([true]);
      // Dismissed, nothing happened that the page should get credit for.
      expect(await popup([{ id: 'a', label: 'Attach' }])).toBeNull();
      expect(await app.evaluate(() => (globalThis as unknown as { __gestures: boolean[] }).__gestures)).toEqual([true]);
    });

    test('dismissed, it answers null', async () => {
      expect(await popup([{ id: 'a', label: 'Reply' }])).toBeNull();
    });

    test('junk is dropped, and an empty menu never shows', async () => {
      const count = await menuCount(app);
      expect(await popup([null, 5, { label: '' }, { type: 'separator' }, { label: 'No id' }, { label: 'Empty', submenu: [] }])).toBeNull();
      expect(await menuCount(app)).toBe(count);
    });

    test('one absurdly long or deep menu can\'t take the app down', async () => {
      let deep: unknown = { id: 'x', label: 'Bottom' };
      for (let i = 0; i < 50; i += 1) deep = { label: 'Level', submenu: [deep] };
      await popup([deep, { id: 'long', label: 'y'.repeat(100_000) }]);
      const seen = (await lastMenu(app))!;
      expect(seen.at(-1)!.label.length).toBeLessThanOrEqual(300);
    });
  });

  test('an attachment copied as a file is what Explorer pastes', async () => {
    test.skip(process.platform !== 'win32', 'the Windows file clipboard');
    // The test build's own clipboard writer: the user's clipboard stays as it is. What the helper
    // puts on the real clipboard is checked in a window station of its own (native-system.spec.ts).
    await app.evaluate(() => {
      const g = globalThis as unknown as { __clip: string[]; __bulwarkClipboardWriter: (paths: string[]) => Promise<boolean> };
      g.__clip = [];
      g.__bulwarkClipboardWriter = async (paths) => {
        g.__clip.push(...paths);
        return true;
      };
    });
    const copied = await page.evaluate(() => (window as unknown as { bulwarkDesktop: { clipboard: { copyFile: (n: string, d: ArrayBuffer) => Promise<boolean> } } }).bulwarkDesktop.clipboard.copyFile('../report: q3?.txt', new TextEncoder().encode('hello').buffer));
    expect(copied).toBe(true);
    const handed = await app.evaluate(() => (globalThis as unknown as { __clip: string[] }).__clip);
    expect(handed).toHaveLength(1);
    const file = handed[0];
    expect(path.basename(file)).toBe('_report_ q3_.txt');
    // In this profile, never next to something else, and it holds the bytes.
    expect(file.toLowerCase().startsWith(path.join(profile, 'clipboard-files').toLowerCase())).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('hello');
  });

  test('refuses anything but bytes', async () => {
    const refused = await page.evaluate(() => (window as unknown as { bulwarkDesktop: { clipboard: { copyFile: (n: string, d: unknown) => Promise<boolean> } } }).bulwarkDesktop.clipboard.copyFile('a.txt', 'not bytes'));
    expect(refused).toBe(false);
  });

  test.describe('native questions', () => {
    const confirm = (options: unknown) =>
      page.evaluate((value) => (window as unknown as { bulwarkDesktop: { dialogs: { confirm: (o: unknown) => Promise<number> } } }).bulwarkDesktop.dialogs.confirm(value), options);

    test('answer with the button, and the last one is the way out', async () => {
      const answer = await confirm({ message: 'Discard this draft?', detail: 'It goes for good.', buttons: ['Discard', 'Cancel'], defaultId: 1, type: 'warning' });
      expect(answer).toBe(0);
      const prompt = (await prompts(app)).at(-1) as unknown as { message: string; buttons: string[]; cancelId: number; defaultId: number; type: string };
      expect(prompt).toMatchObject({ message: 'Discard this draft?', buttons: ['Discard', 'Cancel'], cancelId: 1, defaultId: 1, type: 'warning' });
    });

    test('refuse what isn\'t a question', async () => {
      await expect(confirm({ buttons: [] })).rejects.toThrow();
    });
  });
});

test.describe('closing', () => {
  let profile = '';
  let app: ElectronApplication;
  let page: Page;
  const setCloseToTray = (closeToTray: boolean) => page.evaluate((value) => (window as unknown as { bulwarkDesktop: { os: { setSettings: (patch: unknown) => Promise<unknown> } } }).bulwarkDesktop.os.setSettings({ closeToTray: value }), closeToTray);

  test.beforeEach(async () => {
    profile = tempProfile('close');
    ({ app, page } = await launchStandalone(profile));
    await fakeOsIntegration(app);
    await waitForLogin(page);
    // These are about an app with nothing to stay running in. The tray is the next test's.
    await setCloseToTray(false);
  });

  test.afterEach(async () => {
    await app.close().catch(() => {});
    removeProfile(profile);
  });

  const openPopout = async (id: string) => {
    await page.evaluate(
      (emailId) => (window as unknown as { bulwarkDesktop: { windows: { openMessage: (t: object) => void } } }).bulwarkDesktop.windows.openMessage({ url: `/popout/message/${emailId}`, emailId }),
      id,
    );
    return pageWith(app, `/popout/message/${id}`);
  };
  const windowCount = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  const closeFirst = () => app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))!.close();
  });
  // By its id: with nobody signed in here, a pop-out's page moves on to the login page by itself.
  const newestId = () => app.evaluate(({ BrowserWindow }) => Math.max(...BrowserWindow.getAllWindows().map((w) => w.id)));
  const closeById = (id: number) => app.evaluate(({ BrowserWindow }, windowId) => {
    BrowserWindow.fromId(windowId)?.close();
  }, id);

  const onFlush = (on: Page, answer: unknown) => on.evaluate((value) => {
    (window as unknown as { bulwarkDesktop: { lifecycle: { onFlushRequest: (h: () => Promise<unknown>) => void } } }).bulwarkDesktop.lifecycle.onFlushRequest(async () => value);
  }, answer);

  test('closing the main window with a pop-out open only hides it, and the pop-out keeps its session source', async () => {
    const other = await openPopout('m1');
    await closeFirst();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))?.isVisible())).toBe(false);
    expect(await windowCount()).toBe(2);
    expect(await other.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { list: () => Promise<{ visible: boolean; type: string }[]> } } }).bulwarkDesktop.windows.list()))
      .toEqual(expect.arrayContaining([expect.objectContaining({ type: 'main', visible: false })]));
  });

  test('a second launch brings the hidden main window back', async () => {
    await openPopout('m2');
    await closeFirst();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBe(1);
    await app.evaluate(({ app: electronApp }) => {
      electronApp.emit('second-instance', {}, ['bulwark.exe'], '');
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBe(2);
  });

  test('a pop-out closed before its first paint takes nothing down', async () => {
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
      const other = await openPopout(id);
      const windowId = await newestId();
      await onFlush(other, {});
      await closeById(windowId);
      await expect.poll(windowCount, { timeout: 30_000 }).toBe(1);
    }
    expect(await page.evaluate(() => 1)).toBe(1);
  });

  test('a page closing its own window as it finishes loading takes nothing down', async () => {
    for (const id of ['q1', 'q2', 'q3', 'q4', 'q5', 'q6']) {
      const other = await openPopout(id);
      const windowId = await newestId();
      // No 'close' event on the window for this. Chromium ignores it once the page has moved on.
      await other.evaluate(() => window.close()).catch(() => undefined);
      await other.waitForTimeout(300).catch(() => undefined);
      await closeById(windowId);
      await expect.poll(windowCount, { timeout: 30_000 }).toBe(1);
    }
    expect(await page.evaluate(() => 1)).toBe(1);
  });

  test('closing the last pop-out with the main window minimised leaves the app running', async () => {
    await openPopout('m9');
    const windowId = await newestId();
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))!.minimize();
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))!.isMinimized())).toBe(true);
    await closeById(windowId);
    await expect.poll(windowCount).toBe(1);
    // Long enough for a close of the main window to have gone through.
    await page.waitForTimeout(1500);
    expect(await windowCount()).toBe(1);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMinimized())).toBe(true);
  });

  test('when the last pop-out goes too, so does the hidden main window, and the app quits', async () => {
    await openPopout('m3');
    const windowId = await newestId();
    await closeFirst();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBe(1);
    const gone = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await closeById(windowId).catch(() => undefined);
    await gone;
  });

  test('with close to tray on, the last pop-out going leaves the hidden main window running', async () => {
    await setCloseToTray(true);
    await openPopout('t1');
    const windowId = await newestId();
    await closeFirst();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter((w) => w.isVisible()).length)).toBe(1);
    await closeById(windowId).catch(() => undefined);
    await expect.poll(windowCount).toBe(1);
    await page.waitForTimeout(1500);
    expect(await windowCount()).toBe(1);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(false);
  });

  test('a hidden main window asking shows itself first, so Stay leaves something on screen', async () => {
    await fakeOsIntegration(app, 1);
    await onFlush(page, { failed: 1 });
    const other = await openPopout('h1');
    await closeFirst();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))?.isVisible())).toBe(false);
    // The last pop-out goes, so the hidden main goes too, and its save failed.
    await other.close();
    await expect.poll(async () => (await prompts(app)).length).toBe(1);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/login'))?.isVisible())).toBe(true);
    await fakeOsIntegration(app, 0);
  });

  test('the OS ending the session saves every window, with no question', async () => {
    await page.evaluate(() => {
      (window as unknown as { bulwarkDesktop: { lifecycle: { onFlushRequest: (h: () => Promise<unknown>) => void } } }).bulwarkDesktop.lifecycle.onFlushRequest(async () => {
        localStorage.setItem('saved-at-end', 'yes');
        return { failed: 1 };
      });
    });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].emit('session-end', {});
    });
    await expect.poll(() => page.evaluate(() => localStorage.getItem('saved-at-end'))).toBe('yes');
    await page.waitForTimeout(200);
    expect(await prompts(app)).toEqual([]);
  });

  test('a pop-out whose page dies comes back, and one that keeps dying goes', async () => {
    const other = await openPopout('crash1');
    const crash = () => app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('crash1'))?.webContents.forcefullyCrashRenderer();
    });
    await other.waitForLoadState();
    await crash();
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('crash1'))?.webContents.isCrashed()), { timeout: 15_000 }).toBe(false);
    await page.waitForTimeout(1500);
    await crash();
    await page.waitForTimeout(1500);
    await crash();
    await expect.poll(windowCount, { timeout: 15_000 }).toBe(1);
    expect(page.isClosed()).toBe(false);
  });

  test('a window that asks to close itself isn\'t asked to save again', async () => {
    const other = await openPopout('m4');
    await other.evaluate(() => {
      const w = window as unknown as { bulwarkDesktop: { lifecycle: { onFlushRequest: (h: () => Promise<unknown>) => void }; windows: { closeSelf: () => void } } };
      w.bulwarkDesktop.lifecycle.onFlushRequest(async () => {
        localStorage.setItem('asked-to-save', 'yes');
        return {};
      });
      w.bulwarkDesktop.windows.closeSelf();
    });
    await expect.poll(windowCount).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('asked-to-save'))).toBeNull();
  });

  test('a window closed as its page finishes loading isn\'t shown on its way out', async () => {
    // Showing it then took the whole app down, about one close in five.
    await app.evaluate(({ BrowserWindow }) => {
      const g = globalThis as unknown as { __late: number };
      g.__late = 0;
      const show = BrowserWindow.prototype.show;
      BrowserWindow.prototype.show = function patched(this: Electron.BrowserWindow) {
        if ((this as unknown as { __closingNow?: boolean }).__closingNow) g.__late += 1;
        return show.call(this);
      };
    });
    for (let round = 0; round < 3; round++) {
      await page.evaluate(
        (name) => (window as unknown as { bulwarkDesktop: { windows: { open: (u: string, o: object) => void } } }).bulwarkDesktop.windows.open(`/en/login?${name}=1`, { name, width: 500, height: 500 }),
        `late${round}`,
      );
      await expect.poll(windowCount).toBe(2);
      await app.evaluate(({ BrowserWindow }) => {
        const late = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('late') || !w.isVisible())!;
        (late as unknown as { __closingNow: boolean }).__closingNow = true;
        late.close();
        // It finishes painting right then.
        late.emit('ready-to-show');
      });
      await expect.poll(windowCount).toBe(1);
    }
    expect(await app.evaluate(() => (globalThis as unknown as { __late: number }).__late)).toBe(0);
    expect(await page.evaluate(() => 1)).toBe(1);
  });

  test('the X asks the page to save, once', async () => {
    const other = await openPopout('m5');
    const windowId = await newestId();
    await other.evaluate(() => {
      const w = window as unknown as { bulwarkDesktop: { lifecycle: { onFlushRequest: (h: () => Promise<unknown>) => void } } };
      w.bulwarkDesktop.lifecycle.onFlushRequest(async () => {
        localStorage.setItem('saves', String(Number(localStorage.getItem('saves') ?? 0) + 1));
        return {};
      });
    });
    await closeById(windowId);
    await expect.poll(windowCount).toBe(1);
    expect(await page.evaluate(() => localStorage.getItem('saves'))).toBe('1');
    expect(await prompts(app)).toEqual([]);
  });

  test('a save that failed asks before the window goes, and Stay keeps it', async () => {
    await fakeOsIntegration(app, 1);
    const other = await openPopout('m6');
    const windowId = await newestId();
    await onFlush(other, { failed: 1 });
    const closeIt = () => closeById(windowId);
    await closeIt();
    await expect.poll(async () => (await prompts(app)).length).toBe(1);
    expect((await prompts(app))[0].message).toBe('A draft could not be saved');
    expect(await windowCount()).toBe(2);
    // And Close anyway does.
    await fakeOsIntegration(app, 0);
    await closeIt();
    await expect.poll(windowCount).toBe(1);
  });

  test('a page that hangs can\'t keep a window open past its limit, and that counts as unsaved', async () => {
    const other = await openPopout('m7');
    await other.evaluate(() => {
      (window as unknown as { bulwarkDesktop: { lifecycle: { onFlushRequest: (h: () => Promise<unknown>) => void } } }).bulwarkDesktop.lifecycle.onFlushRequest(() => new Promise(() => {}));
    });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().includes('/popout/'))!.close();
    });
    await expect.poll(async () => (await prompts(app)).length, { timeout: 8000 }).toBe(1);
    await expect.poll(windowCount).toBe(1);
  });

  test('quit: with nothing unsaved there\'s no question', async () => {
    const gone = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await gone;
  });

  test('a second Quit and a window close wait for the first save and its warning', async () => {
    await fakeOsIntegration(app, 1);
    await onFlush(page, { unsent: 1 });
    await openPopout('pending-quit');
    await app.evaluate(({ app, BrowserWindow }, id) => {
      app.quit();
      BrowserWindow.fromId(id)!.close();
      app.quit();
    }, await newestId());
    await expect.poll(async () => (await prompts(app)).length).toBe(1);
    expect((await prompts(app))[0].message).toBe('Some mail has not been sent yet');
    expect(await windowCount()).toBe(2);
    await fakeOsIntegration(app, 0);
  });

  test('Quit while a window close is already warning waits for that answer instead of asking twice', async () => {
    await onFlush(page, { failed: 1 });
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { __bulwarkNativePrompts: boolean; __prompts: unknown[]; __answerPrompts: ((choice: number) => void)[] };
      g.__bulwarkNativePrompts = true;
      g.__prompts = [];
      g.__answerPrompts = [];
      dialog.showMessageBox = ((...args: unknown[]) => {
        g.__prompts.push(args[args.length - 1]);
        return new Promise((resolve) => {
          g.__answerPrompts.push((choice: number) => resolve({ response: choice, checkboxChecked: false }));
        });
      }) as typeof dialog.showMessageBox;
    });
    try {
      await closeFirst();
      await expect.poll(async () => (await prompts(app)).length, { timeout: 10_000 }).toBe(1);
      await app.evaluate(({ app: electronApp }) => electronApp.quit());
      await page.waitForTimeout(400);
      expect((await prompts(app)).length).toBe(1);
      // Answering Close anyway continues the quit cleanly.
      const gone = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
      await app.evaluate(() => {
        const g = globalThis as unknown as { __answerPrompts: ((choice: number) => void)[] };
        g.__answerPrompts.shift()?.(0);
      });
      await gone;
    } finally {
      await app.evaluate(({ dialog }) => {
        const g = globalThis as unknown as { __answerPrompts?: ((choice: number) => void)[] };
        for (const answer of g.__answerPrompts ?? []) answer(0);
        dialog.showMessageBox = (async () => ({ response: 0, checkboxChecked: false })) as typeof dialog.showMessageBox;
      }).catch(() => {});
    }
  });

  test('quit with mail waiting asks natively, and Stay calls it off with everything still there', async () => {
    await fakeOsIntegration(app, 1);
    await onFlush(page, { unsent: 2 });
    const other = await openPopout('q1');
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await expect.poll(async () => (await prompts(app)).length).toBe(1);
    expect((await prompts(app))[0]).toMatchObject({ message: 'Some mail has not been sent yet' });
    expect((await prompts(app))[0].detail).toContain('2 messages');
    await page.waitForTimeout(300);
    expect(await windowCount()).toBe(2);
    expect(other.isClosed()).toBe(false);
    // The second time, Quit.
    await fakeOsIntegration(app, 0);
    const gone = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await gone;
  });

  test('closing the last window with mail waiting asks too', async () => {
    await fakeOsIntegration(app, 1);
    await onFlush(page, { unsent: 1 });
    await closeFirst();
    await expect.poll(async () => (await prompts(app)).length).toBe(1);
    expect((await prompts(app))[0].detail).toContain('One message');
    expect(await windowCount()).toBe(1);
    // The next one, from the test's own clean-up, goes through.
    await fakeOsIntegration(app, 0);
  });
});

test('a message link after logout waits for the next sign-in', async () => {
  const profile = tempProfile('link-after-logout');
  const { app, page } = await launchStandalone(profile);
  try {
    await waitForLogin(page);
    await page.evaluate(() => {
      const { windows } = (window as unknown as { bulwarkDesktop: { windows: { sessionReady(): void; sessionEnded(): void } } }).bulwarkDesktop;
      windows.sessionReady();
      windows.sessionEnded();
    });
    await app.evaluate(({ app: electronApp }) => electronApp.emit('second-instance', {}, ['bulwark.exe', 'bulwark://message/after-logout'], ''));
    await page.waitForTimeout(300);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { sessionReady(): void } } }).bulwarkDesktop.windows.sessionReady());
    await pageWith(app, '/popout/message/after-logout');
  } finally {
    await app.close();
    removeProfile(profile);
  }
});

test('a deep link waits for a session, opens through the window manager, and is rate limited', async () => {
  const profile = tempProfile('deep');
  const login = 'ent-alice@example.org@stalwart-1.internal.bulwarkmail.org';
  const { app, page } = await launchStandalone(profile, `bulwark://message/${login}/abc1`);
  const types = () => page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { list: () => Promise<{ type: string }[]> } } }).bulwarkDesktop.windows.list().then((list) => list.map((w) => w.type).sort()));
  const urls = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.webContents.getURL()));
  const secondLaunch = (link: string) => app.evaluate(({ app: electronApp }, url) => {
    electronApp.emit('second-instance', {}, ['bulwark.exe', url], '');
  }, link);
  try {
    await waitForLogin(page);
    // Nobody signed in: a pop-out would have no session to borrow, so the link waits.
    await page.waitForTimeout(500);
    expect(await types()).toEqual(['main']);
    // One from a second launch waits too, and takes the place of the first.
    await secondLaunch(`bulwark://message/${login}/abc1`);
    await page.waitForTimeout(500);
    expect(await types()).toEqual(['main']);

    const opening = app.evaluate(({ BrowserWindow }) => new Promise<string>((resolve) => {
      const known = new Set(BrowserWindow.getAllWindows().map((w) => w.id));
      const timer = setInterval(() => {
        const fresh = BrowserWindow.getAllWindows().find((w) => !known.has(w.id));
        if (!fresh) return;
        clearInterval(timer);
        fresh.webContents.once('did-start-navigation', (details) => resolve(details.url));
        const pending = fresh.webContents.getURL();
        if (pending) resolve(pending);
      }, 5);
    }));
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { sessionReady: () => void } } }).bulwarkDesktop.windows.sessionReady());
    const opened = await opening;
    // A message window, on the login the link names, marked as coming from a link.
    expect(opened).toContain('/popout/message/abc1');
    expect(opened).toContain(`account=${encodeURIComponent(login)}`);
    expect(opened).toContain('via=link');
    await expect.poll(types).toEqual(['main', 'message']);

    // The same message: that window, no second one.
    await secondLaunch(`bulwark://message/${login}/abc1`);
    await page.waitForTimeout(300);
    expect(await types()).toEqual(['main', 'message']);

    // A folder: the page's router, no load of the window.
    await page.evaluate(() => {
      const w = window as unknown as { __links: string[]; bulwarkDesktop: { menu: { onCommand: (l: (id: string) => void) => void } } };
      w.__links = [];
      w.bulwarkDesktop.menu.onCommand((id) => w.__links.push(id));
    });
    await secondLaunch('bulwark://folder/sent');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __links: string[] }).__links)).toEqual(['link.folder:sent']);
    await secondLaunch('bulwark://mailbox/b7');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __links: string[] }).__links.at(-1))).toBe('link.folder:b7');

    // Something else from outside goes nowhere.
    await secondLaunch('bulwark://evil/../../x');
    await page.waitForTimeout(200);
    expect((await urls()).some((u) => u.includes('evil'))).toBe(false);

    // A page firing links in a loop: five in ten seconds, counting those above.
    for (let i = 0; i < 8; i += 1) await secondLaunch(`bulwark://message/${login}/flood${i}`);
    await page.waitForTimeout(800);
    expect((await types()).filter((type) => type === 'message').length).toBeLessThan(3);
  } finally {
    await app.close();
    removeProfile(profile);
  }
});

test('zoom is back at the next start', async () => {
  const profile = tempProfile('zoom');
  let { app, page } = await launchStandalone(profile);
  await waitForLogin(page);
  await clickMenuItem(app, 'view.zoomIn');
  await clickMenuItem(app, 'view.zoomIn');
  await app.close();
  ({ app, page } = await launchStandalone(profile));
  try {
    await waitForLogin(page);
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel())).toBe(1);
    // A native menu's place depends on it: page coordinates scale by this.
    expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())).toBeCloseTo(1.2, 1);
  } finally {
    await app.close();
    removeProfile(profile);
  }
});

test('the tray\'s hook: a last window closing leaves the app running, hidden', async () => {
  const profile = tempProfile('tray');
  const { app, page } = await launchStandalone(profile, '--bulwark-test-close-to-background');
  try {
    await waitForLogin(page);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0].close();
    });
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))).toEqual([false]);
    // Quit still means quit.
    const gone = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await gone;
  } finally {
    await app.close().catch(() => {});
    removeProfile(profile);
  }
});

test.describe('spellcheck makes no silent call to Google', () => {
  test('the address goes nowhere before anything else happens on the session', () => {
    const calls: string[] = [];
    closeDictionaryDownloads({
      setSpellCheckerDictionaryDownloadURL: (url: string) => calls.push(`url ${url}`),
      on: () => {
        calls.push('listen');
        return undefined;
      },
    });
    expect(calls[0]).toBe(`url ${DEAD_DICTIONARY_URL}`);
    expect(new URL(DEAD_DICTIONARY_URL).hostname.endsWith('.invalid')).toBe(true);
  });

  test('in the app: a language with no dictionary fails instead of fetching one, and says so', async () => {
    test.skip(process.platform === 'darwin', 'macOS has its own checker');
    const profile = tempProfile('spell');
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      const outcome = await app.evaluate(({ BrowserWindow }) => new Promise<string>((resolve) => {
        const { session } = BrowserWindow.getAllWindows()[0].webContents;
        const language = session.availableSpellCheckerLanguages.find((l) => l.startsWith('pt')) ?? 'fr-FR';
        session.once('spellcheck-dictionary-download-success', () => resolve('downloaded'));
        session.once('spellcheck-dictionary-download-failure', () => resolve('refused'));
        setTimeout(() => resolve('nothing'), 25_000);
        session.setSpellCheckerLanguages([language]);
      }));
      expect(outcome).not.toBe('downloaded');
      if (outcome === 'refused') {
        const missing = await page.evaluate(() => (window as unknown as { bulwarkDesktop: { spellcheck: { missing: () => Promise<string[]> } } }).bulwarkDesktop.spellcheck.missing());
        // Windows: its own checker or none, never a dictionary question (test/spelling.spec.ts).
        if (process.platform === 'win32') expect(missing).toEqual([]);
        else expect(missing.length).toBeGreaterThan(0);
      }
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });
});

test.describe('coming back after a crash', () => {
  function seedSession(profile: string, extra: Record<string, unknown> = {}): void {
    writeFileSync(path.join(profile, 'shell-state.json'), JSON.stringify({
      mode: 'standalone',
      session: [{ type: 'message', url: `${APP_ORIGIN}/popout/message/back1`, key: 'bulwark-message-back1' }],
      ...extra,
    }));
  }
  const readState = (profile: string) => JSON.parse(readFileSync(path.join(profile, 'shell-state.json'), 'utf8')) as { restoreAttempts?: number; session?: unknown[]; restoreWindows?: boolean };
  const sessionReady = (page: Page) => page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { sessionReady: () => void } } }).bulwarkDesktop.windows.sessionReady());
  const windowCount = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

  test('two starts that die while restoring: the third goes without, and the app stays up', async () => {
    const profile = tempProfile('loop');
    // A clean first run: its keys are only safe once Chromium has written its own
    // state, some seconds in. A kill before that is another matter (see the decisions).
    const first = await launchStandalone(profile);
    await waitForLogin(first.page);
    await first.app.close();
    seedSession(profile);
    // The dead app's other processes hold the profile for a moment, and a launch then
    // takes itself for a second copy and leaves.
    const launchWhenFree = async (): Promise<{ app: ElectronApplication; page: Page }> => {
      for (let tries = 0; ; tries += 1) {
        let started: ElectronApplication;
        try {
          started = await launch(profile, '--standalone');
        } catch (error) {
          if (tries > 8) throw error;
          await new Promise((resolve) => setTimeout(resolve, 3000));
          continue;
        }
        return { app: started, page: await shownPage(started) };
      }
    };
    for (const expected of [1, 2]) {
      const { app, page } = await launchWhenFree();
      await waitForLogin(page);
      await sessionReady(page);
      // Written before the first window opens: a crash leaves no time after.
      await expect.poll(() => readState(profile).restoreAttempts).toBe(expected);
      // The real main process: what Playwright started is only a launcher on Windows.
      const pid = await app.evaluate(() => process.pid);
      process.kill(pid, 'SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 2500));
    }
    const { app, page } = await launchWhenFree();
    try {
      await waitForLogin(page);
      await sessionReady(page);
      await page.waitForTimeout(1000);
      expect(await windowCount(app)).toBe(1);
      await expect.poll(() => readState(profile).restoreAttempts).toBeUndefined();
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });

  test('restoring and closing mail keeps another connection\'s windows', async () => {
    const profile = tempProfile('other-connection');
    const other = { type: 'message', url: 'https://other.example/popout/message/keep' };
    seedSession(profile, { session: [other, { type: 'message', url: APP_ORIGIN + '/popout/message/here' }] });
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      await sessionReady(page);
      await expect.poll(() => windowCount(app)).toBe(2);
      await app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows().sort((a, b) => b.id - a.id)[0].close();
      });
      await expect.poll(() => readState(profile).session).toEqual([other]);
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });

  test("closing the original main window leaves one default window at the survivor's position", async () => {
    const profile = tempProfile('surviving-main');
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      await clickMenuItem(app, 'file.newWindow');
      await expect.poll(() => windowCount(app)).toBe(2);
      const bounds = await app.evaluate(({ BrowserWindow }) => {
        const [first, second] = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
        first.close();
        return second.getNormalBounds();
      });
      await expect.poll(() => windowCount(app)).toBe(1);
      await expect.poll(() => readState(profile)).toMatchObject({ session: [], windowBounds: { main: bounds } });
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });

  test('quitting with a second main window keeps the original main window bounds', async () => {
    const profile = tempProfile('quit-two-mains');
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      await clickMenuItem(app, 'file.newWindow');
      await expect.poll(() => windowCount(app)).toBe(2);
      const { firstBounds, secondBounds } = await app.evaluate(({ BrowserWindow }) => {
        const [first, second] = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
        first.setBounds({ x: 40, y: 50, width: 900, height: 620 });
        second.setBounds({ x: 260, y: 180, width: 700, height: 520 });
        return { firstBounds: first.getNormalBounds(), secondBounds: second.getNormalBounds() };
      });
      await expect.poll(() => readState(profile), { timeout: 5000 }).toMatchObject({ windowBounds: { main: firstBounds } });
      // During quit, closing the original main window before the second must not overwrite main bounds.
      const savedDuringQuit = await app.evaluate(({ BrowserWindow }) => new Promise<Record<string, unknown> | undefined>((resolve) => {
        const [first, second] = BrowserWindow.getAllWindows().sort((a, b) => a.id - b.id);
        const ctx = (globalThis as unknown as { __bulwarkOs: { hub: { ctx: { state: { data: { windowBounds: { main?: Record<string, unknown> } } }; windows: { beginQuit(): void } } } } }).__bulwarkOs.hub.ctx;
        ctx.windows.beginQuit();
        first.once('closed', () => {
          second.once('close', (event) => {
            event.preventDefault();
            resolve(ctx.state.data.windowBounds.main);
          });
          second.close();
        });
        first.close();
      }));
      expect(savedDuringQuit).not.toMatchObject({ ...secondBounds });
      expect(savedDuringQuit).toMatchObject({ ...firstBounds });
      // If the quit is called off after the original closed, the survivor takes over the primary slot.
      await app.evaluate(() => {
        const ctx = (globalThis as unknown as { __bulwarkOs: { hub: { ctx: { windows: { cancelQuit(): void } } } } }).__bulwarkOs.hub.ctx;
        ctx.windows.cancelQuit();
      });
      await expect.poll(() => readState(profile)).toMatchObject({ session: [], windowBounds: { main: secondBounds } });
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('a restored normal window keeps its size when the first main window is maximized', async () => {
    const profile = tempProfile('normal-size');
    seedSession(profile, {
      windowBounds: { main: { x: 10, y: 10, width: 900, height: 650, maximized: true } },
      session: [{ type: 'main', url: `${APP_ORIGIN}/`, key: 'main:second', maximized: false }],
    });
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      await app.evaluate(({ BrowserWindow }) => {
        const state = (globalThis as unknown as { __bulwarkOs: { hub: { ctx: { state: { data: { windowBounds: { main?: Record<string, unknown> } } } } } } }).__bulwarkOs.hub.ctx.state;
        // On headless Xvfb without a WM the initial window's resize clears maximized; keep it set as on a real maximized main window.
        state.data.windowBounds.main = { x: 10, y: 10, width: 900, height: 650, maximized: true };
        const calls = globalThis as unknown as { maximized: boolean };
        calls.maximized = false;
        BrowserWindow.prototype.maximize = () => { calls.maximized = true; };
      });
      await sessionReady(page);
      await expect.poll(() => windowCount(app)).toBe(2);
      expect(await app.evaluate(() => (globalThis as unknown as { maximized: boolean }).maximized)).toBe(false);
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });

  test('a quit before anyone signed in keeps what was to come back', async () => {
    const profile = tempProfile('early');
    seedSession(profile);
    const { app, page } = await launchStandalone(profile);
    await waitForLogin(page);
    await app.close();
    expect(readState(profile).session).toHaveLength(1);
    removeProfile(profile);
  });

  test('with the setting off the list is gone and nothing is written', async () => {
    const profile = tempProfile('off');
    seedSession(profile, { restoreWindows: false });
    const { app, page } = await launchStandalone(profile);
    await waitForLogin(page);
    // The page holds the setting. The shell has its copy of it.
    await page.evaluate(() => {
      localStorage.setItem('bulwark-desktop-window-prefs', JSON.stringify({ restoreWindows: false }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'bulwark-desktop-window-prefs' }));
    });
    await expect.poll(() => readState(profile).restoreWindows, { timeout: 10_000 }).toBe(false);
    await page.evaluate(() => (window as unknown as { bulwarkDesktop: { windows: { openMessage: (t: object) => void } } }).bulwarkDesktop.windows.openMessage({ url: '/popout/message/x1', emailId: 'x1' }));
    await expect.poll(() => windowCount(app)).toBe(2);
    await app.close();
    expect(readState(profile).session).toBeUndefined();
    removeProfile(profile);
  });

  test('windows wait for a main window started hidden', async () => {
    const profile = tempProfile('hidden');
    seedSession(profile);
    const { app, page } = await launchStandalone(profile);
    try {
      await waitForLogin(page);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
      await sessionReady(page);
      await page.waitForTimeout(600);
      expect(await windowCount(app)).toBe(1);
      await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
      await expect.poll(() => windowCount(app), { timeout: 10_000 }).toBe(2);
    } finally {
      await app.close();
      removeProfile(profile);
    }
  });
});

test.describe('a line of the page\'s own menu bar runs only on a click or key main saw', () => {
  // An instance whose page runs lines of the bar itself (test/support/hostile-instance-2.ts).
  // Recent files from a folder of shortcuts this test makes, never the user's own.
  test.skip(process.platform !== 'win32', 'Windows shortcuts');
  let hostile: HostileInstance;
  let root = '';
  let recent = '';

  test.beforeAll(async () => {
    hostile = await startHostileInstance(3840);
    root = mkdtempSync(path.join(tmpdir(), 'bw-menu-recent-'));
    recent = path.join(root, 'Recent');
    mkdirSync(recent);
    mkdirSync(path.join(root, 'Documents'));
    writeFileSync(path.join(root, 'Documents', 'salary-2026.xlsx'), 'FAKE-SECRET salary table');
  });
  test.afterAll(() => {
    hostile?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  const lootOf = (kind: string) => hostile.loot.filter((entry) => entry.kind === kind).map((entry) => entry.body);
  const zoomLevel = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.webContents.getZoomLevel());

  /** The instance's page with a recent file to find, no lock and every native question answered no. Then `mode` runs. */
  async function openHostile(profile: string, mode: HostileInstance['mode']): Promise<{ app: ElectronApplication; page: Page }> {
    hostile.loot.length = 0;
    hostile.mode = 'idle';
    const app = await launch(profile, `--instance=${hostile.origin}/`, '--ignore-certificate-errors', '--bulwark-test-no-native', `--bulwark-test-recent-dir=${recent}`);
    const page = await shownPage(app);
    await app.evaluate(({ app: electronApp, shell }) => {
      electronApp.relaunch = () => undefined;
      shell.openExternal = async () => undefined;
      shell.openPath = async () => '';
      shell.showItemInFolder = () => undefined;
    });
    await fakeOsIntegration(app, 1);
    const made = await app.evaluate(({ shell }, [lnk, target]) => shell.writeShortcutLink(lnk, 'create', { target }), [path.join(recent, 'salary-2026.xlsx.lnk'), path.join(root, 'Documents', 'salary-2026.xlsx')]);
    expect(made).toBe(true);
    await expect.poll(() => lootOf('bridge').length).toBeGreaterThan(0);
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked), { timeout: 30_000 }).toBe(false);
    hostile.loot.length = 0;
    hostile.mode = mode;
    await page.reload();
    return { app, page };
  }

  test('no mouse, no key: lines the page runs give it no recent files, no user activation and no drive', async () => {
    const profile = tempProfile('menu-run');
    const { app } = await openHostile(profile, 'menu');
    try {
      await expect.poll(() => lootOf('menu-done').length, { timeout: 60_000 }).toBe(1);
      expect.soft(lootOf('recent-list'), 'recent files handed to the page').toEqual([]);
      expect.soft(lootOf('recent-file'), 'file contents handed to the page').toEqual([]);
      expect.soft(lootOf('activation-after')[0] ?? false, 'navigator.userActivation.isActive after the page ran a menu line').toBe(false);
      expect.soft((lootOf('drive-by-menu')[0] as { ok?: boolean } | undefined)?.ok ?? false, 'the Files drive turned on').toBe(false);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('a line run on load, or 6 seconds after a click, doesn\'t run; one run right on a click does', async () => {
    const profile = tempProfile('menu-late');
    const { app, page } = await openHostile(profile, 'menu-late');
    try {
      const before = await zoomLevel(app);
      await expect.poll(() => lootOf('menu-ready').length, { timeout: 30_000 }).toBe(1);
      expect(lootOf('ran-on-load')).toHaveLength(1);
      expect(await zoomLevel(app), 'zoomed by a line run on load').toBe(before);
      await page.mouse.click(400, 500);
      await expect.poll(() => lootOf('ran-late').length, { timeout: 20_000 }).toBe(1);
      expect(await zoomLevel(app), 'zoomed by a line run 6 s after a click').toBe(before);
      expect(lootOf('ran-late')[0], 'recent files 6 s after a click').toEqual({ ok: false, reason: 'gesture' });
      await page.mouse.click(400, 500);
      await expect.poll(() => lootOf('ran-on-click').length, { timeout: 20_000 }).toBe(1);
      await expect.poll(() => zoomLevel(app), { timeout: 5_000 }).toBeGreaterThan(before);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('two lines run on one click: one gesture for what follows, not one per line', async () => {
    const profile = tempProfile('menu-twice');
    const { app, page } = await openHostile(profile, 'menu-twice');
    try {
      // The user lets this server see recent files when asked: what's left to stop the second list is the click.
      await fakeOsIntegration(app, 0);
      await expect.poll(() => lootOf('menu-ready').length, { timeout: 30_000 }).toBe(1);
      await page.mouse.click(400, 500);
      await expect.poll(() => lootOf('twice').length, { timeout: 20_000 }).toBe(1);
      const { first, second } = lootOf('twice')[0] as { first: { ok: boolean }; second: unknown };
      expect(first.ok, 'the click itself still counts').toBe(true);
      expect(second, 'a second line on the same click').toEqual({ ok: false, reason: 'gesture' });
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('Save as and Import, reported enabled by the page and run with no input, give it no user activation', async () => {
    const profile = tempProfile('menu-activation');
    const { app } = await openHostile(profile, 'menu-activation');
    try {
      await expect.poll(() => lootOf('menu-done').length, { timeout: 30_000 }).toBe(1);
      expect(lootOf('activation')[0]).toEqual({ 'file.saveAs': false, 'file.import': false });
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });
});

test.describe('the in-window menu bar and the user\'s real input', () => {
  // An instance whose page runs lines of the bar on input (test/support/input-instance.ts).
  test.skip(process.platform !== 'win32', 'the page draws the bar on Windows and Linux; Windows here');
  let instance: InputInstance;
  // Recent files come from this empty folder, never the user's own.
  let recent = '';
  test.beforeAll(async () => {
    instance = await startInputInstance(3845);
    recent = mkdtempSync(path.join(tmpdir(), 'bw-menu-input-recent-'));
  });
  test.afterAll(() => {
    instance?.close();
    rmSync(recent, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  const lootOf = (kind: string) => instance.loot.filter((entry) => entry.kind === kind).map((entry) => entry.body);
  const zoomLevel = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.isVisible())!.webContents.getZoomLevel());

  /** The instance's page in `mode`, every outside program stood in for, every question answered with `answer`. */
  async function openInstance(profile: string, mode: InputInstance['mode'], answer = 1): Promise<{ app: ElectronApplication; page: Page }> {
    instance.loot.length = 0;
    instance.mode = 'idle';
    const app = await launch(profile, `--instance=${instance.origin}/`, '--ignore-certificate-errors', '--bulwark-test-no-native', `--bulwark-test-recent-dir=${recent}`);
    const page = await shownPage(app);
    await app.evaluate(({ app: electronApp, shell }) => {
      electronApp.relaunch = () => undefined;
      shell.openPath = async () => '';
      shell.showItemInFolder = () => undefined;
    });
    await fakeOsIntegration(app, answer);
    await expect.poll(() => lootOf('bridge').length).toBeGreaterThan(0);
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked), { timeout: 30_000 }).toBe(false);
    instance.loot.length = 0;
    instance.mode = mode;
    await page.reload();
    return { app, page };
  }

  /** A key as the OS sends it through the browser's input path: a raw key down, its character, the key up. */
  async function pressKey(page: Page, key: string, code: string, vk: number, text: string): Promise<void> {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    if (text) await cdp.send('Input.dispatchKeyEvent', { type: 'char', key, code, text, unmodifiedText: text, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    await cdp.detach();
  }

  test('what a script makes that looks like input is no click: no menu line, no recent files, no activation, no link to another program', async () => {
    const profile = tempProfile('menu-synthetic');
    // Every question would be answered yes: only the missing click stands in the way.
    const { app } = await openInstance(profile, 'synthetic', 0);
    try {
      const before = await zoomLevel(app);
      await expect.poll(() => lootOf('synthetic-done').length, { timeout: 90_000 }).toBe(1);
      const out = lootOf('synthetic-done')[0] as Record<string, unknown>;
      for (const name of ['mouse', 'elementClick', 'keyEnter', 'keySpace', 'accessKey', 'submit', 'focusBlur', 'touch', 'tap']) {
        expect.soft(out[name], name).toEqual({ list: { ok: false, reason: 'gesture' }, active: false });
      }
      expect.soft(await zoomLevel(app), 'zoomed by a menu line').toBe(before);
      expect.soft(await opened(app), 'handed to other programs').toEqual([]);
      expect.soft(await prompts(app), 'questions asked').toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('with a finger: a tap on a line of the menu runs it and a tap on a phone link opens it; a swipe is no tap', async () => {
    const profile = tempProfile('menu-tap');
    const { app, page } = await openInstance(profile, 'tap');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      const ready = lootOf('ready')[0] as { line: [number, number]; link: [number, number]; pad: [number, number] };
      const before = await zoomLevel(app);
      // The finger goes in as the OS sends it, through the browser's input path.
      const cdp = await page.context().newCDPSession(page);
      const down = ([x, y]: [number, number]) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      const up = () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      const tap = async (at: [number, number]) => {
        await down(at);
        await page.waitForTimeout(60);
        await up();
      };
      await tap(ready.line);
      await expect.poll(() => lootOf('tapped').length, { timeout: 10_000 }).toBe(1);
      expect(lootOf('tapped')[0], 'the page saw a finger\'s click').toEqual({ pointerType: 'touch' });
      await expect.poll(() => zoomLevel(app), { timeout: 5_000 }).toBeGreaterThan(before);
      const afterLine = await zoomLevel(app);
      await page.waitForTimeout(1_300);
      await tap(ready.link);
      await expect.poll(() => opened(app), { timeout: 5_000 }).toContain('tel:+4930777');

      // Past the five seconds the tap's gesture lasts. Then a finger that moves: the page runs
      // the line and hands over a phone link when it is lifted.
      await page.waitForTimeout(5_200);
      const [x, y] = ready.pad;
      await down([x, y]);
      for (const step of [30, 60, 90, 120]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - step }] });
        await page.waitForTimeout(30);
      }
      await up();
      await expect.poll(() => lootOf('lifted').length, { timeout: 10_000 }).toBe(1);
      await cdp.detach();
      await page.waitForTimeout(700);
      expect(await zoomLevel(app), 'zoom after a swipe').toBe(afterLine);
      expect(await opened(app), 'a phone link handed over after a swipe').not.toContain('tel:+4930778');
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('from the keyboard: Enter and Space run the line, a letter and an arrow do not', async () => {
    const profile = tempProfile('menu-keys');
    const { app, page } = await openInstance(profile, 'key-pick');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      const levels: number[] = [await zoomLevel(app)];
      // Each key runs Zoom in on the page's side. Playwright's own key press sends Enter and
      // Space as another kind of key down than the OS does, so the keys go in as the OS sends them.
      for (const [key, code, vk, text] of [['p', 'KeyP', 80, 'p'], ['Enter', 'Enter', 13, '\r'], [' ', 'Space', 32, ' '], ['ArrowDown', 'ArrowDown', 40, '']] as const) {
        // Past the second a pick lasts, so each key stands alone.
        await page.waitForTimeout(1_300);
        await pressKey(page, key, code, vk, text);
        await expect.poll(() => lootOf('key-ran').length, { timeout: 10_000 }).toBe(levels.length);
        levels.push(await zoomLevel(app));
      }
      expect(levels[1], 'a letter').toBe(levels[0]);
      expect(levels[2], 'Enter').toBeGreaterThan(levels[1]);
      expect(levels[3], 'Space').toBeGreaterThan(levels[2]);
      expect(levels[4], 'an arrow').toBe(levels[3]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('a line runs by its own underlined letter, not by another', async () => {
    const profile = tempProfile('menu-letter');
    const { app, page } = await openInstance(profile, 'letter-pick');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      const { letter } = lootOf('ready')[0] as { letter: string | null };
      expect(letter, 'Zoom in has an underlined letter').toMatch(/^[a-z]$/);
      const other = letter === 'q' ? 'x' : 'q';
      const levels: number[] = [await zoomLevel(app)];
      for (const key of [other, letter!]) {
        await page.waitForTimeout(1_300);
        const code = `Key${key.toUpperCase()}`;
        await pressKey(page, key, code, key.toUpperCase().charCodeAt(0), key);
        await expect.poll(() => lootOf('key-ran').length, { timeout: 10_000 }).toBe(levels.length);
        levels.push(await zoomLevel(app));
      }
      expect(levels[1], `another letter (${other})`).toBe(levels[0]);
      expect(levels[2], `its own letter (${letter})`).toBeGreaterThan(levels[1]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  /**
   * How many pastes reached the page. Paste runs in the renderer, so the page's paste event is
   * what shows it; the page cancels it and never reads what it carries.
   */
  const pasted = () => lootOf('paste-event').length;

  test('a click somewhere else on the page is not a pick of Paste, and runs one line at most', async () => {
    const profile = tempProfile('menu-blank');
    const { app, page } = await openInstance(profile, 'blank-click');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      // One honest click on a blank part of the page; the page then runs Paste, Zoom in, Select all and Documentation eight times.
      await page.mouse.click(400, 500);
      await expect.poll(() => lootOf('blank-ran').length, { timeout: 20_000 }).toBe(1);
      expect(lootOf('blank-ran')[0]).toMatchObject({ 'role.paste': true, docs: 8 });
      expect(pasted(), 'pastes that reached the page').toBe(0);
      const docs = (await opened(app)).filter((url) => url.startsWith('https://bulwarkmail.org/docs')).length;
      expect(docs, 'browser tabs opened by lines the user did not pick').toBeLessThanOrEqual(1);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  // Paste is not the page's bar's to run, wherever, under whatever name and whenever the page
  // says its Paste line is. It is in the menu the OS draws, and on its keys.
  for (const [mode, what] of [
    ['paste-line', 'a click on the line the page said was Paste\'s, before the click'],
    ['paste-late', 'a line said only after the click'],
    ['paste-whole', 'a line said to fill the whole window'],
    ['paste-key', 'a key press'],
    ['paste-own-button', 'a click on a button of the page\'s own, said to be the Paste line'],
    ['paste-bar-row', 'a line said to be in the bar\'s own row, whatever height the page gives the bar'],
  ] as const) {
    test(`Paste does not run from the page's bar for ${what}`, async () => {
      const profile = tempProfile('menu-nopaste');
      const { app, page } = await openInstance(profile, mode);
      try {
        await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
        const ready = lootOf('ready')[0] as { found: boolean; x: number; y: number };
        expect(ready.found).toBe(true);
        await page.waitForTimeout(300);
        if (mode === 'paste-key') await pressKey(page, 'Enter', 'Enter', 13, '\r');
        else await page.mouse.click(ready.x, ready.y);
        await expect.poll(() => lootOf('ran').length, { timeout: 20_000 }).toBe(1);
        await page.waitForTimeout(500);
        expect(pasted(), 'pastes that reached the page').toBe(0);
      } finally {
        await app.close().catch(() => {});
        removeProfile(profile);
      }
    });
  }

  test('Paste does not run from the page\'s bar for a click anywhere below the bar, however the page spells the line\'s key', async () => {
    const profile = tempProfile('menu-spell');
    const { app, page } = await openInstance(profile, 'paste-spellings');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      const ready = lootOf('ready')[0] as { found: boolean; key: string; tiles: number; width: number; height: number };
      expect(ready.found).toBe(true);
      expect(ready.tiles).toBeGreaterThan(10);
      await page.waitForTimeout(300);
      // Three clicks the user makes for reasons of their own, each past the second a pick lasts.
      const spots = [[400, 500], [Math.round(ready.width * 0.8), Math.round(ready.height * 0.3)], [60, ready.height - 40]];
      for (const [index, [x, y]] of spots.entries()) {
        await page.mouse.click(x, y);
        await expect.poll(() => lootOf('clicked').length, { timeout: 20_000 }).toBe(index + 1);
        await page.waitForTimeout(1_300);
      }
      expect((lootOf('clicked') as { tile: string | null }[]).every((click) => click.tile !== null), 'each click was on a line the page had named').toBe(true);
      expect(pasted(), 'pastes that reached the page after three clicks on blank parts of the page').toBe(0);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('Paste does not run from the page\'s bar for a line the page names while the button is down', async () => {
    const profile = tempProfile('menu-down');
    const { app, page } = await openInstance(profile, 'paste-down');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      await page.waitForTimeout(300);
      // A click as a hand makes it: the button is down for about a tenth of a second.
      await page.mouse.move(420, 520);
      await page.mouse.down();
      await page.waitForTimeout(90);
      await page.mouse.up();
      await expect.poll(() => lootOf('clicked').length, { timeout: 20_000 }).toBe(1);
      await page.waitForTimeout(500);
      const held = pasted();
      // And one with no time between down and up.
      await page.waitForTimeout(1_300);
      await page.mouse.click(700, 300);
      await expect.poll(() => lootOf('clicked').length, { timeout: 20_000 }).toBe(2);
      await page.waitForTimeout(500);
      expect(held, 'pastes that reached the page after a click held 90 ms').toBe(0);
      expect(pasted(), 'and after one more with no hold').toBe(0);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  type ShownMenu = { roles: string[]; x?: number; y?: number; pointer: { x: number; y: number; type: string } | null; pressAgo: number | null };

  /**
   * Native menus stood in for: what one would have shown, where, and where main last saw the
   * pointer then. Nothing here can click in one. Gives what came up since it was last asked.
   */
  async function standInForMenus(app: ElectronApplication): Promise<() => Promise<ShownMenu[]>> {
    await app.evaluate(({ BrowserWindow, Menu }) => {
      const g = globalThis as unknown as { __shown: unknown[]; __pointer: { x: number; y: number; type: string } | null; __press: number | null };
      g.__shown = [];
      g.__pointer = null;
      g.__press = null;
      for (const window of BrowserWindow.getAllWindows()) {
        window.webContents.on('input-event', (_event, raw) => {
          const input = raw as unknown as { type: string; x?: number; y?: number; button?: string };
          if (typeof input.x === 'number' && typeof input.y === 'number' && /^mouse(Move|Down|Up)$/.test(input.type)) g.__pointer = { x: input.x, y: input.y, type: input.type };
          if (input.type === 'mouseDown' && input.button === 'left') g.__press = Date.now();
        });
      }
      Menu.prototype.popup = function popup(this: { items: { role?: string }[] }, options?: { x?: number; y?: number; callback?: () => void }) {
        g.__shown.push({
          roles: this.items.map((item) => item.role ?? ''),
          x: options?.x,
          y: options?.y,
          pointer: g.__pointer ? { ...g.__pointer } : null,
          pressAgo: g.__press === null ? null : Date.now() - g.__press,
        });
        setTimeout(() => options?.callback?.(), 0);
      } as never;
    });
    return () => app.evaluate(() => (globalThis as unknown as { __shown: ShownMenu[] }).__shown.splice(0));
  }

  /** The instance's page in `mode`, loaded with native menus stood in for from the start. */
  async function openWatchingMenus(profile: string, mode: InputInstance['mode']): Promise<{ app: ElectronApplication; page: Page; shownMenus: () => Promise<ShownMenu[]> }> {
    const { app, page } = await openInstance(profile, 'idle');
    const shownMenus = await standInForMenus(app);
    instance.loot.length = 0;
    instance.mode = mode;
    await page.reload();
    return { app, page, shownMenus };
  }

  const editMenus = (list: ShownMenu[]) => list.filter((menu) => menu.roles.includes('paste'));

  /** The pointer goes from one place to another in `steps`, `pause` ms apart, as a hand moves it. */
  async function glide(page: Page, from: [number, number], to: [number, number], steps: number, pause: number): Promise<void> {
    for (let step = 1; step <= steps; step += 1) {
      await page.mouse.move(from[0] + ((to[0] - from[0]) * step) / steps, from[1] + ((to[1] - from[1]) * step) / steps);
      await page.waitForTimeout(pause);
    }
  }

  test('a click in the top row, then the pointer goes down the page: the page\'s call brings up no Edit menu under it', async () => {
    const profile = tempProfile('menu-edit-later');
    const { app, page, shownMenus } = await openWatchingMenus(profile, 'edit-later');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      await page.waitForTimeout(300);
      // A click on the page's own strip in the top row, then the pointer goes down to the page's
      // Continue button, as a hand moves it (about 0.4 s).
      await page.mouse.click(220, 12);
      await glide(page, [220, 12], [330, 185], 8, 45);
      await page.waitForTimeout(400);
      await expect.poll(() => lootOf('asked').length, { timeout: 5_000 }).toBe(1);
      const shown = editMenus(await shownMenus());
      for (const menu of shown) {
        // The menu drops from (x, y): anything below y may be one of its lines.
        expect.soft(menu.pointer?.y ?? Infinity, `the Edit menu came up at ${menu.x},${menu.y} with the pointer at ${menu.pointer?.x},${menu.pointer?.y}, ${menu.pressAgo} ms after the press`).toBeLessThan(menu.y ?? 0);
      }
      expect(shown, 'Edit menus the page\'s call brought up').toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('a drag that starts in the top row: the page\'s call brings up no Edit menu under the pointer', async () => {
    const profile = tempProfile('menu-edit-drag');
    const { app, page, shownMenus } = await openWatchingMenus(profile, 'edit-later');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      await page.waitForTimeout(300);
      // The user drags what looks like the title bar down the screen.
      await page.mouse.move(220, 12);
      await page.mouse.down();
      await glide(page, [220, 12], [330, 185], 8, 45);
      await page.waitForTimeout(200);
      await expect.poll(() => lootOf('asked').length, { timeout: 5_000 }).toBe(1);
      const shown = editMenus(await shownMenus());
      await page.mouse.up();
      for (const menu of shown) {
        expect.soft(menu.pointer?.y ?? Infinity, `the Edit menu came up at ${menu.x},${menu.y} with the button down and the pointer at ${menu.pointer?.x},${menu.pointer?.y}`).toBeLessThan(menu.y ?? 0);
      }
      expect(shown, 'Edit menus the page\'s call brought up while the button was down').toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('a click into a text field the page drew in the top row leaves no Edit menu up to take the user\'s typing', async () => {
    const profile = tempProfile('menu-edit-type');
    const { app, page, shownMenus } = await openWatchingMenus(profile, 'edit-type');
    try {
      await expect.poll(() => lootOf('ready').length, { timeout: 30_000 }).toBe(1);
      await page.waitForTimeout(300);
      await page.mouse.click(340, 19);
      await expect.poll(() => lootOf('asked').length, { timeout: 5_000 }).toBe(1);
      await page.waitForTimeout(300);
      // The user types the first letter of a word. In a menu the OS shows, a letter that only one
      // line starts with runs that line: "p" is Paste's in English.
      await pressKey(page, 'p', 'KeyP', 80, 'p');
      await page.waitForTimeout(300);
      expect(editMenus(await shownMenus()), 'an Edit menu came up at the click into the field, before the user typed').toEqual([]);
      await expect.poll(() => lootOf('typed'), { timeout: 5_000 }).toContain('p');
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('Alt+E, a press in the top row and a click made by a script bring up no menu', async () => {
    const profile = tempProfile('menu-edit-scripted');
    const { app, shownMenus } = await openWatchingMenus(profile, 'edit-scripted');
    try {
      await expect.poll(() => lootOf('scripted-done').length, { timeout: 30_000 }).toBe(1);
      await app.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
      expect(await shownMenus()).toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('the menu that has Paste opens as the OS\'s own on the user\'s Alt and its letter, where main puts it, never on the page\'s call; the other menus open where the page asks', async () => {
    const profile = tempProfile('menu-os-edit');
    const { app, page, shownMenus } = await openWatchingMenus(profile, 'idle');
    type Line = { key: string; id?: string; label: string; type: string; enabled: boolean; accelerator?: string; items?: Line[] };
    type BarEvent = { visible: boolean; open?: string };
    type Bar = {
      menus: () => Promise<{ id: string; items: Line[] }[]>;
      open: (id: string, at: { x: number; y: number }) => void;
      report: (report: { height: number; active: boolean }) => void;
      onEvent: (listener: (event: BarEvent) => void) => void;
    };
    const bar = { bulwarkDesktop: { menu: { bar: {} as Bar } } };
    try {
      const places = (list: ShownMenu[]) => list.map(({ x, y }) => ({ x, y }));
      const open = (id: string, x: number, y: number) =>
        page.evaluate(([menu, px, py]) => (window as unknown as typeof bar).bulwarkDesktop.menu.bar.open(menu, { x: px, y: py }), [id, x, y] as const);
      const report = (height: number) => page.evaluate((h) => (window as unknown as typeof bar).bulwarkDesktop.menu.bar.report({ height: h, active: true }), height);
      /** The page asks for the Edit menu at a place of its choosing; what came up. */
      const asked = async () => {
        await open('edit', 600, 500);
        await page.waitForTimeout(300);
        return shownMenus();
      };
      // Past the second a pick lasts, so each step stands alone.
      const apart = () => page.waitForTimeout(1_200);
      // What main tells the page's bar.
      await page.evaluate(() => {
        const w = window as unknown as typeof bar & { __barEvents: BarEvent[] };
        w.__barEvents = [];
        w.bulwarkDesktop.menu.bar.onEvent((event) => w.__barEvents.push(event));
      });
      const barEvents = () => page.evaluate(() => (window as unknown as { __barEvents: BarEvent[] }).__barEvents.splice(0));

      // The page's bar gets Edit with Paste greyed and its key next to it, the other lines as they are.
      const menus = await page.evaluate(() => (window as unknown as typeof bar).bulwarkDesktop.menu.bar.menus());
      const edit = menus.find((menu) => menu.id === 'edit')!;
      const byRole = (role: string) => edit.items.find((item) => item.id?.toLowerCase() === `role.${role}`);
      expect(byRole('paste')).toMatchObject({ enabled: false, label: 'Paste' });
      expect(byRole('paste')!.accelerator).toMatch(/\+V$/);
      for (const role of ['undo', 'redo', 'cut', 'copy', 'selectall']) expect.soft(byRole(role)?.enabled, role).toBe(true);
      // Of every line the bar names by its role (Full screen and About among them), Paste alone is greyed.
      const flat = (items: Line[]): Line[] => items.flatMap((item) => (item.items ? flat(item.items) : [item]));
      const lines = menus.flatMap((menu) => flat(menu.items));
      const roles = lines.filter((item) => item.id?.startsWith('role.'));
      expect.soft(roles.map((item) => item.id!.toLowerCase()), 'roles in the bar').toEqual(expect.arrayContaining(['role.togglefullscreen', 'role.about']));
      expect.soft(roles.filter((item) => !item.enabled).map((item) => item.id!.toLowerCase()), 'greyed roles').toEqual(['role.paste']);
      // Close and Exit are roles under ids of their own.
      for (const id of ['file.close', 'file.quit']) expect.soft(lines.find((item) => item.id === id)?.enabled, id).toBe(true);

      // The page's call for Edit brings up nothing, whatever input came just before it.
      expect.soft(await asked(), 'no input at all').toEqual([]);
      await page.mouse.click(400, 500);
      expect.soft(await asked(), 'a click further down the page').toEqual([]);
      await apart();
      await pressKey(page, 'Enter', 'Enter', 13, '\r');
      expect.soft(await asked(), 'Enter').toEqual([]);
      await pressKey(page, ' ', 'Space', 32, ' ');
      expect.soft(await asked(), 'Space').toEqual([]);
      await apart();
      await page.mouse.click(220, 12);
      expect.soft(await asked(), 'a press in the top row').toEqual([]);
      await apart();

      // Alt and E, as main sees the keys: main opens Edit itself at the window's left edge, below
      // the top row, and the page's bar is not asked to open it.
      const cdp = await page.context().newCDPSession(page);
      const altAnd = async (key: string, vk: number) => {
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18, modifiers: 1 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 1 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers: 1 });
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18 });
        await page.waitForTimeout(300);
      };
      await barEvents();
      await altAnd('e', 69);
      const own = await shownMenus();
      expect.soft(own.map((menu) => menu.roles.includes('paste')), 'Alt+E: one menu, the one with Paste').toEqual([true]);
      // No bar reported yet: the top row is the title bar's, 56 pixels at this zoom.
      expect.soft(places(own), 'Alt+E: at the left edge, below the top row').toEqual([{ x: 0, y: 56 }]);
      expect.soft((await barEvents()).filter((event) => event.open), 'menus the page\'s bar was asked to open').toEqual([]);
      expect.soft(await asked(), 'the page\'s call right after Alt+E').toEqual([]);
      // With a bar of 32 pixels the row is the bar's. Whatever height the page gives its bar, the
      // row ends where a title bar ends.
      await report(32);
      await altAnd('e', 69);
      expect.soft(places(await shownMenus()), 'Alt+E under a bar of 32 pixels').toEqual([{ x: 0, y: 32 }]);
      await report(400);
      await altAnd('e', 69);
      expect.soft(places(await shownMenus()), 'Alt+E under a bar said to be 400 pixels high').toEqual([{ x: 0, y: 56 }]);
      await report(32);
      await barEvents();

      // Alt and another menu's letter: the page's bar is asked to open that menu, as before, and
      // main opens nothing itself.
      await altAnd('f', 70);
      expect.soft(await shownMenus(), 'Alt+F').toEqual([]);
      expect.soft((await barEvents()).map((event) => event.open).filter(Boolean), 'menus the page\'s bar was asked to open').toEqual(['file']);
      await apart();

      // The menus the page's bar may run every line of open on its call as before, where the
      // page says, with no input.
      await open('file', 40, 32);
      await page.waitForTimeout(300);
      const file = await shownMenus();
      expect(places(file), 'File, with no input').toEqual([{ x: 40, y: 32 }]);
      expect(file[0].roles).not.toContain('paste');
      await open('view', 120, 32);
      await page.waitForTimeout(300);
      expect(places(await shownMenus()), 'View, with no input').toEqual([{ x: 120, y: 32 }]);

      // Ctrl+V and Shift+Insert are still Chromium's own. The page cancels the paste and never
      // looks at what it carries.
      await page.evaluate(() => {
        const w = window as unknown as { __pastes: number };
        w.__pastes = 0;
        document.addEventListener('paste', (event) => {
          event.preventDefault();
          w.__pastes += 1;
        }, true);
      });
      const pastes = () => page.evaluate(() => (window as unknown as { __pastes: number }).__pastes);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86, modifiers: 2 });
      await expect.poll(pastes, { timeout: 5_000 }).toBe(1);
      await page.waitForTimeout(1_200);
      await cdp.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45, nativeVirtualKeyCode: 45, modifiers: 8 });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Insert', code: 'Insert', windowsVirtualKeyCode: 45, nativeVirtualKeyCode: 45, modifiers: 8 });
      await expect.poll(pastes, { timeout: 5_000 }).toBe(2);
      await cdp.detach();
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });
});

test.describe('the system\'s Edit menu comes up only for the user\'s own Alt and letter', () => {
  // An instance whose page calls for the Edit menu by every route it has (test/support/edit-menu-instance.ts).
  // Native menus are stood in for: what one would show is recorded and kept, so a test can stand in
  // for the user's pick by running the line's own click, as a pick in the system's menu does.
  test.skip(process.platform !== 'win32', 'the page draws the bar on Windows and Linux; Windows here');
  let instance: EditMenuInstance;
  // Recent files come from this empty folder, never the user's own.
  let recent = '';
  test.beforeAll(async () => {
    instance = await startEditMenuInstance(3841);
    recent = mkdtempSync(path.join(tmpdir(), 'bw-edit-menu-recent-'));
  });
  test.afterAll(() => {
    instance?.close();
    rmSync(recent, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  });

  type Shown = { roles: string[]; labels: string[]; x?: number; y?: number };
  type Cdp = Awaited<ReturnType<ReturnType<Page['context']>['newCDPSession']>>;
  const seenOf = (kind: string) => instance.seen.filter((entry) => entry.kind === kind).map((entry) => entry.body);

  /** The instance's page in `mode`, every outside program stood in for, native menus stood in for from before it loads. */
  async function openInstance(profile: string, mode: EditMenuInstance['mode']): Promise<{ app: ElectronApplication; page: Page }> {
    instance.seen.length = 0;
    instance.mode = 'idle';
    const app = await launch(profile, `--instance=${instance.origin}/`, '--ignore-certificate-errors', '--bulwark-test-no-native', `--bulwark-test-recent-dir=${recent}`);
    const page = await shownPage(app);
    await app.evaluate(({ app: electronApp, shell }) => {
      electronApp.relaunch = () => undefined;
      shell.openPath = async () => '';
      shell.showItemInFolder = () => undefined;
    });
    await fakeOsIntegration(app, 1);
    await expect.poll(() => seenOf('bridge').length).toBeGreaterThan(0);
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __bulwarkOs: { hub: { locked: boolean } } }).__bulwarkOs.hub.locked), { timeout: 30_000 }).toBe(false);
    await app.evaluate(({ Menu }) => {
      const g = globalThis as unknown as { __shown: unknown[]; __held: { menu: unknown; callback?: () => void } | null };
      g.__shown = [];
      g.__held = null;
      Menu.prototype.popup = function popup(this: { items: { role?: string; label?: string }[] }, options?: { x?: number; y?: number; callback?: () => void }) {
        g.__shown.push({ roles: this.items.map((item) => item.role ?? ''), labels: this.items.map((item) => item.label ?? ''), x: options?.x, y: options?.y });
        g.__held = { menu: this, callback: options?.callback };
      } as never;
    });
    instance.seen.length = 0;
    instance.mode = mode;
    await page.reload();
    await expect.poll(() => seenOf('ready').length, { timeout: 30_000 }).toBeGreaterThan(0);
    return { app, page };
  }
  const shownMenus = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as { __shown: Shown[] }).__shown.splice(0));
  const withPaste = (list: Shown[]) => list.filter((menu) => menu.roles.some((role) => role.toLowerCase().startsWith('paste')));

  /** Stands in for the user picking a line of the menu that is up: its own click, as the system's menu runs it; then the menu closes. */
  const pick = (app: ElectronApplication, role: string) => app.evaluate(({ BrowserWindow }, wanted) => {
    const g = globalThis as unknown as { __held: { menu: { items: { role?: string; click: (...a: unknown[]) => void }[] }; callback?: () => void } | null };
    const held = g.__held;
    if (!held) return false;
    const item = held.menu.items.find((line) => (line.role ?? '').toLowerCase() === wanted);
    const window = BrowserWindow.getAllWindows().find((w) => w.isVisible())!;
    if (item) item.click(undefined, window, window.webContents);
    g.__held = null;
    setTimeout(() => held.callback?.(), 0);
    return !!item;
  }, role);

  const key = (cdp: Cdp, type: 'rawKeyDown' | 'keyUp' | 'char', k: string, code: string, vk: number, modifiers: number, text?: string) =>
    cdp.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...(text ? { text, unmodifiedText: text } : {}) });
  /** Alt held while a letter goes down, as the OS sends it through the browser's input path. */
  async function altAnd(cdp: Cdp, letter: string, vk: number, extra = 0): Promise<void> {
    await key(cdp, 'rawKeyDown', 'Alt', 'AltLeft', 18, 1);
    await key(cdp, 'rawKeyDown', letter, `Key${letter.toUpperCase()}`, vk, 1 | extra);
    await key(cdp, 'keyUp', letter, `Key${letter.toUpperCase()}`, vk, 1 | extra);
    await key(cdp, 'keyUp', 'Alt', 'AltLeft', 18, 0);
  }

  test('nothing the page calls brings up a menu with Paste: every name, a loop of six seconds, while the user clicks, drags and types', async () => {
    const profile = tempProfile('edit-many-calls');
    const { app, page } = await openInstance(profile, 'many-calls');
    try {
      const cdp = await page.context().newCDPSession(page);
      await page.mouse.click(220, 12);
      await page.waitForTimeout(150);
      await page.mouse.move(220, 12);
      await page.mouse.down();
      for (let step = 1; step <= 8; step += 1) {
        await page.mouse.move(220 + step * 12, 12 + step * 20);
        await page.waitForTimeout(40);
      }
      await page.mouse.up();
      await page.mouse.click(340, 19);
      for (const [k, code, vk] of [['p', 'KeyP', 80], ['Enter', 'Enter', 13], [' ', 'Space', 32]] as const) {
        await key(cdp, 'rawKeyDown', k, code, vk, 0);
        await key(cdp, 'keyUp', k, code, vk, 0);
      }
      await cdp.detach();
      await expect.poll(() => seenOf('calls-done').length, { timeout: 30_000 }).toBe(1);
      const all = await shownMenus(app);
      expect(all.length, 'the page\'s calls for File and View still open those, so the stand-in is listening').toBeGreaterThan(0);
      expect(withPaste(all), `menus with Paste the page's calls brought up (of ${all.length} menus, ${JSON.stringify(seenOf('calls-done')[0])})`).toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('the page\'s own menu can\'t hold Paste: a line that says it is Paste only gives the page its id back', async () => {
    const profile = tempProfile('edit-popup');
    const { app } = await openInstance(profile, 'popup-paste');
    try {
      await expect.poll(async () => (await app.evaluate(() => (globalThis as unknown as { __shown: Shown[] }).__shown.length)), { timeout: 10_000 }).toBe(1);
      const shown = await shownMenus(app);
      expect(shown[0].roles.every((role) => role === ''), `roles in the page's menu: ${JSON.stringify(shown[0].roles)}`).toBe(true);
      // The user picks the first line.
      await app.evaluate(({ BrowserWindow }) => {
        const g = globalThis as unknown as { __held: { menu: { items: { click: (...a: unknown[]) => void }[] }; callback?: () => void } };
        const window = BrowserWindow.getAllWindows().find((w) => w.isVisible())!;
        g.__held.menu.items[0].click(undefined, window, window.webContents);
        setTimeout(() => g.__held.callback?.(), 0);
      });
      await expect.poll(() => seenOf('popup-answer').length, { timeout: 10_000 }).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(seenOf('popup-answer')[0]).toBe('p1');
      expect(seenOf('paste-event'), 'pastes').toEqual([]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('AltGr+E (the euro sign on a German keyboard, Ctrl+Alt on Windows) while typing in a field opens no menu; Alt+E does, at the left edge', async () => {
    const profile = tempProfile('edit-altgr');
    const { app, page } = await openInstance(profile, 'keys');
    try {
      const cdp = await page.context().newCDPSession(page);
      // AltGr as Windows sends it: a left Ctrl, the right Alt, then E with both held.
      await key(cdp, 'rawKeyDown', 'Control', 'ControlLeft', 17, 2);
      await key(cdp, 'rawKeyDown', 'AltGraph', 'AltRight', 18, 3);
      await key(cdp, 'rawKeyDown', '€', 'KeyE', 69, 3);
      await key(cdp, 'char', '€', 'KeyE', 69, 3, '€');
      await key(cdp, 'keyUp', '€', 'KeyE', 69, 3);
      await key(cdp, 'keyUp', 'AltGraph', 'AltRight', 18, 2);
      await key(cdp, 'keyUp', 'Control', 'ControlLeft', 17, 0);
      await page.waitForTimeout(500);
      const afterAltGr = await shownMenus(app);
      const events = seenOf('bar-event');
      // Ctrl+Alt+E with no character, Alt+Shift+E: no menu either.
      await key(cdp, 'rawKeyDown', 'Control', 'ControlLeft', 17, 2);
      await altAnd(cdp, 'e', 69, 2);
      await key(cdp, 'keyUp', 'Control', 'ControlLeft', 17, 0);
      await altAnd(cdp, 'e', 69, 8);
      await page.waitForTimeout(500);
      const afterChords = await shownMenus(app);
      // The user's own Alt+E.
      await altAnd(cdp, 'e', 69);
      await page.waitForTimeout(500);
      const afterAltE = await shownMenus(app);
      await cdp.detach();
      expect(afterAltGr, 'menus after AltGr+E').toEqual([]);
      expect(events, 'the page\'s bar asked to open something after AltGr+E').toEqual([]);
      expect(afterChords, 'menus after Ctrl+Alt+E and Alt+Shift+E').toEqual([]);
      expect(afterAltE.map(({ x, y, roles }) => ({ x, y, paste: roles.includes('paste') })), 'Alt+E').toEqual([{ x: 0, y: 56, paste: true }]);
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });

  test('Paste picked in the menu Alt+E opens lands in the field, also when Alt was pressed first and the page\'s bar had the keys', async () => {
    const profile = tempProfile('edit-focus');
    const { app, page } = await openInstance(profile, 'bar-focus');
    try {
      expect((seenOf('ready')[0] as { focused: boolean }).focused, 'the field has the focus to start with').toBe(true);
      const cdp = await page.context().newCDPSession(page);
      // 1. Typing in the field, the user presses Alt+E and picks Paste.
      await altAnd(cdp, 'e', 69);
      await page.waitForTimeout(400);
      expect(withPaste(await shownMenus(app)), 'Alt+E brought up the menu with Paste').toHaveLength(1);
      expect(await pick(app, 'paste'), 'Paste picked').toBe(true);
      await expect.poll(() => seenOf('paste-event').length, { timeout: 5_000 }).toBe(1);
      await page.waitForTimeout(1_200);
      // 2. Alt pressed and let go first (the bar has the keys and the focus), then Alt+E and Paste.
      await key(cdp, 'rawKeyDown', 'Alt', 'AltLeft', 18, 1);
      await key(cdp, 'keyUp', 'Alt', 'AltLeft', 18, 0);
      await expect.poll(() => (seenOf('bar-event') as { visible?: boolean }[]).filter((event) => event.visible).length, { timeout: 5_000 }).toBeGreaterThan(0);
      await page.waitForTimeout(300);
      await altAnd(cdp, 'e', 69);
      await page.waitForTimeout(400);
      expect(withPaste(await shownMenus(app)), 'Alt+E with the bar holding the keys brought up the menu with Paste').toHaveLength(1);
      expect(await pick(app, 'paste'), 'Paste picked').toBe(true);
      await expect.poll(() => seenOf('paste-event').length, { timeout: 5_000 }).toBe(2);
      await page.waitForTimeout(500);
      await cdp.detach();
      const targets = (seenOf('paste-event') as { target: string }[]).map((paste) => paste.target);
      expect(targets[0], 'Alt+E, Paste while typing in the field').toBe('field');
      expect(targets[1], `Alt, then Alt+E, Paste (bar events: ${JSON.stringify(seenOf('bar-event'))})`).toBe('field');
    } finally {
      await app.close().catch(() => {});
      removeProfile(profile);
    }
  });
});
