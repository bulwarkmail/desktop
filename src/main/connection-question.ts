/**
 * Main's own question after "Change connection…" (index.ts): whether what the server being left
 * keeps on this computer goes too, or the connection stays after all. No Electron here, so plain
 * tests read it.
 */

import type { MessageBoxOptions } from 'electron';

export interface ConnectionQuestionText {
  connectionWipeTitle: (host: string) => string;
  connectionWipeTitleApp: string;
  connectionWipeDetail: string;
  connectionWipeRemove: string;
  connectionWipeKeep: string;
  menuSwitchModeCancel: string;
}

export type ConnectionAnswer = 'remove' | 'keep' | 'stay';

/** In the order of the buttons. */
const ANSWERS: readonly ConnectionAnswer[] = ['remove', 'keep', 'stay'];

/** `host`: the server being left, or null for the app's own. Escape and closing the window stay connected. */
export function connectionQuestion(text: ConnectionQuestionText, host: string | null): MessageBoxOptions {
  return {
    type: 'question',
    title: 'Bulwark',
    message: host === null ? text.connectionWipeTitleApp : text.connectionWipeTitle(host),
    detail: text.connectionWipeDetail,
    buttons: [text.connectionWipeRemove, text.connectionWipeKeep, text.menuSwitchModeCancel],
    defaultId: ANSWERS.indexOf('keep'),
    cancelId: ANSWERS.indexOf('stay'),
    noLink: true,
  };
}

export function connectionAnswer(response: number): ConnectionAnswer {
  return ANSWERS[response] ?? 'stay';
}
