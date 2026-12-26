/**
 * Menus and pickers the OS or Chromium draws: they are no windows of the app's, so a question
 * of the shell's can't be raised over them. None opens while one is up, and a menu that is
 * open when one comes closes (dialog-window.ts keeps track through `useQuestions`).
 */

import type { BrowserWindow, Menu, PopupOptions } from 'electron';

let up: () => boolean = () => false;
let closed: () => void = () => {};
const open = new Map<Menu, BrowserWindow>();
const closers = new Set<() => void>();

export function useQuestions(questions: { up: () => boolean; menuClosed: () => void }): void {
  up = questions.up;
  closed = questions.menuClosed;
}

/** A question of the shell's is up. */
export function questionUp(): boolean {
  return up();
}

/** `menu.popup`, unless a question is up: then `callback` runs as for a menu nobody picked from. */
export function popupMenu(menu: Menu, options: PopupOptions & { window: BrowserWindow }): void {
  if (up()) {
    options.callback?.();
    return;
  }
  open.set(menu, options.window);
  menu.popup({
    ...options,
    callback: () => {
      open.delete(menu);
      options.callback?.();
      closed();
    },
  });
}

/** For a menu the OS opens by itself (the tray's): how to close it, and it says when it closed. */
export function addMenuCloser(close: () => void): void {
  closers.add(close);
}

export function menuClosed(): void {
  closed();
}

export function closeMenus(): void {
  for (const [menu, window] of open) if (!window.isDestroyed()) menu.closePopup(window);
  for (const close of closers) close();
}
