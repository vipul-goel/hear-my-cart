import type { FlowSession } from '../../session/types.js';
import { keypad } from '../keypad/index.js';
import type { CallMode, CreateHelpDialog, HelpDialog, KeypadContext } from '../types.js';
import { NOTHING_TO_REPEAT, helpWords } from './words.js';

/*
 * Help (0) and repeat (7), with no model (docs/FEATURES.md, F03 and section 6.6).
 *
 * Help says the keys of the caller's context from the key table of that context and mode, the one
 * list of keys there is, as a direct answer. It is rendered when it is said, so what star does
 * follows whether speech is paused then, and 7 says it again as it stands. A caller who asks which
 * keys there are, with nothing waiting, gets the same words. Help asked for in speech is not said
 * here: the conversation says what the caller can say, with no key (`spoken-help.ts`, and `SPOKEN_HELP`
 * in `words.ts` while a confirmation waits).
 *
 * Repeat asks the speech queue to say the last direct answer again, rendered from the latest
 * state, after any interrupted outcome: an amount that changed since is said as it is now. With no
 * answer to repeat, the call says so.
 *
 * Neither ever calls the intent provider.
 */
export const createHelpDialog: CreateHelpDialog = () => {
  const dialog: HelpDialog = {
    help(context: KeypadContext, mode: CallMode | null, session: FlowSession): void {
      const table = keypad.table(context, mode);
      session.speech.say({
        priority: 'answer',
        render: () => helpWords(table, session.paused()),
      });
    },

    repeat(session: FlowSession): void {
      if (session.speech.repeat() !== null) return;
      session.speech.say({ priority: 'answer', render: () => NOTHING_TO_REPEAT });
    },
  };
  return Object.freeze(dialog);
};
