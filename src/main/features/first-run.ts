/**
 * Tells the webmail that this is the app's first run, so that it asks once, after the first
 * sign-in, how the app should look. The questions are the webmail's own, since it has the
 * settings, the organisation's policy for them and the drawings; the shell only knows that
 * the app is new here.
 *
 * It holds for the run in which somebody first signs in. A server whose webmail doesn't know
 * the questions never answers, and its users aren't asked after months, when it's updated.
 */

import { CHANNEL } from '../../shared/bridge';
import type { StateFile } from '../state';
import type { Feature } from '.';

/** A profile that was never started. `asked`: false for a start that development switches made. */
export function noteFirstRun(state: StateFile, asked: boolean): void {
  if (state.fresh && asked) state.data.firstRun = true;
}

export const firstRunFeature: Feature = {
  name: 'first-run',
  modes: ['standalone', 'instance'],
  setup(ctx) {
    const { state } = ctx;
    let due = state.data.firstRun === true;
    const over = () => {
      if (!state.data.firstRun) return;
      state.data.firstRun = undefined;
      state.save();
    };
    ctx.windows.on('sessionReady', over);
    ctx.handle(CHANNEL.firstRunDue, () => due);
    ctx.on(CHANNEL.firstRunDone, () => {
      due = false;
      over();
    });
  },
};
