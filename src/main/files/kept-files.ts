/**
 * "Always keep on this device" beyond the moment it's set: files with that pin whose content
 * isn't here are found when a drive connects (pinned while the app was closed, or not fetched the
 * last time), and a fetch that failed (offline, locked, the page still loading) is tried again.
 *
 * No Electron and no helper here: drive-controller.ts hands them in, and tests run it on a
 * temporary folder.
 */

import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { PlaceholderInfo } from './drive-rescue';

const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 30 * 60_000;
/** Entries looked at before the rest of the app gets its turn. */
const BATCH = 200;

/**
 * Calls `found` for each pinned file under `dir` whose content isn't on the disk. A pin on a folder
 * goes for what's in it that has none of its own. Stops when `goOn` says no.
 */
export async function findKeptAbsent(dir: string, info: PlaceholderInfo, found: (absolute: string) => void, goOn: () => boolean = () => true): Promise<void> {
  const folders = [{ absolute: dir, pinned: info(dir)?.pin === 'pinned' }];
  let looked = 0;
  for (let at = 0; at < folders.length; at++) {
    const folder = folders[at];
    let names: string[];
    try {
      names = readdirSync(folder.absolute);
    } catch {
      continue;
    }
    for (const name of names) {
      looked += 1;
      if (looked % BATCH === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!goOn()) return;
      }
      const absolute = path.join(folder.absolute, name);
      const state = info(absolute);
      if (!state) continue;
      const pinned = state.pin === 'unspecified' ? folder.pinned : state.pin === 'pinned';
      if (!state.directory) {
        if (pinned && state.placeholder && !state.hydrated) found(absolute);
      } else if (!isLink(absolute)) folders.push({ absolute, pinned });
    }
  }
}

function isLink(absolute: string): boolean {
  try {
    return lstatSync(absolute).isSymbolicLink();
  } catch {
    return true;
  }
}

type Timer = ReturnType<typeof setTimeout>;

/** Paths to try again: all of them together, after a wait that grows while nothing works. */
export class KeptRetry {
  private readonly waiting = new Set<string>();
  private timer: Timer | null = null;
  private delay = FIRST_RETRY_MS;

  constructor(
    private readonly again: (paths: string[]) => void,
    private readonly timers: { set: (run: () => void, ms: number) => Timer; clear: (timer: Timer) => void } = { set: setTimeout, clear: clearTimeout },
  ) {}

  /** True for the first one of a round. */
  add(absolute: string): boolean {
    const first = this.waiting.size === 0;
    this.waiting.add(absolute);
    if (!this.timer) {
      this.timer = this.timers.set(() => this.run(), this.delay);
      (this.timer as { unref?: () => void }).unref?.();
      this.delay = Math.min(this.delay * 2, LONGEST_RETRY_MS);
    }
    return first;
  }

  /** One came through: the next wait is short again. */
  worked(): void {
    this.delay = FIRST_RETRY_MS;
  }

  /** What was in the way is gone: unlocked, or back online. */
  now(): void {
    this.delay = FIRST_RETRY_MS;
    this.run();
  }

  stop(): void {
    if (this.timer) this.timers.clear(this.timer);
    this.timer = null;
    this.waiting.clear();
  }

  private run(): void {
    const paths = [...this.waiting];
    this.stop();
    if (paths.length > 0) this.again(paths);
  }
}
