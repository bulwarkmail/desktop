/**
 * Native notifications.
 *
 * Windows, as tried on an unsigned, uninstalled build: Electron's own toast activator
 * needs nothing from us beyond a stable CLSID. It writes a Start Menu shortcut and
 * HKCU\Software\Classes\CLSID\{...}\LocalServer32 itself, and once this process has
 * shown a toast it answers COM: a typed reply reaches Notification.handleActivation.
 * Started by COM for a toast from before, it never answered, so buttons go by protocol, and
 * so does a click until this process has shown a toast (buildToastXml). After that a click
 * goes through the activator, the only way Windows lets the window come to the front.
 * Left to itself the CLSID changes every run, and each run would leave another key behind.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { app, BrowserWindow, clipboard, Notification } from 'electron';
import type { OsNotification, OsNotifyResult } from '../../shared/bridge';
import { LinkRateLimit } from '../deep-link';
import { native } from '../native';
import { strings } from '../strings';
import type { OsHub } from './os-hub';
import { buildToastXml, focusAssistCheck, inQuietHours, parseToastArguments, REPLY_INPUT, type FocusAssist } from './os-rules';
import { osRegistrationAllowed } from '../installed';

export const TOAST_CLSID = '{7B1E4F2A-93C6-4D0E-A5B8-2F6C1D9E3A47}';
// A development run or a test pack points LocalServer32 at its own exe: not over an installed app's.
export const DEV_TOAST_CLSID = '{C2D85A16-4E7B-4F39-8A10-6B3E9F72D154}';
const REPEAT_MS = 10 * 60 * 1000;
/** Windows has taken a toast long before this. No word by then counts as shown. */
const SHOW_WAIT_MS = 1500;
const FOCUS_ASSIST_TTL_MS = 60 * 1000;
const FOCUS_ASSIST_TIMEOUT_MS = 3000;
/** Windows shows five at most. A typed reply takes one of them: buildToastXml. */
const MAX_ACTIONS = 5;
/**
 * A toast shows under the app's name with whatever text the page gives, so a plugin that reaches
 * the bridge can pretend to be the app. Mail comes in batches and reminders are few: this only
 * stops a flood of them. Callers treat it as a toast that failed, and reminders hold for later.
 */
const TOASTS_PER_MINUTE = 12;

export function setToastActivator(): void {
  app.setToastActivatorCLSID(osRegistrationAllowed() ? TOAST_CLSID : DEV_TOAST_CLSID);
}

/** Do Not Disturb's profile (WNF) and the shell's notification state, from the native helper: Electron has no call for either. */
function runFocusAssistCheck(): Promise<FocusAssist> {
  return focusAssistCheck(native().system.quietState, FOCUS_ASSIST_TIMEOUT_MS);
}

function runLinuxQuietCheck(): Promise<FocusAssist> {
  return new Promise((resolve) => {
    execFile('/usr/bin/gsettings', ['get', 'org.gnome.desktop.notifications', 'show-banners'], { timeout: FOCUS_ASSIST_TIMEOUT_MS }, (error, stdout) => {
      resolve(!error && stdout.trim() === 'false' ? 'alarms' : 'off');
    });
  });
}

export interface ToastHandle {
  notify: (request: unknown) => Promise<OsNotifyResult>;
  focusAssist: () => Promise<FocusAssist>;
  setFocusAssistForTest: (value: FocusAssist | null) => void;
  /** `onClick`: what a click does; without it, the main window shows. */
  showNotice: (title: string, body: string, onClick?: () => void) => void;
}

function text(value: unknown, limit: number): string {
  return typeof value === 'string' ? value.slice(0, limit) : '';
}

function cleanRequest(request: unknown): OsNotification | null {
  const input = (request && typeof request === 'object' ? request : {}) as Record<string, unknown>;
  const id = text(input.id, 512);
  const title = text(input.title, 200);
  if (!id || !title) return null;
  const actions = Array.isArray(input.actions)
    ? input.actions.slice(0, MAX_ACTIONS).flatMap((action) => {
        const a = (action ?? {}) as Record<string, unknown>;
        const actionId = text(a.id, 32);
        const label = text(a.label, 40);
        return actionId && label && actionId !== 'reply' ? [{ id: actionId, label }] : [];
      })
    : [];
  const reply = input.reply as Record<string, unknown> | undefined;
  return {
    id,
    group: text(input.group, 512) || undefined,
    title,
    body: text(input.body, 500),
    context: text(input.context, 1024),
    actions,
    reply: reply && text(reply.label, 40) ? { label: text(reply.label, 40), placeholder: text(reply.placeholder, 100) } : undefined,
    sound: input.sound === true,
    attention: input.attention === true,
    kind: input.kind === 'reminder' || input.kind === 'undo' ? input.kind : undefined,
  };
}

/** Windows wants tags of 64 characters at most. */
function shortId(value: string): string {
  return value.length <= 64 ? value : createHash('sha256').update(value).digest('hex').slice(0, 40);
}

export function setupToasts(hub: OsHub, attention: () => void): ToastHandle {
  const win32 = process.platform === 'win32';
  const seen = new Map<string, number>();
  const toastLimit = new LinkRateLimit(TOASTS_PER_MINUTE, 60_000);
  // A Notification without a reference is collected, and its events go with it.
  const live = new Set<Notification>();
  let focusCache: { value: FocusAssist; at: number } | null = null;
  let focusRunning: Promise<FocusAssist> | null = null;
  let focusOverride: FocusAssist | null = null;
  /** Electron's activator answers once this process has shown a toast: typed text can travel. */
  let activatorAnswers = false;

  const focusAssist = (): Promise<FocusAssist> => {
    if (focusOverride) return Promise.resolve(focusOverride);
    // macOS keeps this to itself, and holds back banner and sound on its own.
    if (process.platform === 'darwin') return Promise.resolve('off');
    if (focusCache && Date.now() - focusCache.at < FOCUS_ASSIST_TTL_MS) return Promise.resolve(focusCache.value);
    focusRunning ??= (win32 ? runFocusAssistCheck() : runLinuxQuietCheck()).then((value) => {
      focusCache = { value, at: Date.now() };
      focusRunning = null;
      return value;
    });
    return focusRunning;
  };

  const onActivation = (action: string, context: string, reply?: string) => hub.toastAction(action, context, reply);
  hub.copyText = (value) => clipboard.writeText(value);
  hub.toFront = () => {
    const main = hub.ctx.windows.mainWindow();
    // A window that is still opening comes up in front by itself.
    if (win32 && main && !main.isDestroyed() && main.isVisible()) native().system.windowToFront(main.getNativeWindowHandle());
  };

  if (win32) {
    Notification.handleActivation((details) => {
      const parsed = parseToastArguments(details.arguments ?? '');
      if (!parsed) {
        hub.ctx.showMain();
        return;
      }
      onActivation(parsed.action, parsed.context, details.reply ?? details.userInputs?.[REPLY_INPUT]);
    });
  }

  const removeDelivered = () => {
    if (win32 || process.platform === 'darwin') Notification.removeAll();
  };

  hub.on('locked', (locked) => {
    // What's in the Action Center or on the lock screen goes when the app locks.
    if (locked && hub.lockIsReal) removeDelivered();
  });
  // Sign-out, wipe, quit. A reply field left behind by a quit would lose what's typed in it.
  hub.on('cleared', removeDelivered);

  // Windows started us for a reply typed on a toast from before. The text didn't come along.
  if (win32 && process.argv.some((arg) => arg.toLowerCase() === '-embedding')) {
    const text = strings();
    setTimeout(() => showNotice(text.replyLostTitle, text.replyLostBody), 3000).unref?.();
  }

  const present = async (request: OsNotification, reservedAt: number): Promise<boolean> => {
    const toast = hub.locked
      ? {
          title: strings().toastLockedTitle,
          body: request.kind === 'reminder' ? strings().toastLockedReminderBody : strings().toastLockedBody,
          context: '',
          actions: [],
          reply: undefined,
        }
      : { title: request.title, body: request.body, context: request.context, actions: request.actions ?? [], reply: request.reply };
    const id = shortId(request.id);
    const groupId = request.group ? shortId(request.group) : undefined;
    let notification: Notification;
    if (win32) {
      // The page plays the sound the user picked, so the toast never adds Windows' own.
      notification = new Notification({ id, groupId, toastXml: buildToastXml({ ...toast, silent: true }, hub.toastSecret(), activatorAnswers) });
    } else {
      const mac = process.platform === 'darwin';
      notification = new Notification({
        id,
        groupId,
        title: toast.title,
        body: toast.body,
        // macOS has no sound of ours to play past Focus, so there the OS plays its own.
        silent: !(mac && request.sound),
        hasReply: !!toast.reply,
        replyPlaceholder: toast.reply?.placeholder,
        actions: toast.actions.map((action) => ({ type: 'button' as const, text: action.label })),
      });
      notification.on('click', () => onActivation('open', toast.context));
      notification.on('action', (details) => {
        const action = toast.actions[(details as unknown as { actionIndex: number }).actionIndex];
        if (action) onActivation(action.id, toast.context);
      });
      notification.on('reply', (details) => onActivation('reply', toast.context, (details as unknown as { reply: string }).reply));
    }
    live.add(notification);
    const forget = () => live.delete(notification);
    notification.once('close', forget);
    return new Promise((resolve) => {
      const waiting = setTimeout(() => resolve(true), SHOW_WAIT_MS);
      notification.once('show', () => {
        activatorAnswers = true;
        clearTimeout(waiting);
        resolve(true);
      });
      const failed = (error: unknown) => {
        console.warn('Notification failed:', error);
        forget();
        clearTimeout(waiting);
        // The OS may report the failure after our wait has ended.
        if (seen.get(request.id) === reservedAt) seen.delete(request.id);
        resolve(false);
      };
      notification.once('failed', (_event, error) => failed(error));
      try {
        notification.show();
      } catch (error) {
        failed(error);
      }
    });
  };

  const notify = async (raw: unknown): Promise<OsNotifyResult> => {
    const request = cleanRequest(raw);
    if (!request) return { shown: false, reason: 'invalid', playSound: false };
    if (!Notification.isSupported()) return { shown: false, reason: 'unsupported', playSound: !!request.sound };
    const now = Date.now();
    for (const [key, at] of seen) if (now - at > REPEAT_MS) seen.delete(key);
    if (seen.has(request.id)) return { shown: false, reason: 'duplicate', playSound: false };
    // An Undo answers what the user just did in a window that has gone: no pause or
    // quiet hours holds it back, and the main window in front doesn't say it instead.
    const answer = request.kind === 'undo';
    // Locked, there's nothing to undo into, and its text mustn't show.
    if (answer && hub.locked) return { shown: false, reason: 'failed', playSound: false };
    if (!answer && hub.pausedUntil() !== null) return { shown: false, reason: 'paused', playSound: false };
    if (!answer && inQuietHours(hub.settings(), new Date())) return { shown: false, reason: 'quiet-hours', playSound: false };
    seen.set(request.id, now);
    const quiet = (await focusAssist()) !== 'off';
    const playSound = !!request.sound && !quiet && process.platform !== 'darwin';
    // In front of the user the app says it itself, which only the main window does:
    // a message in a pop-out must not swallow it, and neither must a window on its way out.
    const focused = BrowserWindow.getFocusedWindow();
    if (!answer && focused && focused === hub.ctx.windows.mainWindow() && focused.isVisible()) return { shown: false, reason: 'focused', playSound };
    if (!toastLimit.allow(Date.now())) {
      // Not shown, so the same one may come again.
      if (seen.get(request.id) === now) seen.delete(request.id);
      return { shown: false, reason: 'failed', playSound: false };
    }
    // In Do Not Disturb Windows keeps it in the Action Center without a banner.
    const delivered = await present(request, now).catch(() => {
      if (seen.get(request.id) === now) seen.delete(request.id);
      return false;
    });
    if (!delivered) return { shown: false, reason: 'failed', playSound };
    if (request.attention && !quiet) attention();
    return { shown: true, playSound };
  };

  function showNotice(title: string, body: string, onClick?: () => void): void {
    const notice = new Notification({ title, body, silent: true });
    live.add(notice);
    notice.once('close', () => live.delete(notice));
    notice.on('click', () => (onClick ? onClick() : hub.ctx.showMain()));
    notice.show();
  }

  return {
    notify,
    focusAssist,
    setFocusAssistForTest: (value) => {
      focusOverride = value;
    },
    showNotice,
  };
}
