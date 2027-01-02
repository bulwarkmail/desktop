/**
 * What src/main/features/updater.ts imports, as far as test/updater-wiring-unit.spec.ts needs it:
 * Electron and the app's own Electron modules, answered from `globalThis.__updaterHarness`. The
 * spec bundles the real updater.ts with these in place of the real modules.
 */

export interface UpdaterHarness {
  version: string;
  userData: string;
  keys: { name: string; alg: string; publicKey: string }[];
  mode: 'check-when-present' | 'require';
  /** update-keys.ts's UPDATE_PINS_PROBLEM: why this build's pins can't be read. */
  pinsProblem?: string | null;
  appEvents: Record<string, (() => void)[]>;
  powerEvents: Record<string, (() => void)[]>;
  boxes: { message?: string; detail?: string }[];
  /** The button every box is answered with. The first when left out. */
  answer?: number;
  opened: string[];
  /** Who each of `opened` was for: the asking page and its server, or nobody. */
  openedFor: unknown[];
  /** False: the policy turns updates off. */
  autoUpdate?: boolean;
  /** A window of the app's is on screen. */
  onScreen?: boolean;
  /** What the page answers about its sign-ins. */
  signInEnds?: boolean;
  quits?: number;
  relaunches?: { args: string[] }[];
  /** Who hears that a policy changed. */
  policyChanged?: () => void;
}

const h = () => (globalThis as unknown as { __updaterHarness: UpdaterHarness }).__updaterHarness;

export const app = {
  getVersion: () => h().version,
  getName: () => 'Bulwark',
  getAppPath: () => '',
  getPath: () => h().userData,
  getLocale: () => 'en-US',
  getPreferredSystemLanguages: () => ['en-US'],
  commandLine: { getSwitchValue: () => '' },
  on: (event: string, listener: () => void) => {
    (h().appEvents[event] ??= []).push(listener);
  },
  quit: () => {
    h().quits = (h().quits ?? 0) + 1;
    for (const listener of h().appEvents['before-quit'] ?? []) listener();
  },
  relaunch: (options: { args: string[] }) => {
    (h().relaunches ??= []).push(options);
  },
};

export const autoUpdater = { on: () => {} };
export const BrowserWindow = {
  getFocusedWindow: () => null,
  getAllWindows: () => [{ isDestroyed: () => false, isVisible: () => h().onScreen === true, isMinimized: () => false }],
};
export class Notification {
  static isSupported(): boolean {
    return false;
  }
  on(): void {}
  show(): void {}
}
export const powerMonitor = {
  on: (event: string, listener: () => void) => {
    (h().powerEvents[event] ??= []).push(listener);
  },
};

// ../native
export const native = () => ({ system: { codeSignature: async () => null } });
// ../navigation
export const openExternally = (url: string, from?: unknown, origin?: string) => {
  h().opened.push(url);
  h().openedFor.push(from ? { from, origin } : null);
};
// ./policies
export const policies = {
  get snapshot() {
    return {
      AutoUpdate: { locked: h().autoUpdate !== undefined, value: h().autoUpdate ?? true, source: 'default' },
      UpdateChannel: { locked: false, value: 'stable', source: 'default' },
    };
  },
  on: (_event: string, listener: () => void) => {
    h().policyChanged = listener;
  },
};
// ../installed
export const isInstalledBuild = () => true;
// ../message-box
export const showMessageBox = async (...args: unknown[]) => {
  const options = args[args.length - 1] as { message?: string; detail?: string };
  h().boxes.push(options);
  return { response: h().answer ?? 0 };
};
// ../update-keys, read when the bundle is imported
export const UPDATE_KEYS = h().keys;
export const UPDATE_SIGNATURE_MODE = h().mode;
export const UPDATE_PINS_PROBLEM = h().pinsProblem ?? null;
