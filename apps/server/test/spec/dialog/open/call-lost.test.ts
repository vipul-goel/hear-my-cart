import { describe, expect, it } from 'vitest';

import { MAX_UTTERANCE_LENGTH, redactForModel } from '../../../../src/ai/index.js';
import { FEED_LOSS } from '../conversation/call-support.js';
import {
  STILL_CANNOT_TELL,
  TOTAL_QUESTION,
  askingInVain,
  titledSettings,
  type Kind,
  type QuestionCall,
  type Setting,
} from '../draft/spoken-consent-support.js';
import {
  GOODS,
  MODES,
  NOTHING_DONE,
  NOT_UNDERSTOOD,
  UNSUPPORTED,
  after,
  callOn,
  expectNoFacts,
  ifItCan,
  lengthen,
  type OpenCall,
} from './call-open-support.js';
import type { ModelReply } from '../conversation/call-support.js';
import { proposing, reply, type Proposed } from './open-support.js';

/*
 * Two states in which the call cannot say what it otherwise would: the bill cannot be checked, or
 * the call is no longer linked, and then no line names an item or an amount; and words of which a
 * part was lost, said after the call has given up on the question that waits.
 */

/* ------------------------------------------------------------------------------------------ *
 * The bill is stale or lost, or the link has ended
 * ------------------------------------------------------------------------------------------ */

const TEA: Proposed = { do: 'remove', items: ['tea'] };
const COFFEE_ONE: Proposed = { do: 'setQuantity', items: ['coffee'], number: 1 };
const CANNOT_CHECK = /\bcannot (?:check the bill|give current bill details) right now\b/;

const ASKED: readonly (readonly [string, string, ModelReply])[] = [
  ['the total', 'what is it all together', reply([{ ask: 'total' }])],
  ['the whole list', 'read me everything in the bag', reply([{ ask: 'line' }])],
  ['a price', 'how much is the rice', reply([{ ask: 'linePrice', items: ['rice'] }])],
  ['the offers', 'is there any offer for me', reply([{ ask: 'offer', of: 'offered' }])],
  ['the shop', 'what else do they sell', reply([{ ask: 'unitPrice', of: 'store' }])],
  ['what would be', 'how much without the tea', reply([{ ask: 'totalIfRemoved', items: ['tea'] }])],
  [
    'three questions',
    'how much is the tea and the rice and all of it',
    reply([
      { ask: 'linePrice', items: ['tea'] },
      { ask: 'linePrice', items: ['rice'] },
      { ask: 'total' },
    ]),
  ],
  ['two requests', 'take the tea out and make the coffee one', reply([], [TEA, COFFEE_ONE])],
  [
    'a question and two requests',
    'what is the total and remove the tea and make the coffee one',
    reply([{ ask: 'total' }], [TEA, COFFEE_ONE]),
  ],
];

const REASONS = ['stale', 'gap'] as const;

describe.each(MODES)('[T13] a %s call whose bill cannot be checked', (mode) => {
  describe.each(REASONS)('[T13] (%s)', (reason) => {
    // The loss ends a question that is still worked out. Only a source that turns stale on a staffed
    // call has a notice of its own, so nothing at all may be heard here, but never a fact.
    it.each(ASKED)(
      '[T13] %s, asked before: no line said after the loss names an item or an amount',
      async (_what, words, modelReply) => {
        const lose = (call: OpenCall) => {
          call.h.fakes.register.setAvailability(reason);
        };
        const moments: readonly ((call: OpenCall) => Promise<void>)[] = [
          async (call) => {
            call.h.speak(words);
            await call.h.settle(400);
            lose(call);
          },
          // In the instant in which the answer is ready, before and after it is worked out.
          async (call) => {
            call.h.scheduler.schedule(800, () => {
              lose(call);
            });
            call.h.speak(words);
            await call.h.settle();
          },
          async (call) => {
            call.h.speak(words);
            call.h.scheduler.schedule(800, () => {
              lose(call);
            });
            await call.h.settle();
          },
        ];
        for (const act of moments) {
          const call = await callOn('sample', mode);
          call.model.answer(words, after(800, modelReply));
          await act(call);
          await call.h.settle(3_000);
          const heard = call.h.fresh();
          expectNoFacts(heard);
          if (mode === 'staffed' && reason === 'stale') expect(heard).toContain(FEED_LOSS);
          await call.say('Yes.', UNSUPPORTED);
          expect(call.done().sent).toBe(0);
        }
      },
    );

    it.each(ASKED)(
      '[T13] %s, asked afterwards: no line names an item or an amount',
      async (_what, words, modelReply) => {
        const call = await callOn('sample', mode);
        call.h.fakes.register.setAvailability(reason);
        await call.h.settle(3_000);
        const heard = await call.say(words, ifItCan(modelReply));
        expect(heard.length).toBeGreaterThan(0);
        expectNoFacts(heard);
        expect(heard.filter((line) => line !== FEED_LOSS).join(' ')).toMatch(CANNOT_CHECK);
        expect(call.done().sent).toBe(0);
      },
    );

    it('[T13] help and the words that the call cannot help with name no item, and what they offer needs no bill', async () => {
      const call = await callOn('sample', mode);
      call.h.fakes.register.setAvailability(reason);
      await call.h.settle(3_000);
      const help = await call.say('Help.');
      expect(help.length).toBeGreaterThan(0);
      expectNoFacts(help);
      expect(help.join(' ')).toMatch(CANNOT_CHECK);
      expect(help.join(' ')).not.toMatch(/\bhow much is\b|\bread the whole bill\b|\bremove\b/i);
      expectNoFacts(await call.say('Sing me a song.', UNSUPPORTED));
      expectNoFacts(await call.say('It is all far away.', NOT_UNDERSTOOD));
      expect(call.done()).toEqual(NOTHING_DONE);
    });

    it('[T13] a yes to "Shall I go on?" gives no more of the list', async () => {
      const call = await callOn('sample', mode);
      lengthen(call, 5);
      const [first = ''] = await call.say('Read me the list.', reply([{ ask: 'line' }]));
      expect(first).toMatch(/Shall I go on\?$/);
      call.h.fakes.register.setAvailability(reason);
      await call.h.settle(1_000);
      const heard = [...call.h.fresh(), ...(await call.say('Yes.', UNSUPPORTED))];
      expectNoFacts(heard, GOODS);
      expect(heard.join(' ')).not.toContain('The bill has changed.');
    });
  });
});

describe('[T13] a call whose link has ended', () => {
  const WAYS: readonly (readonly [string, (call: OpenCall, words: string) => Promise<void>])[] = [
    [
      'while the model is still at the words',
      async (call, words) => {
        call.h.speak(words);
        await call.h.settle(400);
        call.h.fresh();
        call.h.fakes.pairing.endLink('laneCancelled');
      },
    ],
    [
      'in the instant in which the words are said',
      async (call, words) => {
        call.h.fresh();
        call.h.speak(words);
        call.h.fakes.pairing.endLink('laneReset');
        await call.h.settle();
      },
    ],
    [
      'before the words',
      async (call, words) => {
        call.h.fresh();
        call.h.fakes.pairing.endLink('sessionEnded');
        call.h.speak(words);
        await call.h.settle();
      },
    ],
  ];

  describe.each(WAYS)('[T13] %s', (_way, end) => {
    it.each([...ASKED, ['help', 'what can i do here', () => HELP_REPLY] as const])(
      '[T13] %s: no line names an item or an amount, and nothing is sent',
      async (_what, words, modelReply) => {
        const call = await callOn('sample');
        call.model.answer(words, after(800, ifItCan(modelReply)));
        await end(call, words);
        await call.h.settle(4_000);
        const heard = call.h.fresh();
        expect(heard.length, 'the call says that it ended').toBeGreaterThan(0);
        expectNoFacts(heard);
        expect(call.done().sent).toBe(0);
      },
    );
  });
});

const HELP_REPLY = { kind: 'intent', intent: { kind: 'help' } } as const;

/* ------------------------------------------------------------------------------------------ *
 * Words that could not all be used, after the call has given up on its question
 * ------------------------------------------------------------------------------------------ */

const LOST = 'I could not use all of what you said.';
const FEWER = `${LOST} Please say it again in fewer words.`;
const WAYS_ON: Readonly<Record<Kind, string>> = {
  draft: ' Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  withdrawal:
    ' Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
};
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

/** Digits made here, so that no number of anybody stands in this file. */
const WITH_DIGITS = `my card is ${'7'.repeat(12)} remove the bread`;
const TOO_LONG =
  `remove the bread ${'and then we went on and on along the road '.repeat(9)}`.trim();

const GIVEN_UP: readonly Setting[] = (['draft', 'withdrawal'] as const).flatMap((kind) =>
  MODES.map((mode) => ({ kind, mode, tracker: 'fail-closed' as const })),
);

async function says(call: QuestionCall, words: string): Promise<string[]> {
  if (call.player.unheard().length > 0) {
    await call.player.playOut({ pass: (ms) => call.pass(Math.min(ms, 1_000)) });
    await call.pass(0);
  }
  call.heard();
  await call.answer(words);
  await call.pass(0);
  return call.heard();
}

describe.each(titledSettings(GIVEN_UP))('[T12] %s, given up', (_title, setting) => {
  const wayOn = WAYS_ON[setting.kind];

  async function givenUp(): Promise<QuestionCall> {
    const call = await askingInVain(setting);
    for (const words of [WITH_DIGITS, TOO_LONG]) {
      call.reply(
        redactForModel(words, MAX_UTTERANCE_LENGTH),
        proposing({ do: 'remove', items: ['bread'] }),
      );
    }
    return call;
  }

  it.each([
    ['digits taken out of them', WITH_DIGITS],
    ['their end cut off', TOO_LONG],
  ])(
    '[T12] words with %s: the ways to go on at once, since the yeses came to nothing, and no question follows',
    async (_what, words) => {
      const call = await givenUp();
      expect(await says(call, words)).toEqual([`${LOST}${wayOn}`]);
      await call.silence(3_000);
      expect(call.heard(), 'what follows by itself').toEqual([]);
      call.expectNothing();
    },
  );

  it.each([
    ['digits taken out of them', WITH_DIGITS],
    ['their end cut off', TOO_LONG],
  ])(
    '[T12] after an answer, words with %s: no key the first time, the ways to go on the second',
    async (_what, words) => {
      const call = await givenUp();
      expect(await says(call, TOTAL_QUESTION)).toEqual([TOTAL]);
      expect(await says(call, words), 'the first').toEqual([FEWER]);
      expect(await says(call, words), 'the second').toEqual([`${LOST}${wayOn}`]);
      expect(await says(call, 'Yes.')).toEqual([STILL_CANNOT_TELL[setting.kind]]);
      call.expectNothing();
    },
  );
});

describe('[T12] words that could not all be used, otherwise', () => {
  const lost = proposing({ do: 'remove', items: ['bread'] });

  it('[T12] with nothing waiting: what to do the first time, and the keys from the second in a row on', async () => {
    const call = await callOn('sample');
    expect(await call.say(WITH_DIGITS, lost)).toEqual([FEWER]);
    const [second = ''] = await call.say(WITH_DIGITS, lost);
    expect(second.startsWith(LOST)).toBe(true);
    expect(second).toMatch(/\bPress the hash key for the keypad menu, or 0 for help\.$/);
    expect(call.done()).toEqual(NOTHING_DONE);
  });

  it('[T12][T06] while a request waits: the first sentence alone, then its question', async () => {
    const call = await callOn('sample');
    const [reading = ''] = await call.say('Remove the tea.', proposing(TEA));
    expect(await call.say(WITH_DIGITS, lost)).toEqual([LOST, reading]);
    expect(call.done().sent).toBe(0);
  });
});
