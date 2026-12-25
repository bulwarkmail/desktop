/**
 * Linux: the .desktop file that starts the app at login. features/os-login.ts writes it, and the
 * updater keeps it pointing at an AppImage that got another name. No Electron here, for the unit specs.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { linuxAutostartEntry } from './features/os-rules';

export function autostartFile(): string {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'autostart', 'bulwark.desktop');
}

/**
 * An update gave the AppImage another name. The entry for the old file, also the one for a
 * restart alone, starts the new one: the app may not run again before the next login.
 */
export function moveAutostart(from: string | undefined, to: string): void {
  if (!from) return;
  try {
    const file = autostartFile();
    if (readFileSync(file, 'utf8') === linuxAutostartEntry(from)) writeFileSync(file, linuxAutostartEntry(to));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('Could not change the login entry:', error);
  }
}
