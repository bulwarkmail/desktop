/**
 * Files on the clipboard as the file manager copies them: Explorer's list through the native
 * helper, Finder's through osascript, and on Linux the formats GTK and Qt file managers read.
 * A test build can put its own writer in `globalThis.__bulwarkClipboardWriter`: the clipboard is
 * the whole session's, and a test must never change the one of the person at the computer.
 */

import { execFile } from 'node:child_process';
import { clipboard, ClipboardItem } from 'electron';
import { linuxFileFormats } from './features/os-rules';
import { native } from './native';

declare const __BULWARK_TEST_BUILD__: boolean;

type Writer = (paths: string[]) => Promise<boolean>;

const FINDER_SCRIPT = 'on run argv\nset out to {}\nrepeat with p in argv\nset end of out to (POSIX file (p as text))\nend repeat\nset the clipboard to out\nend run';

async function writeLinux(paths: string[]): Promise<boolean> {
  const items = Object.entries(linuxFileFormats(paths)).map(([format, text]) => [`electron application/osclipboard;format="${format}"`, new Blob([text])]);
  try {
    await clipboard.write([new ClipboardItem(Object.fromEntries(items))]);
    return true;
  } catch {
    return false;
  }
}

export function writeFilesToClipboard(paths: string[]): Promise<boolean> {
  if (__BULWARK_TEST_BUILD__) {
    const own = (globalThis as unknown as { __bulwarkClipboardWriter?: Writer }).__bulwarkClipboardWriter;
    if (own) return own(paths);
  }
  if (process.platform === 'win32') return native().system.clipboardWriteFiles(paths);
  if (process.platform === 'darwin') {
    return new Promise((resolve) => execFile('/usr/bin/osascript', ['-e', FINDER_SCRIPT, ...paths], { timeout: 15_000 }, (error) => resolve(!error)));
  }
  return writeLinux(paths);
}
