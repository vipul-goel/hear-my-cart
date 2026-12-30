import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  CANNOT_CONFIRM,
  GUARD_MS,
  KEY_TOO_EARLY,
  QuestionCall,
  TOTAL_QUESTION,
  answerWith,
  asking,
  titledSettings,
  type Mode,
  type Setting,
  type Tracker,
} from './spoken-consent-support.js';

/*
 * A new request takes the place of one that waits for its answer (docs/FEATURES.md, section 6.5, "An
 * unclear answer"; docs/EDGE_CASES.md, EC-CONS-08; docs/TEST_PLAN.md, T06). A caller could think that
 * both are on their way. So the call first says which one is gone, and then reads the new one back.
 *
 * - Not when the new request only corrects the old one, and not when the same review is asked for again.
 * - Once, as a line of its own. It is no part of the readback.
 * - Only of a request that waited and was never sent, and only when the new one is read back.
 *
 * It changes nothing about consent: only an answer after the new reading sends, and only the new one.
 */

type Item = 'coffee' | 'tea';
type Asked = 'quantity' | 'other quantity' | 'removal' | 'price review' | 'discount review';

const SKU = { coffee: 'COF-I', tea: 'TEA' } as const;
const LABEL: Readonly<Record<Item, RegExp>> = { coffee: /\binstant coffee\b/i, tea: /\btea\b/i };

/** The question of each request, word for word: every reading of it begins with this. */
const QUESTION: Readonly<Record<Item, Readonly<Record<Asked, string>>>> = {
  coffee: {
    quantity: 'Instant coffee, 200 g packet. Ask the cashier to change two packets to one?',
    'other quantity':
      'Instant coffee, 200 g packet. Ask the cashier to change two packets to three?',
    removal:
      'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?',
    'price review':
      'Instant coffee, 200 g packet. Ask the cashier for a price review of this item?',
    'discount review':
      'Instant coffee, 200 g packet. Ask the cashier for a discount review of this item?',
  },
  tea: {
    quantity: 'Tea, 250 g box. Ask the cashier to change one box to two?',
    'other quantity': 'Tea, 250 g box. Ask the cashier to change one box to three?',
    removal:
      'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill?',
    'price review': 'Tea, 250 g box. Ask the cashier for a price review of this item?',
    'discount review': 'Tea, 250 g box. Ask the cashier for a discount review of this item?',
  },
};

/** Each request as it is read back, word for word: with how to answer it. */
const readBack = (item: Item, asked: Asked): string =>
  `${QUESTION[item][asked]} Please say yes to send it, or no to cancel it.`;
const READBACK = { coffee: readBackOf('coffee'), tea: readBackOf('tea') } as const;

function readBackOf(item: Item): Readonly<Record<Asked, string>> {
  return {
    quantity: readBack(item, 'quantity'),
    'other quantity': readBack(item, 'other quantity'),
    removal: readBack(item, 'removal'),
    'price review': readBack(item, 'price review'),
    'discount review': readBack(item, 'discount review'),
  };
}

/** What is said of the request that is gone, word for word. */
const GONE: Readonly<Record<Item, string>> = {
  coffee: 'Your request for instant coffee was cancelled. Nothing was sent.',
  tea: 'Your request for tea was cancelled. Nothing was sent.',
};
const NAMES_ONE_GONE = /\bYour request for .+ was cancelled\b/i;

const WITH_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';

const QUANTITY: Readonly<Record<Item, Readonly<Record<'quantity' | 'other quantity', number>>>> = {
  coffee: { quantity: 1, 'other quantity': 3 },
  tea: { quantity: 2, 'other quantity': 3 },
};

function intentOf(item: Item, asked: Asked, ref: IntentRef): Intent {
  switch (asked) {
    case 'quantity':
    case 'other quantity':
      return { kind: 'quantityDraft', ref, absoluteQuantity: QUANTITY[item][asked] };
    case 'removal':
      return { kind: 'removeDraft', ref };
    case 'price review':
      return { kind: 'reviewDraft', ref, subject: 'price' };
    case 'discount review':
      return { kind: 'reviewDraft', ref, subject: 'discount' };
  }
}

const refOf = (item: Item, { candidates }: IntentContext): IntentRef => {
  const found = candidates.find(({ label }) => LABEL[item].test(label));
  if (found === undefined) throw new Error(`No ${item} was among the items sent to the model.`);
  return found.ref;
};

const COUNT = ['no', 'one', 'two', 'three'] as const;

/** The words name what they ask for: the call takes up no count that the caller did not say. */
function wordsFor(item: Item, asked: Asked): string {
  switch (asked) {
    case 'quantity':
    case 'other quantity':
      return `Make the ${item} ${COUNT[QUANTITY[item][asked]] ?? ''}.`;
    case 'removal':
      return `Remove the ${item}.`;
    default:
      return `Ask for a ${asked} of the ${item}.`;
  }
}

/** The caller asks for this, and the model understands it. */
function script(call: QuestionCall, item: Item, asked: Asked, delayMs = 0): string {
  const words = wordsFor(item, asked);
  call.reply(words, (context): FakeIntentStep =>
    answerWith(intentOf(item, asked, refOf(item, context)), delayMs),
  );
  return words;
}

const settingsOf = (...trackers: readonly Tracker[]): readonly Setting[] =>
  (['staffed', 'solo'] as const satisfies readonly Mode[]).flatMap((mode) =>
    trackers.map((tracker) => ({ kind: 'draft' as const, mode, tracker })),
  );

/** The first request was sent to be read back, and nothing of it has been played. */
async function waiting(setting: Setting, item: Item, asked: Asked): Promise<QuestionCall> {
  const call = new QuestionCall(setting);
  await call.linked();
  await call.pass(3_000);
  await call.speak(script(call, item, asked));
  await call.pass(0);
  expect(call.heard().at(-1), 'the first request').toBe(READBACK[item][asked]);
  return call;
}

/** Everything was heard, and the caller says this. Gives what the call says to it at once. */
async function says(call: QuestionCall, words: string): Promise<string[]> {
  await call.hearOut();
  call.heard();
  await call.answer(words);
  await call.pass(0);
  // Where it cannot tell that the question was over, "repeat" may have cut it off, and the reading
  // waits until the caller has been quiet for a moment.
  if (call.player.unheard().length === 0) await call.pass(2_000);
  return call.heard();
}

const asksFor = (call: QuestionCall, item: Item, asked: Asked): Promise<string[]> =>
  says(call, script(call, item, asked));

/** The coffee waited, and the caller asked for the tea to be removed: said just now, and unheard. */
async function replaced(setting: Setting): Promise<QuestionCall> {
  const call = await waiting(setting, 'coffee', 'quantity');
  expect(await asksFor(call, 'tea', 'removal')).toEqual([GONE.coffee, READBACK.tea.removal]);
  call.expectNothing('the new request');
  return call;
}

/**
 * One fresh yes to the new reading. When another line was said since it, as the one for a key that
 * came too early is, a first yes gets the reading again and does nothing.
 */
async function freshYesToTheTea(call: QuestionCall): Promise<void> {
  await call.untilArmed();
  if (call.lines().at(-1)?.startsWith(QUESTION.tea.removal) !== true) {
    await call.answer('Yes.');
    call.expectNothing('a yes after another line');
    expect(call.lines().at(-1)).toContain(QUESTION.tea.removal);
    await call.untilArmed();
  }
  await call.answer('Yes.');
}

/** Exactly one request was sent, and it is the removal of the tea. */
function expectOnlyTheTea(call: QuestionCall): void {
  const sent = call.fakes.requests.sent();
  expect(sent).toHaveLength(1);
  expect(call.sent(), 'one attempt').toBe(1);
  expect(sent[0]).toMatchObject({
    kind: 'remove',
    proposedQuantity: 0,
    lineId: call.fakes.register.line(SKU.tea)?.lineId,
  });
}

interface Pair {
  readonly from: readonly [Item, Asked];
  readonly to: readonly [Item, Asked];
}
const titled = (pairs: readonly Pair[]) =>
  pairs.map(({ from, to }) => [`${from.join(', ')}`, `${to.join(', ')}`, { from, to }] as const);

const DIFFERENT: readonly Pair[] = [
  { from: ['coffee', 'quantity'], to: ['tea', 'removal'] },
  { from: ['tea', 'quantity'], to: ['coffee', 'quantity'] },
  { from: ['tea', 'removal'], to: ['coffee', 'removal'] },
  { from: ['tea', 'price review'], to: ['coffee', 'price review'] },
  { from: ['coffee', 'discount review'], to: ['tea', 'other quantity'] },
  { from: ['tea', 'quantity'], to: ['tea', 'price review'] },
  { from: ['coffee', 'removal'], to: ['coffee', 'discount review'] },
  { from: ['coffee', 'price review'], to: ['coffee', 'quantity'] },
  { from: ['tea', 'discount review'], to: ['tea', 'removal'] },
  { from: ['tea', 'price review'], to: ['tea', 'discount review'] },
  { from: ['coffee', 'discount review'], to: ['coffee', 'price review'] },
];

const CORRECTED: readonly Pair[] = [
  { from: ['coffee', 'quantity'], to: ['coffee', 'other quantity'] },
  { from: ['tea', 'other quantity'], to: ['tea', 'quantity'] },
  { from: ['coffee', 'quantity'], to: ['coffee', 'removal'] },
  { from: ['tea', 'removal'], to: ['tea', 'quantity'] },
  { from: ['coffee', 'quantity'], to: ['coffee', 'quantity'] },
  { from: ['tea', 'removal'], to: ['tea', 'removal'] },
  { from: ['tea', 'price review'], to: ['tea', 'price review'] },
  { from: ['coffee', 'discount review'], to: ['coffee', 'discount review'] },
];

describe.each(titledSettings(settingsOf('event', 'scripted', 'fail-closed')))(
  '[T06] %s: a new request in place of the one that waits',
  (_title, setting) => {
    it.each(titled(DIFFERENT))(
      '[T06] from "%s" to "%s": the call names the request that is gone, and then reads the new one back',
      async (_from, _to, { from, to }) => {
        const call = await waiting(setting, ...from);
        expect(await asksFor(call, ...to)).toEqual([GONE[from[0]], READBACK[to[0]][to[1]]]);
        call.expectNothing();
      },
    );

    it.each(titled(CORRECTED))(
      '[T06] from "%s" to "%s", the same matter of the same item: the new readback alone (EC-CONS-08)',
      async (_from, _to, { from, to }) => {
        const call = await waiting(setting, ...from);
        expect(await asksFor(call, ...to)).toEqual([READBACK[to[0]][to[1]]]);
        call.expectNothing();
      },
    );

    it('[T06] during the first reading too: the line, and then the new readback', async () => {
      const call = await waiting(setting, 'tea', 'quantity');
      const words = script(call, 'coffee', 'removal');
      await call.player.startPlaying({ pass: call.pass, sentences: 1 });
      await call.player.cutByVoice(words, { pass: call.pass });
      await call.pass(0);
      expect(call.heard()).toEqual([GONE.tea, READBACK.coffee.removal]);
      call.expectNothing();
    });

    it('[T06] a third request names the second one, and not the first again', async () => {
      const call = await replaced(setting);
      expect(await asksFor(call, 'coffee', 'price review')).toEqual([
        GONE.tea,
        READBACK.coffee['price review'],
      ]);
      call.expectNothing();
    });

    it.each([
      ['"repeat"', 'Repeat.', [READBACK.tea.removal]],
      ['a question about the bill', TOTAL_QUESTION, [TOTAL, READBACK.tea.removal]],
      [
        'words that it cannot help with',
        'Sing me a song.',
        ["I can't help with that.", READBACK.tea.removal],
      ],
    ] as const)('[T06] it is said once: not again after %s', async (_what, words, lines) => {
      const call = await replaced(setting);
      const said = await says(call, words);
      expect(said.slice(-lines.length)).toEqual(lines);
      expect(said.join(' ')).not.toMatch(NAMES_ONE_GONE);
      await call.silence(DRAFT_EXPIRY_MS + 10_000);
      expect(call.lines().filter((line) => NAMES_ONE_GONE.test(line))).toEqual([GONE.coffee]);
      call.expectNothing();
    });

    it('[T06] it is said once: a 7 during the new reading and after it gets what a 7 gets there, and the new readback alone', async () => {
      const during = await replaced(setting);
      await during.player.startPlaying({ pass: during.pass, sentences: 3 });
      await during.player.cutWithKey('7', { pass: during.pass });
      await during.pass(2_000);
      // Where the call knows that the reading was not over, the key came too early.
      expect(during.heard()).toEqual(
        setting.tracker === 'scripted'
          ? [KEY_TOO_EARLY.draft]
          : [CANNOT_CONFIRM.draft, READBACK.tea.removal],
      );
      during.expectNothing();
      await during.silence(DRAFT_EXPIRY_MS + 10_000);
      expect(during.lines().filter((line) => NAMES_ONE_GONE.test(line))).toEqual([GONE.coffee]);
      during.expectNothing();

      const after = await replaced(setting);
      await after.hearOut();
      await after.pass(GUARD_MS);
      after.heard();
      await after.press('7');
      // Where it can never tell that the reading was over, it says so first.
      expect(after.heard()).toEqual(
        setting.tracker === 'fail-closed'
          ? [CANNOT_CONFIRM.draft, READBACK.tea.removal]
          : [READBACK.tea.removal],
      );
      after.expectNothing();
    });

    describe.each([
      ['before it plays', null],
      ['as it begins', 0],
      ['after its first sentence', 1],
      ['once the new reading has begun', 2],
    ] as const)('[T06] the caller cuts the call off %s', (_when, sentences) => {
      const reach = async (): Promise<QuestionCall> => {
        const call = await replaced(setting);
        if (sentences !== null) await call.player.startPlaying({ pass: call.pass, sentences });
        return call;
      };

      it('[T06] with a sound: the new readback alone follows', async () => {
        const call = await reach();
        await call.player.cutBySound({ pass: call.pass });
        for (let waited = 0; call.player.unheard().length === 0; waited += 100) {
          expect(waited, 'it is read again').toBeLessThan(10_000);
          await call.pass(100);
        }
        expect(call.heard()).toEqual([READBACK.tea.removal]);
        call.expectNothing();
      });

      it('[T06] with a question about the bill: the answer, and the new readback alone', async () => {
        const call = await reach();
        await call.player.cutByVoice(TOTAL_QUESTION, { pass: call.pass });
        await call.pass(0);
        expect(call.heard()).toEqual([TOTAL, READBACK.tea.removal]);
        call.expectNothing();
      });
    });

    it('[T06] a no and a 2 after it cancel the new request, and nothing is sent', async () => {
      for (const act of [
        (call: QuestionCall) => call.words('No.'),
        (call: QuestionCall) => call.press('2'),
      ]) {
        const call = await replaced(setting);
        await act(call);
        await call.pass(0);
        expect(call.heard()).toEqual(['Request cancelled. Nothing was sent.']);
        expect(call.gate()).toBe('none');
        await call.press('1');
        await call.silence(5_000);
        call.expectNothing();
      }
    });
  },
);

/** A yes and a 1 that come before the end of the new reading. */
const TOO_EARLY: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['a 1 before anything plays', (call) => call.press('1')],
  ['a yes before anything plays', (call) => call.words('Yes.')],
  ...(
    [
      ['the line for the request that is gone', 0],
      ['the end of that line', 1],
      ['the beginning of the new reading', 2],
      ['the end of the new question', 4],
      ['the end of the new reading', 5],
    ] as const
  ).flatMap(([part, sentences]) => [
    [
      `a 1 over ${part}`,
      async (call: QuestionCall) => {
        await call.player.startPlaying({ pass: call.pass, sentences });
        await call.player.cutWithKey('1', { pass: call.pass });
      },
    ] as const,
    [
      `a yes over ${part}`,
      async (call: QuestionCall) => {
        await call.player.startPlaying({ pass: call.pass, sentences });
        await call.player.cutByVoice('Yes.', { pass: call.pass });
      },
    ] as const,
  ]),
];

describe.each(titledSettings(settingsOf('event', 'scripted')))(
  '[T06] %s: consent once a request took the place of another',
  (_title, setting) => {
    it.each(TOO_EARLY)(
      '[T06] %s sends nothing; a clear yes after a whole reading sends the new request, once, and never the old one',
      async (_what, early) => {
        const call = await replaced(setting);
        await early(call);
        await call.pass(0);
        call.expectNothing('too early');
        await freshYesToTheTea(call);
        call.expectOnce();
        expectOnlyTheTea(call);
        await call.press('1');
        await call.silence(3_000);
        await call.speak('Yes.');
        await call.silence(5_000);
        expectOnlyTheTea(call);
        expect(call.lines().filter((line) => NAMES_ONE_GONE.test(line))).toEqual([GONE.coffee]);
      },
    );

    it('[T06] a clear yes, and a fresh 1, after the new reading send the new request and only it', async () => {
      for (const act of [
        (call: QuestionCall) => call.answer('Yes.'),
        (call: QuestionCall) => call.press('1'),
      ]) {
        const call = await replaced(setting);
        await call.untilArmed();
        call.expectNothing('hearing it');
        await act(call);
        expectOnlyTheTea(call);
        await call.silence(20_000);
        expectOnlyTheTea(call);
      }
    });

    it('[T06] the line neither opens the gate sooner nor later: it arms the guard window after the end of the new reading, as after a readback that comes alone', async () => {
      const armsAfter = async (call: QuestionCall): Promise<number> => {
        expect(call.gate(), 'before it plays').toBe('reading');
        await call.hearOut();
        const heardAt = call.now();
        expect(call.gate(), 'as it ends').toBe('reading');
        await call.untilArmed();
        return call.now() - heardAt;
      };
      const alone = await waiting(setting, 'tea', 'quantity');
      expect(await asksFor(alone, 'tea', 'removal')).toEqual([READBACK.tea.removal]);
      expect(await armsAfter(await replaced(setting))).toBe(await armsAfter(alone));

      const call = await replaced(setting);
      // The line for the request that is gone was heard, and the readback but for its last sentence.
      await call.player.startPlaying({ pass: call.pass, sentences: 5 });
      await call.pass(GUARD_MS);
      expect(call.gate(), 'before the end of the reading').toBe('reading');
    });

    it('[T06] a yes to a question back that completes the new request: the line and its readback, and that yes sends nothing', async () => {
      const call = await asking(setting);
      const words = 'Remove the tea.';
      call.reply('Yes.', (context) =>
        answerWith(intentOf('tea', 'removal', refOf('tea', context))),
      );
      await call.untilArmed();
      call.reply(words, answerWith({ kind: 'clarify' }));
      await call.answer(words);
      const back = call.heard();
      expect(back, 'one question back').toHaveLength(1);
      expect(back[0]).toMatch(/\?$/);
      await call.hearOut();
      await call.answer('Yes.');
      await call.pass(0);
      expect(call.heard()).toEqual([GONE.coffee, READBACK.tea.removal]);
      call.expectNothing('the yes to the question back');
      await freshYesToTheTea(call);
      expectOnlyTheTea(call);
    });

    it.each([
      [
        'its quantity is out of range',
        'Take three teas off.',
        (ref: IntentRef): Intent => ({ kind: 'relativeQuantityDraft', ref, delta: -3 }),
        'A quantity must be from zero to ninety-nine. Nothing was sent.',
      ],
      [
        'nothing would change',
        'Make the tea one.',
        (ref: IntentRef): Intent => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }),
        null,
      ],
    ] as const)(
      '[T06] a new request that is refused, because %s: nothing is said of the old one, which still waits and can be sent',
      async (_why, words, intent, line) => {
        const call = await waiting(setting, 'coffee', 'quantity');
        call.reply(words, (context) => answerWith(intent(refOf('tea', context))));
        const said = await says(call, words);
        expect(said).toHaveLength(2);
        if (line !== null) expect(said[0]).toBe(line);
        expect(said[1]).toBe(READBACK.coffee.quantity);
        expect(said.join(' ')).not.toMatch(NAMES_ONE_GONE);
        call.expectNothing('the refused request');
        await call.freshYes();
        expect(call.fakes.requests.sent()).toHaveLength(1);
        expect(call.fakes.requests.sent()[0]).toMatchObject({
          kind: 'setQuantity',
          proposedQuantity: 1,
          lineId: call.fakes.register.line(SKU.coffee)?.lineId,
        });
      },
    );

    it('[T06] a new request while the bill cannot be read: it is refused, and nothing is said of the old one', async () => {
      const call = await waiting(setting, 'coffee', 'quantity');
      await call.untilArmed();
      const words = script(call, 'tea', 'removal');
      call.fakes.register.setAvailability('stale');
      await call.pass(0);
      const said = await says(call, words);
      expect(said.join(' ')).not.toMatch(NAMES_ONE_GONE);
      expect(said.join(' ')).not.toContain(QUESTION.tea.removal);
      call.expectNothing();
      expect(call.gate(), 'something still waits').not.toBe('none');
      await call.press('2');
      call.expectNothing();
    });

    it('[T06] after a request was sent nothing is said of it: a new one while it is open is refused, and one after its end is read back alone', async () => {
      const call = await waiting(setting, 'coffee', 'quantity');
      await call.untilArmed();
      await call.press('1');
      call.expectOnce();
      await call.hearOutcome();
      expect((await asksFor(call, 'tea', 'removal'))[0]).toBe(
        'A request is already open. You can ask for its status.',
      );
      await call.declineOpen();
      expect(await asksFor(call, 'tea', 'removal')).toEqual([READBACK.tea.removal]);
      expect(call.lines().join(' ')).not.toMatch(NAMES_ONE_GONE);
    });

    it.each([
      ['a no', (call: QuestionCall) => call.words('No.')],
      ['a 2', (call: QuestionCall) => call.press('2')],
      ['a pause and its end', (call: QuestionCall) => call.press('**')],
      ['the end of its 45 seconds', (call: QuestionCall) => call.silence(DRAFT_EXPIRY_MS + 1_000)],
    ] as const)(
      '[T06] nothing waited any more after %s: the next request is read back alone',
      async (_what, end) => {
        const call = await waiting(setting, 'coffee', 'quantity');
        await end(call);
        await call.pass(0);
        expect(call.gate()).toBe('none');
        await call.hearOut();
        await call.pass(3_000);
        expect(await asksFor(call, 'tea', 'removal')).toEqual([READBACK.tea.removal]);
        call.expectNothing();
      },
    );

    it.each([
      ['its time was up', DRAFT_EXPIRY_MS],
      ['its item had changed on the bill', null],
    ] as const)(
      '[T06] the first request ended while the call was still working out the new one, as %s: nothing more is said of it than that',
      async (_why, expiryMs) => {
        const call = await waiting(setting, 'coffee', 'quantity');
        const askedAt = call.now();
        await call.untilArmed();
        const words = script(call, 'tea', 'removal', 2_000);
        if (expiryMs !== null) await call.silence(askedAt + expiryMs - 2_000 - call.now());
        call.heard();
        await call.answer(words);
        if (expiryMs === null) call.fakes.register.setQuantity(SKU.coffee, 3);
        await call.pass(2_500);
        const said = call.heard();
        const [first = ''] = said;
        expect(first).toMatch(
          expiryMs === null ? /^Instant coffee changed on the bill\./ : /^That request timed out\./,
        );
        expect(said.at(-1)).toBe(READBACK.tea.removal);
        expect(said.join(' ')).not.toMatch(NAMES_ONE_GONE);
        call.expectNothing();
      },
    );
  },
);

describe.each(
  titledSettings(
    settingsOf('event', 'scripted', 'fail-closed').map((setting) => ({
      ...setting,
      kind: 'withdrawal' as const,
    })),
  ),
)('[T06] %s: a new request while the offer to withdraw waits', (_title, setting) => {
  it('[T06] is refused, since one is still open: nothing is said to be cancelled, and the offer comes again', async () => {
    const call = await asking(setting);
    const words = script(call, 'tea', 'removal');
    const said = await says(call, words);
    expect(said).toEqual(['A request is already open. You can ask for its status.', call.question]);
    expect(call.lines().join(' ')).not.toMatch(NAMES_ONE_GONE);
    call.expectNothing();
  });
});

describe('[T06] the readback after two failures in a row', () => {
  it.each(titledSettings(settingsOf('event', 'scripted', 'fail-closed')))(
    '[T06] %s: the line stands alone before a new readback, which has no keys: the failures were those of the old request',
    async (_title, setting) => {
      const call = await waiting(setting, 'coffee', 'quantity');
      await says(call, setting.tracker === 'fail-closed' ? 'Yes.' : 'Sing me a song.');
      expect((await says(call, 'Sing me a song.')).at(-1)).toBe(
        `${QUESTION.coffee.quantity}${WITH_KEYS}`,
      );
      expect(await asksFor(call, 'tea', 'removal')).toEqual([GONE.coffee, READBACK.tea.removal]);
      call.expectNothing();
    },
  );
});
