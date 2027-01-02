/**
 * Where a window may go.
 *
 * The app stays on its origin. Anything else opens in the system browser, or in the
 * program the OS has for a mail, phone, text or calendar address, by the rules in
 * openExternally. The exceptions are the ones the webmail depends on: about:blank and
 * blob: pop-ups for print and previews (print calls document.write on the pop-up), and in
 * instance mode the SSO redirect chain, which has to run in the window so the
 * instance's own cookies come back with it. A plugin's sign-in, which the webmail
 * asks for through the bridge, runs in a window of its own on the same session for the
 * same reason (openSignInWindow). So does a sign-in pop-up of an app framed in the page, such
 * as an inline sidebar app (isFramedAppSignIn): its cookie has to land where the frame reads it.
 * And so does the sign-in the webmail offers for an app that opens no pop-up (openAppSignInWindow).
 */

import { BrowserWindow, screen, shell, webFrameMain, type BrowserWindowConstructorOptions, type WebContents, type WebPreferences, type WebFrameMain } from 'electron';
import type { Mode } from '../shared/bridge';
import { FORCED_SSO_LIMIT_MS, SsoChain, UNCLICKED_OPEN_MS, externalOpenAllowed, isFramedAppSignIn, isJmapProxyPath, isSsoStart, looksLikeProviderLogout, opensWithoutOpener, parse, sameOrigin, shownHost } from './navigation-rules';
import { adoptDialogSurface, dialogSurfaceOptions, isDialogFrameName } from './dialog-surfaces';
import { printPreviews } from './features/print';
import { isPrintFrameName } from './print-rules';
import { isPress, takeUserGesture, watchUserGestures } from './user-gesture';
import { fitInto } from './window-placement';
import { windowTypeOf, type WindowManager } from './windows';

/**
 * When web addresses last went to the browser with no click, per server origin the app runs for,
 * across all its windows (pop-ups included), for the limit (externalOpenAllowed). Main's own
 * calls have a count of their own.
 */
const unclicked = new Map<string, number[]>();
const MAIN_OWN = 'main';

/**
 * An address in the program the OS has for it, by externalOpenAllowed. `from` is who asked: a
 * window, whose click main saw or not (the gesture is spent), or `user` for a pick in a menu
 * the OS drew. With none it's main's own address, held to the rules of a call with no click.
 * `origin` is the server the asking window's app is for: its windows share one limit.
 */
export function openExternally(url: string, from?: WebContents | 'user', origin?: string): boolean {
  const parsed = parse(url);
  const window = from === undefined || from === 'user' ? null : from;
  const clicked = from === 'user' || (window !== null && !window.isDestroyed() && takeUserGesture(window));
  const bucket = window ? origin ?? MAIN_OWN : MAIN_OWN;
  const now = Date.now();
  const recent = (unclicked.get(bucket) ?? []).filter((at) => now - at < UNCLICKED_OPEN_MS);
  if (!externalOpenAllowed(parsed, clicked, recent.length)) return false;
  if (!clicked) {
    recent.push(now);
    unclicked.set(bucket, recent);
  }
  void shell.openExternal(parsed!.toString()).catch(() => {});
  return true;
}

export interface GuardOptions {
  mode: Mode;
  origin: string;
  windows: () => WindowManager;
  /** The server is forced: a sign-in chain gets a time limit. */
  forced?: () => boolean;
}

/**
 * window.open's features string sets window options wherever the handler doesn't name them, and
 * anything with a pop-up writes it: a cross-origin frame with allow-popups could put a fake prompt
 * on top of every app. `fullscreen: false` alone would take away macOS's full screen button, so
 * `fullscreenable` puts that back.
 */
const NOT_FROM_FEATURES: BrowserWindowConstructorOptions = {
  alwaysOnTop: false,
  opacity: 1,
  frame: true,
  kiosk: false,
  fullscreen: false,
  fullscreenable: true,
  skipTaskbar: false,
  transparent: false,
  title: 'Bulwark',
};

/** A pop-up without the bridge: print pages and blob previews. */
function bareWindowOptions(preferences: WebPreferences): BrowserWindowConstructorOptions {
  return {
    ...NOT_FROM_FEATURES,
    autoHideMenuBar: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: preferences.devTools,
    },
  };
}

/** The origins of the frames in a page other than the page's own: inline apps and other embedded pages. */
function framedOrigins(contents: WebContents, origin: string): string[] {
  const out = new Set<string>();
  try {
    for (const frame of contents.mainFrame.framesInSubtree) {
      if (frame.parent && frame.origin !== origin) out.add(frame.origin);
    }
  } catch {
    // The page went away meanwhile.
  }
  return [...out];
}

/**
 * Per page, the https origins that say whose app each of its own frames is, by the frame's tree
 * node: of the address the page gave it, and of the one it last showed.
 */
const frameOrigins = new WeakMap<WebContents, Map<number, { given?: string; shown?: string }>>();

/**
 * Remembers what a page's own frames are for. An app that goes to its provider by itself is
 * stopped by the page's frame-src and leaves an error page, which has no origin: this still
 * knows whose frame it is. One that redirects there right away never shows a page of its own,
 * so the address the page gave the frame counts too. Where a frame goes by itself, such as by a
 * link in a message, doesn't before it's shown.
 */
function watchFrameOrigins(contents: WebContents): void {
  const seen = new Map<number, { given?: string; shown?: string }>();
  frameOrigins.set(contents, seen);
  const note = (frame: WebFrameMain | null | undefined, url: string, as: 'given' | 'shown') => {
    const target = parse(url);
    if (!frame || frame.parent !== contents.mainFrame || target?.protocol !== 'https:') return;
    seen.set(frame.frameTreeNodeId, { ...seen.get(frame.frameTreeNodeId), [as]: target.origin });
  };
  contents.on('did-start-navigation', ({ url, isMainFrame, frame, initiator }) => {
    if (!isMainFrame && initiator && initiator === contents.mainFrame) note(frame, url, 'given');
  });
  contents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) seen.clear();
    else note(webFrameMain.fromId(processId, routingId), url, 'shown');
  });
}

/** The origins of the apps a page frames itself, also of one stuck on its provider's address. */
export function framedAppOrigins(contents: WebContents): string[] {
  const seen = frameOrigins.get(contents);
  try {
    return contents.mainFrame.frames
      .flatMap((frame) => {
        const origins = seen?.get(frame.frameTreeNodeId);
        return [origins?.given, origins?.shown];
      })
      .filter((origin) => origin !== undefined);
  } catch {
    // The page went away meanwhile.
    return [];
  }
}

function handleWindowOpen(contents: WebContents, options: GuardOptions) {
  contents.setWindowOpenHandler(({ url, frameName, features }) => {
    const windows = options.windows();
    // One of the page's dialogs, drawn into a window of its own (dialog-surfaces.ts).
    if (isDialogFrameName(frameName, url)) {
      const dialog = dialogSurfaceOptions(contents, windows.webPreferences());
      return dialog ? { action: 'allow', overrideBrowserWindowOptions: dialog } : { action: 'deny' };
    }
    if (url === 'about:blank' || url === '') {
      // A print window: it stays hidden, and the print preview shows what's in it (print-preview.ts).
      const print = isPrintFrameName(frameName) && printPreviews() ? { show: false, skipTaskbar: true } : {};
      return { action: 'allow', overrideBrowserWindowOptions: { ...bareWindowOptions(windows.webPreferences()), ...print } };
    }
    const parsed = parse(url);
    if (!parsed) return { action: 'deny' };
    if (parsed.protocol === 'blob:') {
      // blob:https://app... carries the origin in its URL, and URL.origin knows.
      if (parsed.origin !== options.origin) return { action: 'deny' };
      return { action: 'allow', overrideBrowserWindowOptions: bareWindowOptions(windows.webPreferences()) };
    }
    if (sameOrigin(parsed, options.origin)) {
      const path = windows.appPath(parsed.pathname);
      if (path.startsWith('/api/') || isJmapProxyPath(parsed.pathname)) return { action: 'deny' };
      const type = windowTypeOf(path);
      const key = frameName && frameName !== '_blank' ? frameName : url;
      if (windows.findByKey(key, type === 'message' ? url : undefined)) {
        windows.open({ type, key, url });
        return { action: 'deny' };
      }
      if (type === 'message' || type === 'composer' || type === 'document') {
        // Keeps window.opener and the handle for a page without the bridge. did-create-window
        // below registers it with the manager.
        // Its place comes from us: a page's features string can ask for any size or spot.
        return { action: 'allow', overrideBrowserWindowOptions: { ...NOT_FROM_FEATURES, ...windows.windowOptions(type), ...windows.placeFor(type) } };
      }
      windows.open({ type, key, url });
      return { action: 'deny' };
    }
    // A framed app's sign-in: made hidden, and shown once did-create-window has seen that the
    // frame that asked for it is that app's (the handler isn't told which frame asked).
    if (
      options.mode === 'instance' &&
      !opensWithoutOpener(features) &&
      framedOrigins(contents, options.origin).some((framed) => isFramedAppSignIn(parsed, framed, options.origin))
    ) {
      return { action: 'allow', overrideBrowserWindowOptions: { ...bareWindowOptions(windows.webPreferences()), show: false } };
    }
    // A link the user clicked is a click main saw; a script's window.open isn't.
    openExternally(url, contents, options.origin);
    return { action: 'deny' };
  });

  contents.on('did-create-window', (child, details) => {
    // The handler above isn't told which frame asked; the window knows. The app's own window
    // names are for its own documents, not for a page it frames.
    const opener = child.webContents.opener;
    const own = Boolean(opener && !opener.parent && opener.origin === options.origin);
    const blank = details.url === 'about:blank' || details.url === '';
    if (!own && blank && (isDialogFrameName(details.frameName, details.url) || isPrintFrameName(details.frameName))) {
      child.destroy();
      return;
    }
    if (isDialogFrameName(details.frameName, details.url)) {
      adoptDialogSurface(child, contents, details.frameName);
      // A dialog may open one of its own, which hangs on it.
      handleWindowOpen(child.webContents, options);
      return;
    }
    const parsed = parse(details.url);
    const windows = options.windows();
    // A blob's URL.origin is the app's too, but it's no window of the app's: it has none of its styles,
    // so the frame check would take it for an older instance's page and rebuild it.
    if (parsed?.protocol !== 'blob:' && sameOrigin(parsed, options.origin)) {
      const key = details.frameName && details.frameName !== '_blank' ? details.frameName : details.url;
      windows.adopt(child, windowTypeOf(windows.appPath(parsed!.pathname)), key, details.url);
      return;
    }
    const previews = printPreviews();
    if (previews && isPrintFrameName(details.frameName) && blank) {
      previews.adoptPopup(child, contents, details.frameName);
      guardContents(child.webContents, options);
      return;
    }
    if (parsed?.protocol === 'https:') {
      // Only a framed app's sign-in comes this far. A pop-up of the page itself, or of another
      // frame, goes to the browser after all.
      if (options.mode !== 'instance' || !opener?.parent || !isFramedAppSignIn(parsed, opener.origin, options.origin)) {
        child.destroy();
        openExternally(details.url, contents, options.origin);
        return;
      }
      child.setBounds(fitInto(child.getBounds(), screen.getDisplayMatching(child.getBounds()).workArea));
      guardContents(child.webContents, options, true);
      child.show();
      return;
    }
    // about:blank and blob: stay outside the manager, under the same guards, and on a screen.
    child.setBounds(fitInto(child.getBounds(), screen.getDisplayMatching(child.getBounds()).workArea));
    guardContents(child.webContents, options);
    if (blank && !own) nameAfterFrame(child, opener, options.origin);
  });
}

/**
 * A framed page's empty window says whose it is while that page writes it, not "Bulwark". A
 * frame with no host of its own (srcdoc, sandboxed, data:) goes by the page it sits in.
 */
function nameAfterFrame(child: BrowserWindow, opener: WebFrameMain | null | undefined, origin: string): void {
  let frame = opener;
  while (frame && !parse(frame.origin)?.host) frame = frame.parent;
  const host = parse(frame?.origin ?? origin)?.host;
  if (!host) return;
  const title = shownHost(host);
  child.setTitle(title);
  child.on('page-title-updated', (event) => {
    const url = child.webContents.getURL();
    if (url !== '' && url !== 'about:blank') return;
    event.preventDefault();
    child.setTitle(title);
  });
}

/**
 * Instance mode: inside the redirect chain any https page may show. A sign-in window always has
 * the time limit. One that opens on the provider's page starts inside the chain (`true`); a
 * sidebar app's (`app`) opens on the app, `origin` here, and enters it from there. `keptOut` is an
 * origin the window never shows, in the chain or out of it.
 */
function guardNavigation(contents: WebContents, options: GuardOptions, signIn: boolean | 'app' = false, keptOut: string | null = null): void {
  const { origin, mode } = options;
  const chain = new SsoChain(() => (signIn || options.forced?.() ? FORCED_SSO_LIMIT_MS : null));
  if (signIn === true) chain.start();

  const allowed = (target: URL): boolean => {
    if (target.protocol === 'about:' && target.href === 'about:blank') return true;
    if (sameOrigin(target, origin)) return !isJmapProxyPath(target.pathname);
    if (mode !== 'instance' || target.protocol !== 'https:') return false;
    if (keptOut !== null && sameOrigin(target, keptOut)) return false;
    if (chain.active()) return true;
    if (isSsoStart(target, origin)) {
      chain.start();
      return true;
    }
    return false;
  };

  const guard = (event: Electron.Event, url: string, isMainFrame: boolean) => {
    if (!isMainFrame) return;
    const target = parse(url);
    if (target && allowed(target)) return;
    event.preventDefault();
    if (!target || (sameOrigin(target, origin) && isJmapProxyPath(target.pathname))) return;
    // What the provider sends to an origin kept out of here can carry a code of the sign-in.
    const isKeptOut = keptOut !== null && sameOrigin(target, keptOut);
    openExternally(isKeptOut ? target.origin + target.pathname : url, contents, origin);
    // The webmail set a flag before leaving for the provider's logout page, so
    // its own login redirect would do nothing and the window would stay stuck.
    if (signIn !== 'app' && looksLikeProviderLogout(target)) void contents.loadURL(options.windows().appUrl('/')).catch(() => {});
  };

  contents.on('will-navigate', (event) => guard(event, event.url, event.isMainFrame));
  contents.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame));
  contents.on('did-navigate', (_event, url) => {
    if (sameOrigin(parse(url), origin)) chain.end();
  });
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    // -3 is a load we replaced ourselves, which isn't the chain failing.
    if (isMainFrame && code !== -3) chain.end();
  });
}

function guardContents(contents: WebContents, options: GuardOptions, signIn = false): void {
  // A link opens another program only on a click main saw reach this window (openExternally).
  watchUserGestures(contents);
  handleWindowOpen(contents, options);
  guardNavigation(contents, options, signIn);
}

/** The plugin callback page parks its payload here first (webmail lib/plugin-oauth.ts). */
const PLUGIN_CALLBACK_KEY = 'plugin-oauth-callback';
const HANDOVER_POLL_MS = 250;
const HANDOVER_WAIT_MS = 15_000;

/** Back on the instance, the callback page writes the payload; then the window has done its job. */
function closeOnceHandedOver(window: BrowserWindow, origin: string): void {
  let polling = false;
  window.webContents.on('did-navigate', (_event, url) => {
    if (polling || parse(url)?.origin !== origin) return;
    polling = true;
    const until = Date.now() + HANDOVER_WAIT_MS;
    const look = async () => {
      if (window.isDestroyed()) return;
      const parked = await window.webContents.executeJavaScript(`sessionStorage.getItem(${JSON.stringify(PLUGIN_CALLBACK_KEY)}) !== null`).catch(() => false);
      if (parked === true) window.close();
      else if (Date.now() < until) setTimeout(look, HANDOVER_POLL_MS);
    };
    void look();
  });
}

const signInWindows = new WeakSet<WebContents>();

/**
 * Whether a page is in a sign-in window the user asked for (signInWindow). It goes to the
 * provider for the user as the main window would, unlike a pop-up with a document of its own.
 */
export function isSignInWindow(contents: WebContents): boolean {
  return signInWindows.has(contents);
}

/** A window without the bridge on the app's session, the size of a provider's sign-in page. */
function signInWindow(parent: BrowserWindow | null, options: GuardOptions): BrowserWindow {
  const preferences = options.windows().webPreferences();
  const bare = bareWindowOptions(preferences);
  const window = new BrowserWindow({ ...bare, width: 520, height: 720, ...(parent ? { parent } : {}), webPreferences: { ...bare.webPreferences, session: preferences.session } });
  window.setBounds(fitInto(window.getBounds(), screen.getDisplayMatching(parent?.getBounds() ?? window.getBounds()).workArea));
  signInWindows.add(window.webContents);
  return window;
}

/**
 * A plugin's sign-in (isPluginSignIn, checked by the caller): a window on the app's session
 * without the bridge, so the callback page reaches the storage of the page that started it.
 * It closes once the page has handed over.
 */
export function openSignInWindow(url: string, parent: BrowserWindow | null, options: GuardOptions): BrowserWindow {
  const window = signInWindow(parent, options);
  guardContents(window.webContents, options, true);
  closeOnceHandedOver(window, options.origin);
  void window.loadURL(url).catch(() => {});
  return window;
}

/** Loads a frame anew if it's of that origin. One that crashed meanwhile throws, and the others still load. */
function reloadOf(origin: string, frame: WebFrameMain): void {
  try {
    if (frame.origin === origin) frame.reload();
  } catch {
    // Crashed: there's no page in it to load anew.
  }
}

/** How long the app's page stays after the sign-in before its window closes. */
const SIGNED_IN_STAY_MS = 2_000;

/**
 * Closes an app's sign-in window once it's back from the provider: when a page of the app has
 * loaded and stayed for a moment, as an app may finish the sign-in with a script and go on from
 * there. A click or key press on such a page (a second factor) leaves the closing to the user,
 * and so does an error the app answers with.
 */
function closeOnceSignedIn(window: BrowserWindow, home: string): void {
  const contents = window.webContents;
  let away = false;
  let back = false;
  let used = false;
  let timer: NodeJS.Timeout | undefined;
  const wait = () => {
    clearTimeout(timer);
    if (back && !used) timer = setTimeout(() => window.close(), SIGNED_IN_STAY_MS);
  };
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) clearTimeout(timer);
  });
  contents.on('did-redirect-navigation', (details) => {
    if (details.isMainFrame && !sameOrigin(parse(details.url), home)) away = true;
  });
  contents.on('did-navigate', (_event, url, status) => {
    const atHome = sameOrigin(parse(url), home);
    if (!atHome) away = true;
    back = atHome && away && status < 400;
  });
  contents.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame && !contents.isLoading()) wait();
  });
  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    // -3 is a load that was replaced or stopped: the page before it is still there.
    if (isMainFrame && code !== -3) back = false;
  });
  contents.on('did-stop-loading', wait);
  contents.on('input-event', (_event, input) => {
    if (!back || !isPress(input)) return;
    used = true;
    clearTimeout(timer);
  });
  window.once('closed', () => clearTimeout(timer));
}

/** The open sign-in window of each app, by its page and the app's origin: asked again, it comes forward. */
const appSignIns = new WeakMap<WebContents, Map<string, BrowserWindow>>();

/**
 * An inline sidebar app's sign-in (isAppSignIn, checked by the caller): the app's own address in
 * a window on the app's session, so its cookie reaches the app's frame. The window is at home on
 * the app's origin, and its provider's chain runs from there as the instance's does in a window
 * of its own; the instance itself never shows in it. Back from the provider it closes
 * (closeOnceSignedIn), and the page's frames of that app load again. A sign-in that never leaves
 * the app (a password) leaves the closing to the user.
 */
export function openAppSignInWindow(url: URL, parent: BrowserWindow, options: GuardOptions): BrowserWindow {
  const home = url.origin;
  const page = parent.webContents;
  const open = appSignIns.get(page) ?? new Map<string, BrowserWindow>();
  appSignIns.set(page, open);
  const before = open.get(home);
  if (before && !before.isDestroyed()) {
    options.windows().focusWindow(before);
    return before;
  }
  const window = signInWindow(parent, options);
  open.set(home, window);
  const contents = window.webContents;
  watchUserGestures(contents);
  // Nothing here is the webmail's: a pop-up is a link, for the browser.
  contents.setWindowOpenHandler(({ url: target }) => {
    openExternally(target, contents, options.origin);
    return { action: 'deny' };
  });
  guardNavigation(contents, { ...options, origin: home }, 'app', options.origin);
  closeOnceSignedIn(window, home);
  window.once('closed', () => {
    open.delete(home);
    if (parent.isDestroyed()) return;
    // The webmail loads a signed-out app anew when its window gets the focus back, but not
    // twice within a few seconds, and a sign-in can be faster than that.
    try {
      for (const frame of page.mainFrame.frames) reloadOf(home, frame);
    } catch {
      // The page crashed or went away meanwhile.
    }
  });
  void window.loadURL(url.toString()).catch(() => {});
  return window;
}

export function attachWindowGuards(window: BrowserWindow, options: GuardOptions): void {
  watchFrameOrigins(window.webContents);
  guardContents(window.webContents, options);
}
