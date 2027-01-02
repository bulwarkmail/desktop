/**
 * Work that goes on with no window on screen and that a quit would cut short: a download, an
 * export, an attachment open in another program. Each feature says so for its own, and an update
 * that installs by itself waits for all of them (features/updater.ts). A quit the user asks for
 * doesn't ask here. No Electron in this file.
 */

type Check = () => boolean | Promise<boolean>;

const checks = new Map<string, Check>();

/** `what` goes into updater.log: "waits for a download". */
export function addBusyCheck(what: string, check: Check): void {
  checks.set(what, check);
}

/** The first thing still going on, or null. A check that fails counts as busy. */
export async function busyWith(): Promise<string | null> {
  for (const [what, check] of checks) {
    if (await Promise.resolve().then(check).catch(() => true)) return what;
  }
  return null;
}
