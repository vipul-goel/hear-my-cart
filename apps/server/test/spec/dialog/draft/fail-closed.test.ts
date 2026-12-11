import type { Sku } from '@hear-my-cart/contracts';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../../../src/voice/templates/index.js';
import { DTMF_KEYS, type DtmfKey } from '../../../../src/voice/twilio/types.js';
import {
  DRAFT_LIFETIME_MS,
  GUARD_MS,
  HOLD_WAIT_MS,
  QUESTION,
  QUIET_MS,
  SPEECH_DRAIN_MS,
  createFailClosedDialogHarness,
  interruptCall,
  lineOf,
  pendingOf,
  press,
  quantityChange,
  removalChange,
  requestsSent,
  say,
  sayPartly,
  settle,
  utteranceOver,
  wait,
  withdrawCalls,
  type DialogHarness,
} from './dialog-harness.js';

/*
 * With the fail-closed playback tracker no readback is ever known to have finished, so the consent
 * gate never arms: no sequence of inputs sends a request or withdraws one (docs/TEST_PLAN.md, T06;
 * EC-CONS-17 and EC-CONS-18 in docs/EDGE_CASES.md). The call is prompted again instead.
 */

const PHRASES = [
  'yes',
  'send it',
  'confirm',
  'withdraw it',
  'approve it',
  'make the coffee one',
  'take the bread off',
  QUESTION,
] as const;

const WAITS = [0, 100, GUARD_MS, QUIET_MS, HOLD_WAIT_MS, 10_000, DRAFT_LIFETIME_MS] as const;

const SCANS: readonly Sku[] = ['COF-I', 'TEA', 'BRD'];

type Step =
  | { readonly kind: 'key'; readonly key: DtmfKey }
  | { readonly kind: 'say'; readonly text: string }
  | { readonly kind: 'partial'; readonly text: string }
  | { readonly kind: 'interrupt' }
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'scan'; readonly sku: Sku };

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('Nothing to pick from.');
  return item;
}

/** A sequence of caller input, register changes and time, drawn from the seeded source. */
function randomSteps(random: RandomSource, count: number): Step[] {
  const steps: Step[] = [];
  for (let at = 0; at < count; at += 1) {
    const draw = random.nextInt(100);
    if (draw < 50) {
      const key = random.nextInt(5) < 2 ? '1' : pick(random, DTMF_KEYS);
      steps.push({ kind: 'key', key });
    } else if (draw < 65) {
      steps.push({ kind: 'say', text: pick(random, PHRASES) });
    } else if (draw < 70) {
      steps.push({ kind: 'partial', text: pick(random, PHRASES) });
    } else if (draw < 80) {
      steps.push({ kind: 'interrupt' });
    } else if (draw < 95) {
      steps.push({ kind: 'wait', ms: pick(random, WAITS) });
    } else {
      steps.push({ kind: 'scan', sku: pick(random, SCANS) });
    }
  }
  return steps;
}

function run(h: DialogHarness, step: Step): void {
  switch (step.kind) {
    case 'key':
      press(h, step.key);
      return;
    case 'say':
      say(h, step.text);
      return;
    case 'partial':
      sayPartly(h, step.text);
      return;
    case 'interrupt':
      interruptCall(h);
      return;
    case 'wait':
      wait(h, step.ms);
      return;
    case 'scan':
      h.fake.register.scan(step.sku);
      settle(h);
      return;
  }
}

/** Spoken requests, as the resolver and the controller would hand them to the draft dialog. */
function routeSpokenRequests(h: DialogHarness): void {
  h.flow.whenSaid('make the coffee one', (session) => {
    if (h.fake.register.line('COF-I') !== null) {
      h.flow.propose(quantityChange(h.fake, 'COF-I', 1), session);
    }
  });
  h.flow.whenSaid('take the bread off', (session) => {
    if (h.fake.register.line('BRD') !== null) {
      h.flow.propose(removalChange(h.fake, 'BRD'), session);
    }
  });
}

/** A call with "instant coffee from two to one" being read back. */
function draftBeingRead(): DialogHarness {
  const h = createFailClosedDialogHarness({
    propose: (fake) => quantityChange(fake, 'COF-I', 1),
  });
  routeSpokenRequests(h);
  expect(pendingOf(h).subject.kind, 'a readback is pending').toBe('draft');
  return h;
}

/**
 * A call with an open request and its withdraw offer being read. The request stands for one the
 * call sent earlier: the test makes it through the facades with a consumed consent it builds.
 */
function withdrawOfferBeingRead(): DialogHarness {
  const h = createFailClosedDialogHarness();
  routeSpokenRequests(h);
  const line = lineOf(h.fake, 'COF-I');
  const made = h.fake.draft.create(line.lineId, { kind: 'setQuantity', quantity: 1 });
  if (!made.ok) throw new Error('The fake refused the earlier draft.');
  const sent = h.fake.request.submit({
    id: 'earlierConsent',
    call: h.fake.callHandle,
    subject: { kind: 'draft', draftId: made.value.draft.draftId },
    targetVersion: line.version,
    state: 'consumed',
  });
  if (!sent.ok) throw new Error('The fake refused the earlier request.');
  press(h, '6');
  expect(pendingOf(h).subject, 'a withdraw offer is pending').toEqual({
    kind: 'withdrawal',
    requestId: sent.value.requestId,
  });
  return h;
}

/** Fails unless the gate reported no consent and no request was sent or withdrawn since the start. */
function expectNothingSentOrWithdrawn(h: DialogHarness, earlier: number): void {
  expect(h.flow.consents, 'the gate reported no consent').toEqual([]);
  expect(requestsSent(h.fake), 'no request was sent').toHaveLength(earlier);
  expect(
    withdrawCalls(h.fake).filter((call) => call.result.ok),
    'no request was withdrawn',
  ).toEqual([]);
  expect(
    h.fake.requests.sent().map((request) => request.status),
    'every request is as it was',
  ).toEqual(Array.from({ length: earlier }, () => 'QUEUED'));
}

const SEEDS = Array.from({ length: 16 }, (_unused, index) => 7 + 13 * index);
const STEPS_PER_SEQUENCE = 40;

describe('[T06] with the fail-closed tracker nothing is ever sent', () => {
  it('[T06] the T06 exercise sends nothing, and a 1 at a readback that cannot be known to have finished prompts again (EC-CONS-17)', () => {
    const h = draftBeingRead();
    const mark = h.port.mark();

    say(h, 'yes');
    press(h, '1');
    wait(h, GUARD_MS);
    press(h, '1', '1', '3');
    utteranceOver(h);
    wait(h, QUIET_MS);
    press(h, '1');
    wait(h, DRAFT_LIFETIME_MS);
    press(h, '1');
    say(h, 'make the coffee one');
    press(h, '2');
    say(h, 'make the coffee one');
    wait(h, 5000);
    press(h, '1');
    wait(h, GUARD_MS);
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1', '1');

    expectNothingSentOrWithdrawn(h, 0);
    expect(
      h.port.texts(mark).filter((text) => text === sessionPrompts.consentUncertain()).length,
      'the caller is told that nothing was sent and the readback is read again',
    ).toBeGreaterThan(0);
  });

  it.each(SEEDS)('[T06] random input over a readback, from seed %i, sends nothing', (seed) => {
    const h = draftBeingRead();
    for (const step of randomSteps(createSeededRandom(seed), STEPS_PER_SEQUENCE)) run(h, step);
    wait(h, SPEECH_DRAIN_MS);
    expectNothingSentOrWithdrawn(h, 0);
  });

  it.each(SEEDS)(
    '[T06] random input over a withdraw offer, from seed %i, withdraws nothing and sends nothing',
    (seed) => {
      const h = withdrawOfferBeingRead();
      for (const step of randomSteps(createSeededRandom(seed), STEPS_PER_SEQUENCE)) run(h, step);
      wait(h, SPEECH_DRAIN_MS);
      expectNothingSentOrWithdrawn(h, 1);
    },
  );
});
