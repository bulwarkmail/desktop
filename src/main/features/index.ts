/**
 * Where step 6 and 7 plug in: tray, jump lists, toasts, context menus, drag-out,
 * policies. Each is a file here that exports a Feature, added to FEATURES. A
 * feature gets the app's parts, registers its own IPC with `ctx.handle` (the
 * sender checks come with it) and listens to the window manager. It adds a member
 * to the bridge in src/preload/index.ts and in the webmail's lib/desktop/types.ts.
 */

import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, Session } from 'electron';
import type { Mode } from '../../shared/bridge';
import type { WindowLink } from '../deep-link';
import type { StateFile } from '../state';
import type { ThemeController } from '../theme';
import type { WindowManager } from '../windows';
import type { MenuController } from '../menu';
import type { ZoomController } from '../zoom';
import { contextMenuFeature } from './context-menu';
import { dialogsFeature } from './dialogs';
import { printFeature } from './print';
import { windowInputFeature } from './window-input';
import type { ServerRegistry } from '../servers';
import type { LocalAdmin } from '../local-admin';
import { importFeature } from './import';
import { updaterFeature } from './updater';
import { policiesFeature } from './policies';
import { osIntegration } from './os';
import { keystoreFeature } from './keystore';
import { appLockFeature } from './app-lock';
import { privacyFeature } from './privacy';
import { browserSignInFeature } from './browser-sign-in';
import { clientCertificatesFeature } from './client-certificates';
import { devToolsFeature } from './dev-tools';
import { filesDriveFeature } from './files-drive';
import { filesFoldersFeature } from './files-folders';

export interface FeatureContext {
  mode: Mode;
  origin: string;
  session: Session;
  state: StateFile;
  theme: ThemeController;
  windows: WindowManager;
  menu: MenuController;
  zoom: ZoomController;
  /** Standalone only. */
  servers?: ServerRegistry;
  localAdmin?: LocalAdmin;
  /** The main window, made if it's gone. `hidden`: made for the page's sake, and left in the tray. */
  showMain: (options?: { hidden?: boolean }) => void;
  /** Opens a bulwark:// link in its window, once someone is signed in. */
  openLink: (link: WindowLink) => void;
  /** A request-reply channel, callable only from the app's own main frames. */
  handle: (channel: string, handler: (event: IpcMainInvokeEvent, window: BrowserWindow | null, ...args: unknown[]) => unknown) => void;
  /** A one-way channel, same check. */
  on: (channel: string, handler: (event: IpcMainEvent, window: BrowserWindow | null, ...args: unknown[]) => void) => void;
}

export interface Feature {
  name: string;
  modes: readonly Mode[];
  setup: (ctx: FeatureContext) => void;
}

// The lock first: whatever comes after reads it as it starts.
// Policies before the keystore: it reads the managed grant lifetime on startup.
// Folders before the drive: the drive's roots use the folders feature's disk channels.
export const FEATURES: Feature[] = [appLockFeature, policiesFeature, updaterFeature, osIntegration, contextMenuFeature, windowInputFeature, dialogsFeature, printFeature, keystoreFeature, privacyFeature, importFeature, clientCertificatesFeature, browserSignInFeature, devToolsFeature, filesFoldersFeature, filesDriveFeature];

export function setupFeatures(ctx: FeatureContext): void {
  for (const feature of FEATURES) {
    if (feature.modes.includes(ctx.mode)) feature.setup(ctx);
  }
}
