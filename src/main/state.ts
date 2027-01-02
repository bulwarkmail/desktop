/**
 * The shell's own small JSON state under userData. Plain, not secret: mode,
 * approved servers, window sizes, last theme. Written atomically, read once.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Mode, OsSettings, ThemeColours, UpdateChannel, WindowType } from '../shared/bridge';
import type { StoredDrive } from './files/drive-controller';
import type { PrintMemory } from './print-rules';
import type { ResumeMark } from './resume-rules';
import type { QuietInstall } from './update-rules';
import type { PendingRemoval } from './wipe-scope';

export interface StoredBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface ApprovedServer {
  origin: string;
  approvedAt: number;
}

export interface StoredImportJob {
  id: string;
  origin: string;
  touchedAt: number;
  /** Thunderbird profile folders, to tell whether it's running. */
  profiles: string[];
  files: { path: string; root: string; kind: 'mbox' | 'maildir' | 'pst'; name: string; folder: string[] }[];
}

/** A window to bring back at the next start. */
export interface SessionWindow {
  type: WindowType;
  url: string;
  key?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  maximized?: boolean;
}

/** Telemetry and crash report consent. Absent means nobody said yes: off. See features/privacy.ts. */
export interface PrivacyChoices {
  /** The first run asked, or the user answered in settings. */
  asked?: boolean;
  telemetry?: boolean;
  crashReports?: boolean;
  /** Saved by an earlier version, for whichever server was in use. */
  crashUploadUrl?: string;
  /** Where crash reports go, by the page's origin. */
  crashUploadUrls?: Record<string, string>;
  /** The shell's own id for its heartbeat. Instance mode only. */
  id?: string;
  lastPingAt?: number;
}

export interface ShellState {
  mode?: Mode;
  instanceUrl?: string;
  /** Mail servers the user approved: LAN or plain http. */
  approvedServers: ApprovedServer[];
  /** Every server origin an account uses, for the CORS headers. */
  corsOrigins: string[];
  /**
   * For each of `corsOrigins`, the servers whose session needs it: the origin itself, and those that
   * name it for downloads and the like (servers.ts). None for one stored before this was kept.
   */
  originUsers?: Record<string, string[]>;
  /** Per window type. A quick composer keeps its own: it's small, and other composers aren't. */
  windowBounds: Partial<Record<WindowType | 'quickComposer', StoredBounds>>;
  theme?: ThemeColours;
  /** Whether a page draws its own title bar row, per origin (windows.ts). */
  overlayByOrigin: Record<string, boolean>;
  /** What the user changed of the OS settings; the rest are defaults (features/os-rules.ts). */
  os?: Partial<OsSettings>;
  /** Pause notifications, from the tray. */
  osPausedUntil?: number | null;
  /** The first close to the tray said so. */
  osCloseNoticeShown?: boolean;
  /** Signs what a toast's buttons hand back. Only a page reading this file could forge one. */
  osToastSecret?: string;
  /** The user's own channel. A policy goes first (update-rules.ts). */
  updateChannel?: UpdateChannel;
  /** The channel this copy started on, until someone chooses (updater.ts). */
  updateChannelInitial?: UpdateChannel;
  /** The last version a notification was shown for. */
  updateNotified?: string;
  /** The last update the app installed by itself, while it isn't the running version (update-rules.ts). */
  updateByItself?: QuietInstall;
  /** What was open at quit. Off by the setting in the webmail. */
  session?: SessionWindow[];
  restoreWindows?: boolean;
  /** Starts in a row that began restoring and didn't get far. */
  restoreAttempts?: number;
  /** The main window's page when the computer restarted, with "Open again after a restart" on. */
  resumeAfterRestart?: ResumeMark;
  /** A temporary login entry could not be removed on the last start. */
  pendingLoginRemoval?: boolean;
  /** When a pop-out last opened: whether a warm spare is worth its memory. */
  lastPopoutAt?: number;
  /** Chromium's zoom level: 0 is 100%. */
  zoomLevel?: number;
  /** "Always show the menu bar" (Windows and Linux), and how tall the pages draw it, in CSS pixels. */
  menuBarPinned?: boolean;
  menuBarHeight?: number;
  /** The height of the row the main window's page has at its top, in CSS pixels: a tab strip. 0 or none: the usual one. */
  topRowHeight?: number;
  privacy?: PrivacyChoices;
  /** Developer tools on Ctrl+Shift+I and F12: the user turned them on (features/dev-tools.ts). */
  devTools?: boolean;
  /** "Change Connection" was chosen: ask once, also over a recommended server. */
  askConnection?: boolean;
  /** And on which step: "Use my organisation's Bulwark instead" asks for the web address. */
  askConnectionPage?: 'org';
  /** What was in use when it was chosen, so the first screen shows it. Gone with the answer. */
  previousConnection?: { mode: Mode; instanceUrl?: string };
  /** Nobody has signed in here yet: the webmail may ask how the app should look (features/first-run.ts). */
  firstRun?: boolean;
  /** WipeOfflineData values already acted on, so each deletes once, across restarts. */
  policyWipes?: string[];
  /** Every partition this profile has used: the policy's wipe covers them all, a server's wipe its own. */
  partitions?: string[];
  /** Wiped partitions whose folder goes aside at the next start, before any session has it (wipe-scope.ts). */
  partitionsToRemove?: PendingRemoval[];
  /** Wiped partitions' folders moved aside under `Partitions`, removed once their files are free. */
  partitionsAside?: string[];
  /** What the app's own server kept goes at the next start, before it runs: all of it, or the names a start couldn't remove (wipe-scope.ts `removeServerData`). */
  serverDataToRemove?: true | string[];
  /**
   * Whose a record is that names no page can't be told for certain: this profile ran more than
   * one server, or a wiped one (wipe-scope.ts `legacyOwner`). Such a record is then the
   * standalone page's. Kept once true.
   */
  legacyUnsure?: boolean;
  /** A hash of the key DPAPI stopped opening, once the user was told their sign-ins went with it. */
  keyLossTold?: string;
  /** Instances the user said may use the OS keystore. Revocable in the webmail's settings. */
  keystoreOrigins?: string[];
  /** Always allow in the decrypt dialog: the exact origin and certificate fingerprint, sealed (keystore-grants.ts). */
  keystoreUnwrapGrants?: { origin: string; id: string; mac: string }[];
  /** Origins the user said may see the files they opened recently (features/os-recent.ts). Gone at a wipe. */
  recentFilesOrigins?: string[];
  /** The browser sign-in page's port per mail server, so what a password manager saved keeps matching. */
  signInPorts?: Record<string, number>;
  /**
   * The client certificate remembered for a `host:port`, by fingerprint, a hash of the account
   * it was chosen in, and the page it was chosen in (none: the standalone page's). Gone at that
   * account's sign-out, and all of that page's at its last one.
   */
  certificateChoices?: Record<string, { fingerprint: string; account?: string; origin?: string }>;
  /** Where File > Save as… and File > Open… last were: the next dialog starts there. */
  saveAsFolder?: string;
  openFolder?: string;
  /** Local imports under way: paths the user confirmed, so one can go on after a restart. */
  importJobs?: StoredImportJob[];
  /** The Files drive: the accounts the user turned it on for, and the letter they chose. */
  filesDrive?: StoredDrive;
  /** The servers and accounts the user said may keep a Files drive here (features/files-drive.ts). */
  filesDriveConsent?: { origin: string; account: string }[];
  /** The print preview's last destination and the choices per destination (print-rules.ts). */
  print?: PrintMemory;
}

const EMPTY: ShellState = { approvedServers: [], corsOrigins: [], windowBounds: {}, overlayByOrigin: {} };

/** After a save that failed: another program has the file for a moment, or the disk is full. */
const RETRY_MS = 5000;

export class StateFile {
  private timer: NodeJS.Timeout | null = null;
  /** The last save failed: said once, until one works. */
  private failing = false;
  private writes = 0;
  readonly data: ShellState;
  /** This profile had no state file: the app was never started with it. */
  readonly fresh: boolean;

  /** Every successful save writes the whole profile, including any pending removals. */
  get revision(): number {
    return this.writes;
  }

  constructor(private readonly file: string, private readonly retryMs = RETRY_MS) {
    let loaded: Partial<ShellState> = {};
    let fresh = false;
    try {
      loaded = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      // First run, or a damaged file: start clean. None of this is precious.
      fresh = (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    this.fresh = fresh;
    this.data = { ...EMPTY, ...loaded };
  }

  /** Saves soon. Window moves fire many times a second. */
  touch(): void {
    if (this.timer) return;
    this.saveIn(400);
  }

  private saveIn(ms: number): void {
    this.timer = setTimeout(() => this.trySave(), ms);
    this.timer.unref?.();
  }

  /** Saves now, for a caller with nothing to do about a failure: it's only logged. */
  trySave(): boolean {
    try {
      this.save();
      this.failing = false;
      return true;
    } catch (error) {
      if (!this.failing) console.warn(`Saving the app's state failed, it is tried again: ${(error as Error).message}`);
      this.failing = true;
      return false;
    }
  }

  /**
   * Saves now. Throws when it can't, for a caller that relies on what is on the disk, and tries
   * again a little later.
   */
  save(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const temp = `${this.file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(this.file), { recursive: true });
      writeFileSync(temp, JSON.stringify(this.data, null, 2));
      renameSync(temp, this.file);
    } catch (error) {
      this.saveIn(this.retryMs);
      rmSync(temp, { force: true });
      throw error;
    }
    this.writes += 1;
  }
}
