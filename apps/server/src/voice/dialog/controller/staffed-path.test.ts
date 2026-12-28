import { describe, expect, it } from 'vitest';

import type { FlowSession } from '../../session/types.js';
import { welcomeChoices } from '../../templates/welcome.js';
import type { PairingDialog, PairingStep } from '../pairing/types.js';
import {
  WELCOME_TO_GOODBYE_MS,
  conversationHarness,
  type ConversationHarness,
} from './test-support.js';
import { CONNECTED } from './words.js';

/*
 * The staffed path before the link, as the conversation routes it (docs/FEATURES.md, F01): the
 * welcome menu is told as the call enters the code entry, the store and lane readback or the wait
 * for the cashier, so that its lines that offer the choice are withdrawn while a later return to the
 * welcome can still offer the choices; and the report that the code entry cleared a partial code
 * after its idle time goes to the pairing dialog's step for it (`PairingDialog.cleared`; acceptance
 * criterion 16), in the code entry alone.
 *
 * The pairing dialog is a test double: each step is recorded with the session it was handed, says
 * the line the test gives it, if any, and gives back the step the test gives it. 2 at the welcome
 * leads into the code entry. Everything else is the call's own: the conversation, the welcome menu
 * and a real call session, whose code entry clears a partial code after its idle time.
 */

const CODE_PROMPT = 'Please enter the code shown on the cashier’s screen.';
const PROMPT_AGAIN = 'The code was cleared. Please enter the code again.';
const READBACK = 'This is the store and lane readback.';
const NOT_COMPLETED = 'The checkout could not be connected.';

type Step = (session: FlowSession) => PairingStep;

const STAY: PairingStep = { kind: 'stay' };
const CODE: PairingStep = { kind: 'code' };
const READBACK_STEP: PairingStep = { kind: 'readback' };
const WAIT: PairingStep = { kind: 'wait' };
const LINKED: PairingStep = { kind: 'linked' };

/** A step that says `line` through the session it is handed, then gives `step`. */
function says(line: string, step: PairingStep): Step {
  return (session) => {
    session.speech.say({ priority: 'answer', render: () => line });
    return step;
  };
}

/** A pairing dialog whose steps the test gives, each recorded with the session it was handed. */
interface PairingDouble extends PairingDialog {
  /** The steps asked for, in order. */
  readonly calls: string[];
  /** The session each step was handed, in order. */
  readonly sessions: FlowSession[];
  onStart: Step;
  onCode: Step;
  onCleared: Step;
  onAct: Step;
  onHeard: Step;
}

function pairingDouble(): PairingDouble {
  const calls: string[] = [];
  const sessions: FlowSession[] = [];
  const take = (name: string, session: FlowSession, work: Step): PairingStep => {
    calls.push(name);
    sessions.push(session);
    return work(session);
  };
  const double: PairingDouble = {
    calls,
    sessions,
    onStart: says(CODE_PROMPT, CODE),
    onCode: says(READBACK, READBACK_STEP),
    onCleared: says(PROMPT_AGAIN, STAY),
    onAct: () => STAY,
    onHeard: () => STAY,
    start: (session) => take('start', session, double.onStart),
    code: (_digits, session) => take('code', session, double.onCode),
    cleared: (session) => take('cleared', session, double.onCleared),
    restarted: (session) => take('restarted', session, () => STAY),
    act: (_action, session) => take('act', session, double.onAct),
    speech: (session) => take('speech', session, () => STAY),
    spokenCode: (_reply, session) => take('spokenCode', session, () => STAY),
    spokenAnswer: (_reply, session) => take('spokenAnswer', session, () => STAY),
    callerActive: () => undefined,
    lineSent: () => undefined,
    heard: (_announcement, session) => take('heard', session, double.onHeard),
    stop: () => {
      calls.push('stop');
    },
  };
  return double;
}

interface StaffedPath {
  readonly h: ConversationHarness;
  readonly pairing: PairingDouble;
}

/** A new call with the pairing double, the welcome sent and read. */
async function newCall(
  change: Parameters<typeof conversationHarness>[0] = {},
): Promise<StaffedPath> {
  const pairing = pairingDouble();
  const h = conversationHarness({
    ...change,
    parts: (real, deps) => ({ ...(change.parts?.(real, deps) ?? real), pairing }),
  });
  await h.settle();
  h.fresh();
  h.freshCalls();
  return { h, pairing };
}

/** 2 at the welcome: the code entry, with its prompt said. */
async function intoCodeEntry(call: StaffedPath): Promise<void> {
  call.h.press('2');
  await call.h.settle();
  expect(call.h.fresh(), 'what 2 says').toEqual([CODE_PROMPT]);
  expect(call.h.inputMode(), 'the input after 2').toBe('codeDigits');
}

/** The steps asked of the double since the previous call, and forgets them. */
function freshSteps(pairing: PairingDouble): string[] {
  return pairing.calls.splice(0);
}

function failures(h: ConversationHarness, step: string): number {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed' && record.step === step).length;
}

/** A partial code cleared, as the code entry reports it after its idle time. */
function cleared(h: ConversationHarness): void {
  h.flow.digitsCleared?.(h.view());
}

describe('[F01] a partial code cleared in the code entry', () => {
  it('[F01] a partial code left for the entry’s idle time reaches the pairing dialog once, with the call’s session; the prompt it says again is heard, and the call stays in the code entry', async () => {
    const call = await newCall();
    const { h, pairing } = call;
    await intoCodeEntry(call);
    freshSteps(pairing);
    const idleMs = h.config.timing.codeEntryIdleMs;

    h.press('12');
    await h.settle(idleMs - 1);
    expect(freshSteps(pairing), 'before the idle time has passed').toEqual([]);
    expect(h.fresh()).toEqual([]);
    await h.settle(1);
    expect(freshSteps(pairing), 'once the idle time has passed').toEqual(['cleared']);
    expect(h.fresh(), 'what the clear says').toEqual([PROMPT_AGAIN]);
    expect(h.inputMode(), 'the input after the clear').toBe('codeDigits');
    // The session handed to the step is the one every step of the call is handed.
    const [first, ...rest] = pairing.sessions;
    expect(rest.every((session) => session === first)).toBe(true);
    expect(failures(h, 'pairing')).toBe(0);

    // Nothing more is cleared with no digit held, and a full code still reaches the dialog.
    await h.settle(idleMs * 2);
    expect(freshSteps(pairing)).toEqual([]);
    h.press('123456');
    await h.settle();
    expect(freshSteps(pairing), 'a full code').toEqual(['code']);
    expect(h.fresh()).toEqual([READBACK]);
  });

  it('[F01] the lines of the step for a cleared code hold for the context the step leads to: said while the call is there, withdrawn once it has left before they are sent', async () => {
    const stays = await newCall();
    await intoCodeEntry(stays);
    stays.pairing.onCleared = says(PROMPT_AGAIN, READBACK_STEP);
    cleared(stays.h);
    await stays.h.settle();
    expect(stays.h.fresh(), 'the call stays in the readback').toEqual([PROMPT_AGAIN]);
    expect(stays.h.inputMode()).toBe('menu');

    const leaves = await newCall();
    await intoCodeEntry(leaves);
    leaves.pairing.onCleared = says(PROMPT_AGAIN, READBACK_STEP);
    leaves.pairing.onAct = () => CODE;
    cleared(leaves.h);
    // 2 at the readback, before the line was sent, takes the call back to the code entry.
    leaves.h.press('2');
    await leaves.h.settle();
    expect(freshSteps(leaves.pairing)).toEqual(['start', 'cleared', 'act']);
    expect(leaves.h.fresh(), 'the call left the readback').toEqual([]);
    expect(leaves.h.inputMode()).toBe('codeDigits');
  });

  it('[F01] a step for a cleared code that throws, or gives back no step the conversation knows, is a failed step: the call stays in the code entry, and what the dialog queued holds for it', async () => {
    const threw = await newCall();
    const { h } = threw;
    await intoCodeEntry(threw);
    threw.pairing.onCleared = (session) => {
      says(PROMPT_AGAIN, STAY)(session);
      throw new Error('The pairing dialog is broken.');
    };
    cleared(h);
    expect(failures(h, 'pairing')).toBe(1);
    expect(h.inputMode()).toBe('codeDigits');
    // A full code before the line was sent takes the call to the readback: the line is withdrawn.
    h.press('123456');
    await h.settle();
    expect(h.fresh()).toEqual([READBACK]);
    expect(h.inputMode()).toBe('menu');

    const unknown = await newCall();
    await intoCodeEntry(unknown);
    unknown.pairing.onCleared = says(PROMPT_AGAIN, { kind: 'elsewhere' } as unknown as PairingStep);
    cleared(unknown.h);
    await unknown.h.settle();
    expect(failures(unknown.h, 'pairing')).toBe(1);
    expect(unknown.h.fresh(), 'the call is still in the code entry').toEqual([PROMPT_AGAIN]);
    expect(unknown.h.inputMode()).toBe('codeDigits');
  });

  it('[F01] a partial code cleared at the welcome, in the readback, in the wait, in the linked call or once the call is over reaches nothing and says nothing', async () => {
    const call = await newCall();
    const { h, pairing } = call;
    const nothing = (where: string): void => {
      cleared(h);
      expect(freshSteps(pairing), where).toEqual([]);
    };
    nothing('at the welcome');
    await intoCodeEntry(call);
    pairing.onCode = says(READBACK, READBACK_STEP);
    pairing.onAct = () => WAIT;
    h.press('123456');
    await h.settle();
    expect(freshSteps(pairing)).toEqual(['start', 'code']);
    nothing('in the readback');
    h.press('1');
    await h.settle();
    expect(freshSteps(pairing)).toEqual(['act']);
    nothing('in the wait');
    pairing.onHeard = () => LINKED;
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'pairingLinked' } });
    await h.settle();
    expect(freshSteps(pairing)).toEqual(['heard']);
    expect(h.inputMode()).toBe('conversation');
    nothing('in the linked call');
    h.fresh();
    h.hangUp();
    await h.settle();
    freshSteps(pairing);
    nothing('once the call is over');
    await h.settle(h.config.timing.codeEntryIdleMs);
    expect(h.fresh()).toEqual([]);
    expect(failures(h, 'pairing') + failures(h, 'digits')).toBe(0);
  });
});

describe('[F01] star in a digit entry', () => {
  it('[F01] reaches the pairing dialog in the code entry alone, once each time, with the call’s session', async () => {
    const call = await newCall();
    const { h, pairing } = call;
    const restarted = (where: string, steps: readonly string[]): void => {
      h.flow.digitsRestarted?.(h.view());
      expect(freshSteps(pairing), where).toEqual(steps);
    };
    expect('digitsRestarted' in h.flow, 'the flow takes the report').toBe(true);
    restarted('at the welcome', []);
    await intoCodeEntry(call);
    freshSteps(pairing);
    h.press('*');
    expect(freshSteps(pairing), 'the key itself, in an empty entry').toEqual(['restarted']);
    h.press('12*');
    expect(freshSteps(pairing), 'the key itself, after two digits').toEqual(['restarted']);
    const [first, ...rest] = pairing.sessions;
    expect(rest.every((session) => session === first)).toBe(true);

    pairing.onAct = () => WAIT;
    h.press('123456');
    await h.settle();
    expect(freshSteps(pairing)).toEqual(['code']);
    restarted('in the readback', []);
    h.press('1');
    await h.settle();
    freshSteps(pairing);
    restarted('in the wait', []);
    pairing.onHeard = () => LINKED;
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'pairingLinked' } });
    await h.settle();
    freshSteps(pairing);
    restarted('in the linked call', []);
    h.hangUp();
    await h.settle();
    freshSteps(pairing);
    restarted('once the call is over', []);
    expect(failures(h, 'pairing') + failures(h, 'digits')).toBe(0);
  });

  it('[F01] star in a quantity entry of the linked call does not reach the pairing dialog', async () => {
    const { h, pairing } = await newCall({ start: 'linked' });
    pairing.onStart = () => LINKED;
    h.press('2');
    await h.settle();
    h.press('#11');
    expect(h.inputMode()).toBe('quantityDigits');
    freshSteps(pairing);
    h.press('1*');
    await h.settle();
    expect(freshSteps(pairing)).toEqual([]);
    expect(h.inputMode(), 'the entry goes on').toBe('quantityDigits');
    expect(failures(h, 'pairing') + failures(h, 'digits')).toBe(0);
  });
});

describe('[F01] the welcome menu as the call enters the staffed path', () => {
  it('[F01] entering the code entry, the readback and the wait tells the welcome menu each time; no repeat and no goodbye follow while the call is on the path; a step back to the welcome offers the choices again after its reason, and 2 then enters the path again', async () => {
    const call = await newCall();
    const { h, pairing } = call;
    await intoCodeEntry(call);
    expect(h.freshCalls(), '2 at the welcome').toEqual([
      'welcome.act',
      'welcome.staffedPathEntered',
    ]);
    await h.settle(WELCOME_TO_GOODBYE_MS * 2);
    expect(h.fresh(), 'on the path, as long as the welcome would take to say goodbye').toEqual([]);
    expect(h.types()).not.toContain('end');

    pairing.onAct = () => WAIT;
    h.press('123456');
    await h.settle();
    expect(h.fresh(), 'the code').toEqual([READBACK]);
    expect(h.freshCalls(), 'into the readback').toEqual(['welcome.staffedPathEntered']);
    h.press('1');
    await h.settle();
    expect(h.freshCalls(), 'into the wait').toEqual(['welcome.staffedPathEntered']);

    pairing.onHeard = () => ({ kind: 'welcome', reason: NOT_COMPLETED });
    h.fakes.pairing.deliver({
      kind: 'announcement',
      announcement: { kind: 'pairingNotCompleted' },
    });
    await h.settle();
    expect(h.freshCalls(), 'back to the welcome').toEqual(['welcome.offerAgain']);
    expect(h.fresh(), 'what the welcome says').toEqual([NOT_COMPLETED, welcomeChoices()]);
    expect(h.inputMode()).toBe('menu');

    pairing.onCode = says(READBACK, LINKED);
    await intoCodeEntry(call);
    expect(h.freshCalls(), '2 again').toEqual(['welcome.act', 'welcome.staffedPathEntered']);
    h.press('123456');
    await h.settle();
    // The linked call stops the welcome menu; it is no step of the staffed path.
    expect(h.freshCalls(), 'into the linked call').toEqual(['welcome.stop', 'alerts.start']);
    expect(h.fresh()).toEqual([READBACK, CONNECTED]);
  });

  it('[F01] a welcome menu that throws as the call enters the staffed path is a logged failure, and the call goes on', async () => {
    const call = await newCall({
      parts: (real) => ({
        ...real,
        welcome: {
          ...real.welcome,
          staffedPathEntered: (): never => {
            throw new Error('The welcome menu is broken.');
          },
        },
      }),
    });
    const { h, pairing } = call;
    await intoCodeEntry(call);
    expect(failures(h, 'welcome')).toBe(1);
    h.press('123456');
    await h.settle();
    expect(freshSteps(pairing)).toEqual(['start', 'code']);
    expect(h.fresh()).toEqual([READBACK]);
    expect(failures(h, 'welcome')).toBe(2);
  });
});
