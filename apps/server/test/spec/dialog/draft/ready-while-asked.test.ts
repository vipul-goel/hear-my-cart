import { describe, expect, it } from 'vitest';

import {
  ALREADY_SENT,
  CANNOT_CONFIRM,
  REFUSED,
  SAY_YES_OR_NO,
  SETTINGS,
  STILL_CANNOT_TELL,
  TIMED_OUT,
  TIME_IS_UP,
  TOTAL_QUESTION,
  answerWith,
  armed,
  asking,
  titledSettings,
  type Kind,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * The cashier marks the basket ready, or edits a basket that was ready, while the question of a
 * request or of an offer to withdraw waits for its answer (docs/FEATURES.md, F03 and sections 6.5 and
 * 6.6; docs/EDGE_CASES.md, EC-READY-04, -05 and -16; docs/TEST_PLAN.md, T05, T06 and T11). Whole calls
 * over fakes. Nothing of it is said before the answer, so the first yes counts. What is said then comes
 * once, after the line for the answer, from the bill of that moment. And a yes never answers two
 * questions.
 *
 * The register refuses Ready while a request is open. So with an offer to withdraw it is the edit that
 * can come meanwhile: the basket was marked ready before the request was made. The tests give the call
 * the news of Ready there all the same, since the rule is the same for both questions.
 */

/* ------------------------------------------------------------------------------------------ *
 * The words, written out
 * ------------------------------------------------------------------------------------------ */

const IS_READY = 'Your basket is marked ready for checkout.';
const CHANGED =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const SHALL_I_READ = 'Shall I read every item?';
const PRESS_7 = 'Press 7 to hear it again.';
const ALL_RIGHT = 'All right.';
const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const SENDING = 'Sending your request.';
const WITHDRAWN = 'You withdrew your request for instant coffee. Two packets are on the register.';

/** How many items the sample bill has, with so many more boxes of tea. */
const COUNT = {
  sample: 'Four different items are on your bill, five units in all.',
  oneMore: 'Four different items are on your bill, six units in all.',
} as const;
/** The totals: of the sample bill, with one more tea, and with one more tea and one more bread. */
const TOTAL = {
  sample: 'Your current total is one thousand one hundred forty rupees.',
  oneTea: 'Your current total is one thousand three hundred rupees.',
  teaAndBread: 'Your current total is one thousand four hundred rupees.',
} as const;

const READY_LINE = `${IS_READY} ${COUNT.sample} ${TOTAL.sample} ${SHALL_I_READ}`;
const READY_LINE_ONE_MORE = `${IS_READY} ${COUNT.oneMore} ${TOTAL.oneTea} ${SHALL_I_READ}`;

/** What a yes, or a 1, that counts is answered with. */
const DONE: Readonly<Record<Kind, string>> = { draft: SENDING, withdrawal: WITHDRAWN };

/** Either of the two lines, whatever is left out of it. */
const isAboutReady = (line: string): boolean =>
  line.includes(IS_READY) || line.includes(CHANGED) || line.includes(SHALL_I_READ);
/** The bill as a yes to the offer has it read: each of its four items is named with a price. */
const BILL_READ = /Instant coffee, .*rupees.*Rice, .*rupees.*Bread, .*rupees.*Tea, .*rupees/;
const readsBill = (lines: readonly string[]): boolean => BILL_READ.test(lines.join(' '));

/* ------------------------------------------------------------------------------------------ *
 * What the cashier does
 * ------------------------------------------------------------------------------------------ */

/** The cashier marks the basket ready, and the call learns it as from the register. */
function markReady({ fakes }: QuestionCall): void {
  fakes.register.setState('READY');
  fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
}

/** The cashier sets a quantity on a basket that is marked ready, which ends that. */
function editReady({ fakes }: QuestionCall, sku: string, quantity: number): void {
  fakes.register.setQuantity(sku, quantity);
  fakes.register.setState('SCANNING');
  fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
}

/* ------------------------------------------------------------------------------------------ *
 * The calls
 * ------------------------------------------------------------------------------------------ */

const STAFFED = SETTINGS.filter(({ mode }) => mode === 'staffed');
const STAFFED_DRAFTS = STAFFED.filter(({ kind }) => kind === 'draft');
const SOLO = SETTINGS.filter(({ mode }) => mode === 'solo');

/**
 * The question was heard to its end and can be answered. The caller has heard the basket marked ready
 * before that, with no question waiting, and has let the offer to read every item pass.
 */
async function askedOnReady(setting: Setting): Promise<QuestionCall> {
  const call = await armed(setting);
  await call.press('2');
  await call.hearOut();
  await call.pass(3_000);
  call.heard();
  markReady(call);
  await call.pass(0);
  expect(call.heard(), 'with no question waiting it is said at once').toEqual([READY_LINE]);
  await call.hearOut();
  await call.pass(9_000);
  expect(call.heard(), 'nothing was left to read').toEqual([]);
  await call.askAnew();
  await call.untilArmed();
  expect(call.heard()).toEqual([]);
  return call;
}

/** Every line that is said from now on, each heard to its end, for half a minute. */
async function rest(call: QuestionCall): Promise<string[]> {
  await call.silence(30_000);
  return call.heard();
}

/** Nobody answers. Ends as the time is up, with what is said then not heard yet. */
async function untilTimeIsUp(call: QuestionCall): Promise<void> {
  const until = call.now() + 90_000;
  while (call.gate() !== 'none') {
    if (call.now() > until) throw new Error('The time is not up.');
    if (call.player.unheard().length > 0) await call.hearOut();
    else await call.pass(50);
  }
}

/** One way in which the question comes to its end. */
interface Ending {
  readonly title: string;
  readonly give: (call: QuestionCall) => Promise<void>;
  /** All that is said for it, before anything about Ready. */
  readonly says: Readonly<Record<Kind, readonly string[]>>;
  /** True when the request is sent, or withdrawn. */
  readonly counts: boolean;
}

const done = (line: Readonly<Record<Kind, string>>): Ending['says'] => ({
  draft: [line.draft],
  withdrawal: [line.withdrawal],
});

const ENDINGS: readonly Ending[] = [
  { title: 'a yes', give: (call) => call.answer('Yes.'), says: done(DONE), counts: true },
  { title: 'a 1', give: (call) => call.press('1'), says: done(DONE), counts: true },
  { title: 'a no', give: (call) => call.answer('No.'), says: done(REFUSED), counts: false },
  { title: 'a 2', give: (call) => call.press('2'), says: done(REFUSED), counts: false },
  {
    title: 'the 45 seconds',
    give: untilTimeIsUp,
    says: {
      draft: [SAY_YES_OR_NO, TIME_IS_UP.draft],
      withdrawal: [SAY_YES_OR_NO, TIME_IS_UP.withdrawal],
    },
    counts: false,
  },
];
const endings = ENDINGS.map((ending) => [ending.title, ending] as const);

function expectOutcome(call: QuestionCall, { counts }: Pick<Ending, 'counts'>): void {
  if (counts) call.expectOnce();
  else call.expectNothing();
}

/* ------------------------------------------------------------------------------------------ *
 * Nothing between the question and its answer, and then once
 * ------------------------------------------------------------------------------------------ */

describe.each(titledSettings(STAFFED))('[T06][T11][F03] %s: while the question waits', (_t, s) => {
  it.each(endings)(
    '[T06][T11][F03] the basket is marked ready: nothing of it before %s, and then it is said once, after the line for that (EC-READY-16)',
    async (_title, ending) => {
      const call = await armed(s);
      markReady(call);
      await call.pass(1_500);
      expect(call.heard(), 'while the question waits').toEqual([]);
      await ending.give(call);
      const said = [...call.heard(), ...(await rest(call))];
      expect(said).toEqual([...ending.says[s.kind], READY_LINE]);
      expectOutcome(call, ending);
    },
  );

  it.each(endings)(
    '[T06][T11][F03] a basket that was marked ready is edited twice: nothing of it before %s, and then once, with the total of the bill as it is by then (EC-READY-16)',
    async (_title, ending) => {
      const call = await askedOnReady(s);
      editReady(call, 'TEA', 2);
      await call.pass(1_500);
      call.fakes.register.setQuantity('BRD', 2);
      expect(call.heard(), 'while the question waits').toEqual([]);
      await ending.give(call);
      const said = [...call.heard(), ...(await rest(call))];
      const expected = [...ending.says[s.kind], `${CHANGED} ${TOTAL.teaAndBread}`];
      expect(said.slice(0, expected.length)).toEqual(expected);
      // The items follow, as while every item is read, and the total is not said a second time.
      const items = said.slice(expected.length).join(' ');
      expect(items).toMatch(/\btea\b/i);
      expect(items).toMatch(/\bbread\b/i);
      expect(said.filter((line) => line.includes('total'))).toHaveLength(1);
      expectOutcome(call, ending);
    },
  );

  it('[T06][T11][F03] it comes while the question is still being read: the question is heard to its end with nothing after it, and the first yes counts', async () => {
    const call = await asking(s);
    await call.player.startPlaying({ pass: call.pass });
    markReady(call);
    await call.untilArmed();
    expect(call.heard(), 'over and after the question').toEqual([]);
    await call.answer('Yes.');
    expect(call.heard()).toEqual([DONE[s.kind], READY_LINE]);
    call.expectOnce();
  });

  it('[T06][T11][F03] with speech paused the same, by 1: the offer is not made, since a yes could not be taken', async () => {
    for (const scene of ['ready', 'edited'] as const) {
      const call = await (scene === 'ready' ? armed(s) : askedOnReady(s));
      await call.press('*');
      await call.hearOut();
      await call.pass(3_000);
      // By key, as a caller has to while speech is paused: the item, its quantity, and one packet.
      await call.press(s.kind === 'draft' ? '#111#' : '6');
      await call.untilArmed();
      expect(call.heard().at(-1)).toBe(`${call.asks} Press 1 for yes, 2 for no.`);
      if (scene === 'ready') markReady(call);
      else editReady(call, 'TEA', 2);
      await call.pass(4_000);
      expect(call.heard(), `${scene}: while the question waits`).toEqual([]);
      await call.press('1');
      const said = [...call.heard(), ...(await rest(call))];
      expect(said.slice(0, 2), scene).toEqual([
        DONE[s.kind],
        scene === 'ready'
          ? `${IS_READY} ${COUNT.sample} ${TOTAL.sample} ${PRESS_7}`
          : `${CHANGED} ${TOTAL.oneTea}`,
      ]);
      expect(said.filter(isAboutReady), `${scene}: once`).toHaveLength(1);
      call.expectOnce();
    }
  });
});

describe('[T06][T11][F03] a call that cannot tell whether the question was heard', () => {
  it('[T06][T11][F03] the basket is marked ready: nothing of it while the question waits, whatever the caller says, and then once', async () => {
    const call = await asking({ kind: 'draft', mode: 'staffed', tracker: 'fail-closed' });
    markReady(call);
    await call.hearOut();
    await call.pass(2_000);
    await call.answer('Yes.');
    const said = call.heard();
    await untilTimeIsUp(call);
    said.push(...call.heard());
    const over = said.indexOf(TIMED_OUT);
    expect(said.slice(0, over).filter(isAboutReady)).toEqual([]);
    const ofTheQuestion = [CANNOT_CONFIRM.draft, STILL_CANNOT_TELL.draft];
    for (const line of said.slice(0, over)) {
      if (!line.includes(call.asks)) expect(ofTheQuestion).toContain(line);
    }
    expect([...said.slice(over), ...(await rest(call))]).toEqual([TIMED_OUT, READY_LINE]);
    call.expectNothing();
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Ready and an edit
 * ------------------------------------------------------------------------------------------ */

/** How much of the bill is read, by the words that set it, and what is then told of one more tea. */
const READING = [
  { setting: 'every item', words: null, tells: [TEA_AGAIN, TOTAL.oneTea], items: [TEA_AGAIN] },
  { setting: 'only the total', words: 'Only totals.', tells: [TOTAL.oneTea], items: [] },
  { setting: 'nothing', words: 'Stop reading.', tells: [], items: [] },
] as const;

/** Said while the question waits, which is then read again. */
async function setReading(call: QuestionCall, words: string | null): Promise<void> {
  if (words === null) return;
  await call.answer(words);
  await call.untilArmed();
  expect(call.heard().at(-1), 'the question again').toBe(call.question);
}

describe.each(titledSettings(STAFFED_DRAFTS))('[T11][T05][F03] %s: Ready and an edit', (_t, s) => {
  it.each(READING)(
    '[T11][T05][F03] both come while the question waits, with $setting read: neither line is said, and the change is told as that setting has it',
    async ({ words, tells }) => {
      const call = await armed(s);
      await setReading(call, words);
      markReady(call);
      await call.pass(1_000);
      editReady(call, 'TEA', 2);
      await call.answer('Yes.');
      expect([...call.heard(), ...(await rest(call))]).toEqual([SENDING, ...tells]);
      call.expectOnce();
    },
  );

  it.each(READING)(
    '[T11][T05][F03] Ready was heard before, and the edit comes while the question waits, with $setting read: one line that the earlier total no longer stands, with the new one',
    async ({ words, items }) => {
      const call = await askedOnReady(s);
      await setReading(call, words);
      editReady(call, 'TEA', 2);
      await call.answer('Yes.');
      const said = [...call.heard(), ...(await rest(call))];
      expect(said).toEqual([SENDING, `${CHANGED} ${TOTAL.oneTea}`, ...items]);
      call.expectOnce();
    },
  );

  it('[T11][F03] neither heard before: edited and ready again while the question waits, and only the line at Ready comes, from the bill as it is then', async () => {
    const call = await armed(s);
    markReady(call);
    await call.pass(500);
    editReady(call, 'TEA', 2);
    await call.pass(500);
    markReady(call);
    await call.answer('No.');
    const said = [...call.heard(), ...(await rest(call))];
    expect(said.slice(0, 2)).toEqual([REFUSED.draft, READY_LINE_ONE_MORE]);
    expect(
      said.slice(2).filter((line) => line.includes('total')),
      'the total once',
    ).toEqual([]);
    expect(said.filter(isAboutReady)).toHaveLength(1);
  });

  it('[T11][F03] Ready was heard before, then edited and ready again while the question waits: the earlier total no longer stands, without a total, and then the line at Ready with it', async () => {
    const call = await askedOnReady(s);
    editReady(call, 'TEA', 2);
    await call.pass(500);
    markReady(call);
    await call.answer('Yes.');
    const said = [...call.heard(), ...(await rest(call))];
    expect(said.slice(0, 3)).toEqual([SENDING, CHANGED, READY_LINE_ONE_MORE]);
    expect(said.slice(3).filter(isAboutReady)).toEqual([]);
    call.expectOnce();
  });

  it('[T11][F03] the same with the total that the caller has heard: nothing but the line at Ready', async () => {
    const call = await askedOnReady(s);
    editReady(call, 'TEA', 2);
    await call.pass(500);
    call.fakes.register.setQuantity('TEA', 1);
    markReady(call);
    await call.answer('Yes.');
    expect([...call.heard(), ...(await rest(call))]).toEqual([SENDING, READY_LINE]);
    call.expectOnce();
  });

  it('[T11][F03] edited, edited back to the total that the caller has heard, and not marked ready again: that the earlier total no longer stands is said once, with the total as it is', async () => {
    const call = await askedOnReady(s);
    editReady(call, 'TEA', 2);
    await call.pass(500);
    call.fakes.register.setQuantity('TEA', 1);
    await call.answer('Yes.');
    expect([...call.heard(), ...(await rest(call))]).toEqual([
      SENDING,
      `${CHANGED} ${TOTAL.sample}`,
    ]);
    call.expectOnce();
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The caller asks for the total meanwhile
 * ------------------------------------------------------------------------------------------ */

describe.each(titledSettings(STAFFED_DRAFTS))(
  '[T11][T06][F03] %s: the caller asks for the total while the line at Ready waits',
  (_t, s) => {
    it('[T11][F03] the answer was heard: the line at Ready leaves the total out', async () => {
      const call = await armed(s);
      markReady(call);
      await call.answer(TOTAL_QUESTION);
      await call.untilArmed();
      expect(call.heard()).toEqual([TOTAL.sample, call.question]);
      await call.answer('Yes.');
      expect(call.heard()).toEqual([SENDING, `${IS_READY} ${COUNT.sample} ${SHALL_I_READ}`]);
      call.expectOnce();
    });

    it('[T11][F03] the caller cut the answer off: it has told nothing, and the line at Ready gives the total', async () => {
      const call = await armed(s);
      markReady(call);
      await call.answer(TOTAL_QUESTION);
      expect(call.heard()).toEqual([TOTAL.sample, call.question]);
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Over here, please.', { pass: call.pass });
      await call.untilArmed();
      expect(call.heard().filter(isAboutReady)).toEqual([]);
      await call.press('1');
      expect(call.heard()).toEqual([SENDING, READY_LINE]);
      call.expectOnce();
    });

    it('[T11][F03] the bill has changed since the answer: the line at Ready gives the new total', async () => {
      const call = await armed(s);
      markReady(call);
      await call.answer(TOTAL_QUESTION);
      await call.untilArmed();
      expect(call.heard()).toEqual([TOTAL.sample, call.question]);
      editReady(call, 'TEA', 2);
      markReady(call);
      await call.answer('Yes.');
      expect(call.heard()).toEqual([SENDING, READY_LINE_ONE_MORE]);
      call.expectOnce();
    });
  },
);

/* ------------------------------------------------------------------------------------------ *
 * The caller asks for the count, and for what was taken off, meanwhile
 * ------------------------------------------------------------------------------------------ */

const HOW_MANY = 'How many items are on my bill?';
const HOW_MANY_OFF = 'How many items were removed?';
const WHAT_OFF = 'What was removed?';

/** The bill once the tea is off it, in the three sentences that the line at Ready has of it. */
const NO_TEA = {
  count: 'Three different items are on your bill, four units in all.',
  off: 'One item was taken off your bill, tea.',
  total: 'Your current total is nine hundred eighty rupees.',
} as const;

describe.each(titledSettings(STAFFED_DRAFTS))(
  '[T11][T06][F03] %s: the caller asks what the line at Ready says too, while it waits',
  (_t, s) => {
    /** The tea is taken off and the basket marked ready while the question waits. */
    async function readyWithoutTea(): Promise<QuestionCall> {
      const call = await armed(s);
      const about = (ask: 'itemCount' | 'line', of: 'all' | 'removed') =>
        answerWith({ kind: 'questions', questions: [{ ask, of, refs: [], number: 0 }] });
      call.reply(HOW_MANY, about('itemCount', 'all'));
      call.reply(HOW_MANY_OFF, about('itemCount', 'removed'));
      call.reply(WHAT_OFF, about('line', 'removed'));
      call.fakes.register.setQuantity('TEA', 0);
      markReady(call);
      await call.pass(1_000);
      expect(call.heard()).toEqual([]);
      return call;
    }

    it.each([
      {
        asks: [HOW_MANY],
        answers: [NO_TEA.count],
        line: `${IS_READY} ${NO_TEA.off} ${NO_TEA.total} ${SHALL_I_READ}`,
        leaves: 'the count out',
      },
      {
        asks: [HOW_MANY_OFF],
        answers: [NO_TEA.off],
        line: `${IS_READY} ${NO_TEA.count} ${NO_TEA.total} ${SHALL_I_READ}`,
        leaves: 'what was taken off out',
      },
      {
        asks: [HOW_MANY, HOW_MANY_OFF, TOTAL_QUESTION],
        answers: [NO_TEA.count, NO_TEA.off, NO_TEA.total],
        line: `${IS_READY} ${SHALL_I_READ}`,
        leaves: 'all three out',
      },
      {
        asks: [WHAT_OFF],
        answers: ['Tea was taken off your bill.'],
        line: `${IS_READY} ${NO_TEA.count} ${NO_TEA.off} ${NO_TEA.total} ${SHALL_I_READ}`,
        leaves: 'nothing out, since the answer had other words',
      },
    ])(
      '[T11][F03] $asks: each is answered, and the line at Ready leaves $leaves',
      async ({ asks, answers, line }) => {
        const call = await readyWithoutTea();
        for (const [at, words] of asks.entries()) {
          await call.answer(words);
          await call.untilArmed();
          expect(call.heard()).toEqual([answers[at], call.question]);
        }
        await call.answer('Yes.');
        expect(call.heard()).toEqual([SENDING, line]);
        call.expectOnce();
      },
    );

    it('[T11][F03] the count has changed since the answer: the line at Ready gives the new one', async () => {
      const call = await armed(s);
      call.reply(
        HOW_MANY,
        answerWith({
          kind: 'questions',
          questions: [{ ask: 'itemCount', of: 'all', refs: [], number: 0 }],
        }),
      );
      markReady(call);
      await call.answer(HOW_MANY);
      await call.untilArmed();
      expect(call.heard()).toEqual([COUNT.sample, call.question]);
      editReady(call, 'TEA', 2);
      markReady(call);
      await call.answer('Yes.');
      expect(call.heard()).toEqual([SENDING, READY_LINE_ONE_MORE]);
      call.expectOnce();
    });
  },
);

/* ------------------------------------------------------------------------------------------ *
 * Two questions, one yes
 * ------------------------------------------------------------------------------------------ */

/** After a question is sent the one word "yes" answers it from this time on. */
const YES_ANSWERS_MS = 3_120;

describe.each(titledSettings(STAFFED))('[T06][T11][F03] %s: two questions', (_t, s) => {
  /** The question came to its end in this way, and "Shall I read every item?" was sent just now. */
  async function offered(ending: Ending): Promise<QuestionCall> {
    const call = await armed(s);
    markReady(call);
    await ending.give(call);
    expect(call.heard()).toEqual([...ending.says[s.kind], READY_LINE]);
    expectOutcome(call, ending);
    return call;
  }
  const acts = (call: QuestionCall): readonly number[] => [call.sent(), call.withdrawn()];

  it.each(endings)(
    '[T06][T11][F03] after %s a yes that was certainly begun after "Shall I read every item?" reads the bill, and sends and withdraws nothing',
    async (_title, ending) => {
      for (const over of [false, true]) {
        const call = await offered(ending);
        const before = acts(call);
        if (over) {
          // While the line still plays, and later than a yes needs after it was sent.
          await call.player.startPlaying({ pass: call.pass });
          await call.pass(YES_ANSWERS_MS);
          await call.player.cutByVoice('Yes.', { pass: call.pass });
        } else {
          await call.hearOut();
          await call.answer('Yes.');
        }
        const said = [...call.heard(), ...(await rest(call))];
        expect(readsBill(said), said.join('\n')).toBe(true);
        expect(said.join(' ').match(/Instant coffee, /g), 'once').toHaveLength(1);
        expect(acts(call)).toEqual(before);
        expectOutcome(call, ending);
      }
    },
  );

  it.each(endings)(
    '[T06][T11][F03] after %s a yes that may have been begun before "Shall I read every item?" reads nothing, and sends and withdraws nothing',
    async (_title, ending) => {
      for (const ms of [0, 1_000, YES_ANSWERS_MS - 1]) {
        const call = await offered(ending);
        const before = acts(call);
        // Counted from the moment the offer was sent, which can be a little before now.
        const sentAt = call.timedLines().at(-1)?.at ?? Number.NaN;
        await call.pass(Math.max(0, sentAt + ms - call.now()));
        await call.words('Yes.');
        const said = [...call.heard(), ...(await rest(call))];
        expect(readsBill(said), `${String(ms)} ms after it: ${said.join('\n')}`).toBe(false);
        // A yes said again after a yes or a 1 that counted does nothing, and nothing is said to it.
        if (ending.counts) expect(said).toEqual([]);
        expect(acts(call)).toEqual(before);
        expectOutcome(call, ending);
      }
    },
  );

  it('[T06][T11][F03] the word "yes" with no sign of its beginning answers the offer from 3.12 seconds after it was sent', async () => {
    const [, byKey] = ENDINGS;
    if (byKey === undefined) throw new Error('No 1 is among the endings.');
    const call = await offered(byKey);
    await call.pass(YES_ANSWERS_MS);
    await call.words('Yes.');
    expect(readsBill([...call.heard(), ...(await rest(call))])).toBe(true);
    call.expectOnce();
  });

  it('[T06][T11][F03] a second yes in the same breath cuts the line at Ready off: it reads nothing and does nothing, and the line comes again after the quiet, once (EC-READY-04)', async () => {
    const [yes] = ENDINGS;
    if (yes === undefined) throw new Error('No yes is among the endings.');
    const call = await offered(yes);
    await call.player.startPlaying({ pass: call.pass });
    await call.pass(200);
    await call.player.cutByVoice('Yes.', { pass: call.pass });
    await call.pass(600);
    expect(call.heard(), 'not before the quiet').toEqual([]);
    // The line for the first yes was cut off with it, so it is said again as well, before it.
    expect(await rest(call)).toEqual([DONE[s.kind], READY_LINE]);
    call.expectOnce();
  });

  it.each([false, true])(
    '[T06][T11][F03] the register has changed the item, so the yes does not count, and a second yes comes in the same breath: no bill is read, and nothing is sent or withdrawn (the basket was marked ready meanwhile: %s)',
    async (ready) => {
      const call = await armed(s);
      if (ready) markReady(call);
      const { request, register, requests } = call.fakes;
      const open = requests.sent().length;
      const results: boolean[] = [];
      // The register is changed in the instant of the yes: the call learns it only by the refusal.
      const submit = request.submit.bind(request);
      request.submit = (consent) => {
        if (results.length === 0) register.setQuantity('COF-I', 3);
        const result = submit(consent);
        results.push(result.ok);
        return result;
      };
      const withdraw = request.withdraw.bind(request);
      request.withdraw = async (consent) => {
        const last = requests.sent().at(-1);
        if (last === undefined) throw new Error('No request is open.');
        if (results.length === 0) {
          requests.update(last.requestId, { status: 'DECLINED', decision: 'declined' });
        }
        const result = await withdraw(consent);
        results.push(result.ok);
        return result;
      };
      await call.answer('Yes.');
      expect(results, 'the register refused the yes').toEqual([false]);
      const before = call.heard();
      if (call.player.unheard().length > 0) {
        await call.player.startPlaying({ pass: call.pass });
        await call.pass(200);
        await call.player.cutByVoice('Yes.', { pass: call.pass });
      } else await call.words('Yes.');
      const said = [...before, ...(await rest(call))];
      expect(said.length, 'the yes is answered').toBeGreaterThan(0);
      expect(readsBill(said), said.join('\n')).toBe(false);
      expect(results, 'the second yes does nothing').toHaveLength(1);
      expect(requests.sent()).toHaveLength(open);
      expect(requests.sent().map(({ status }) => status)).not.toContain('WITHDRAWN');
    },
  );

  it.each(endings.filter(([, { counts }]) => !counts))(
    '[T06][T11][F03] after %s a no to the offer gets "All right.", and nothing is read',
    async (_title, ending) => {
      const call = await offered(ending);
      await call.hearOut();
      await call.answer('No.');
      expect([...call.heard(), ...(await rest(call))]).toEqual([ALL_RIGHT]);
      expectOutcome(call, ending);
    },
  );

  it('[T06][T11][F03] the offer was made first, and then the question is read: the yes is for the question alone, and the bill is not read', async () => {
    for (const cut of [false, true]) {
      const call = await armed(s);
      await call.press('2');
      await call.hearOut();
      await call.pass(3_000);
      call.heard();
      markReady(call);
      await call.pass(0);
      expect(call.heard()).toEqual([READY_LINE]);
      if (!cut) await call.hearOut();
      else if (s.kind === 'draft') {
        await call.player.startPlaying({ pass: call.pass, sentences: 3 });
        await call.player.cutBySound({ pass: call.pass });
      } else {
        await call.player.startPlaying({ pass: call.pass, sentences: 3 });
      }
      if (s.kind === 'draft') await call.draftRead();
      else if (cut) await call.player.cutWithKey('6', { pass: call.pass });
      else await call.press('6');
      await call.untilArmed();
      const before = acts(call);
      expect(call.lines().at(-1), 'the question is the last thing said').toBe(call.question);
      call.heard();
      await call.answer('Yes.');
      const said = [...call.heard(), ...(await rest(call))];
      expect(said[0]).toBe(DONE[s.kind]);
      expect(readsBill(said), said.join('\n')).toBe(false);
      const [sent = 0, withdrawn = 0] = before;
      expect(acts(call)).toEqual(
        s.kind === 'draft' ? [sent + 1, withdrawn] : [sent, withdrawn + 1],
      );
    }
  });
});

describe.each(titledSettings(STAFFED_DRAFTS))('[T06][T11][F03] %s: a no right after', (_t, s) => {
  it('[T06][T11][F03] a request was sent: within 10 seconds the no to the offer is told that it was already sent, and after that it is a no to the offer', async () => {
    for (const late of [false, true]) {
      const call = await armed(s);
      markReady(call);
      await call.press('1');
      expect(call.heard()).toEqual([SENDING, READY_LINE]);
      call.sentenceMs = 200;
      await call.hearOut();
      await call.pass(late ? 9_500 : 4_000);
      // Nothing but the time that has passed tells the two apart.
      await call.words('No.');
      const said = [...call.heard(), ...(await rest(call))];
      expect(said[0]).toBe(late ? ALL_RIGHT : ALREADY_SENT);
      expect(readsBill(said)).toBe(false);
      call.expectOnce();
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The checkout ends while a line waits
 * ------------------------------------------------------------------------------------------ */

const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';

interface LaneEnd {
  readonly title: string;
  readonly closing: string;
  readonly happen: (call: QuestionCall) => void;
}
const CANCELLED_OR_RESET: readonly LaneEnd[] = [
  {
    title: 'cancelled',
    closing: `The cashier cancelled this checkout, so this call will end now. ${PAIR_AGAIN}`,
    happen: ({ fakes }) => {
      fakes.pairing.endLink('laneCancelled');
    },
  },
  {
    title: 'reset',
    closing: `The cashier reset this checkout, so this call will end now. ${PAIR_AGAIN}`,
    happen: ({ fakes }) => {
      fakes.pairing.endLink('laneReset');
    },
  },
];
const COMPLETED: LaneEnd = {
  title: 'completed',
  closing:
    'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.',
  happen: ({ fakes }) => {
    fakes.register.setState('CLOSED');
    fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
  },
};
const byTitle = (ends: readonly LaneEnd[]) => ends.map((end) => [end.title, end] as const);

/** The final bill, when the line at Ready was never heard: no offer, and no word of Ready. */
const FINAL_BILL = `${COUNT.sample} ${TOTAL.sample}`;

/**
 * The closing words come, with nothing of Ready before them and nothing at all after them. Only a
 * checkout that was completed has the final bill before them.
 */
async function expectClosed(call: QuestionCall, end: LaneEnd): Promise<void> {
  const sent = call.sent();
  await call.pass(1_000);
  const said = call.heard();
  expect(said.slice(-2)).toEqual(
    [...(end === COMPLETED ? [FINAL_BILL] : []), end.closing].slice(-2),
  );
  expect(said.filter((line) => line === FINAL_BILL)).toHaveLength(end === COMPLETED ? 1 : 0);
  expect(said.filter(isAboutReady)).toEqual([]);
  // A yes during the last words.
  if (call.player.unheard().length > 0) {
    await call.player.startPlaying({ pass: call.pass });
    await call.player.cutByVoice('Yes.', { pass: call.pass });
  }
  expect(await rest(call), 'after the closing words').toEqual([]);
  expect(call.sent()).toBe(sent);
  call.expectNothing();
}

describe.each(titledSettings(STAFFED))('[T11][T06][F03] %s: the checkout ends', (_t, s) => {
  it.each(byTitle([COMPLETED, ...CANCELLED_OR_RESET]))(
    '[T11][T06][F03] %s while the line at Ready waits: the closing words, after the final bill when it is completed, nothing after them, and nothing is sent or withdrawn, also by a yes then (EC-READY-16)',
    async (_title, end) => {
      const call = await armed(s);
      markReady(call);
      await call.pass(1_000);
      end.happen(call);
      await expectClosed(call, end);
    },
  );

  it.each(READING)(
    '[T11][F03] completed while the line at Ready waits, with $setting read: the final bill and the closing words (EC-READY-16)',
    async ({ words }) => {
      const call = await armed(s);
      await setReading(call, words);
      markReady(call);
      await call.pass(1_000);
      COMPLETED.happen(call);
      await expectClosed(call, COMPLETED);
    },
  );

  it('[T11][F03] completed while the line at Ready waits and speech is paused: the same', async () => {
    const call = await armed(s);
    await call.press('*');
    await call.hearOut();
    await call.pass(3_000);
    await call.press(s.kind === 'draft' ? '#111#' : '6');
    await call.untilArmed();
    call.heard();
    markReady(call);
    await call.pass(1_000);
    expect(call.heard(), 'while the question waits').toEqual([]);
    COMPLETED.happen(call);
    await expectClosed(call, COMPLETED);
  });

  it.each(byTitle(CANCELLED_OR_RESET))(
    '[T11][T06][F03] %s while the line on an edit after Ready waits: the same (EC-READY-16)',
    async (_title, end) => {
      const call = await askedOnReady(s);
      editReady(call, 'TEA', 2);
      await call.pass(1_000);
      end.happen(call);
      await expectClosed(call, end);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A solo demo
 * ------------------------------------------------------------------------------------------ */

const DEMO_OVER = 'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
const FINISH = [
  ['8', (call: QuestionCall) => call.press('8')],
  ['"I\'m finished."', (call: QuestionCall) => call.answer("I'm finished.")],
] as const;

describe.each(titledSettings(SOLO.filter(({ kind }) => kind === 'draft')))(
  '[T11][F03][F06] %s: the caller finishes',
  (_t, s) => {
    it.each(FINISH)(
      '[T11][F03][F06] by %s right after a no to a request: the review total comes at once, and after some ten seconds of quiet the demo ends by itself',
      async (_how, finish) => {
        const call = await armed(s);
        await call.answer('No.');
        expect(call.heard()).toEqual([REFUSED.draft]);
        await finish(call);
        expect(call.heard(), 'at once').toEqual([READY_LINE]);
        await call.hearOut();
        await call.pass(9_000);
        expect(call.heard(), 'the quiet is not over').toEqual([]);
        await call.silence(4_000);
        expect(call.heard()).toEqual([DEMO_OVER]);
        call.expectNothing();
      },
    );

    it('[T11][F03][F06] a yes to the offer reads the bill, and the demo does not end by itself then', async () => {
      const call = await armed(s);
      await call.answer('No.');
      await call.press('8');
      await call.hearOut();
      call.heard();
      await call.answer('Yes.');
      await call.silence(60_000);
      const said = call.heard();
      expect(readsBill(said), said.join('\n')).toBe(true);
      expect(said).not.toContain(DEMO_OVER);
      call.expectNothing();
    });

    it.each(FINISH)(
      '[T11][T06][F06] by %s while the question waits: it is not finished then, nor by the answer',
      async (_how, finish) => {
        const call = await armed(s);
        await finish(call);
        await call.untilArmed();
        expect(call.heard().filter(isAboutReady)).toEqual([]);
        call.expectNothing();
        await call.freshYes();
        await call.silence(3_000);
        call.expectOnce();
        expect(call.heard().filter(isAboutReady)).toEqual([]);
      },
    );
  },
);
