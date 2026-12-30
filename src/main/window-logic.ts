/** The parts of the window manager with no windows in them. */

import type { BrowserWindowConstructorOptions } from 'electron';
import type { FlushAnswer, WindowType } from '../shared/bridge';

/** The app's toolbar row (h-14), so the window's buttons line up with what's next to them. */
export const TITLE_BAR_HEIGHT = 56;
/**
 * macOS: a dedicated top strip above the app's columns for the traffic lights.
 * The three buttons (~52-58 px wide from x = 14) are wider than the 56 px
 * navigation rail, so embedding them in the toolbar row splits them across
 * the rail and folder column border.
 */
export const MAC_TITLE_BAR_HEIGHT = 38;
export const MAC_TRAFFIC_LIGHT_POSITION = { x: 14, y: 12 } as const;
/** Whatever's under the buttons shows through: the app draws to the top of the window. */
export const OVERLAY_COLOUR = '#00000000';

/**
 * Injected on macOS for the app's origin so both current and older webmail
 * servers reserve the top strip above the rail and sidebar for the traffic
 * lights. Collapses to 0 in fullscreen when Chromium hides the overlay and
 * removes `data-window-controls`.
 */
export const MAC_TITLE_BAR_CSS = [
  'html[data-window-controls] {',
  '  --app-top-inset: calc(env(safe-area-inset-top, 0px) + var(--titlebar-row-height));',
  '  --titlebar-inset: var(--titlebar-row-height);',
  '}',
  'html[data-window-controls]:not([data-menu-bar]) {',
  '  --drawer-band: 0px;',
  '}',
  'html[data-window-controls]:not([data-menu-bar]):not([dir="rtl"])[data-left-drawer="inset"],',
  'html[data-window-controls]:not([data-menu-bar])[dir="rtl"][data-right-drawer="inset"] {',
  '  --drawer-inset: 0px;',
  '}',
  'html[data-window-controls-left] [data-window-rail] {',
  '  padding-top: 0;',
  '}',
  'html[data-window-controls]:not([data-interface-layout="mountain-view"]) [data-window-end-column] {',
  '  padding-top: 0;',
  '}',
  'html[data-window-controls]:not([data-interface-layout="mountain-view"]) [data-window-only] {',
  '  display: none !important;',
  '}',
  'html[data-window-controls]:not([dir="rtl"]) [data-window-beside-controls] {',
  '  top: calc(var(--app-top-inset) + 1.25rem);',
  '  right: 1.25rem;',
  '}',
].join('\n');

export interface ChromeOptionsInput {
  platform: NodeJS.Platform;
  wantsOverlay: boolean;
  menuBarPinned: boolean;
  overlayHeight: number;
  symbolColor: string;
}

/** Window-frame options for a new BrowserWindow on `platform`. */
export function chromeOptionsFor(input: ChromeOptionsInput): BrowserWindowConstructorOptions {
  // A native bar hides behind Alt, unless the user wants it always.
  if (!input.wantsOverlay) return { autoHideMenuBar: !input.menuBarPinned };
  if (input.platform === 'darwin') {
    return {
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
      titleBarOverlay: { height: MAC_TITLE_BAR_HEIGHT },
    };
  }
  return {
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: OVERLAY_COLOUR, symbolColor: input.symbolColor, height: input.overlayHeight },
  };
}

/** Whether a document at `url` should receive the macOS top-inset stylesheet. */
export function shouldInjectMacTitleBarCss(platform: NodeJS.Platform, wantsOverlay: boolean, url: string, origin: string): boolean {
  if (platform !== 'darwin' || !wantsOverlay) return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** The window after this one, wrapping round. Null with nothing else to go to. */
export function nextInCycle(ids: readonly number[], current: number | undefined, direction: 1 | -1): number | null {
  if (ids.length === 0) return null;
  const at = current === undefined ? -1 : ids.indexOf(current);
  if (at === -1) return ids[0];
  const next = ids[(at + direction + ids.length) % ids.length];
  return next === current ? null : next;
}

/**
 * Whether the next main window starts hidden: a start in the tray, or a toast's button that
 * needs the page but not the window. Someone asking to see the app before that window exists
 * (a toast clicked while the app is still starting) wins, whichever of the two came first.
 */
export class MainStart {
  private hidden = false;
  private wanted = false;

  startHidden(): void {
    if (!this.wanted) this.hidden = true;
  }

  wantShown(): void {
    this.wanted = true;
    this.hidden = false;
  }

  /** The main window is being made: whether it starts hidden. Both wishes are spent. */
  take(): boolean {
    const hidden = this.hidden;
    this.hidden = false;
    this.wanted = false;
    return hidden;
  }
}

/**
 * What "show me the app" does. `hidden`: the page has work to do, the window stays where it is.
 * Until the boot opens the main window there's nothing to show, so what was asked is kept for it.
 */
export function showMainStep(input: { booted: boolean; hasMain: boolean; hidden: boolean }): 'keep-wish' | 'start-hidden' | 'open' | 'focus' | 'none' {
  if (!input.booted) return input.hidden ? 'start-hidden' : 'keep-wish';
  if (!input.hasMain) return 'open';
  return input.hidden ? 'none' : 'focus';
}

export function sumAnswers(answers: FlushAnswer[]): { failed: number; unsent: number; documents: string[] } {
  let failed = 0;
  let unsent = 0;
  const documents: string[] = [];
  for (const answer of answers) {
    if (typeof answer?.failed === 'number' && answer.failed > 0) failed += answer.failed;
    else if (answer?.timedOut === true) failed += 1;
    if (typeof answer?.unsent === 'number' && answer.unsent > unsent) unsent = answer.unsent;
    // From a page, so nothing but short lines of text.
    if (Array.isArray(answer?.documents)) documents.push(...answer.documents.filter((name): name is string => typeof name === 'string').slice(0, 20).map((name) => name.slice(0, 200)));
  }
  return { failed, unsent, documents };
}

/** What the question before closing says: the documents by name, where only they are in doubt. */
export function unsavedTitleFor(text: { unsavedTitle: string; unsavedDocuments: string }, { failed, documents }: { failed: number; documents: string[] }): string {
  return documents.length > 0 && documents.length >= failed ? text.unsavedDocuments.replaceAll('{names}', documents.join(', ')) : text.unsavedTitle;
}

/** A path of the app's as at the root of its site: `/mail/settings` is `/settings` for a webmail under `/mail`. */
export function withoutBasePath(pathname: string, basePath: string): string {
  if (!basePath || (pathname !== basePath && !pathname.startsWith(`${basePath}/`))) return pathname;
  return pathname.slice(basePath.length) || '/';
}

/** Page frame names can lose punctuation. Locale and the way a message opened don't change its identity. */
export function messageIdentity(raw: string): string {
  try {
    const url = new URL(raw);
    const segment = url.pathname.match(/\/popout\/message\/([^/]+)\/?$/)?.[1];
    if (!segment) return raw;
    let id = segment;
    try {
      id = decodeURIComponent(segment);
    } catch {
      // Malformed percent-encoding: keep as written.
    }
    return JSON.stringify([
      url.origin,
      id,
      url.searchParams.get('account') || null,
      url.searchParams.get('owner') || null,
      url.searchParams.get('blob') || null,
    ]);
  } catch {
    return raw;
  }
}

/** The window type a same-origin URL belongs in, by its path without the base path. Locale prefix optional. */
export function windowTypeOf(pathname: string): WindowType {
  const path = pathname.replace(/^\/[a-zA-Z]{2}(?:-[a-zA-Z]{2,4})?(?=\/)/, '');
  if (/^\/popout\/message(\/|$)/.test(path)) return 'message';
  if (/^\/popout\/compose(\/|$)/.test(path)) return 'composer';
  if (/^\/popout\/document(\/|$)/.test(path)) return 'document';
  if (/^\/settings(\/|$)/.test(path)) return 'settings';
  return 'main';
}

/** Whether a saved session entry may reopen under `origin`: https or an explicitly allowed http origin. */
export function isRestorableSessionUrl(raw: string, origin: string, type: WindowType, addressPath = ''): boolean {
  // Saved by an older version, which opened Settings as a window.
  if (type === 'settings') return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === origin && windowTypeOf(withoutBasePath(url.pathname, addressPath)) === type;
  } catch {
    return false;
  }
}
