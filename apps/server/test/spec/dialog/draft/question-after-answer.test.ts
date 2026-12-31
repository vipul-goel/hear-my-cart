import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  HELP_IN_VAIN,
  HELP_WITH_YES,
  NAMES_A_KEY,
  QuestionCall,
  REFUSED,
  SETTINGS,
  STATUS_QUESTION,
  STILL_CANNOT_TELL,
  TOTAL_QUESTION,
  answerWith,
  armed,
  asking,
  askingInVain,
  titledSettings,
  type Kind,
  type Setting,
} from './spoken-consent-support.js';

/*
 * The question after an answer (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06). A
 * request has been read back, or the offer to withdraw one, and the caller says something that is no
 * answer to it but that the call understands: a question about the bill, a change it has to refuse,
 * help. The caller hears the answer or the refusal, and then the question itself, once, with nothing
 * between them and no word that something is still waiting.
 *
 * That is a new reading. A yes and a 1 count only once it was heard, and then exactly once. A call
 * that has said that it cannot tell what was heard reads nothing again.
 */

const about =
  (item: RegExp, intent: (ref: IntentRef) => Intent) =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const found = candidates.find(({ label }) => item.test(label));
    if (found === undefined)
      throw new Error(`Not among the items sent to the model: ${item.source}`);
    return answerWith(intent(found.ref));
  };

/** Two requests in one sentence. The first is for an item that is not on the bill. */
const filterOffAndCoffeeToOne = (context: IntentContext): FakeIntentStep => {
  const filter = context.storeItems?.find(({ label }) => /filter coffee/i.test(label));
  if (filter === undefined) throw new Error('Not among the items of the store: filter coffee');
  return about(/instant coffee/i, (ref) => ({
    kind: 'several',
    questions: [],
    requests: [
      { kind: 'removeDraft', ref: filter.ref },
      { kind: 'quantityDraft', ref, absoluteQuantity: 1 },
    ],
  }))(context);
};

/** Something the caller says that is understood, and what it gets. */
interface Understood {
  readonly title: string;
  readonly words: string;
  /** What the model makes of it, when it is asked. */
  readonly reply?: (context: IntentContext) => FakeIntentStep;
  /** What is said before the line, of the requests that the call does not take up now. */
  readonly left?: string;
  readonly line: string | RegExp;
  /** The line while a request of the caller is open, where that is another one. */
  readonly whileOpen?: string;
}

const ANSWERS: readonly Understood[] = [
  {
    title: 'the total',
    words: TOTAL_QUESTION,
    line: 'Your current total is one thousand one hundred forty rupees.',
  },
  {
    title: 'the price of an item',
    words: 'How much is the rice?',
    reply: about(/\brice\b/i, (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    line: 'The unit price of rice is four hundred rupees, for one bag.',
  },
  {
    title: 'the discounts',
    words: 'Are there any discounts?',
    reply: () => answerWith({ kind: 'query', field: 'discount' }),
    line: 'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    // The call takes one request at a time, so it does not offer another one.
    whileOpen: 'Rice has an offer of forty rupees off, which is not on your bill yet.',
  },
  {
    title: 'help, from the closed list',
    words: 'What can I say?',
    line: 'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.',
  },
  {
    title: 'help, as the model reads it',
    words: 'I am a bit lost here, what now?',
    reply: () => answerWith({ kind: 'help' }),
    line: 'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.',
  },
  {
    title: 'the start of a watch',
    words: 'Follow the rice.',
    reply: about(/\brice\b/i, (ref) => ({ kind: 'watch', ref })),
    line: /^I am now following rice\b/,
  },
];

/** Changes that are refused while a request is read back. */
const REFUSED_CHANGES: readonly Understood[] = [
  {
    title: 'a quantity out of range',
    words: 'Take three coffees off.',
    reply: about(/instant coffee/i, (ref) => ({ kind: 'relativeQuantityDraft', ref, delta: -3 })),
    line: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
  },
  {
    title: 'the quantity the bill already shows',
    words: 'Make the coffee two.',
    reply: about(/instant coffee/i, (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 2 })),
    line: 'Nothing was sent. The bill shows two packets of instant coffee.',
  },
  {
    title: 'two things at once',
    words: 'Remove the filter coffee and make the coffee one.',
    reply: filterOffAndCoffeeToOne,
    left: 'I take one request at a time. Please ask again afterwards about the quantity of instant coffee.',
    line: 'Filter coffee is not on the bill.',
  },
  {
    title: 'the status, with no request sent',
    words: STATUS_QUESTION,
    line: 'You have not sent a request on this call.',
  },
];

/** While an offer to withdraw waits, its request is open: no other change is taken. */
const NO_SECOND_REQUEST: readonly Understood[] = [
  {
    title: 'a change of another item',
    words: 'Remove the tea.',
    reply: about(/\btea\b/i, (ref) => ({ kind: 'removeDraft', ref })),
    line: 'A request is already open. You can ask for its status.',
  },
];

/** The answers while the request that an offer to withdraw is about is open. */
const ANSWERS_WHILE_OPEN: readonly Understood[] = ANSWERS.map((each) =>
  each.whileOpen === undefined ? each : { ...each, line: each.whileOpen },
);

const ofKind: Readonly<Record<Kind, readonly Understood[]>> = {
  draft: [...ANSWERS, ...REFUSED_CHANGES],
  withdrawal: [...ANSWERS_WHILE_OPEN, ...NO_SECOND_REQUEST],
};

/** The words were said, and what the call said to them was sent just now. */
async function saidTo(call: QuestionCall, { words, reply }: Understood): Promise<string[]> {
  if (reply !== undefined) call.reply(words, reply);
  await call.answer(words);
  await call.pass(0);
  return call.heard();
}

function expectAnswerThenQuestion(
  call: QuestionCall,
  heard: string[],
  { left, line }: Understood,
): void {
  const said = left === undefined ? heard : heard.slice(1);
  if (left !== undefined) expect(heard[0], 'the request still to be asked').toBe(left);
  expect(said).toHaveLength(2);
  if (typeof line === 'string') expect(said[0]).toBe(line);
  else expect(said[0]).toMatch(line);
  expect(said[0], 'the answer names no key').not.toMatch(NAMES_A_KEY);
  expect(heard.join(' '), 'no reminder').not.toMatch(/still waiting/i);
  expect(said[1], 'the question itself').toBe(call.question);
  call.expectNothing('the words');
}

/** Two ways to give the answer, each acting by itself. */
const WAYS: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['a yes', (call) => call.answer('Yes.')],
  ['a 1', (call) => call.press('1')],
];

/** More yeses and more 1s, and a long silence, do nothing more. */
async function expectOnceForGood(call: QuestionCall): Promise<void> {
  await call.silence(2_000);
  call.expectOnce();
  await call.press('1');
  await call.silence(3_000);
  await call.speak('Yes.');
  await call.silence(5_000);
  call.expectOnce();
}

describe.each(titledSettings())('[T06] %s', (_title, setting) => {
  describe.each(ofKind[setting.kind].map((each) => [each.title, each] as const))(
    '[T06] after %s',
    (_what, understood) => {
      it('[T06] the question comes next, once and with nothing between them; one yes or one 1 to that reading counts once', async () => {
        for (const [, act] of WAYS) {
          const call = await armed(setting);
          expectAnswerThenQuestion(call, await saidTo(call, understood), understood);
          await call.untilArmed();
          expect(call.heard(), 'once').toEqual([]);
          call.expectNothing('hearing the question again');
          await act(call);
          await expectOnceForGood(call);
        }
      });

      it('[T06] a 1 and a yes before that reading was heard to its end count neither then nor later', async () => {
        const early: readonly ((call: QuestionCall) => Promise<void>)[] = [
          (call) => call.press('1'),
          (call) => call.words('Yes.'),
          async (call) => {
            await call.player.startPlaying({ pass: call.pass, sentences: 1 });
            await call.player.cutWithKey('1', { pass: call.pass });
          },
          async (call) => {
            await call.player.startPlaying({ pass: call.pass, sentences: 1 });
            await call.player.cutByVoice('Yes.', { pass: call.pass });
          },
        ];
        for (const act of early) {
          const call = await armed(setting);
          await saidTo(call, understood);
          await act(call);
          call.expectNothing('an answer before the question was heard');
          await call.untilArmed();
          call.expectNothing('that answer, later');
          await call.press('1');
          await expectOnceForGood(call);
        }
      });
    },
  );

  it('[T06] one answer after another: each is followed by the question, and none brings the keys', async () => {
    const all = ofKind[setting.kind];
    // Three to a call: a request waits for its answer for 45 seconds.
    for (let from = 0; from < all.length; from += 3) {
      const call = await armed(setting);
      for (const understood of all.slice(from, from + 3)) {
        expectAnswerThenQuestion(call, await saidTo(call, understood), understood);
        await call.untilArmed();
      }
      await call.press('1');
      await expectOnceForGood(call);
    }
  });

  it('[T06] an answer sets the failures back: after one, words that are no answer get the question without its keys', async () => {
    const call = await armed(setting);
    await call.answer('Okay.');
    expect(call.heard().at(-1)).toBe(call.question);
    await call.untilArmed();
    await call.answer(TOTAL_QUESTION);
    expect(call.heard().at(-1)).toBe(call.question);
    await call.untilArmed();
    await call.answer('Okay.');
    expect(call.heard().at(-1), 'one failure, not two in a row').toBe(call.question);
    await call.untilArmed();
    await call.answer('Okay.');
    expect(call.heard().at(-1), 'two in a row').toBe(call.withKeys);
    call.expectNothing();
  });
});

const CANNOT_TELL: readonly Setting[] = SETTINGS.filter(
  ({ tracker }) => tracker === 'scripted',
).map((setting) => ({ ...setting, tracker: 'fail-closed' as const }));

/** Help, asked for from the closed list and as the model reads it. */
const HELPS: readonly Understood[] = ANSWERS.filter(({ title }) => title.startsWith('help'));

/** The question is asked for again, by speech and by key. */
const AGAIN: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['"repeat"', (call) => call.answer('Repeat.')],
  ['a 7', (call) => call.press('7')],
];

const ON_EVENTS: readonly Setting[] = SETTINGS.filter(({ tracker }) => tracker === 'event');

describe.each(titledSettings([...CANNOT_TELL, ...ON_EVENTS]))(
  '[T06] %s that has said that it still cannot tell',
  (_title, setting) => {
    it.each(HELPS.map((help) => [help.title, help] as const))(
      '[T06][F08] %s: it offers the no and not the yes, no question follows, and the no does what it says',
      async (_what, help) => {
        const call = await askingInVain(setting);
        await call.hearOut();
        const asked = call.asked.length;
        expect(await saidTo(call, help)).toEqual([HELP_IN_VAIN[setting.kind]]);
        expect(call.asked.length - asked, 'questions to the model').toBe(help.reply ? 1 : 0);
        await call.silence(3_000);
        expect(call.heard(), 'nothing follows').toEqual([]);
        call.expectNothing('help');

        await call.speak('No.');
        expect(call.heard()).toEqual([REFUSED[setting.kind]]);
        expect(call.gate(), 'nothing waits any more').toBe('none');
        call.expectNothing('the no');
      },
    );

    it.each(AGAIN)(
      '[T06][F08] after that help, %s has the question read again, and nothing is sent or withdrawn by it',
      async (_what, again) => {
        const call = await askingInVain(setting);
        const [help] = HELPS;
        if (help === undefined) throw new Error('No help to ask for.');
        await call.hearOut();
        expect(await saidTo(call, help)).toEqual([HELP_IN_VAIN[setting.kind]]);
        await call.hearOut();
        await again(call);
        expect(call.heard().at(-1)).toContain(call.asks);
        call.expectNothing('asking for the question');
      },
    );
  },
);

describe.each(titledSettings(CANNOT_TELL))('[T06] %s', (_title, setting) => {
  it.each(AGAIN)(
    '[T06][F08] once it has said that it still cannot tell: a reading asked for with %s, whose end is not known either, changes nothing about help',
    async (_what, again) => {
      const call = await askingInVain(setting);
      const [help] = HELPS;
      if (help === undefined) throw new Error('No help to ask for.');
      await call.hearOut();
      await again(call);
      await call.hearOut();
      call.heard();
      expect(await saidTo(call, help)).toEqual([HELP_IN_VAIN[setting.kind]]);
      call.expectNothing();
    },
  );
});

describe.each(titledSettings(ON_EVENTS))('[T06] %s', (_title, setting) => {
  describe.each(AGAIN)(
    '[T06] once it has said that it still cannot tell, and the question asked for with %s was heard to its end',
    (_what, again) => {
      it.each(HELPS.map((help) => [help.title, help] as const))(
        '[T06][F08] %s: it offers yes and no again, the question follows, and one yes to it counts once',
        async (_which, help) => {
          const call = await askingInVain(setting);
          // All that was read so far is a lot, and the request waits for 45 seconds in all.
          call.sentenceMs = 1_000;
          await call.hearOut();
          await again(call);
          await call.untilArmed();
          call.expectNothing('hearing the question');
          call.heard();
          expect(await saidTo(call, help)).toEqual([HELP_WITH_YES, call.question]);
          await call.untilArmed();
          call.expectNothing('help');
          await call.answer('Yes.');
          await expectOnceForGood(call);
        },
      );
    },
  );
});

/*
 * With speech paused nobody can say no, so help names the keys. A pause ends the question that waits,
 * and one that is asked in a pause is never given up: nothing said counts, and the call reads nothing
 * of its own accord. These calls come as near to it as a caller can.
 */
describe.each(titledSettings(CANNOT_TELL))('[T06] %s, and speech paused', (_title, setting) => {
  it('[T06][F08] once it has said that it still cannot tell, a pause ends the question, and help there names the keys', async () => {
    const call = await askingInVain(setting);
    await call.hearOut();
    await call.press('*');
    expect(call.gate(), 'the pause ends it').toBe('none');
    await call.hearOut();
    call.heard();
    await call.press('0');
    const said = call.heard();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(NAMES_A_KEY);
    expect(said[0]).not.toContain(HELP_IN_VAIN[setting.kind]);
    call.expectNothing();
  });

  it('[T06][F08] the question asked by key in the pause: 0 names the keys for it every time, and never says to say no', async () => {
    const call = new QuestionCall(setting);
    await call.ask();
    await call.hearOut();
    await call.press('*');
    await call.hearOut();
    await call.press(setting.kind === 'draft' ? '#111#' : '6');
    expect(call.heard().at(-1)).toContain(call.asks);
    // Within the 45 seconds that a request waits for its answer.
    for (const key of ['0', '1', '0']) {
      await call.pass(1_000);
      await call.press(key);
      const said = call.heard().join(' ');
      expect(said, key).toMatch(NAMES_A_KEY);
      expect(said, key).not.toMatch(/\bsay (?:yes|no)\b/i);
      expect(said, key).not.toContain(STILL_CANNOT_TELL[setting.kind]);
    }
    expect(call.gate(), 'it still waits').toBe('reading');
    call.expectNothing();
  });
});

describe.each(titledSettings(CANNOT_TELL))('[T06] %s', (_title, setting) => {
  it('[T06] an answer is followed by the question as on any call, as long as the call has not said that it cannot tell', async () => {
    const call = await asking(setting);
    await call.hearOut();
    const [total] = ANSWERS;
    if (total === undefined) throw new Error('No answer to test.');
    expectAnswerThenQuestion(call, await saidTo(call, total), total);
  });

  it('[T06] once it has said that it still cannot tell, no answer, no help, no refusal and no silence brings the question again, and "no" still ends it', async () => {
    const call = await askingInVain(setting);

    // An answer about the bill, help, and a change that is refused.
    const all = ofKind[setting.kind];
    for (const understood of [...all.slice(0, 1), ...all.slice(3, 4), ...all.slice(6, 7)]) {
      await call.hearOut();
      const said = await saidTo(call, understood);
      const line = HELPS.includes(understood) ? HELP_IN_VAIN[setting.kind] : understood.line;
      expect(said, `after ${understood.title}`).toHaveLength(1);
      if (typeof line === 'string') expect(said[0]).toBe(line);
      expect(said[0]).not.toContain(call.asks);
      await call.silence(1_000);
      expect(call.heard(), 'nothing follows').toEqual([]);
    }
    expect(call.gate(), 'it still waits').toBe('reading');
    await call.words('No.');
    expect(call.heard()).toEqual([REFUSED[setting.kind]]);
    call.expectNothing('the whole call');
  });
});
