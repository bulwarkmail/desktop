/**
 * What the OS features share: the settings, the pause, the lock, the page's summary and
 * the way to the main window's page. Commands wait here until that page listens, so a
 * file double-clicked before the app is up isn't lost.
 */

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { CHANNEL, type OsCommand, type OsSettings, type OsStatus, type OsSummary, type QuickComposeStatus } from '../../shared/bridge';
import { LinkRateLimit } from '../deep-link';
import type { ManagedWindow } from '../windows';
import type { FeatureContext } from './index';
import { cleanSettingsPatch, currentOsSettings, defaultSettings, onlyMessageFiles, PAUSE_UNTIL_TURNED_ON, toastCopyText } from './os-rules';

const EMPTY_SUMMARY: OsSummary = { unread: [], recent: [], nextEvent: null };
/** How often to look whether a pause is over: one long timer may not count the computer's sleep. */
const PAUSE_LOOK_MS = 60_000;

/** What a main window's page has said since it loaded. */
interface MainPage {
  contents: WebContents;
  /** It said it's open, and nothing has locked since. */
  open: boolean;
  /** It listens to commands. */
  listens: boolean;
  /** It opens an .eml in a message window of its own (an older page shows it in the main window). */
  opensMessageFiles: boolean;
}

export class OsHub extends EventEmitter<{
  /** The settings, what changed, and the settings before. */
  settings: [OsSettings, Partial<OsSettings>, OsSettings];
  status: [OsStatus];
  summary: [OsSummary];
  badge: [number];
  locked: [boolean];
  /** Sign-out, a wipe or a quit: nothing of this account stays on the OS's surfaces. */
  cleared: [];
}> {
  private readonly defaults = defaultSettings(process.platform, process.env);
  private readonly pending: OsCommand[] = [];
  private receiver: WebContents | null = null;
  /** The receiving page's `opensMessageFiles`. */
  private receiverOpensMessageFiles = false;
  /**
   * Fails closed. `unknown` until the main window's page has said, and again after it
   * navigates: no content on any surface, and no toast's button acts. `main` is a lock
   * main decided on (the app lock's call): no page can lift that.
   */
  private lockState: 'unknown' | 'open' | 'page' | 'main' = 'unknown';
  private summaryNow: OsSummary = EMPTY_SUMMARY;
  private badgeNow = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  shortcutActive = false;
  /**
   * This start came from the login entry made for "Open again after a restart" alone: the
   * user hasn't asked to start at login, so their "Start in the tray" doesn't apply.
   */
  startedForRestart = false;
  /** False when there is neither a tray nor the macOS Dock to bring a hidden window back. */
  canHide = true;
  /** Opens the quick composer: os-quick-compose.ts. */
  quickCompose: (() => void) | null = null;
  quickComposeStatus: QuickComposeStatus | undefined;
  /** Writes to the clipboard, for a toast's copy button: os-toasts.ts. */
  copyText: ((text: string) => void) | null = null;
  /**
   * Puts the main window in front when Windows wouldn't, for a toast's click: os-toasts.ts.
   * The click starts a second process, and Windows gives neither it nor this one the
   * foreground, so a plain focus only flashes the taskbar button.
   */
  toFront: (() => void) | null = null;
  /** Every main window's page. File > New window opens more of them, and any can become `mainWindow()`. */
  private readonly mainPages = new Map<ManagedWindow, MainPage>();
  /** Any web page can fire `bulwark://new` in a loop, and each would take the focus. */
  private readonly newMessageLimit = new LinkRateLimit();

  constructor(readonly ctx: FeatureContext) {
    super();
    this.setMaxListeners(20);
    this.watchPause();
    ctx.windows.on('created', (managed) => {
      if (managed.type !== 'main') return;
      const { webContents } = managed.window;
      const page: MainPage = { contents: webContents, open: false, listens: false, opensMessageFiles: false };
      this.mainPages.set(managed, page);
      // A new page listens anew. A route change in the page isn't a navigation here.
      webContents.on('did-navigate', () => {
        page.open = false;
        page.listens = false;
        if (this.receiver === webContents) this.receiver = null;
        if (this.lockState === 'open' && this.isMainPage(webContents)) this.setLockState('unknown');
      });
    });
    ctx.windows.on('closed', (managed) => {
      if (managed.type !== 'main') return;
      const closed = this.mainPages.get(managed);
      this.mainPages.delete(managed);
      if (closed && this.receiver === closed.contents) this.receiver = null;
      // Another main window takes over. Its page has said all this already and won't say it again.
      const next = this.pageOfMainWindow();
      if (!next) return;
      if (next.open && this.lockState === 'unknown') this.setLockState('open');
      if (next.listens && !this.receiver) this.receive(next.contents, next.opensMessageFiles);
    });
  }

  /** Waits for the end of a pause to announce it: the tray's menu is built ahead. */
  private watchPause(): void {
    if (this.pauseTimer) clearTimeout(this.pauseTimer);
    this.pauseTimer = null;
    const until = this.pausedUntil();
    if (until === null || until >= PAUSE_UNTIL_TURNED_ON) return;
    this.pauseTimer = setTimeout(() => {
      this.watchPause();
      if (!this.pauseTimer) this.announce();
    }, Math.min(until - Date.now(), PAUSE_LOOK_MS));
    this.pauseTimer.unref?.();
  }

  private isMainPage(contents: WebContents): boolean {
    return this.ctx.windows.mainWindow()?.webContents === contents;
  }

  private pageOfMainWindow(): MainPage | undefined {
    return [...this.mainPages.values()].find(({ contents }) => this.isMainPage(contents));
  }

  settings(): OsSettings {
    return currentOsSettings({ ...this.defaults, ...this.ctx.state.data.os }, process.platform);
  }

  status(): OsStatus {
    return { settings: this.settings(), pausedUntil: this.pausedUntil(), shortcutActive: this.shortcutActive, quickCompose: this.quickComposeStatus };
  }

  update(patch: unknown): OsStatus {
    const clean = cleanSettingsPatch(patch);
    if (Object.keys(clean).length > 0) {
      const before = this.settings();
      this.ctx.state.data.os = { ...this.ctx.state.data.os, ...clean };
      this.ctx.state.touch();
      this.emit('settings', this.settings(), clean, before);
    }
    this.announce();
    return this.status();
  }

  /** From a listener of `settings` that couldn't carry a change out: the status that follows says so. */
  takeBack(settings: Partial<OsSettings>): void {
    this.ctx.state.data.os = { ...this.ctx.state.data.os, ...settings };
    this.ctx.state.touch();
  }

  announce(): void {
    const status = this.status();
    this.ctx.windows.broadcast(CHANNEL.osStatusChanged, status);
    this.emit('status', status);
  }

  /** A pause that has run out reads as none. */
  pausedUntil(): number | null {
    const until = this.ctx.state.data.osPausedUntil;
    return typeof until === 'number' && until > Date.now() ? until : null;
  }

  setPaused(until: number | null): void {
    this.ctx.state.data.osPausedUntil = until;
    this.ctx.state.touch();
    this.watchPause();
    this.announce();
  }

  /** Anything but a known open state counts as locked. */
  get locked(): boolean {
    return this.lockState !== 'open';
  }

  /** Really locked, as opposed to not having heard yet: what's already delivered goes. */
  get lockIsReal(): boolean {
    return this.lockState === 'page' || this.lockState === 'main';
  }

  private setLockState(next: 'unknown' | 'open' | 'page' | 'main'): void {
    const before = this.locked;
    this.lockState = next;
    if (this.lockIsReal) {
      this.summaryNow = EMPTY_SUMMARY;
      // What waits for the page and names a message must not run after the unlock either.
      const kept = this.pending.filter((command) => command.type !== 'notification' && command.type !== 'open-message');
      this.pending.length = 0;
      this.pending.push(...kept);
    }
    if (before !== this.locked || this.lockIsReal) this.emit('locked', this.locked);
  }

  /**
   * From the bridge. Any window may lock. Only the main window's page may say it's open,
   * and not if main locked it. A privileged plugin in that page can reach this call too,
   * which is why the app lock's own state is kept with setLockedByMain.
   */
  setLockedByPage(locked: boolean, contents: WebContents): void {
    const pages = [...this.mainPages.values()];
    if (locked) {
      for (const page of pages) page.open = false;
      if (this.lockState !== 'main') this.setLockState('page');
      return;
    }
    const page = pages.find((one) => one.contents === contents);
    if (page) page.open = true;
    if (this.lockState === 'main' || !this.isMainPage(contents)) return;
    this.setLockState('open');
  }

  /** For the app lock in main: its verdict stands over anything a page says. */
  setLockedByMain(locked: boolean): void {
    this.setLockState(locked ? 'main' : 'open');
  }

  get summary(): OsSummary {
    return this.locked ? EMPTY_SUMMARY : this.summaryNow;
  }

  /** Sign-out, wipe, quit. */
  clearSurfaces(): void {
    this.summaryNow = EMPTY_SUMMARY;
    this.badgeNow = 0;
    this.emit('summary', this.summary);
    this.emit('badge', 0);
    this.emit('cleared');
  }

  setSummary(summary: OsSummary): void {
    this.summaryNow = summary;
    this.emit('summary', this.summary);
  }

  get badge(): number {
    return this.badgeNow;
  }

  setBadge(count: number): void {
    if (count === this.badgeNow) return;
    this.badgeNow = count;
    this.emit('badge', count);
  }

  /** Signs what a toast's buttons hand back: toastUrl in os-rules.ts. */
  toastSecret(): string {
    const { state } = this.ctx;
    if (!state.data.osToastSecret) {
      state.data.osToastSecret = randomBytes(32).toString('base64url');
      state.save();
    }
    return state.data.osToastSecret;
  }

  /** A button shouldn't throw a window in the user's face; the page opens the message if it can't. */
  toastAction(action: string, context: string, reply?: string): void {
    // An old toast's Delete must not act behind the lock. The lock screen is what opens.
    if (this.locked) {
      // Starting, main hasn't heard from a page yet. A button leaves the window to the start, in
      // the tray or not: asking for it would win over a start in the tray. A click, or a lock
      // that's real, brings it up.
      const starting = !this.lockIsReal && !this.ctx.windows.mainWindow();
      if (!starting || action === 'open' || action === 'reply') this.showForClick();
      return;
    }
    if (action.startsWith('copy:')) {
      const text = toastCopyText(action);
      if (text !== null) this.copyText?.(text);
      return;
    }
    if (action === 'open' || action === 'reply') {
      this.dispatch({ type: 'notification', action, context, reply });
      this.toFront?.();
    } else this.dispatch({ type: 'notification', action, context }, { show: false });
  }

  private showForClick(): void {
    this.ctx.showMain();
    this.toFront?.();
  }

  /** The main window's page says it listens. Only that page: pop-outs don't act on these. */
  subscribe(contents: WebContents, options?: unknown): void {
    const opensMessageFiles = !!options && typeof options === 'object' && (options as { messageFileWindows?: unknown }).messageFileWindows === true;
    const page = [...this.mainPages.values()].find((one) => one.contents === contents);
    if (page) Object.assign(page, { listens: true, opensMessageFiles });
    if (this.isMainPage(contents)) this.receive(contents, opensMessageFiles);
  }

  private receive(contents: WebContents, opensMessageFiles: boolean): void {
    this.receiver = contents;
    this.receiverOpensMessageFiles = opensMessageFiles;
    this.flush();
  }

  /** The main window's page, listening now, opens an .eml in a window of its own. */
  get messageFileWindows(): boolean {
    return !!this.receiver && !this.receiver.isDestroyed() && this.receiverOpensMessageFiles;
  }

  private flush(): void {
    const receiver = this.receiver;
    if (!receiver || receiver.isDestroyed()) return;
    for (const command of this.pending.splice(0)) receiver.send(CHANNEL.osCommand, command);
  }

  /** `show` brings the main window up. Without it, there still has to be a page to do the work. */
  dispatch(command: OsCommand, options: { show: boolean } = { show: true }): void {
    // A new message from outside the app is its own small window. One with parameters for
    // a plugin goes to the page, which hands them over once its composer is open.
    if (command.type === 'new-message' && this.quickCompose && !command.params) {
      if (this.newMessageLimit.allow(Date.now())) this.quickCompose();
      return;
    }
    this.pending.push(command);
    this.flush();
    const { windows } = this.ctx;
    // A mail link, and files for a new message (Send to, Open with), open a compose window of
    // their own (the page's mail-app.tsx) and the main window stays where it is, as with Outlook.
    // The page brings it up when it has to ask something or the composer opens there after all.
    // So does a saved message (.eml) for a page that opens it in a message window of its own;
    // signed out or offline, that page brings the main window up itself. Locked, the lock
    // screen shows.
    const forNewMessage = command.type === 'mailto' || (command.type === 'files' && command.reason === 'attach' && !command.ask);
    const messageFiles = command.type === 'files' && command.reason === 'open' && onlyMessageFiles(command) && this.messageFileWindows;
    const ownWindow = (forNewMessage || messageFiles) && !this.locked && !!windows.mainWindow();
    if (options.show && !ownWindow) {
      this.ctx.showMain();
    } else if (!windows.mainWindow()) {
      // Not a wish to see it: while the app starts, that would win over a start in the tray.
      this.ctx.showMain({ hidden: this.canHide });
    }
  }
}
