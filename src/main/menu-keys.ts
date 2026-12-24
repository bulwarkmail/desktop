/**
 * The menu's own keys, for the set the page says is on (`shortcuts.thunderbird` in its
 * state; a page that doesn't say has Bulwark's). The page has both sets in
 * lib/keyboard-shortcuts and takes its keys first; the menu shows them, and runs them
 * where the page didn't get the press. No key here means none in the menu.
 */

export type KeySet = 'bulwark' | 'thunderbird';

export interface MenuKeys {
  /** By the line's id. */
  chords: Partial<Record<string, string>>;
  /** Keys the page handles alone: shown, never registered. */
  page: Partial<Record<string, string>>;
}

export function keySetOf(state: Record<string, unknown> | undefined): KeySet {
  return state?.['shortcuts.thunderbird'] === true ? 'thunderbird' : 'bulwark';
}

export function menuKeys(keySet: KeySet, platform: string = process.platform): MenuKeys {
  const mac = platform === 'darwin';
  const win = platform === 'win32';
  if (keySet === 'thunderbird') {
    return {
      chords: {
        'file.newMessage': 'CmdOrCtrl+N',
        'file.newMessageAlt': mac ? 'Cmd+Shift+M' : 'Ctrl+M',
        // Ctrl+O opens the message (the page's), Ctrl+1 to 9 are the tabs, F11 the Today view.
        'file.quit': win ? 'Ctrl+Shift+Q' : 'Ctrl+Q',
        'view.refresh': 'F5',
        'view.refreshAlt': win ? 'Shift+F5' : 'F9',
        'message.forward': 'CmdOrCtrl+L',
      },
      page: {
        'message.markRead': 'M', 'message.markUnread': 'M', 'message.star': 'S', 'message.archive': 'A', 'message.spam': 'J',
        'go.nextMessage': 'F', 'go.previousMessage': 'B', 'go.nextUnread': 'N',
      },
    };
  }
  return {
    chords: {
      'file.newMessage': 'CmdOrCtrl+N',
      'file.open': 'CmdOrCtrl+O',
      'view.refresh': mac ? 'F5' : 'F9',
      // Outlook's and Apple Mail's keys; the single ones still work beside them.
      ...(mac ? { 'message.forward': 'CmdOrCtrl+Shift+F' } : {
        'file.newMessageAlt': 'Ctrl+Shift+M',
        'edit.search': 'Ctrl+E',
        // Forward or search, whichever the window can do. Forward shows the key.
        'edit.forwardOrSearch': 'Ctrl+F',
        // The page takes F5 itself. Shown where it's the only one.
        'view.refreshAlt': 'F5',
        'message.forwardAlt': 'Ctrl+Shift+F',
        'message.markUnread': 'Ctrl+U',
        'go.mail': 'Ctrl+1', 'go.calendar': 'Ctrl+2', 'go.contacts': 'Ctrl+3', 'go.files': 'Ctrl+4',
        // Windows leaves Exit to Alt+F4: Ctrl+Q marks as read there, as in Outlook.
        ...(win ? { 'message.markRead': 'Ctrl+Q' } : { 'file.quit': 'Ctrl+Q' }),
      }),
    },
    page: {
      ...(mac ? {} : { 'message.forward': 'Ctrl+F' }),
      ...(win ? {} : { 'message.markRead': 'Shift+I' }),
      'message.star': 'S', 'message.archive': 'E', 'message.spam': '!',
      'go.nextMessage': 'J', 'go.previousMessage': 'K', 'go.nextUnread': 'N',
    },
  };
}
