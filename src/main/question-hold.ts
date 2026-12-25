/**
 * How often a page may put one of the shell's questions up. A no holds for a while: the same
 * question from the same server is a no then, without a window, unless the user has just
 * clicked for it. One at a time: a call while the question is up is a no as well.
 *
 * Recent files and the Files drive keep their own (recent-rules.ts, drive-controller.ts),
 * since those also keep a yes.
 */

import type { WebContents } from 'electron';
import { takeUserGesture } from './user-gesture';

/** As long as a no to the recent files or the Files drive holds. */
export const QUESTION_NO_HOLD_MS = 10 * 60_000;

/** Which server's page asks, and whether a click main saw brought the call. */
export interface Asker {
  origin: string;
  clicked: boolean;
}

/** Spends the click, so one click asks once. Taken as the call comes in: a click counts for seconds. */
export function askerOf(sender: WebContents, origin: string): Asker {
  return { origin, clicked: takeUserGesture(sender) };
}

export class QuestionHold {
  private readonly refusedUntil = new Map<string, number>();
  private readonly showing = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** `question` shows it, true for yes. `kind` names it, whatever details the page puts in it. */
  async ask({ origin, clicked }: Asker, kind: string, question: () => Promise<boolean>): Promise<boolean> {
    const key = `${kind} ${origin}`;
    if (this.showing.has(key)) return false;
    if (!clicked && (this.refusedUntil.get(key) ?? 0) > this.now()) return false;
    this.showing.add(key);
    let yes = false;
    try {
      yes = await question();
      return yes;
    } finally {
      this.showing.delete(key);
      if (yes) this.refusedUntil.delete(key);
      else this.refusedUntil.set(key, this.now() + QUESTION_NO_HOLD_MS);
    }
  }
}

/** The app's one: a page can't get round it from another window. */
export const questionHold = new QuestionHold();
