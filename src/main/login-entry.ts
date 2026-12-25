/**
 * The login entry, the parts with no Electron in them, for the unit specs. features/os-login.ts
 * writes it. Writing can fail: a read-only autostart folder, a full disk. That never stops a
 * start, and the setting says what holds.
 */

import type { OsHub } from './features/os-hub';

/** Makes or removes the entry. Throws when it can't. */
export type ApplyLoginItem = (openAtLogin: boolean) => void;

/** False: it couldn't be done, which is in the log. */
export function tryLoginItem(apply: ApplyLoginItem, openAtLogin: boolean): boolean {
  try {
    apply(openAtLogin);
    return true;
  } catch (error) {
    console.error('Could not change the login entry:', error);
    return false;
  }
}

/** `putBack`: this copy looks after its entry, which an uninstall or an update that moved the app can take. */
export function followStartAtLogin(hub: OsHub, apply: ApplyLoginItem, putBack: boolean): void {
  if (putBack && hub.settings().startAtLogin) tryLoginItem(apply, true);
  hub.on('settings', ({ startAtLogin }, changed, before) => {
    if ('startAtLogin' in changed && !tryLoginItem(apply, startAtLogin)) hub.takeBack({ startAtLogin: before.startAtLogin });
  });
}
