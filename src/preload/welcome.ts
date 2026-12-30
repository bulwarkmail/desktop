/**
 * The first-run page's only way out: it names a mode, main validates it.
 * Separate from the app's bridge, since this page isn't the webmail.
 */

import { contextBridge, ipcRenderer } from 'electron';
import { CHANNEL } from '../shared/bridge';

function options(): { allowStandalone: boolean; mode?: 'standalone' | 'instance'; instanceUrl: string | null; urlLocked: boolean; page?: 'org' | null; askTelemetry?: boolean; askCrashReports?: boolean; languages?: string[] } {
  const prefix = '--bulwark-welcome=';
  try {
    return JSON.parse(decodeURIComponent(process.argv.find((arg) => arg.startsWith(prefix))?.slice(prefix.length) ?? ''));
  } catch {
    return { allowStandalone: true, instanceUrl: null, urlLocked: false };
  }
}

contextBridge.exposeInMainWorld('bulwarkWelcome', {
  options: options(),
  choose: (choice: { mode: 'standalone'; email: string } | { mode: 'instance'; url: string; anyway?: boolean }): Promise<{ ok: boolean; error?: string; host?: string; next?: 'privacy' | 'finish' }> =>
    ipcRenderer.invoke(CHANNEL.welcomeChoose, choice),
  answerPrivacy: (answers?: { telemetry: boolean; crashReports: boolean }): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(CHANNEL.welcomePrivacy, answers),
  /** A page main knows by this name, in the browser: "providers". */
  openLink: (name: string): void => ipcRenderer.send(CHANNEL.welcomeOpenLink, name),
});
