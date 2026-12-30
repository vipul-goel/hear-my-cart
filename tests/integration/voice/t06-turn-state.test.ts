import { turnPrompt } from '../../support/mock-relay-caller/index.js';
import { describe, expect, it } from 'vitest';

import {
  ON_SCREEN,
  SENDING,
  menuActions,
  menuOpened,
  openTwoLanes,
  type Party,
  type World,
} from '../staffed/helpers/index.js';
import { QUESTIONS, YES_TOO_EARLY, askForOne, asksAgain } from '../staffed/t06-spoken-support.js';
import { giveSign, sendWords, type Sign } from './start-of-speech-support.js';

/*
 * What the platform's own word for the caller's turn says of a spoken yes (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, section 6.5). Whatever a prompt that is not final says of the turn, it is a sign
 * that somebody speaks: when it comes before the moment or in the first 300 ms after it, the yes was
 * begun too early. After that no word for the turn matters, and the yes counts by the time its word
 * comes. Every message comes over the signed relay socket at a time the test chooses, counted from the
 * moment at which the message was heard to its end and its guard window has passed. Each case runs on
 * a call whose lines the test finishes, and on one where the platform's own events say when a line has
 * ended: there the question and the sentence after it are reported as one, and at the end each by
 * itself.
 */

const GUARD_MS = 300;
/** A beginning counts from here on, so long after the moment. */
const WINDOW_AT_LEAST_MS = 300;
/** A report closer to the words than this comes together with them, as on most live calls. */
const KNOWN_START_LEAD_MS = 50;
/** A yes is open to doubt when other words came less than this before its first sign. */
const HANDED_OVER_MS = 2_520;
/** The one word "yes" counts from here on, so long after the moment: 2,520 ms and 600 for the word. */
const YES_COUNTS_MS = 3_120;
/** How long one word takes to say here. */
const SPOKEN_MS = 700;
/** Late enough for the word, so that only its beginning can keep the yes from counting. */
const LATE_MS = 3_200;

const TRACKERS = ['scripted', 'event'] as const;
type TrackerKind = (typeof TRACKERS)[number];

interface Call {
  readonly tracker: TrackerKind;
  readonly world: World;
  readonly party: Party;
}

/** A linked call whose request for one coffee was sent to the caller and is not playing yet. */
async function asked(tracker: TrackerKind): Promise<Call> {
  if (tracker === 'scripted') {
    const { world, a } = await openTwoLanes();
    await askForOne(world, a.caller);
    return { tracker, world, party: a };
  }
  const { world, a } = await openTwoLanes({
    app: 'failClosed',
    env: { PLAYBACK_TRACKER: 'event' },
  });
  const { caller } = a;
  const pass = (ms: number): Promise<void> => world.pass(ms);
  await caller.relay.playOut({ pass });
  // The model of this app is not scripted, so the request comes from the keypad menu.
  expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
  await caller.relay.playOut({ pass });
  expect(await caller.press('1')).toEqual([menuActions('instant coffee')]);
  await caller.relay.playOut({ pass });
  expect(await caller.press('1')).toHaveLength(1);
  await caller.relay.playOut({ pass });
  expect(asksAgain(await caller.press('1#'), 'draft')).toBe(true);
  return { tracker, world, party: a };
}

/**
 * What is said is heard to its end now. The guard window of the question has not begun to pass. Gives
 * what is said meanwhile: the question once more, when the caller was heard over a long reading.
 */
async function playOut({ tracker, world, party: { caller } }: Call): Promise<string[]> {
  if (tracker === 'scripted') await caller.hearOut();
  else await caller.relay.playOut({ pass: (ms) => world.pass(ms), questionsWithNext: true });
  await world.settle();
  return caller.heard();
}

/** The question is heard to its end now, with nothing said meanwhile. */
async function hearOut(call: Call): Promise<void> {
  expect(await playOut(call), 'nothing is said as the question ends').toEqual([]);
}

/** The question was heard out, and its guard window has passed just now: the moment. */
async function atTheMoment(tracker: TrackerKind): Promise<Call> {
  const call = await asked(tracker);
  await hearOut(call);
  await call.world.pass(GUARD_MS);
  expect(call.party.caller.heard()).toEqual([]);
  return call;
}

function expectNoCard({ world, party: { cashier } }: Call): void {
  expect(cashier.framesOf('Card')).toEqual([]);
  expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
}

/** Nothing was sent, and nothing is in the time after it, which is shorter than the next reading. */
async function expectNothingSent(call: Call): Promise<void> {
  expectNoCard(call);
  await call.world.pass(1_000);
  expectNoCard(call);
}

/** One fresh yes to the new reading, whose turn starts in time: the request was kept, and is sent. */
async function expectFreshYesSends(call: Call): Promise<void> {
  const { world, party } = call;
  await hearOut(call);
  await world.pass(GUARD_MS + WINDOW_AT_LEAST_MS + HANDED_OVER_MS);
  party.caller.heard();
  await giveSign(world, party.caller, 'turnStart');
  await world.pass(SPOKEN_MS);
  expect(await sendWords(world, party.caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
  expect(party.cashier.framesOf('Card')).toHaveLength(1);
}

interface Yes {
  readonly title: string;
  readonly signs: readonly { readonly sign: Sign; readonly at: number }[];
  readonly wordsAt: number;
}

/** Gives the signs and then the word, each at its time from the moment. */
async function sayYes({ world, party: { caller } }: Call, yes: Yes): Promise<string[]> {
  let now = 0;
  const reach = async (at: number): Promise<void> => {
    if (at > now) await world.pass(at - now);
    now = at;
  };
  for (const { sign, at } of yes.signs) {
    await reach(at);
    await giveSign(world, caller, sign);
  }
  await reach(yes.wordsAt);
  return sendWords(world, caller, 'Yes.');
}

const COUNTS: readonly Yes[] = [
  {
    title: 'just at the end of the window',
    signs: [{ sign: 'turnStart', at: WINDOW_AT_LEAST_MS }],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: '50 ms before the words',
    signs: [{ sign: 'turnStart', at: YES_COUNTS_MS - KNOWN_START_LEAD_MS }],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'and goes on in the middle of the turn',
    signs: [
      { sign: 'turnStart', at: YES_COUNTS_MS - SPOKEN_MS },
      { sign: 'turnInterim', at: YES_COUNTS_MS - 300 },
    ],
    wordsAt: YES_COUNTS_MS,
  },
  {
    title: 'with the event of the caller’s speech after it',
    signs: [
      { sign: 'turnStart', at: YES_COUNTS_MS - SPOKEN_MS },
      { sign: 'speaking', at: YES_COUNTS_MS - 300 },
    ],
    wordsAt: YES_COUNTS_MS,
  },
];

/** The turn starts in time, and the word comes sooner than 3,120 ms after the moment. */
const TOO_SOON: readonly Yes[] = [
  {
    title: 'whose turn starts just at the end of the window, with the word 0.7 s later',
    signs: [{ sign: 'turnStart', at: WINDOW_AT_LEAST_MS }],
    wordsAt: WINDOW_AT_LEAST_MS + SPOKEN_MS,
  },
  {
    title: 'whose turn starts just at the end of the window, with the word 1 ms too soon',
    signs: [{ sign: 'turnStart', at: WINDOW_AT_LEAST_MS }],
    wordsAt: YES_COUNTS_MS - 1,
  },
  {
    title: 'whose turn starts 1 s after the moment, with the word 50 ms later',
    signs: [{ sign: 'turnStart', at: 1_000 }],
    wordsAt: 1_000 + KNOWN_START_LEAD_MS,
  },
  {
    title: 'whose turn starts 1 s after the moment and goes on, with the word 0.7 s later',
    signs: [
      { sign: 'turnStart', at: 1_000 },
      { sign: 'turnInterim', at: 1_300 },
    ],
    wordsAt: 1_000 + SPOKEN_MS,
  },
  {
    title:
      'whose turn starts 1 s after the moment with the event after it, and the word 0.7 s later',
    signs: [
      { sign: 'turnStart', at: 1_000 },
      { sign: 'speaking', at: 1_300 },
    ],
    wordsAt: 1_000 + SPOKEN_MS,
  },
];

const DOES_NOT_COUNT: readonly Yes[] = [
  ...TOO_SOON,
  {
    title: 'whose turn starts as the guard window ends',
    signs: [{ sign: 'turnStart', at: 0 }],
    wordsAt: LATE_MS,
  },
  {
    title: 'whose turn starts a millisecond before the end of the window',
    signs: [{ sign: 'turnStart', at: WINDOW_AT_LEAST_MS - 1 }],
    wordsAt: LATE_MS,
  },
];

/** First signs that show that somebody speaks, and not since when. */
const NO_BEGINNING = [
  ['the middle of the turn', 'turnInterim'],
  ['the end of the turn', 'turnEnd'],
  ['nothing of the turn', 'partial'],
  ['a word for the turn that nobody knows', 'turnUnknown'],
] as const satisfies readonly (readonly [string, Sign])[];

/** Signs that do not tell when the yes was begun, with the word at a time from the moment. */
interface BeginningUnknown {
  readonly title: string;
  readonly signs: (wordsAt: number) => Yes['signs'];
}

const BEGINNING_UNKNOWN: readonly BeginningUnknown[] = [
  ...NO_BEGINNING.map(([what, sign]): BeginningUnknown => ({
    title: `whose first unfinished words name ${what}`,
    signs: () => [{ sign, at: 1_000 }],
  })),
  ...NO_BEGINNING.flatMap(([what, first]) =>
    (['turnStart', 'speaking'] as const).map((then): BeginningUnknown => ({
      title: `whose first unfinished words name ${what}, with ${then === 'speaking' ? 'the event of the caller’s speech' : 'the start of the turn'} after them`,
      signs: () => [
        { sign: first, at: 800 },
        { sign: then, at: 1_000 },
      ],
    })),
  ),
  {
    title: 'whose turn starts 49 ms before the words',
    signs: (wordsAt) => [{ sign: 'turnStart', at: wordsAt - KNOWN_START_LEAD_MS + 1 }],
  },
  {
    title: 'whose turn starts together with the words',
    signs: (wordsAt) => [{ sign: 'turnStart', at: wordsAt }],
  },
];

describe.each(TRACKERS)(
  '[T06] a spoken yes and the platform’s word for the turn, on a call with the %s tracker',
  (tracker) => {
    it.each(COUNTS.map((yes) => [yes.title, yes] as const))(
      '[T06] unfinished words that start the turn, %s: the yes sends one card, once',
      async (_title, yes) => {
        const call = await atTheMoment(tracker);
        expect(await sayYes(call, yes)).toEqual([SENDING, ON_SCREEN]);
        const { cashier } = call.party;
        expect(cashier.framesOf('Card')).toHaveLength(1);
        await call.world.pass(1_000);
        expect(cashier.framesOf('Card')).toHaveLength(1);
      },
    );

    it.each(DOES_NOT_COUNT.map((yes) => [yes.title, yes] as const))(
      '[T06] a yes %s sends nothing, and the question comes again',
      async (_title, yes) => {
        const call = await atTheMoment(tracker);
        expect(await sayYes(call, yes)).toEqual([YES_TOO_EARLY.draft, QUESTIONS.draft]);
        await expectNothingSent(call);
      },
    );

    it.each(BEGINNING_UNKNOWN.map((yes) => [yes.title, yes] as const))(
      '[T06] a yes %s is judged by its time alone: 1 ms before it the yes sends nothing, and the question comes again; at its time it sends one card',
      async (title, { signs }) => {
        const wordsAt = YES_COUNTS_MS - 1;
        const early = await atTheMoment(tracker);
        expect(await sayYes(early, { title, signs: signs(wordsAt), wordsAt })).toEqual([
          YES_TOO_EARLY.draft,
          QUESTIONS.draft,
        ]);
        await expectNothingSent(early);

        const inTime: Yes = { title, signs: signs(YES_COUNTS_MS), wordsAt: YES_COUNTS_MS };
        const call = await atTheMoment(tracker);
        expect(await sayYes(call, inTime)).toEqual([SENDING, ON_SCREEN]);
        expect(call.party.cashier.framesOf('Card')).toHaveLength(1);
      },
    );

    it.each(['start', 'interim', 'end', 'started', undefined])(
      '[T06] the turn state %s on the final prompt itself changes nothing: 1 ms before its time the yes sends nothing, and the question comes again; at its time it sends one card',
      async (turnState) => {
        async function yesAt(ms: number): Promise<{ call: Call; said: string[] }> {
          const call = await atTheMoment(tracker);
          const { world, party } = call;
          await world.pass(ms);
          party.caller.relay.sendFrame(turnPrompt('Yes.', { last: true, turnState }));
          await world.settle();
          return { call, said: party.caller.heard() };
        }
        const early = await yesAt(YES_COUNTS_MS - 1);
        expect(early.said).toEqual([YES_TOO_EARLY.draft, QUESTIONS.draft]);
        await expectNothingSent(early.call);

        const { call, said } = await yesAt(YES_COUNTS_MS);
        expect(said).toEqual([SENDING, ON_SCREEN]);
        expect(call.party.cashier.framesOf('Card')).toHaveLength(1);
      },
    );

    it.each([
      ['before the question has ended', 0],
      ['as the question ends', GUARD_MS],
      ['a millisecond before the guard window ends', 1],
    ] as const)(
      '[T06] a turn that starts %s: the yes sends nothing, however late its word, and the question comes again',
      async (when, leftMs) => {
        for (const wordsAt of [SPOKEN_MS, 4_000]) {
          const call = await asked(tracker);
          const { world, party } = call;
          if (when === 'before the question has ended') {
            await giveSign(world, party.caller, 'turnStart');
            await playOut(call);
            await world.pass(GUARD_MS);
          } else {
            await hearOut(call);
            await world.pass(GUARD_MS - leftMs);
            await giveSign(world, party.caller, 'turnStart');
            await world.pass(leftMs);
          }
          await world.pass(wordsAt);
          const said = await sendWords(world, party.caller, 'Yes.');
          expect(asksAgain(said, 'draft'), String(said.at(-1))).toBe(true);
          await expectNothingSent(call);
        }
      },
    );

    it('[T06] a yes that did not count leaves the request as it was: a fresh yes whose turn starts in time sends it once', async () => {
      const call = await atTheMoment(tracker);
      const interim: Yes = {
        title: '',
        signs: [{ sign: 'turnInterim', at: 1_000 }],
        wordsAt: 1_000 + SPOKEN_MS,
      };
      expect(await sayYes(call, interim)).toEqual([YES_TOO_EARLY.draft, QUESTIONS.draft]);
      await expectFreshYesSends(call);
    });
  },
);

describe('[T06] the platform’s word for the turn, with the end of the question itself reported', () => {
  /** The question ended here, and then the sentence on how to answer it was heard to its end. */
  async function heardWithItsEnd(): Promise<{ call: Call; questionEndedAt: number }> {
    const call = await asked('event');
    const { world, party } = call;
    const pass = (ms: number): Promise<void> => world.pass(ms);
    // The item and the question. The last sentence is reported as the speech ends.
    await party.caller.relay.startPlaying({ pass, sentences: 2 });
    const questionEndedAt = world.now();
    await party.caller.relay.playOut({ pass });
    await world.pass(GUARD_MS);
    expect(party.caller.heard()).toEqual([]);
    return { call, questionEndedAt };
  }

  it.each([...NO_BEGINNING, ['the start of the turn', 'turnStart']] as const)(
    '[T06] unfinished words that name %s, just as the guard window after the message ends: the time of the yes counts from the question, 1 ms before it nothing is sent, and at its time one card is',
    async (_what, sign) => {
      for (const early of [true, false]) {
        const { call, questionEndedAt } = await heardWithItsEnd();
        const { world, party } = call;
        await giveSign(world, party.caller, sign);
        const at = questionEndedAt + GUARD_MS + YES_COUNTS_MS - (early ? 1 : 0);
        await world.pass(at - world.now());
        const said = await sendWords(world, party.caller, 'Yes.');
        expect(said).toEqual(early ? [YES_TOO_EARLY.draft, QUESTIONS.draft] : [SENDING, ON_SCREEN]);
        if (early) await expectNothingSent(call);
        else expect(party.cashier.framesOf('Card')).toHaveLength(1);
      }
    },
  );
});
