import { describe, expect, it } from 'vitest';

import {
  GUARD_MS,
  REFUSED,
  SETTINGS,
  answerWith,
  armed,
  asking,
  titledSettings,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A second no within ten seconds of the first (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06). As a rule it gets no line. But a caller who says "No. No." can cut off the very line that
 * says what became of the request. When it is certain that nobody heard any of that line, it is said
 * again. In any doubt nothing is said. Neither no sends or withdraws anything, and the model sees
 * neither.
 */

/** For so long after the first no, or a 2, a bare no is a second one and no new words. */
const SECOND_NO_MS = 10_000;

const DO_YOU_MEAN_TEA = 'Do you mean tea?';
const COFFEE_CANCELLED = 'Your request for instant coffee was cancelled. Nothing was sent.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';

/** What follows an outcome in a solo demo. */
const ASK_ANOTHER = "Ask about another item, or say, I'm finished.";

/** How an open request stands, on each kind of call. */
const STATUS: Readonly<Record<Setting['mode'], string>> = {
  staffed: 'Your request is on the cashier’s screen.',
  solo: 'The simulated cashier received your request and is checking it.',
};

/** Every setting, and the same calls with the tracker that never knows whether a line has ended. */
const EVERY_TRACKER: readonly Setting[] = [
  ...SETTINGS,
  ...SETTINGS.filter(({ tracker }) => tracker === 'scripted').map((setting) => ({
    ...setting,
    tracker: 'fail-closed' as const,
  })),
];

/** The question was heard to its end, as far as the call can tell. */
async function heardOut(setting: Setting): Promise<QuestionCall> {
  if (setting.tracker !== 'fail-closed') return armed(setting);
  const call = await asking(setting);
  await call.hearOut();
  await call.pass(GUARD_MS);
  expect(call.heard()).toEqual([]);
  return call;
}

/** The ways to end what waits. Each ends with the line that says so, of which nothing has played. */
const CANCEL = [
  ['a spoken no', (call: QuestionCall) => call.words('No.')],
  ['a 2', (call: QuestionCall) => call.press('2')],
] as const;

/** Speech that cuts off what was sent last, before the platform reports any of it as begun. */
async function sayOverUnheard(call: QuestionCall, text: string): Promise<string[]> {
  await call.player.cutByVoice(text, { pass: call.pass });
  await call.pass(0);
  return call.heard();
}

/**
 * A part of the line is heard: its first sentence, which the platform reports as played, or for as long
 * a part of its only sentence, of which the platform reports nothing until it is cut off.
 */
async function hearAPart(call: QuestionCall, line: string): Promise<void> {
  const sentences = line === REFUSED.withdrawal ? 0 : 1;
  await call.player.startPlaying({ pass: call.pass, sentences });
  if (sentences === 0) await call.pass(1_400);
}

/** Time passes up to so long after `since`. */
async function passTo(call: QuestionCall, since: number, ms: number): Promise<void> {
  const left = since + ms - call.now();
  if (left < 0) throw new Error('That time is over.');
  await call.pass(left);
}

/** Nothing was sent or withdrawn, nothing waits, and the model was not asked since. */
function expectOnlyWords(call: QuestionCall, asked: number): void {
  call.expectNothing();
  expect(call.gate()).toBe('none');
  expect(call.asked, 'questions to the model').toHaveLength(asked);
}

describe.each(titledSettings(EVERY_TRACKER))('[T06] %s: a second no', (_title, setting) => {
  const line = REFUSED[setting.kind];

  describe.each(CANCEL)('[T06] after %s', (way, cancel) => {
    /**
     * What the call says by itself once the caller is quiet after a second no. The offer to withdraw
     * came with the status of the request. A call that never knows whether a line was heard says that
     * status again when a key and then the voice cut in.
     */
    const byItself =
      setting.tracker === 'fail-closed' && setting.kind === 'withdrawal' && way === 'a 2'
        ? [STATUS[setting.mode]]
        : [];

    it('[T06] over the line that nobody heard gets that line again, and so does a third', async () => {
      const call = await heardOut(setting);
      const asked = call.asked.length;
      await cancel(call);
      expect(call.heard()).toEqual([line]);
      for (const time of ['second', 'third']) {
        expect(await sayOverUnheard(call, 'No.'), `the ${time} no`).toEqual([line]);
        expectOnlyWords(call, asked);
      }
      await call.hearOut();
      await call.press('1');
      await call.silence(30_000);
      call.expectNothing('a 1 and silence after it');
      expect(call.heard()).not.toContain(call.question);
    });

    it('[T06] over the line once a part of it was heard gets no line', async () => {
      const call = await heardOut(setting);
      const asked = call.asked.length;
      await cancel(call);
      expect(call.heard()).toEqual([line]);
      await hearAPart(call, line);
      expect(await sayOverUnheard(call, 'No.')).toEqual([]);
      expectOnlyWords(call, asked);
    });

    it('[T06] over the line as it has only begun to play gets no line', async () => {
      const call = await heardOut(setting);
      const asked = call.asked.length;
      await cancel(call);
      expect(call.heard()).toEqual([line]);
      await call.player.startPlaying({ pass: call.pass });
      expect(await sayOverUnheard(call, 'No.')).toEqual([]);
      expectOnlyWords(call, asked);
    });

    it('[T06] over the line said again, once a part of that was heard, gets no line', async () => {
      const call = await heardOut(setting);
      const asked = call.asked.length;
      await cancel(call);
      expect(call.heard()).toEqual([line]);
      expect(await sayOverUnheard(call, 'No.')).toEqual([line]);
      await hearAPart(call, line);
      expect(call.heard(), 'before the third no').toEqual(byItself);
      expect(await sayOverUnheard(call, 'No.')).toEqual([]);
      expectOnlyWords(call, asked);
    });

    it('[T06] that did not cut the line off, as far as the platform reports, gets no line', async () => {
      const call = await heardOut(setting);
      const asked = call.asked.length;
      await cancel(call);
      expect(call.heard()).toEqual([line]);
      // These can be the first words of the call: the platform reports when the caller begins them.
      await call.speak('No.');
      expect(call.heard()).toEqual([]);
      expectOnlyWords(call, asked);
    });

    it('[T06] the ten seconds count from the first no: a line said again does not start them anew, and after them a no is worked out as any other words are', async () => {
      /** Two more nos in time, and then these words, begun after the ten seconds. */
      const afterThem = async (text: string): Promise<{ call: QuestionCall; said: string[] }> => {
        const call = await heardOut(setting);
        const asked = call.asked.length;
        await cancel(call);
        const cancelledAt = call.now();
        expect(call.heard()).toEqual([line]);
        // Close together, so that nothing else is said between them.
        for (const at of [7_500, 8_500]) {
          await passTo(call, cancelledAt, at);
          expect(await sayOverUnheard(call, 'No.'), `after ${String(at)} ms`).toEqual([line]);
          expect(call.now() - cancelledAt, 'in time').toBeLessThan(SECOND_NO_MS);
          expectOnlyWords(call, asked);
        }
        await passTo(call, cancelledAt, SECOND_NO_MS + 500);
        const said = await sayOverUnheard(call, text);
        expect(call.asked.slice(asked), 'the model is asked').toEqual([text]);
        call.expectNothing();
        return { call, said };
      };
      const { said } = await afterThem('No.');
      const { said: saidToOthers } = await afterThem('Hmm.');
      expect(said).toEqual(saidToOthers);
    });
  });
});

describe.each(titledSettings(EVERY_TRACKER.filter(({ kind }) => kind === 'draft')))(
  '[T06] %s: a second no after a line that names the request',
  (_title, setting) => {
    it('[T06] names it again, each time, and nothing is sent', async () => {
      const call = await heardOut(setting);
      call.reply('Remove the tea.', answerWith({ kind: 'clarify' }));
      await call.answer('Remove the tea.');
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
      const asked = call.asked.length;
      await call.words('No.');
      expect(call.heard()).toEqual([COFFEE_CANCELLED]);
      for (const time of ['second', 'third']) {
        expect(await sayOverUnheard(call, 'No.'), `the ${time} no`).toEqual([COFFEE_CANCELLED]);
        expectOnlyWords(call, asked);
      }
    });
  },
);

const EVERY_OFFER = EVERY_TRACKER.filter(({ kind }) => kind === 'withdrawal');

describe.each(titledSettings(EVERY_OFFER))(
  '[T06] %s: decided after the first no',
  (_t, setting) => {
    /** The cashier declines the request that the caller has just kept. */
    function decline(call: QuestionCall): void {
      const open = call.fakes.requests.sent().at(-1);
      if (open === undefined) throw new Error('No request was sent.');
      call.fakes.requests.update(open.requestId, { status: 'DECLINED', decision: 'declined' });
    }

    it.each([
      [
        'before the second no begins',
        // The decision is said at once, that no cuts it off as well, and it is said again.
        2,
        async (call: QuestionCall): Promise<void> => {
          decline(call);
          await call.player.cutByVoice('No.', { pass: call.pass });
        },
      ],
      [
        'while the second no is spoken',
        1,
        async (call: QuestionCall): Promise<void> => {
          await call.frame('callerSpeaking', { state: 'on' });
          await call.frame('interrupt', { spokenSoFar: '' });
          await call.pass(400);
          decline(call);
          await call.pass(400);
          await call.frame('callerSpeaking', { state: 'off' });
          await call.words('No.');
        },
      ],
      [
        'in the instant in which the second no is worked out',
        1,
        async (call: QuestionCall): Promise<void> => {
          await call.frame('callerSpeaking', { state: 'on' });
          await call.frame('interrupt', { spokenSoFar: '' });
          await call.pass(800);
          await call.frame('callerSpeaking', { state: 'off' });
          const words = call.together(['promptFinal', { text: 'No.' }]);
          decline(call);
          await words;
        },
      ],
    ] as const)(
      '[T06] %s: the caller hears the decision and nothing else, never that the request is still open, and nothing is withdrawn',
      async (_when, told, act) => {
        const call = await heardOut(setting);
        const asked = call.asked.length;
        await call.words('No.');
        expect(call.heard()).toEqual([REFUSED.withdrawal]);
        await act(call);
        await call.silence(12_000);
        // The decision is the last thing said by then, so the line about the offer comes no more.
        const decision = setting.mode === 'solo' ? [DECLINED, ASK_ANOTHER] : [DECLINED];
        expect(call.heard()).toEqual(Array.from({ length: told }, () => decision).flat());
        expectOnlyWords(call, asked);
      },
    );
  },
);
