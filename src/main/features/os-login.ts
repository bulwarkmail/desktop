/**
 * Start at login, as a setting. macOS and Windows have Electron's login item; Linux gets
 * the autostart .desktop file every desktop reads.
 */

import { accessSync, constants, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import type { OsHub } from './os-hub';
import { linuxAutostartEntry, linuxAutostartExec, LOGIN_FLAG } from './os-rules';
import { osRegistrationAllowed } from '../installed';

// A development run can't overwrite an installed app's entry, and is easy to find.
export const DEV_LOGIN_ITEM_NAME = 'Bulwark Dev';

function loginItemName(): string {
  return osRegistrationAllowed() ? 'Bulwark' : DEV_LOGIN_ITEM_NAME;
}

function autostartFile(): string {
  return path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'autostart', 'bulwark.desktop');
}

/** resources/package-type, written by electron-builder for deb and rpm. */
function packageType(): string | undefined {
  try {
    return readFileSync(path.join(process.resourcesPath, 'package-type'), 'utf8').trim();
  } catch {
    return undefined;
  }
}

/** Whether an absolute folder on PATH has an executable of this name, as the session finds it. */
function onPath(name: string): boolean {
  return (process.env.PATH ?? '').split(path.delimiter).some((dir) => {
    if (!path.isAbsolute(dir)) return false;
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

function launchArgs(): string[] {
  return process.defaultApp ? [app.getAppPath(), LOGIN_FLAG] : [LOGIN_FLAG];
}

export function applyLoginItem(openAtLogin: boolean): void {
  // A package no installer put there (a test pack, an unpacked folder) never starts at login:
  // the entry would outlive the folder. A development run keeps its own, named apart.
  if (app.isPackaged && !osRegistrationAllowed()) return;
  if (process.platform === 'linux') {
    const file = autostartFile();
    if (!openAtLogin) {
      rmSync(file, { force: true });
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    const exec = linuxAutostartExec({ appImage: process.env.APPIMAGE, packageType: packageType(), execPath: process.execPath, onPath });
    writeFileSync(file, linuxAutostartEntry(exec));
    return;
  }
  app.setLoginItemSettings({
    openAtLogin,
    name: loginItemName(),
    ...(process.platform === 'win32' ? { path: process.execPath, args: launchArgs() } : {}),
  });
}

export function readLoginItem(): { openAtLogin: boolean; executableWillLaunchAtLogin?: boolean } {
  const settings = app.getLoginItemSettings(process.platform === 'win32' ? { path: process.execPath, args: launchArgs() } : {});
  // Windows names the entry, and Electron only looks under its own default name.
  const named = process.platform === 'win32' && settings.launchItems.some((item) => item.name === loginItemName() && item.enabled);
  return { openAtLogin: settings.openAtLogin || named, executableWillLaunchAtLogin: settings.executableWillLaunchAtLogin };
}

export function setupLogin(hub: OsHub): void {
  // An uninstall took the entry, or an update moved the path: an installed app puts it back.
  if (osRegistrationAllowed() && hub.settings().startAtLogin) applyLoginItem(true);
  hub.on('settings', (settings, changed) => {
    if ('startAtLogin' in changed) applyLoginItem(settings.startAtLogin);
  });
}
