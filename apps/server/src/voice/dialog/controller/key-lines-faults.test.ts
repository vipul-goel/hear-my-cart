import { afterEach, expect, it } from 'vitest';

import { requestStatusAnswer } from '../../templates/query/index.js';
import { withdrawOffer } from '../../templates/readback/index.js';
import { welcome } from '../../templates/welcome.js';
import { draftRefusalText } from '../draft/spoken.js';
import { MENU_LEFT, actionLine, quantityRangePrompt } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { REMOVAL } from '../resolve/relative.js';
import type { WaitingConfirmation } from '../resolve/spoken.js';
import type { CallMode, DraftDialog, GuidedMenu, GuidedStep } from '../types.js';
import type { WelcomeMenu } from '../welcome/index.js';
import {
  AFTER_MS,
  COFFEE,
  answerArrives,
  askQuantity,
  itemLineOf,
  lineOf,
  openMenu,
  pressKey,
  saidWithin,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { conversationHarness, staffedCall, type ConversationHarness } from './test-support.js';
import { CONNECTED, SOLO_STARTED, noActionWords } from './words.js';

/*
 * A step of a dialog module that queues lines and then fails (docs/FEATURES.md: F08, and sections
 * 6.1 and 6.4). The call logs the step as failed and goes on. Each line the step queued before it
 * failed is said or not by what the line holds for, as a line queued by a step that does not fail:
 *
 * - A step of the keypad menu: the menu closes, and the call is back in the linked call. No line
 *   the step queued is said, a line that closes the menu included: each was a line of the menu.
 * - The draft dialog's step for a change: what it queued holds until the keypad menu opens, as its
 *   refusal of a change while a request is open does, which names 6. It is said while the call
 *   stays out of the menu, also once 6 has opened the offer to withdraw, and not once the hash key
 *   has opened the menu.
 * - The welcome menu's step for a key with no action: the prompt it queued holds for the welcome.
 *   It is said while the call stays at the welcome, and not once a mode is taken up.
 *
 * The modules are the real ones, each wrapped so that its next step, once armed, fails as it
 * returns: by then the step has queued its lines and moved on, as the real module does. As in
 * key-bursts.test.ts, a test gives its inputs with nothing run between them, so no line queued for
 * an input has been sent when the next one arrives, and it checks the whole list of lines sent.
 * After every test, each call made here is checked: nothing is logged as sent for a line that is
 * not said, and no line is dropped as empty. The calls are those of the conversation tests:
 * instant coffee (two packets), rice, bread and tea (one each) on the bill.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls, and modules that fail
 * ------------------------------------------------------------------------------------------ */

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const records = h.capture.records();
    const empty = records.filter((record) => record.event === 'speechRenderEmpty');
    expect(empty, 'lines dropped as empty').toEqual([]);
    const logged = records.filter((record) => record.event === 'speechSent');
    expect(logged.length, 'lines logged as sent, one for each line sent').toBe(h.said().length);
  }
});

/** Keeps the call for the checks after the test. */
function followed(h: ConversationHarness): ConversationHarness {
  callsOfThisTest.push(h);
  return h;
}

/** Whether the next step of a wrapped module fails. */
interface Fault {
  armed: boolean;
}

/** Fails once, when armed: called as a step returns, after it has queued its lines. */
function failIfArmed(fault: Fault, module: string): void {
  if (!fault.armed) return;
  fault.armed = false;
  throw new Error(`The ${module} failed.`);
}

/** The keypad menu, whose next step fails, once armed, as it returns. */
function failingMenu(real: GuidedMenu, fault: Fault): GuidedMenu {
  const returning = (step: GuidedStep): GuidedStep => {
    failIfArmed(fault, 'keypad menu');
    return step;
  };
  return {
    ...real,
    open: (session) => returning(real.open(session)),
    act: (action, session) => returning(real.act(action, session)),
    quantity: (entry, session) => returning(real.quantity(entry, session)),
  };
}

/** The draft dialog, whose next step for a change fails, once armed, as it returns. */
function failingDraft(real: DraftDialog, fault: Fault): DraftDialog {
  return {
    ...real,
    propose: (change, session) => {
      const made = real.propose(change, session);
      failIfArmed(fault, 'draft dialog');
      return made;
    },
  };
}

/** The welcome menu, whose next step for a key with no action fails, once armed, as it returns. */
function failingWelcome(real: WelcomeMenu, fault: Fault): WelcomeMenu {
  return {
    ...real,
    otherKey: (prompt, session) => {
      const step = real.otherKey(prompt, session);
      failIfArmed(fault, 'welcome menu');
      return step;
    },
  };
}

/** The steps the conversation logged as failed so far, in order. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** Lets the call's timers run: every line sent for the inputs given since the last check. */
async function heard(h: ConversationHarness): Promise<string[]> {
  await h.settle();
  return h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * The words the call says
 * ------------------------------------------------------------------------------------------ */

/** Help in the linked call of a staffed checkout, with speech on. */
function linkedHelp(): string {
  return helpWords(keypad.table('linked', 'staffed'), false);
}

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** The draft dialog's refusal of a change while a request is open, worded for what waits then. */
function openRequestLine(h: ConversationHarness, waiting: WaitingConfirmation | null): string {
  return draftRefusalText(h.fakes.query.view(), 'requestOpen', lineOf(h, COFFEE).item, waiting);
}

/** The offer to withdraw, while it is still being read, as a line sent then words it. */
function offerBeingRead(h: ConversationHarness): WaitingConfirmation {
  return { subject: 'withdrawal', stage: 'reading', item: lineOf(h, COFFEE).item };
}

/** The status of the open request, then the offer to withdraw it. */
function statusThenOffer(h: ConversationHarness): string[] {
  return [
    requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
    withdrawOffer(lineOf(h, COFFEE).item),
  ];
}

/** The prompt for a key with no action at the welcome. */
function welcomePrompt(): string {
  return noActionWords(keypad.table('welcome', null));
}

/* ------------------------------------------------------------------------------------------ *
 * A step of the keypad menu fails
 * ------------------------------------------------------------------------------------------ */

interface MenuStep {
  /** The step, as the test's name says it. */
  readonly step: string;
  /** The line the step queues, as the test's name says it. */
  readonly line: string;
  /** Brings a staffed call to where the step is taken, every line said on the way read. */
  readonly reach: (h: ConversationHarness) => Promise<void>;
  /** The keys that take the step. */
  readonly keys: string;
  /** The words of the line the step queues. */
  readonly words: (h: ConversationHarness) => string;
}

const MENU_STEPS: readonly MenuStep[] = [
  {
    step: 'the hash key, which opens it',
    line: 'the item line',
    reach: () => Promise.resolve(),
    keys: '#',
    words: (h) => opened(h),
  },
  {
    step: '1 in the item list',
    line: 'the action line',
    reach: (h) => openMenu(h),
    keys: '1',
    words: (h) => actionLine(lineOf(h, COFFEE).item),
  },
  {
    step: '0 in the item list, which leaves it',
    line: 'the line that the menu was left, which closes it',
    reach: (h) => openMenu(h),
    keys: '0',
    words: () => MENU_LEFT,
  },
  {
    step: 'one hundred and the hash key in the quantity entry',
    line: 'the range prompt',
    reach: (h) => askQuantity(h),
    keys: '100#',
    words: (h) => quantityRangePrompt(lineOf(h, COFFEE).item),
  },
];

for (const { step, line, reach, keys, words } of MENU_STEPS) {
  it(`[F04][F08] staffed call: the keypad menu fails at ${step}, once it has queued ${line}: the line is not said, the step is logged as failed, and the call is back in the linked call, where 0 gives its help`, async () => {
    const fault: Fault = { armed: false };
    const h = followed(
      await staffedCall({
        parts: (real) => ({ ...real, guided: failingMenu(real.guided, fault) }),
      }),
    );
    await reach(h);
    const before = h.queued.length;
    fault.armed = true;
    h.press(keys);
    expect(await saidWithin(h, AFTER_MS), 'the lines sent').toEqual([]);
    expect(fault.armed, 'the step failed').toBe(false);
    const queued = h.queued.slice(before);
    expect(failedSteps(h), 'the steps logged as failed').toEqual(['guided']);
    expect(h.inputMode(), 'the input mode: open conversation').toBe('conversation');
    expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
    expect(await pressKey(h, '0'), 'what 0 says: help in the linked call').toEqual([linkedHelp()]);
    // The step had queued its line when it failed: the line the menu would have said.
    const queuedWords = queued.map((utterance) => utterance.render());
    expect(queuedWords, 'the lines the step queued').toEqual([words(h)]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The draft dialog's step for a change fails
 * ------------------------------------------------------------------------------------------ */

interface DraftCall {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly fault: Fault;
}

/** A staffed call with the removal of instant coffee sent, open and not yet approved. */
async function requestOpenCall(): Promise<DraftCall> {
  const fault: Fault = { armed: false };
  const resolver = wordsResolver();
  const h = followed(
    await staffedCall({
      parts: (real) => ({ ...real, resolver, draft: failingDraft(real.draft, fault) }),
    }),
  );
  await sendRemoval(h);
  return { h, resolver, fault };
}

/**
 * "Remove the instant coffee.", worked out: the draft dialog refuses the change, as a request is
 * open, and then fails. No timer runs, so its refusal has not been sent.
 */
async function changeRefusedThenFailed(c: DraftCall): Promise<void> {
  c.resolver.next = {
    kind: 'change',
    change: { lineId: lineOf(c.h, COFFEE).lineId, proposal: REMOVAL },
  };
  c.fault.armed = true;
  c.h.speak('Remove the coffee.');
  await answerArrives();
  expect(c.fault.armed, 'the step failed').toBe(false);
  expect(failedSteps(c.h), 'the steps logged as failed').toEqual(['propose']);
}

it('[F05][F08] staffed call with a request open: a spoken change, which the draft dialog refuses and then fails: the step is logged as failed, and the refusal is said, as the call stays out of the keypad menu', async () => {
  const c = await requestOpenCall();
  await changeRefusedThenFailed(c);
  expect(await heard(c.h), 'the lines sent').toEqual([openRequestLine(c.h, null)]);
  expect(await saidWithin(c.h, AFTER_MS), 'the lines sent after it').toEqual([]);
});

it('[F05][F08] staffed call with a request open: a spoken change, which the draft dialog refuses and then fails; 6 before the refusal is sent: the refusal, worded for the offer being read, then the status and the offer to withdraw', async () => {
  const c = await requestOpenCall();
  await changeRefusedThenFailed(c);
  c.h.press('6');
  expect(await heard(c.h), 'the lines sent').toEqual([
    openRequestLine(c.h, offerBeingRead(c.h)),
    ...statusThenOffer(c.h),
  ]);
});

it('[F05][F08] staffed call with a request open: a spoken change, which the draft dialog refuses and then fails; the hash key before the refusal is sent: only the item line', async () => {
  const c = await requestOpenCall();
  await changeRefusedThenFailed(c);
  c.h.press('#');
  expect(await heard(c.h), 'the lines sent').toEqual([opened(c.h)]);
  expect(c.h.inputMode(), 'the input mode').toBe('menu');
});

/* ------------------------------------------------------------------------------------------ *
 * The welcome menu's step for a key with no action fails
 * ------------------------------------------------------------------------------------------ */

/**
 * A new call, unpaired or with facades linked to a lane, once the welcome has been sent, whose
 * welcome menu fails at its next step for a key with no action, as it returns.
 */
async function welcomeThatFails(start: 'unpaired' | 'linked'): Promise<ConversationHarness> {
  const fault: Fault = { armed: false };
  const h = followed(
    conversationHarness({
      start,
      parts: (real) => ({ ...real, welcome: failingWelcome(real.welcome, fault) }),
    }),
  );
  await h.settle();
  expect(h.fresh(), 'the welcome').toEqual([welcome()]);
  fault.armed = true;
  return h;
}

it('[T12][F01][F08] welcome: 3, a key with no action, whose prompt the welcome menu queues and then fails: the step is logged as failed, and the prompt is said, as the call stays at the welcome', async () => {
  const h = await welcomeThatFails('unpaired');
  h.press('3');
  expect(await heard(h), 'the lines sent').toEqual([welcomePrompt()]);
  expect(failedSteps(h), 'the steps logged as failed').toEqual(['welcome']);
  expect(h.inputMode(), 'the input mode').toBe('menu');
});

const MODES: readonly CallMode[] = ['solo', 'staffed'];

for (const mode of MODES) {
  const at = mode === 'solo' ? 'welcome' : 'welcome of a call linked to its lane';
  const key = mode === 'solo' ? '1' : '2';
  const first = mode === 'solo' ? 'the solo start line' : '"Connected."';

  it(`[T12][F01][F08] ${at}: 3, whose prompt the welcome menu queues and then fails, then ${key} before the prompt is sent: the step is logged as failed, and only ${first} is said`, async () => {
    const h = await welcomeThatFails(mode === 'solo' ? 'unpaired' : 'linked');
    h.press(`3${key}`);
    expect(await heard(h), 'the lines sent').toEqual([mode === 'solo' ? SOLO_STARTED : CONNECTED]);
    expect(failedSteps(h), 'the steps logged as failed').toEqual(['welcome']);
  });
}
