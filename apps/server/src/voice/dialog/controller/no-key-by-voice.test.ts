import { describe, expect, it } from 'vitest';

import { reviewTotalWords } from '../../templates/outcomes/index.js';
import {
  ANSWER_KEYS,
  ANSWER_KEYS_ALONE,
  ANSWER_TO_SEND,
  ANSWER_TO_WITHDRAW,
} from '../../templates/readback/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import {
  READBACK_WITHHELD,
  READBACK_WITHHELD_WORDS,
  STATUS_KEY,
  STATUS_WORDS,
} from '../draft/spoken.js';
import { SPOKEN_HELP, helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import { recoveryText, refusalText } from '../resolve/spoken.js';
import { ASK_ANOTHER } from '../solo/words.js';
import { RESOLVE_REFUSALS, type CallMode, type Resolution } from '../types.js';
import {
  AFTER_MS,
  COFFEE,
  HELP_ON_THE_BILL,
  STOPPED_OFFER,
  STOPPED_REQUEST,
  STOPPED_REQUEST_UNCHECKED,
  WAITING_HELP,
  cutIn,
  lineOf,
  saidWithin,
  sayWords,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { coffeeRemoval, decline, receive } from './key-sentence-support.js';
import {
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import {
  CASHIER_FINISHES,
  SAY_AGAIN,
  SAY_AGAIN_WITH_KEYS,
  didNotCatch,
  linkedLine,
  reviewTotalWaits,
} from './words.js';

/*
 * A caller who never touches the keypad is told no key (docs/FEATURES.md, F08 and section 6.2;
 * docs/TEST_PLAN.md, T12). Every line that answers speech, or that the call says by itself, says
 * what to say and names no key, until the call has failed to understand twice in a row, the caller
 * asks for the keys, or speech is paused. So the question of a confirmation has its keys from the
 * second answer in a row that came to nothing, or once they were asked for. The line in place of a
 * reading while the bill cannot be checked is judged like any other: it gives the words alone, and
 * the keys beside them only for those same reasons, or in answer to a key that did nothing. The
 * only other line that names a key to such a caller is the one after three interrupted readings,
 * which says the words first and then the keys.
 *
 * The walks below take a staffed call and a solo demo through everything the dialog modules say
 * after the link, with no key pressed: the start, questions, help, a repeat, the status, alerts, a
 * watch, every refusal, every failure of the model as a first failure, a question back, a request
 * read back and everything said while it waits, a yes, the lines of the request's life, a second
 * request while one is open, an offer to withdraw, kept and taken, an interrupted reading, and
 * being finished. Each line sent is checked as it is sent. The templates that have a form for
 * speech are also checked one by one.
 */

/** A line names a key: "press", "star", "the hash key", or a digit as a key. */
const NAMES_A_KEY = /\bpress\b|\bstar\b|\bhash\b|\b[0-9] (?:for|to)\b|\bor [0-9]\b/iu;

const MODES: readonly CallMode[] = ['staffed', 'solo'];

const TOTAL: Resolution = { kind: 'query', question: { field: 'total' } };

interface Walk {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
  /** Every line checked so far, with the step it came in. */
  readonly seen: { readonly step: string; readonly line: string }[];
}

async function start(mode: CallMode): Promise<Walk> {
  const resolver = wordsResolver();
  const options: ConversationHarnessOptions = { parts: (real) => ({ ...real, resolver }) };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode, seen: [] };
}

/** The lines of one step name no key; with `said`, at least one line came. */
function keyless(w: Walk, step: string, lines: readonly string[], said = true): void {
  if (said) expect(lines, `${step}: something is said`).not.toEqual([]);
  for (const line of lines) {
    expect(line, `${step}: a line names a key`).not.toMatch(NAMES_A_KEY);
    w.seen.push({ step, line });
  }
}

/** The caller says something that the resolver reads as `resolution`: every line until quiet. */
async function says(
  w: Walk,
  resolution: Resolution,
  words = 'Could you do this for me?',
): Promise<string[]> {
  w.resolver.next = resolution;
  const atOnce = await sayWords(w.h, words);
  return [...atOnce, ...(await saidWithin(w.h, AFTER_MS))];
}

/** The caller says words on a closed list of the call: every line until quiet. */
async function commands(w: Walk, words: string): Promise<string[]> {
  w.resolver.next = { kind: 'abandoned' };
  const atOnce = await sayWords(w.h, words);
  return [...atOnce, ...(await saidWithin(w.h, AFTER_MS))];
}

/** A yes or a no to the question that waits, said as on a phone: every line until quiet. */
async function answers(w: Walk, words: 'Yes.' | 'No.'): Promise<string[]> {
  await w.h.armReadback();
  expect(w.h.fresh(), 'said while the question is heard').toEqual([]);
  await w.h.utter(words);
  await w.h.settle(AFTER_MS);
  return w.h.fresh();
}

/** A step of a walk with nothing waiting: its name, and what the caller says. */
type Step = readonly [string, (w: Walk) => Promise<string[]>];

/** Turns that are understood, and commands, with nothing waiting. */
function understoodSteps(w: Walk): Step[] {
  const coffee = lineOf(w.h, COFFEE);
  return [
    ['a question about the bill', (x) => says(x, TOTAL)],
    ['"Help."', (x) => commands(x, 'Help.')],
    ['"What can I say?"', (x) => commands(x, 'What can I say?')],
    ['help read by the model', (x) => says(x, { kind: 'help' })],
    ['"Repeat."', (x) => commands(x, 'Repeat.')],
    ['a repeat read by the model', (x) => says(x, { kind: 'repeat' })],
    ['"Status."', (x) => commands(x, 'Status.')],
    ['the status read by the model', (x) => says(x, { kind: 'status' })],
    ['alerts on', (x) => says(x, { kind: 'alerts', repeats: true, discounts: true })],
    ['how the alerts stand', (x) => says(x, { kind: 'alerts' })],
    ['alerts off', (x) => says(x, { kind: 'alerts', repeats: false, discounts: false })],
    ['a watch', (x) => says(x, { kind: 'watch', lineId: coffee.lineId })],
    ['the watch stopped', (x) => says(x, { kind: 'stopWatch' })],
    [
      'a question back',
      (x) => says(x, { kind: 'clarify', question: { kind: 'howManyRemain', item: coffee.item } }),
    ],
    ...RESOLVE_REFUSALS.filter((reason) => reason !== 'unsupported').map((reason): Step => [
      `a refusal: ${reason}`,
      (x) => says(x, { kind: 'refuse', reason, item: coffee.item }),
    ]),
  ];
}

/** Failures, each a first one: a turn that was understood comes between them. */
const FIRST_FAILURES: readonly (readonly [string, Resolution])[] = [
  ['the model does not answer in time', { kind: 'recover', reason: 'timeout' }],
  ['the model is out of reach', { kind: 'recover', reason: 'unavailable' }],
  ['the model gives invalid output', { kind: 'recover', reason: 'invalid' }],
  ['a request the call does not support', { kind: 'refuse', reason: 'unsupported', item: null }],
];

async function walkWithNothingWaiting(w: Walk, where: string): Promise<void> {
  for (const [name, step] of understoodSteps(w)) {
    keyless(w, `${where}, ${name}`, await step(w));
  }
  for (const [name, resolution] of FIRST_FAILURES) {
    keyless(w, `${where}, ${name}`, await says(w, resolution));
    keyless(w, `${where}, a question after it`, await says(w, TOTAL));
  }
}

/**
 * Everything said while a question waits, each followed by the question, with no key. The walk
 * takes longer than a confirmation lives, so one that has expired by the next step, with the line
 * the call says for that by itself, is opened again (`open`).
 */
async function walkWhileAQuestionWaits(
  w: Walk,
  where: string,
  open: (w: Walk) => Promise<string[]>,
): Promise<void> {
  const coffee = lineOf(w.h, COFFEE);
  const steps: Step[] = [
    ['a question about the bill', (x) => says(x, TOTAL)],
    ['"Help."', (x) => commands(x, 'Help.')],
    ['help read by the model', (x) => says(x, { kind: 'help' })],
    ['"Repeat."', (x) => commands(x, 'Repeat.')],
    ['a repeat read by the model', (x) => says(x, { kind: 'repeat' })],
    ...RESOLVE_REFUSALS.map((reason): Step => [
      `a refusal: ${reason}`,
      (x) => says(x, { kind: 'refuse', reason, item: coffee.item }),
    ]),
    ...FIRST_FAILURES.map(([name, resolution]): Step => [name, (x) => says(x, resolution)]),
  ];
  let asked = 0;
  for (const [name, step] of steps) {
    if (w.h.callSession.gate.pending() === null) {
      keyless(w, `${where}, asked again before ${name}`, await open(w));
    }
    expect(
      w.h.callSession.gate.pending(),
      `${where}, before ${name}: a question waits`,
    ).not.toBeNull();
    asked += 1;
    keyless(w, `${where}, ${name}`, await step(w));
    // An answer that was understood between any two that were not: no second one in a row.
    keyless(w, `${where}, a question after ${name}`, await says(w, TOTAL), false);
  }
  expect(asked, `${where}: steps taken while a question waited`).toBe(steps.length);
  if (w.h.callSession.gate.pending() === null) {
    keyless(w, `${where}, asked again at the end`, await open(w));
  }
  expect(w.h.callSession.gate.pending(), `${where}: a question waits`).not.toBeNull();
}

/* The line in place of a reading while the bill cannot be checked, word for word. */
const NOT_READ =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent.';
const WITHHELD = `${NOT_READ} Say repeat to try again, or say no to cancel it.`;
const WITHHELD_WITH_KEYS = `${NOT_READ} Say repeat or press 7 to try again, or say no or press 2 to cancel it.`;

/** What has happened to the request that waits, as far as it can bring the keys. */
interface Reasons {
  /** The caller asked which keys there are. */
  readonly keysAsked?: boolean;
  /** Answers in a row that came to nothing, with the one that the line answers. */
  readonly failed?: number;
  /** The line answers a key that did nothing. */
  readonly keyInVain?: boolean;
}

/**
 * The lines of one step while the bill cannot be checked name no key, but for the line in place of
 * a reading, and that one only for a reason.
 */
function keysForAReason(
  w: Walk,
  step: string,
  lines: readonly string[],
  { keysAsked = false, failed = 0, keyInVain = false }: Reasons,
): void {
  const due = keysAsked || failed >= 2 || keyInVain;
  const keyed = lines.filter((line) => due && line === WITHHELD_WITH_KEYS);
  expect(lines, `${step}: something is said`).not.toEqual([]);
  keyless(
    w,
    step,
    lines.filter((line) => !keyed.includes(line)),
    false,
  );
  for (const line of keyed) w.seen.push({ step, line });
}

/** A request is read back, and from then on the bill cannot be checked. */
async function requestThenNoBill(w: Walk): Promise<void> {
  keyless(w, 'the readback', await says(w, coffeeRemoval(w.h)));
  w.h.fakes.register.setAvailability('stale');
  keyless(w, 'the bill is lost', await saidWithin(w.h, 0), false);
}

/** The lines of a step that may name keys by a rule of its own are these, and no other. */
function exactly(
  w: Walk,
  step: string,
  lines: readonly string[],
  expected: readonly string[],
): void {
  expect(lines, step).toEqual(expected);
  for (const line of lines) w.seen.push({ step, line });
}

describe('[T12][F08] the check itself', () => {
  it('[T12][F08] takes every form in which a line names a key, and none of the word forms', () => {
    const named = [
      STATUS_KEY,
      'Press 7 to hear it again.',
      ANSWER_KEYS,
      ANSWER_KEYS_ALONE,
      SPEECH_PAUSED,
      SAY_AGAIN_WITH_KEYS,
      STOPPED_REQUEST,
      STOPPED_OFFER,
      READBACK_WITHHELD,
      sessionPrompts.readbackStopped(),
      helpWords(keypad.table('linked', 'staffed'), false),
      helpWords(keypad.table('linked', 'solo'), true),
      'Enter the quantity, then the hash key.',
      'You can press 3 for the total.',
      'Use 7 to hear it again.',
      '1 for yes, or 2.',
    ];
    for (const line of named) expect(line, line).toMatch(NAMES_A_KEY);
    const wordForms = [
      STATUS_WORDS,
      'Say repeat to hear it again.',
      SAY_AGAIN,
      WAITING_HELP,
      ASK_ANOTHER,
      CASHIER_FINISHES,
      'You can use the keypad instead.',
      'To hear the keys, say, which keys.',
      READBACK_WITHHELD_WORDS,
      ANSWER_TO_SEND,
      ANSWER_TO_WITHDRAW,
      sessionPrompts.answerTooEarly('draft'),
      sessionPrompts.answerTooEarly('withdrawal'),
    ];
    for (const line of wordForms) expect(line, line).not.toMatch(NAMES_A_KEY);
  });

  it('[T12][F08] fails the line in place of a reading when it has its keys without a reason, and any other line with keys whatever the reason', async () => {
    const w = await start('staffed');
    const judge = (line: string, reasons: Reasons) => (): void => {
      keysForAReason(w, 'the line', [line], reasons);
    };
    for (const reasons of [{}, { failed: 1 }]) {
      expect(judge(WITHHELD_WITH_KEYS, reasons)).toThrow('a line names a key');
      expect(judge(WITHHELD, reasons)).not.toThrow();
    }
    expect(() => {
      keyless(w, 'the line', [WITHHELD_WITH_KEYS]);
    }).toThrow('a line names a key');
    for (const reasons of [{ keysAsked: true }, { failed: 2 }, { keyInVain: true }]) {
      expect(judge(WITHHELD_WITH_KEYS, reasons)).not.toThrow();
      expect(judge(STOPPED_REQUEST, reasons)).toThrow('a line names a key');
    }
  });
});

describe('[T12][F08] a caller who presses no key is told no key', () => {
  for (const mode of MODES) {
    it(`[T12][F08] ${mode} call: with nothing waiting, no line names a key: the start, questions, help, a repeat, the status, alerts, a watch, every refusal and every first failure`, async () => {
      const w = await start(mode);
      const first = w.h.said().at(-1) ?? '';
      expect(first).toBe(linkedLine(mode, true));
      keyless(w, 'the start', [first]);
      await walkWithNothingWaiting(w, 'no request');
      keyless(w, '"I\'m finished."', await commands(w, "I'm finished."));
      expect(w.seen.length, 'lines checked').toBeGreaterThan(25);
      expect(w.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    });

    it(`[T12][F08] ${mode} call: a request read back, everything said while it waits, a yes, and the lines of its life: no line names a key`, async () => {
      const w = await start(mode);
      keyless(w, 'the readback', await says(w, coffeeRemoval(w.h)));
      await walkWhileAQuestionWaits(w, 'a request waits', (x) => says(x, coffeeRemoval(x.h)));
      keyless(w, 'a yes', await answers(w, 'Yes.'));
      expect(w.h.fakes.requests.sent(), 'one request was sent').toHaveLength(1);

      // A second request while one is open, and everything else, with the request open.
      keyless(w, 'a second request', await says(w, coffeeRemoval(w.h)));
      w.resolver.marksQuestions = true;
      keyless(
        w,
        'a question back about a change',
        await says(w, {
          kind: 'clarify',
          question: { kind: 'howManyRemain', item: lineOf(w.h, COFFEE).item },
        }),
      );
      w.resolver.marksQuestions = false;
      keyless(w, '"Help.", a request open', await commands(w, 'Help.'));
      expect(w.seen.at(-1)?.line).toBe(HELP_ON_THE_BILL.requestOpen);
      for (const [name, resolution] of FIRST_FAILURES) {
        keyless(w, `a request open, ${name}`, await says(w, resolution));
        keyless(w, 'a request open, a question after it', await says(w, TOTAL));
      }

      // The offer to withdraw, kept.
      keyless(w, 'the status, and the offer', await commands(w, 'Status.'));
      expect(w.h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
      await walkWhileAQuestionWaits(w, 'an offer waits', (x) => commands(x, 'Status.'));
      keyless(w, 'a no to the offer', await answers(w, 'No.'));
      expect(w.h.callSession.gate.pending(), 'the offer ended').toBeNull();

      // What the call says by itself as the request is received and declined.
      if (w.h.fakes.request.open() !== null) {
        receive(w.h);
        keyless(w, 'the request is received', await saidWithin(w.h, AFTER_MS), false);
      }
      if (w.h.fakes.request.open() !== null) {
        decline(w.h);
        keyless(w, 'the request is declined', await saidWithin(w.h, AFTER_MS), false);
      }
      await walkWithNothingWaiting(w, 'after a request');
      expect(w.seen.length, 'lines checked').toBeGreaterThan(80);
    });

    it(`[T12][F08] ${mode} call: an offer to withdraw taken by a yes, and being finished: no line names a key`, async () => {
      const w = await start(mode);
      keyless(w, 'the readback', await says(w, coffeeRemoval(w.h)));
      keyless(w, 'a yes', await answers(w, 'Yes.'));
      keyless(w, '"I\'m finished.", a request open', await commands(w, "I'm finished."));
      if (mode === 'solo') expect(w.seen.at(-1)?.line).toBe(reviewTotalWaits(true));
      keyless(w, 'the status, and the offer', await commands(w, 'Status.'));
      if (w.h.callSession.gate.pending() !== null) {
        keyless(w, 'a yes to the offer', await answers(w, 'Yes.'));
      }
      keyless(w, 'a question after it', await says(w, TOTAL));
      keyless(w, '"I\'m finished."', await commands(w, "I'm finished."));
      keyless(w, 'what follows by itself', await saidWithin(w.h, 60_000), false);
    });

    it(`[T12][F08] ${mode} call: a reading interrupted three times says the words first and then the keys; a repeat and a no then work by voice`, async () => {
      const w = await start(mode);
      const readback = await says(w, coffeeRemoval(w.h));
      keyless(w, 'the readback', readback);
      keyless(w, 'the first interruption', await cutIn(w.h));
      keyless(w, 'the second interruption', await cutIn(w.h));
      exactly(w, 'the third interruption', await cutIn(w.h), [STOPPED_REQUEST]);
      // What the line tells the caller to say is taken, with no model.
      keyless(w, '"Repeat."', await commands(w, 'Repeat.'));
      expect(w.seen.at(-1)?.line).toBe(readback.at(-1));
      keyless(w, 'a no', await answers(w, 'No.'));
      expect(w.h.callSession.gate.pending(), 'the request was cancelled').toBeNull();
      expect(w.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    });

    it(`[T12][F08] ${mode} call: a request that waits while the bill cannot be checked: after a repeat, a question, help and a first failure the line in place of the readback gives the words alone, and a no then works by voice`, async () => {
      const w = await start(mode);
      await requestThenNoBill(w);
      const [, timeout] = FIRST_FAILURES[0] ?? ['', TOTAL];
      for (const [name, step] of [
        ['"Repeat."', () => commands(w, 'Repeat.')],
        ['a question', () => says(w, TOTAL)],
        ['"Help."', () => commands(w, 'Help.')],
        ['a first failure', () => says(w, timeout)],
      ] as const) {
        const lines = await step();
        keyless(w, name, lines);
        expect(lines.at(-1), name).toBe(WITHHELD);
      }
      keyless(w, 'a no', await commands(w, 'No.'));
      expect(w.h.callSession.gate.pending(), 'the request was cancelled').toBeNull();
      expect(w.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    });
  }
});

describe('[T12][F08] the exceptions, each by its rule', () => {
  for (const mode of MODES) {
    it(`[T12][F08] ${mode} call: while the bill cannot be checked, the line in place of the readback has its keys from the second answer in a row that came to nothing, and once they were asked for`, async () => {
      const w = await start(mode);
      await requestThenNoBill(w);
      const [, timeout] = FIRST_FAILURES[0] ?? ['', TOTAL];
      for (const [name, step, reasons, expected] of [
        ['the first failure', () => says(w, timeout), { failed: 1 }, WITHHELD],
        ['the second failure', () => says(w, timeout), { failed: 2 }, WITHHELD_WITH_KEYS],
        ['a question', () => says(w, TOTAL), {}, WITHHELD],
        [
          '"Which keys?"',
          () => commands(w, 'Which keys?'),
          { keysAsked: true },
          WITHHELD_WITH_KEYS,
        ],
      ] as const) {
        const lines = await step();
        keysForAReason(w, name, lines, reasons);
        expect(lines.at(-1), name).toBe(expected);
      }
      expect(w.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    });

    it(`[T12][F08] ${mode} call: while the bill cannot be checked, a key that did nothing gets the line with its keys, and a repeat after it the words alone`, async () => {
      const w = await start(mode);
      await requestThenNoBill(w);
      const first = await commands(w, 'Repeat.');
      keysForAReason(w, 'a repeat', first, {});
      expect(first.at(-1)).toBe(WITHHELD);
      w.h.press('5');
      const forKey = await saidWithin(w.h, AFTER_MS);
      keysForAReason(w, 'the 5', forKey, { keyInVain: true });
      expect(forKey).toEqual([WITHHELD_WITH_KEYS]);
      const again = await commands(w, 'Repeat.');
      keysForAReason(w, 'a repeat after it', again, {});
      expect(again.at(-1)).toBe(WITHHELD);
      expect(w.h.fakes.requests.sent(), 'nothing was sent').toEqual([]);
    });

    it(`[T12][F08] ${mode} call: the second failure in a row names the keypad options, and "which keys" lists the keys`, async () => {
      const w = await start(mode);
      const [, timeout] = FIRST_FAILURES[0] ?? ['', TOTAL];
      keyless(w, 'the first failure', await says(w, timeout));
      const second = await says(w, timeout);
      expect(second).toEqual([recoveryText('timeout', 'later')]);
      expect(second[0]).toMatch(NAMES_A_KEY);
      keyless(w, 'a question', await says(w, TOTAL));
      expect(await commands(w, 'Which keys?')).toEqual([
        helpWords(keypad.table('linked', mode), false),
      ]);
    });

    it(`[T12][F08] ${mode} call: the question of a request names its keys from the second answer in a row that came to nothing, and to a caller who asks for the keys`, async () => {
      const w = await start(mode);
      const [read = ''] = await says(w, coffeeRemoval(w.h));
      // The keys come in place of the sentence that tells how to answer in words.
      expect(read.endsWith(ANSWER_TO_SEND), read).toBe(true);
      const withKeys = `${read.slice(0, -ANSWER_TO_SEND.length)}${ANSWER_KEYS}`;
      const [, timeout] = FIRST_FAILURES[0] ?? ['', TOTAL];
      keyless(w, 'the first answer that came to nothing', await says(w, timeout));
      const again = await says(w, timeout);
      expect(again.at(-1)).toBe(withKeys);
      keyless(w, 'a question', await says(w, TOTAL));
      expect(await commands(w, 'Which keys?')).toEqual([withKeys]);
    });
  }
});

describe('[T12][F08] the templates that have a form for speech name no key in it', () => {
  it('[T12][F08] a refusal: at a first failure, and while a question waits', async () => {
    const h = await staffedCall();
    const view = h.fakes.query.view();
    const spoken = lineOf(h, COFFEE).item;
    for (const reason of RESOLVE_REFUSALS) {
      for (const form of ['first', 'waiting'] as const) {
        for (const about of [spoken, null]) {
          const line = refusalText(view, reason, about, form);
          expect(line, `${reason}, ${form}`).not.toMatch(NAMES_A_KEY);
          expect(line, `${reason}, ${form}`).not.toBe('');
        }
      }
    }
    expect(refusalText(view, 'unsupported', null, 'later')).toMatch(NAMES_A_KEY);
  });

  it('[T12][F08] the recovery prompt: at a first failure, and while a question waits', () => {
    for (const reason of ['timeout', 'unavailable', 'invalid'] as const) {
      expect(recoveryText(reason, 'first')).not.toMatch(NAMES_A_KEY);
      expect(recoveryText(reason, 'waiting')).not.toMatch(NAMES_A_KEY);
      expect(recoveryText(reason, 'later')).toMatch(NAMES_A_KEY);
    }
    expect(recoveryText('clarificationLimit', 'waiting')).not.toMatch(NAMES_A_KEY);
    expect(recoveryText('clarificationLimit', 'later')).toMatch(NAMES_A_KEY);
  });

  it('[T12][F08] spoken help in every state, the start lines, the line for words not caught, and the lines about being finished', async () => {
    for (const words of [...Object.values(SPOKEN_HELP), ...Object.values(HELP_ON_THE_BILL)]) {
      expect(words).not.toMatch(NAMES_A_KEY);
    }
    // Among them the two for a question that the call cannot tell was heard: no yes is offered.
    expect(Object.values(SPOKEN_HELP)).toEqual(
      expect.arrayContaining([
        'You can say no to cancel your request, or ask about your bill. To hear the keys, say, which keys.',
        'You can say no to keep your request, or ask about your bill. To hear the keys, say, which keys.',
        // And the one for a request while the bill cannot be checked: the no alone.
        'You can say no to cancel your request. To hear the keys, say, which keys.',
      ]),
    );
    // Four while a question waits. With nothing waiting, help follows the state of the bill.
    expect(Object.values(SPOKEN_HELP)).toHaveLength(4);
    for (const mode of MODES) {
      expect(linkedLine(mode, true)).not.toMatch(NAMES_A_KEY);
      expect(linkedLine(mode, false)).not.toMatch(NAMES_A_KEY);
    }
    expect(didNotCatch(false)).not.toMatch(NAMES_A_KEY);
    expect(didNotCatch(true)).toMatch(NAMES_A_KEY);
    expect(reviewTotalWaits(true)).not.toMatch(NAMES_A_KEY);
    expect(reviewTotalWaits(false)).toMatch(NAMES_A_KEY);
    expect(ASK_ANOTHER).not.toMatch(NAMES_A_KEY);
    expect(sessionPrompts.yesOrNo()).not.toMatch(NAMES_A_KEY);
    expect(sessionPrompts.feedLoss()).not.toMatch(NAMES_A_KEY);
    const h = await soloCall();
    const view = h.fakes.query.view();
    expect(reviewTotalWords(view, true, true)).not.toMatch(NAMES_A_KEY);
    expect(reviewTotalWords(view, true, false)).toMatch(NAMES_A_KEY);
    expect(reviewTotalWords(view, false, true)).not.toMatch(NAMES_A_KEY);
  });

  it('[T12][F08] the lines after three interrupted readings say the words before the keys', () => {
    for (const line of [STOPPED_REQUEST, STOPPED_REQUEST_UNCHECKED, STOPPED_OFFER]) {
      expect(line).toMatch(
        /Say repeat or press 7 .*, say no or press 2 .*, or press the hash key/u,
      );
    }
    // The line in place of a reading names no key; where the keys are due, they stand after the words.
    expect(READBACK_WITHHELD_WORDS).toBe(WITHHELD);
    expect(READBACK_WITHHELD_WORDS).not.toMatch(NAMES_A_KEY);
    expect(READBACK_WITHHELD).toBe(WITHHELD_WITH_KEYS);
  });
});
