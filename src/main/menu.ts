/**
 * The app menu. Commands the page has to run go to it by id over the bridge
 * (`menu.onCommand`), where the webmail's own actions run them: nothing here knows
 * how to reply or move a message. What the page reports with `menu.setState` decides
 * what's enabled, per window, applied when that window has the focus.
 *
 * Shortcuts and the webmail's own: single keys (r, f, Delete) belong to the page,
 * which knows when you're typing or a dialog is open. They're shown here without being
 * registered, on Windows and Linux. macOS has no such option, so they're left off there
 * and the keys still work. When the user turned single keys off, none are shown.
 * Which keys there are is the page's setting: Bulwark's or Thunderbird's (menu-keys.ts).
 * Chords such as Ctrl+N are real accelerators. A key press reaches the page first,
 * and only one the page didn't take reaches the menu, so the two can't both fire.
 *
 * In a window with an integrated title bar on Windows and Linux there's no native bar:
 * the page draws these same menus as a row at the top when Alt is pressed, or always
 * with "Always show the menu bar" (`barMenus`, `runBarItem`). Its controls shrink to
 * that row while it's there, as in a native window with a menu bar. A line that hands the
 * page what's on the clipboard is not the page's to run (`pageBarMayRun`): its menu opens
 * only as the OS's own, on the user's Alt and its letter (`showBar`), never when the page
 * asks for it.
 */

import { app, BrowserWindow, Menu, shell, type MenuItem, type MenuItemConstructorOptions } from 'electron';
import { CHANNEL, type MenuBarEntry, type MenuBarEvent, type MenuBarItem, type MenuBarMenu, type MenuBarReport, type MenuState } from '../shared/bridge';
import { assignMnemonics, barItemsOf, closeIsForPage, enabledWhileLocked, findBarItem, holdsOsMenuLine, pageBarMayRun, pageShowsTabs, tidySeparators, windowMenuNames, type BarSourceItem } from './menu-text';
import { keySetOf, menuKeys, type KeySet } from './menu-keys';
import { strings } from './strings';
import { noteUserGesture, takePick } from './user-gesture';
import { popupMenu } from './native-popups';
import type { WelcomePage } from './policy-start';
import type { WindowManager } from './windows';

export interface MenuHooks {
  /** Left out while a policy forces the connection. Asks first (natively), then restarts. */
  switchMode?: () => void;
  /** The same without the question: the page asked already. */
  switchModeNow?: (page?: WelcomePage) => void;
  devTools: boolean;
  newWindow: () => void;
  zoom: (step: 1 | -1 | 0) => void;
  print: (window: BrowserWindow) => void;
  saveAsPdf: (window: BrowserWindow) => void;
  back: (window: BrowserWindow, direction: 1 | -1) => void;
  /** File > Open…: the OS's open dialog, then what "Open with" does with the files. Set by the os feature. */
  open?: (window: BrowserWindow) => void;
}

/**
 * Features add their own lines, such as "Restart to update". The bar a page draws runs a line
 * on the page's word, at any click or key of the user's (`runBarItem`), so what a line's
 * `click` does has to be safe at any of them: it hands the page nothing from outside the app,
 * and changes nothing outside the app without a question of the OS's or the shell's in
 * between. A line with a `role` runs from that bar only if `pageBarMayRun` knows the role.
 */
/** `new` sits right under New message in File, with no line of its own. */
export type MenuSection = 'new' | 'file' | 'view' | 'help' | 'app';
type Extension = () => MenuItemConstructorOptions[];

/** Commands that go to the main window, wherever the focus is. */
function runsInMain(id: string): boolean {
  return id.startsWith('go.') || id.startsWith('view.layout.') || id === 'view.refresh' || id === 'help.shortcuts' || MAIN_WINDOW_COMMANDS.has(id);
}

/** New items of the other apps, importing and settings: what the main window shows. */
const MAIN_WINDOW_COMMANDS = new Set(['file.newEvent', 'file.newContact', 'file.newTask', 'file.import', 'file.importCalendar', 'file.importContacts', 'file.addAccount', 'file.switchMode']);

/** The hidden line that takes Ctrl+F off a Mac. */
const FIND_KEY_ID = 'edit.forwardOrSearch';

/** Commands whose page action opens a file picker, which needs a user gesture in the page. */
// Save as… asks main for its dialog (os-save-open.ts), which wants a gesture of main's own as well.
const GESTURE_COMMANDS = new Set(['compose.attach', 'file.import', 'file.uploadFiles', 'file.saveAs']);

/** The part of the app the window shows, as its page reports it. Mail when it says nothing. */
export type AppSection = 'mail' | 'calendar' | 'contacts' | 'files' | 'settings';

export function sectionOf(state: MenuState | undefined): AppSection {
  for (const section of ['calendar', 'contacts', 'files', 'settings'] as const) {
    if (state?.[`section.${section}`] === true) return section;
  }
  return 'mail';
}

/** What decides which menus and lines there are, so a change means a new menu. */
export function menuShapeOf(state: MenuState | undefined): string {
  return `${sectionOf(state)}|${state?.['compose.send'] !== undefined}|${state?.['shortcuts.singleKeys'] === false}|${starredNow(state)}|${pageShowsTabs(state)}|${keySetOf(state)}`;
}

/** The message (or every one selected) is starred: Message > Star says "Remove star" (desktop-p3-14). */
function starredNow(state: MenuState | undefined): boolean {
  const entry = state?.['message.star'];
  return typeof entry === 'object' && entry.checked === true;
}

/** A line that stands for another command: a hidden second key, or the macOS app menu's Settings. */
function commandOf(id: string): string {
  if (id === 'app.settings') return 'file.settings';
  return id.endsWith('Alt') ? id.slice(0, -'Alt'.length) : id;
}

/** Enabled unless a state says otherwise, and available in a page with no state. */
const SHELL_COMMANDS = new Set(['file.settings', 'file.newWindow', 'file.print', 'file.savePdf', 'view.zoomIn', 'view.zoomOut', 'view.zoomReset', 'go.back', 'go.forward']);

const SHELL_STATE_COMMANDS = ['file.print', 'file.savePdf'];

/** Letters the keys of `File`, `Edit` … open with Alt. Strings mark them with &. */
function mnemonicOf(label: string): string | undefined {
  const at = label.indexOf('&');
  return at >= 0 ? label[at + 1]?.toLowerCase() : undefined;
}

function withoutMnemonic(label: string): string {
  return label.replace(/&(.)/g, '$1');
}

function greyWhileLocked(items: MenuItemConstructorOptions[]): void {
  for (const item of items) {
    if (Array.isArray(item.submenu)) {
      greyWhileLocked(item.submenu);
      // A submenu with nothing left to pick is greyed itself (File > Import), not opened onto
      // greyed lines (desktop-p3-16). Only the top-level menus come in here, so they stay openable.
      item.enabled = item.submenu.some((line) => line.type !== 'separator' && line.visible !== false && line.enabled !== false);
    } else if (item.type !== 'separator' && !enabledWhileLocked(item)) item.enabled = false;
  }
}

export class MenuController {
  private readonly stateByWindow = new WeakMap<BrowserWindow, MenuState>();
  private readonly extensions = new Map<MenuSection, Extension[]>();
  private windows: WindowManager | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The app lock is on: only what shows no mail stays enabled (`enabledWhileLocked`). */
  private locked = false;

  constructor(private readonly hooks: MenuHooks) {}

  /** What the start decided, once it has: nothing is offered before that. */
  allowSwitchingMode(switchMode: (() => void) | undefined, switchModeNow?: (page?: WelcomePage) => void): void {
    this.hooks.switchMode = switchMode;
    this.hooks.switchModeNow = switchMode ? switchModeNow : undefined;
    this.rebuild();
  }

  /** File > Open…, once the os feature can take the files. */
  allowOpening(open: (window: BrowserWindow) => void): void {
    this.hooks.open = open;
    this.scheduleRebuild();
  }

  /**
   * The page asked and the answer was Change. False where switching isn't allowed. `page`:
   * the welcome step to open on, 'org' for "Use my organisation's Bulwark instead".
   */
  changeConnection(page?: WelcomePage): boolean {
    const now = this.hooks.switchModeNow;
    if (!now) return false;
    now(page);
    return true;
  }

  /**
   * File > Change connection…: the page asks in the app's own question window and calls
   * back (changeConnection). A page that doesn't say it can (an older webmail, an error
   * page) gets the OS's question here instead. Never a restart without asking.
   */
  private switchModeClicked(): void {
    if (this.stateOf('file.switchMode').enabled) this.dispatch('file.switchMode');
    else this.hooks.switchMode?.();
  }

  /** Once a mode has started: the first-run page has a menu without any windows behind it. */
  attach(windows: WindowManager): void {
    this.windows = windows;
    // A page's report is for that page: the next one starts over.
    windows.on('navigated', (window) => {
      this.stateByWindow.delete(window);
      this.barReporting.delete(window);
      this.barShown.delete(window);
      this.applyState();
    });
    windows.on('changed', (list) => {
      // Windows came or went, or a title changed: the Window menu has other lines now.
      // Only the focus moving is a matter of ticks and greyed items.
      const signature = list.map((w) => `${w.id}:${w.title}:${w.menuName ?? ''}`).join('\n');
      if (signature !== this.windowSignature) {
        this.windowSignature = signature;
        this.scheduleRebuild();
      } else {
        this.showState();
      }
    });
    this.rebuild();
  }

  /** The window lines the menu was last built with. */
  private windowSignature = '';
  /** The focused window's `menuShapeOf` the menu was last built with. */
  private builtShape = '';

  private shapeNow(): string {
    const window = this.target('message.reply');
    return menuShapeOf(window ? this.stateByWindow.get(window) : undefined);
  }

  /** The focused window or what its page reports changed: which menus and lines there are only changes in a new menu. */
  private showState(): void {
    if (this.shapeNow() !== this.builtShape) this.scheduleRebuild();
    else this.applyState();
  }

  extend(section: MenuSection, extension: Extension): void {
    this.extensions.set(section, [...(this.extensions.get(section) ?? []), extension]);
    this.scheduleRebuild();
  }

  private extras(section: MenuSection): MenuItemConstructorOptions[] {
    const items = (this.extensions.get(section) ?? []).flatMap((extension) => extension());
    return items.length ? [{ type: 'separator' }, ...items] : [];
  }

  private scheduleRebuild(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.rebuild();
    }, 50);
    this.timer.unref?.();
  }

  /** Greys and ticks, in place, with no new menu. */
  private applyState(): void {
    const menu = Menu.getApplicationMenu();
    if (!menu) return;
    const walk = (items: MenuItem[], nested: boolean) => {
      for (const item of items) {
        if (item.submenu) {
          walk(item.submenu.items, true);
          // Locked: a submenu with nothing left to pick is greyed itself (File > Import),
          // not opened onto greyed lines (desktop-p3-16). Top-level menus stay openable.
          if (this.locked && nested) item.enabled = item.submenu.items.some((line) => line.type !== 'separator' && line.visible && line.enabled);
        }
        if (this.locked && !item.submenu && item.type !== 'separator' && !enabledWhileLocked(item)) {
          item.enabled = false;
          continue;
        }
        const id = item.id;
        if (!id) continue;
        if (id === FIND_KEY_ID) {
          item.enabled = this.ctrlFTarget() !== null;
          continue;
        }
        if (id.startsWith('window.focus.')) {
          item.checked = this.windows?.focusedManaged()?.window.id === Number(id.slice('window.focus.'.length));
          continue;
        }
        const command = commandOf(id);
        if (!/^(file|edit|view|message|compose|go|tabs|help)\./.test(command) || !this.knownCommands.has(command)) continue;
        const state = this.stateOf(command);
        item.enabled = state.enabled;
        if (item.type === 'checkbox' && state.checked !== undefined) item.checked = state.checked;
        // Setting a radio item at all ticks it, whatever the value: Electron's group does that.
        if (item.type === 'radio' && state.checked) item.checked = true;
      }
    };
    walk(menu.items, false);
  }

  /**
   * Ctrl+F on Windows and Linux: Forward while a message is selected in Mail, as in Outlook
   * beside Ctrl+R, and the view's search everywhere else. Null when neither can run.
   */
  private ctrlFTarget(): 'message.forward' | 'edit.search' | null {
    if (this.stateOf('message.forward').enabled) return 'message.forward';
    if (this.stateOf('edit.search').enabled) return 'edit.search';
    return null;
  }

  /** Items whose state comes from the page or the policy. */
  private readonly knownCommands = new Set<string>(SHELL_STATE_COMMANDS);

  /** The app lock closed or opened: a new menu, greyed or not. */
  setLocked(locked: boolean): void {
    if (this.locked === locked) return;
    this.locked = locked;
    this.rebuild();
  }

  /** The language changed: a new menu. */
  refresh(): void {
    this.scheduleRebuild();
  }

  /** The window a command is for: the focused one, or the one last used. */
  private target(id: string): BrowserWindow | undefined {
    const windows = this.windows;
    if (!windows) return undefined;
    const focused = windows.focusedManaged();
    // A second main window's Go menu goes in that window.
    if (runsInMain(id)) return focused?.type === 'main' ? focused.window : windows.mainWindow();
    return focused?.window ?? windows.mainWindow();
  }

  /** Sends a command to the page that can run it. */
  dispatch(id: string): void {
    const window = this.target(id);
    if (!window || window.isDestroyed()) return;
    if (runsInMain(id)) this.windows?.focusWindow(window);
    if (!GESTURE_COMMANDS.has(id)) {
      window.webContents.send(CHANNEL.menuCommand, id);
      return;
    }
    // A file picker opens only on a user action, and a native menu's pick isn't one the page
    // sees. A line of the page's own bar runs only right after a click or key main saw in the
    // window (runBarItem), and that input noted its gesture already: nothing more is noted.
    if (!this.runningBarPick) noteUserGesture(window.webContents);
    void window.webContents.executeJavaScript('0', true).catch(() => {}).finally(() => {
      if (!window.isDestroyed()) window.webContents.send(CHANNEL.menuCommand, id);
    });
  }

  private showsTabs(): boolean {
    const window = this.target('tabs.reopen');
    return pageShowsTabs(window ? this.stateByWindow.get(window) : undefined);
  }

  /** The tab in front, in a page that has several. Otherwise the window, as its close button does. */
  private closeTabOrWindow(window: BrowserWindow): void {
    if (this.target('file.close') === window && closeIsForPage(this.stateByWindow.get(window), this.locked)) this.dispatch('file.close');
    else window.close();
  }

  /** The focused window's part of the app, and whether a composer is in it. */
  private shape(): { section: AppSection; composing: boolean } {
    const window = this.target('message.reply');
    const state = window ? this.stateByWindow.get(window) : undefined;
    return { section: sectionOf(state), composing: state?.['compose.send'] !== undefined };
  }

  private stateOf(id: string): { enabled: boolean; checked?: boolean } {
    const window = this.target(id);
    const state = window ? this.stateByWindow.get(window) : undefined;
    if (SHELL_COMMANDS.has(id)) {
      const entry = state?.[id];
      return { enabled: typeof entry === 'boolean' ? entry : (entry?.enabled ?? true) };
    }
    const entry = state?.[id];
    if (entry === undefined) return { enabled: false };
    if (typeof entry === 'boolean') return { enabled: entry };
    return { enabled: entry.enabled ?? true, checked: entry.checked };
  }

  private singleKeysOff(): boolean {
    const window = this.target('message.reply');
    const state = window ? this.stateByWindow.get(window) : undefined;
    return state?.['shortcuts.singleKeys'] === false;
  }

  /** A shortcut the page handles itself: only ever shown, never registered. */
  private pageKey(accelerator: string, single = true): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> {
    if (process.platform === 'darwin') return {};
    if (single && this.singleKeysOff()) return {};
    return { accelerator, registerAccelerator: false };
  }

  /** The keys the focused window's page has on. */
  private keySet(): KeySet {
    const window = this.target('message.reply');
    return keySetOf(window ? this.stateByWindow.get(window) : undefined);
  }

  /** A line's key in the set that is on, if it has one (menu-keys.ts). */
  private keyOf(id: string): Pick<MenuItemConstructorOptions, 'accelerator' | 'registerAccelerator'> {
    const { chords, page } = menuKeys(this.keySet());
    const key = page[id];
    // Ctrl+F for Forward works with single keys off, too.
    if (key) return this.pageKey(key, !key.startsWith('Ctrl+'));
    return chords[id] ? { accelerator: chords[id] } : {};
  }

  /** A line's second key, hidden, so only one shows. */
  private secondKey(id: string, label: string): MenuItemConstructorOptions[] {
    const key = this.keyOf(`${id}Alt`);
    return key.accelerator ? [this.command(id, label, { id: `${id}Alt`, ...key, visible: false, acceleratorWorksWhenHidden: true })] : [];
  }

  private command(id: string, label: string, extra: MenuItemConstructorOptions = {}): MenuItemConstructorOptions {
    this.knownCommands.add(id);
    const state = this.stateOf(id);
    return {
      id,
      label,
      enabled: state.enabled,
      ...(extra.type === 'checkbox' || extra.type === 'radio' ? { checked: state.checked ?? false } : {}),
      click: () => this.dispatch(id),
      ...extra,
    };
  }

  private windowEntries(): MenuItemConstructorOptions[] {
    const windows = this.windows;
    if (!windows) return [];
    const text = strings();
    const list = windows.list();
    if (list.length === 0) return [];
    const names = windowMenuNames(list, text.windowNames, this.locked);
    return [
      { type: 'separator' },
      ...list.map((info, index): MenuItemConstructorOptions => ({
        id: `window.focus.${info.id}`,
        label: names[index].replace(/&/g, '&&'),
        type: 'checkbox',
        checked: info.focused,
        click: () => windows.focus(info.id),
      })),
    ];
  }

  buildTemplate(): MenuItemConstructorOptions[] {
    const text = strings();
    const { hooks, windows } = this;
    const mac = process.platform === 'darwin';
    const win = process.platform === 'win32';
    const { section, composing } = this.shape();
    const thunderbird = this.keySet() === 'thunderbird';
    const mail = section === 'mail';
    const files = section === 'files';
    // A bare window counts: a preview's Ctrl+P prints the preview, not what's behind it.
    const focused = () => BrowserWindow.getFocusedWindow() ?? windows?.focusedManaged()?.window;
    const onFocused = (run: (window: BrowserWindow) => void) => () => {
      const window = focused();
      if (window) run(window);
    };

    const fileMenu: MenuItemConstructorOptions = {
      id: 'file',
      label: text.menuFile,
      submenu: [
        this.command('file.newMessage', text.menuNewMessage, this.keyOf('file.newMessage')),
        ...this.secondKey('file.newMessage', text.menuNewMessage),
        this.command('file.newEvent', text.menuNewEvent),
        this.command('file.newTask', text.menuNewTask),
        this.command('file.newContact', text.menuNewContact),
        // Files' own: a folder where you are, and files into it.
        ...(files ? [
          this.command('file.newFolder', text.menuNewFolder),
          this.command('file.uploadFiles', text.menuUploadFiles),
        ] : []),
        ...(this.extensions.get('new') ?? []).flatMap((extension) => extension()),
        { id: 'file.newWindow', label: text.menuNewWindow, accelerator: 'CmdOrCtrl+Shift+N', enabled: !!windows, click: hooks.newWindow },
        { type: 'separator' },
        // Thunderbird's File menu: a saved message (or an event or contact file) opens as
        // "Open with" opens it from Explorer, and the message on screen saves as an .eml.
        {
          id: 'file.open',
          label: text.menuOpen,
          ...this.keyOf('file.open'),
          enabled: !!windows && !!hooks.open,
          click: () => {
            const window = focused() ?? windows?.mainWindow();
            if (window) hooks.open?.(window);
          },
        },
        // Ctrl+S is the composer's Save draft while one is open, so Save as has no key then.
        ...(mail ? [this.command('file.saveAs', text.menuSaveAs, composing ? {} : { accelerator: 'CmdOrCtrl+S' })] : []),
        { type: 'separator' },
        // Files has nothing to print: a list of names would be all.
        {
          id: 'file.print',
          label: text.menuPrint,
          accelerator: 'CmdOrCtrl+P',
          visible: !files,
          enabled: !files && !!windows && this.stateOf('file.print').enabled,
          click: onFocused(hooks.print),
        },
        {
          id: 'file.savePdf',
          label: text.menuSavePdf,
          accelerator: 'CmdOrCtrl+Shift+S',
          visible: !files,
          enabled: !files && !!windows && this.stateOf('file.savePdf').enabled,
          click: onFocused(hooks.saveAsPdf),
        },
        { type: 'separator' },
        // Each app's own import: mail, calendar and contacts.
        {
          id: 'file.importMenu',
          label: text.menuImportMenu,
          submenu: [
            this.command('file.import', text.menuImportMail),
            this.command('file.importCalendar', text.menuImportCalendar),
            this.command('file.importContacts', text.menuImportContacts),
          ],
        },
        // Outlook's File > Add account: the sign-in form for another account.
        this.command('file.addAccount', text.menuAddAccount),
        // Settings where Windows and Linux mail apps keep them, next to how the app connects.
        // A page of the main window, as the rail's gear opens it (the page's go.settings).
        ...(mac ? [] : [this.command('file.settings', text.menuSettings, { accelerator: 'Ctrl+,', click: () => this.dispatch('go.settings') })]),
        // Left out while a policy forces the connection.
        ...(hooks.switchMode ? [{ id: 'file.switchMode', label: text.menuSwitchMode, click: () => this.switchModeClicked() } as MenuItemConstructorOptions] : []),
        ...this.extras('file'),
        { type: 'separator' },
        { id: 'file.close', label: text.menuClose, accelerator: 'CmdOrCtrl+W', click: onFocused((window) => this.closeTabOrWindow(window)) },
        // Windows calls it Exit.
        ...(mac ? [] : [{ id: 'file.quit', label: win ? text.menuExit : text.menuQuit, role: 'quit', ...this.keyOf('file.quit') } as MenuItemConstructorOptions]),
      ],
    };

    const searchLabels: Record<AppSection, string> = {
      mail: text.menuSearch,
      settings: text.menuSearchSettings,
      calendar: text.menuSearchEvents,
      contacts: text.menuSearchContacts,
      files: text.menuSearchFiles,
    };
    const editMenu: MenuItemConstructorOptions = {
      id: 'edit',
      label: text.menuEdit,
      submenu: [
        { role: 'undo', label: text.menuUndo },
        { role: 'redo', label: text.menuRedo },
        { type: 'separator' },
        { role: 'cut', label: text.menuCut },
        { role: 'copy', label: text.menuCopy },
        { role: 'paste', label: text.menuPaste },
        ...(mac ? [{ role: 'pasteAndMatchStyle' } as MenuItemConstructorOptions] : []),
        { role: 'selectAll', label: text.menuSelectAll },
        { type: 'separator' },
        // What the screen searches: Settings searches its own pages.
        this.command('edit.search', searchLabels[section], this.keyOf('edit.search')),
        // Ctrl+F: Forward or search, whichever the window can do (ctrlFTarget). Hidden: Forward shows the key.
        ...(this.keyOf(FIND_KEY_ID).accelerator ? [{
          id: FIND_KEY_ID,
          label: text.menuForward,
          ...this.keyOf(FIND_KEY_ID),
          visible: false,
          acceleratorWorksWhenHidden: true,
          enabled: this.ctrlFTarget() !== null,
          click: () => {
            const target = this.ctrlFTarget();
            if (target) this.dispatch(target);
          },
        } as MenuItemConstructorOptions] : []),
      ],
    };

    const refreshLabel = mail ? text.menuRefresh : text.menuRefreshView;
    const viewMenu: MenuItemConstructorOptions = {
      id: 'view',
      label: text.menuView,
      submenu: [
        // Mail checks for new mail; Calendar, Contacts and Files read what they show again.
        this.command('view.refresh', refreshLabel, this.keyOf('view.refresh')),
        ...this.secondKey('view.refresh', refreshLabel),
        { type: 'separator' },
        ...(section === 'calendar' ? [
          this.command('view.calendar.day', text.menuDay, { type: 'radio', ...this.pageKey('D') }),
          this.command('view.calendar.week', text.menuWeek, { type: 'radio', ...this.pageKey('W') }),
          this.command('view.calendar.month', text.menuMonth, { type: 'radio', ...this.pageKey('M') }),
          this.command('view.calendar.agenda', text.menuAgenda, { type: 'radio', ...this.pageKey('A') }),
        ] : []),
        {
          id: 'view.readingPane',
          visible: mail,
          label: text.menuReadingPane,
          submenu: [
            this.command('view.layout.split', text.menuPaneRight, { type: 'radio' }),
            this.command('view.layout.horizontal', text.menuPaneBelow, { type: 'radio' }),
            this.command('view.layout.focus', text.menuPaneOff, { type: 'radio' }),
          ],
        },
        { type: 'separator' },
        { id: 'view.zoomIn', label: text.menuZoomIn, accelerator: 'CmdOrCtrl+Plus', click: () => hooks.zoom(1) },
        // The = key without Shift. Hidden, as browsers do it, so only one shows.
        { id: 'view.zoomInAlt', label: text.menuZoomIn, accelerator: 'CmdOrCtrl+=', visible: false, acceleratorWorksWhenHidden: true, click: () => hooks.zoom(1) },
        { id: 'view.zoomOut', label: text.menuZoomOut, accelerator: 'CmdOrCtrl+-', click: () => hooks.zoom(-1) },
        { id: 'view.zoomReset', label: text.menuZoomReset, accelerator: 'CmdOrCtrl+0', click: () => hooks.zoom(0) },
        { type: 'separator' },
        // F11 comes with the role, and is Thunderbird's key for the Today view.
        thunderbird && !mac
          ? { id: 'view.fullScreen', label: text.menuFullScreen, click: onFocused((window) => window.setFullScreen(!window.isFullScreen())) }
          : { role: 'togglefullscreen', label: text.menuFullScreen },
        ...(mac || !windows ? [] : [{
          id: 'view.menuBar',
          label: text.menuShowMenuBar,
          type: 'checkbox',
          checked: windows.menuBarPinned(),
          click: (item: MenuItem) => this.setBarPinned(item.checked),
        } as MenuItemConstructorOptions]),
        ...this.extras('view'),
      ],
    };

    const messageMenu: MenuItemConstructorOptions = {
      id: 'message',
      label: text.menuMessage,
      submenu: [
        ...(composing ? [
          this.command('compose.send', text.menuSend, this.pageKey('CmdOrCtrl+Enter', false)),
          this.command('compose.saveDraft', text.menuSaveDraft, { accelerator: 'CmdOrCtrl+S' }),
          this.command('compose.attach', text.menuAttach),
          { type: 'separator' } as MenuItemConstructorOptions,
        ] : []),
        this.command('message.reply', text.menuReply, { accelerator: 'CmdOrCtrl+R' }),
        this.command('message.replyAll', text.menuReplyAll, { accelerator: 'CmdOrCtrl+Shift+R' }),
        this.command('message.forward', text.menuForward, this.keyOf('message.forward')),
        ...this.secondKey('message.forward', text.menuForward),
        { type: 'separator' },
        this.command('message.markRead', text.menuMarkRead, this.keyOf('message.markRead')),
        this.command('message.markUnread', text.menuMarkUnread, this.keyOf('message.markUnread')),
        this.command('message.star', this.stateOf('message.star').checked ? text.menuUnstar : text.menuStar, this.keyOf('message.star')),
        { type: 'separator' },
        this.command('message.move', text.menuMove),
        this.command('message.archive', text.menuArchive, this.keyOf('message.archive')),
        this.command('message.spam', text.menuSpam, this.keyOf('message.spam')),
        this.command('message.delete', text.menuDelete, this.pageKey('Delete', false)),
        { type: 'separator' },
        this.command('message.openWindow', text.menuOpenInWindow),
      ],
    };

    const goMenu: MenuItemConstructorOptions = {
      id: 'go',
      label: text.menuGo,
      submenu: [
        // Mail's folders and messages only in Mail, as the Message menu; Calendar moves through time.
        ...(mail ? [
          this.command('go.inbox', text.menuGoInbox),
          this.command('go.sent', text.menuGoSent),
          this.command('go.drafts', text.menuGoDrafts),
          { type: 'separator' } as MenuItemConstructorOptions,
          this.command('go.nextMessage', text.menuGoNext, this.keyOf('go.nextMessage')),
          this.command('go.previousMessage', text.menuGoPrevious, this.keyOf('go.previousMessage')),
          this.command('go.nextUnread', text.menuGoNextUnread, this.keyOf('go.nextUnread')),
        ] : []),
        ...(section === 'calendar' ? [
          this.command('go.today', text.menuGoToday, this.pageKey('T')),
          this.command('go.nextPeriod', text.menuGoNextPeriod, this.pageKey('Right', false)),
          this.command('go.previousPeriod', text.menuGoPreviousPeriod, this.pageKey('Left', false)),
        ] : []),
        { type: 'separator' },
        this.command('go.mail', text.menuGoMail, this.keyOf('go.mail')),
        this.command('go.calendar', text.menuGoCalendar, this.keyOf('go.calendar')),
        this.command('go.contacts', text.menuGoContacts, this.keyOf('go.contacts')),
        this.command('go.files', text.menuGoFiles, this.keyOf('go.files')),
        { type: 'separator' },
        {
          id: 'go.back',
          label: text.menuGoBack,
          accelerator: mac ? 'Cmd+[' : 'Alt+Left',
          click: () => {
            const window = focused();
            if (window) hooks.back(window, -1);
          },
        },
        {
          id: 'go.forward',
          label: text.menuGoForward,
          accelerator: mac ? 'Cmd+]' : 'Alt+Right',
          click: () => {
            const window = focused();
            if (window) hooks.back(window, 1);
          },
        },
      ],
    };

    const windowMenu: MenuItemConstructorOptions = {
      id: 'window',
      label: text.menuWindow,
      submenu: [
        // Windows and Linux apps don't minimise on Ctrl+M (Outlook checks for mail there):
        // the role brings that key along, so only a Mac gets the role.
        mac ? { role: 'minimize', label: text.menuMinimize } : { id: 'window.minimize', label: text.menuMinimize, click: onFocused((window) => window.minimize()) },
        ...(mac ? [{ role: 'zoom' } as MenuItemConstructorOptions] : []),
        {
          id: 'window.cycle',
          label: text.menuCycle,
          // macOS has its own for this in the system; Ctrl+` is for the rest.
          accelerator: mac ? 'Cmd+`' : 'Ctrl+`',
          click: () => windows?.cycle(1),
        },
        // Only in a page that shows tabs: it reports these, and any other page has no use for them.
        ...(this.showsTabs() ? [
          { type: 'separator' } as MenuItemConstructorOptions,
          this.command('tabs.next', text.menuNextTab, { accelerator: 'Ctrl+Tab' }),
          this.command('tabs.previous', text.menuPreviousTab, { accelerator: 'Ctrl+Shift+Tab' }),
          this.command('tabs.reopen', text.menuReopenTab, { accelerator: 'CmdOrCtrl+Shift+T' }),
        ] : []),
        ...(mac ? [{ type: 'separator' } as MenuItemConstructorOptions, { role: 'front' } as MenuItemConstructorOptions] : []),
        ...this.windowEntries(),
      ],
    };

    const helpMenu: MenuItemConstructorOptions = {
      id: 'help',
      label: text.menuHelp,
      ...(mac ? { role: 'help' } : {}),
      submenu: [
        this.command('help.shortcuts', text.menuShortcuts, this.pageKey('?')),
        { id: 'help.docs', label: text.menuDocs, click: () => void shell.openExternal('https://bulwarkmail.org/docs').catch(() => {}) },
        ...this.extras('help'),
        ...(mac ? [] : [{ type: 'separator' } as MenuItemConstructorOptions, { role: 'about', label: text.menuAbout } as MenuItemConstructorOptions]),
      ],
    };

    const appMenu: MenuItemConstructorOptions = {
      id: 'app',
      label: app.name,
      submenu: [
        { role: 'about', label: text.menuAbout },
        { type: 'separator' },
        this.command('file.settings', text.menuSettings, { id: 'app.settings', accelerator: 'Cmd+,', click: () => this.dispatch('go.settings') }),
        ...this.extras('app'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    };

    // Only Mail, or a composer, has a Message menu. Left out rather than hidden: a native
    // bar may still draw a hidden top-level menu, and it would keep its Alt letter.
    const bar = [fileMenu, editMenu, viewMenu, ...(mail || composing ? [messageMenu] : []), goMenu, windowMenu, helpMenu];
    // A hidden line (Reading pane outside Mail) leaves its lines around it: one is enough.
    for (const menu of [appMenu, ...bar]) menu.submenu = tidySeparators(menu.submenu as MenuItemConstructorOptions[]);
    if (this.locked) for (const menu of [appMenu, ...bar]) greyWhileLocked(menu.submenu as MenuItemConstructorOptions[]);
    assignMnemonics(bar.map((item) => item.label as string)).forEach((label, index) => {
      bar[index].label = label;
    });
    return [
      ...(mac ? [appMenu] : []),
      ...bar,
      ...(hooks.devTools ? [{ label: 'Develop', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }] } as MenuItemConstructorOptions] : []),
    ];
  }

  rebuild(): void {
    this.builtShape = this.shapeNow();
    const template = this.buildTemplate();
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    this.refreshNames(template);
  }

  // ─── The state a page reports ───────────────────────────────

  setCommandState(window: BrowserWindow, state: MenuState): void {
    this.stateByWindow.set(window, state);
    this.showState();
  }

  /** A bare preview reports nothing, so what the organisation allows comes from the main window. */
  commandState(window: BrowserWindow): MenuState | undefined {
    return this.stateByWindow.get(window) ?? (this.windows?.managedFor(window) ? undefined : (() => {
      const main = this.windows?.mainWindow();
      return main ? this.stateByWindow.get(main) : undefined;
    })());
  }

  // ─── The strip for a window with no native bar ──────────────

  private barItems: { entry: MenuBarEntry; item: MenuItem }[] = [];

  private refreshNames(template: MenuItemConstructorOptions[]): void {
    const menu = Menu.getApplicationMenu();
    this.barItems = (menu?.items ?? []).flatMap((item, index) => {
      const source = template[index];
      const label = typeof source?.label === 'string' ? source.label : item.label;
      if (!item.submenu || !source?.id || source.visible === false) return [];
      return [{ entry: { id: source.id, label: withoutMnemonic(label), mnemonic: mnemonicOf(label) }, item }];
    });
  }

  barEntries(): MenuBarEntry[] {
    return this.barItems.map(({ entry }) => entry);
  }

  /**
   * A menu of the bar as the OS draws it, where the page says its name is (CSS pixels). A menu
   * with a line the page's bar may not run (`holdsOsMenuLine`) never opens here, whatever input
   * came before the call: the page would pick the moment it comes up, and with it what the
   * user's next key or click lands on. Main opens that menu itself, on Alt and its letter
   * (`openOwnMenu`). The call has no answer, whether the menu opened or not.
   */
  popupBarMenu(window: BrowserWindow, id: string, x: number, y: number): void {
    const found = this.barItems.find(({ entry }) => entry.id === id);
    if (!found?.item.submenu || holdsOsMenuLine(found.item.submenu.items as unknown as BarSourceItem[])) return;
    const scale = window.webContents.getZoomFactor();
    this.popupOsMenu(window, found.item.submenu, { x: Math.round(x * scale), y: Math.round(y * scale) });
  }

  private popupOsMenu(window: BrowserWindow, menu: Menu, place: { x: number; y: number }): void {
    popupMenu(menu, {
      window,
      ...place,
      // A bar that hides behind Alt goes when its menu does.
      callback: () => {
        if (!window.isDestroyed()) this.showBar(window, { visible: false });
      },
    });
  }

  /**
   * Alt and the letter of a menu with a line only the OS's menu may run, as main read the keys
   * (window-input.ts, from `before-input-event`, which no script in the page reaches). Main
   * opens that menu as the OS's own right then, where it chooses (`ownPlaceFor`), and doesn't
   * ask the page's bar to open it. A bar that has the keys (Alt was pressed first) is told to
   * let them go before the menu comes up: the page then puts the focus back where the user was,
   * and a line such as Paste works on that field, not on the bar. Whether it did.
   */
  private openOwnMenu(window: BrowserWindow, id: string): boolean {
    const found = this.barItems.find(({ entry }) => entry.id === id);
    if (!found?.item.submenu || !holdsOsMenuLine(found.item.submenu.items as unknown as BarSourceItem[])) return false;
    if (this.barShown.has(window)) this.showBar(window, { visible: false });
    this.popupOsMenu(window, found.item.submenu, this.ownPlaceFor(window));
    return true;
  }

  /**
   * Where main opens a menu of its own accord, in the window's pixels: at the window's left
   * edge, from the bottom of its top row (the page's bar as reported, never more than the
   * title bar's height times the zoom). The page has no say in the place, and none in the
   * moment: that is the user's key. The pointer can be anywhere, over one of its lines too.
   */
  private ownPlaceFor(window: BrowserWindow): { x: number; y: number } {
    return { x: 0, y: this.windows?.overlayHeightOf(window) ?? 0 };
  }

  /** Windows whose bar has the keys: Alt was pressed there. */
  private readonly barShown = new WeakSet<BrowserWindow>();
  /** Windows whose page draws the whole bar and says when it goes (`barReport`). */
  private readonly barReporting = new WeakSet<BrowserWindow>();

  isBarShown(window: BrowserWindow): boolean {
    return this.barShown.has(window);
  }

  /** The page closes its own menus with Escape, and only then the bar. An older page can't. */
  barHandlesEscape(window: BrowserWindow): boolean {
    return this.barReporting.has(window);
  }

  /**
   * Main's own word to the page's bar: Alt, Alt and a menu's letter, Escape, the focus gone.
   * Alt and the letter of a menu only the OS's menu may open doesn't go to the page: main
   * opens that menu itself (`openOwnMenu`).
   */
  showBar(window: BrowserWindow, event: MenuBarEvent): void {
    if (event.visible && event.open && this.openOwnMenu(window, event.open)) return;
    if (event.visible) this.barShown.add(window);
    else this.barShown.delete(window);
    window.webContents.send(CHANNEL.menuBarEvent, { ...event, pinned: this.barPinned() });
  }

  barPinned(): boolean {
    return this.windows?.menuBarPinned() ?? false;
  }

  /** "Always show the menu bar", from the View menu or the settings page: every window, at once. */
  setBarPinned(pinned: boolean): void {
    const windows = this.windows;
    if (!windows || process.platform === 'darwin') return;
    windows.setMenuBarPinned(pinned);
    for (const { window } of windows.all()) {
      if (!window.isDestroyed()) window.webContents.send(CHANNEL.menuBarEvent, { visible: this.barShown.has(window), pinned } satisfies MenuBarEvent);
    }
    this.scheduleRebuild();
  }

  /** What the page's bar holds: every menu, with what's enabled and ticked in that window now. */
  barMenus(window: BrowserWindow): MenuBarMenu[] {
    // The state of the window asking, not the last one that had the focus.
    if (BrowserWindow.getFocusedWindow() === window) this.applyState();
    return this.barItems.map(({ entry, item }) => ({
      ...entry,
      items: barItemsOf((item.submenu?.items ?? []) as unknown as BarSourceItem[], String(this.topIndex(item))),
    }));
  }

  private topIndex(item: MenuItem): number {
    return Menu.getApplicationMenu()?.items.indexOf(item) ?? -1;
  }

  /** Set while a line of the page's bar runs, for `dispatch`. */
  private runningBarPick = false;

  /**
   * A line of the page's bar was picked: the same item the native menu has, clicked in that
   * window. Which line is the page's word, so main holds it to the click or key that reached
   * the window a moment ago, as main saw it, and notes no gesture of its own. One click or key
   * runs one line. A letter runs only the line it's the underlined letter of. A line whose role
   * is not known to be the page's to run, Paste first of all, never runs from here, whatever
   * the page says about where it drew it (`pageBarMayRun`): it's in the menu the OS draws, and
   * on its keys.
   */
  runBarItem(window: BrowserWindow, key: unknown, label: unknown): void {
    const menu = Menu.getApplicationMenu();
    if (!menu || typeof key !== 'string' || typeof label !== 'string' || window.isDestroyed()) return;
    const item = findBarItem(menu.items as unknown as (BarSourceItem & MenuItem)[], key, label);
    if (!item || !item.enabled || !pageBarMayRun(item)) return;
    const pick = takePick(window.webContents);
    if (!pick) return;
    if (pick.kind === 'letter' && this.barLetterOf(key) !== pick.letter) return;
    this.runningBarPick = true;
    try {
      item.click(undefined, window, window.webContents);
    } finally {
      this.runningBarPick = false;
    }
  }

  /** The underlined letter of a line of the page's bar, lower case, as `barMenus` gives it. */
  private barLetterOf(key: string): string | null {
    const find = (lines: MenuBarItem[]): MenuBarItem | null => {
      for (const line of lines) {
        if (line.key === key) return line;
        const inner = line.items ? find(line.items) : null;
        if (inner) return inner;
      }
      return null;
    };
    for (const { item } of this.barItems) {
      const line = find(barItemsOf((item.submenu?.items ?? []) as unknown as BarSourceItem[], String(this.topIndex(item))));
      if (line) return line.mnemonic === undefined ? null : (line.label[line.mnemonic] ?? '').toLowerCase() || null;
    }
    return null;
  }

  /** The page's bar, or without it the page's own top row, takes this much room, or none, and the bar has the keys or not. */
  barReport(window: BrowserWindow, report: unknown): void {
    const { height, active } = (report ?? {}) as Partial<MenuBarReport>;
    if (typeof height !== 'number' || typeof active !== 'boolean') return;
    // Its first word: it's listening now, and may have to show the bar from the start.
    const first = !this.barReporting.has(window);
    this.barReporting.add(window);
    if (first && this.barPinned()) window.webContents.send(CHANNEL.menuBarEvent, { visible: active, pinned: true } satisfies MenuBarEvent);
    if (active) this.barShown.add(window);
    else this.barShown.delete(window);
    this.windows?.setMenuBarHeight(window, height, active);
  }
}
