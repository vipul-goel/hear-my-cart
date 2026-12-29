import { describe, expect, it } from 'vitest';

import { turnPrompt } from '../../../support/mock-relay-caller/index.js';
import {
  COFFEE,
  aboutItem,
  armReadback,
  callsOf,
  coffeeReadback,
  drain,
  endConversationsAfterEach,
  expectNoCard,
  finishSpeech,
  say,
  type Conversation,
} from './conversation-call.js';

/*
 * "Um, remove the tea" and then "yes", both begun before the question was over, with no open checkout to
 * ask for a change at (docs/TEST_PLAN.md, T06; docs/FEATURES.md, section 6.5). The caller hears that the
 * checkout is closed, and the question is not read again, so the reading that was heard is still the
 * last one. The yes sends nothing all the same, whichever report of a beginning the platform gives
 * after the words before it, and nothing comes of it later. An "um" alone is never taken for a
 * request, whatever the model says of it.
 */

endConversationsAfterEach();

const UM = 'Um, remove the tea.';
const YES = 'Yes.';
const CHECKOUT_CLOSED = 'The checkout is closed. Nothing was sent.';

const REPORTS: Readonly<Record<'clientSpeaking' | 'turnStart', (on: Conversation) => void>> = {
  clientSpeaking: ({ call }) => call.sendInfo({ name: 'clientSpeaking', value: 'on' }),
  turnStart: ({ call }) => call.sendFrame(turnPrompt('ye', { last: false, turnState: 'start' })),
};

/** So long after the report the word of the yes comes: soon, and late enough by itself. */
const WORD_AFTER_MS = [700, 3_200] as const;

/**
 * The platform reports, over the question, that somebody speaks, and the question is heard to its end.
 * Words that are not final would count as cutting it off, and the gate would not arm.
 */
async function spokenOver(): Promise<Conversation> {
  const conversation = await coffeeReadback();
  conversation.model.answer(
    UM,
    aboutItem('tea', (ref) => ({ kind: 'removeDraft', ref })),
  );
  REPORTS.clientSpeaking(conversation);
  await armReadback(conversation, COFFEE);
  return conversation;
}

describe('[T06] "um" and a yes that both began too early, with no open checkout', () => {
  it.each(
    (['clientSpeaking', 'turnStart'] as const).flatMap((report) =>
      WORD_AFTER_MS.map((wordAfterMs) => ({ report, wordAfterMs })),
    ),
  )(
    '[T06] the first words ask for a change, the yes is reported by $report after it, and its word comes $wordAfterMs ms later: the caller hears that the checkout is closed, and nothing is sent',
    async ({ report, wordAfterMs }) => {
      const conversation = await spokenOver();
      const { fake, call, app } = conversation;
      const mark = call.utterances().length;
      fake.register.setState('READY');
      fake.register.setState('CLOSED');
      await say(conversation, UM);
      await app.scheduler.advanceByAsync(400);
      REPORTS[report](conversation);
      await call.sync();
      await app.scheduler.advanceByAsync(wordAfterMs);
      await call.sync();
      const forUm = call.utterances().slice(mark);
      expect(forUm, 'what the caller hears').toEqual([CHECKOUT_CLOSED]);
      await say(conversation, YES);
      expectNoCard(conversation, 'the yes');
      const judged = app.capture
        .records()
        .filter((record) => 'answer' in record && 'result' in record)
        .map(({ answer, result }) => `${String(answer)}: ${String(result)}`);
      expect(judged.at(-1), 'the yes does not count').toBe('yes: start-unknown');
      for (let round = 0; round < 5; round += 1) {
        await drain(conversation);
        finishSpeech(conversation);
      }
      expectNoCard(conversation, 'later');
      expect(callsOf(fake, 'request.submit'), 'nothing is even tried').toEqual([]);
      expect(call.utterances().slice(mark).join(' ')).not.toContain('Sending your request.');
    },
  );
});
