import type { DraftId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { waitToSpeakMs } from '../../../../../../tests/support/mock-relay-caller/speech.js';
import type { ScriptedPlaybackTracker } from '../../../../src/voice/session/index.js';
import {
  DRAFT_LIFETIME_MS,
  GUARD_MS,
  HOLD_WAIT_MS,
  QUESTION,
  QUIET_MS,
  SPEECH_DRAIN_MS,
  START_MS,
  arm,
  createDialogHarness,
  currentDraftId,
  discardCalls,
  draftsMade,
  expectNothingSent,
  expectOneRequest,
  expectReadback,
  finishReadback,
  interruptCall,
  lineOf,
  pendingOf,
  press,
  quantityChange,
  readbackInFlight,
  readbackText,
  removalChange,
  say,
  sayPartly,
  settle,
  speakOverReadbacks,
  speakUp,
  spokenAfter,
  spokenNameOf,
  submitCalls,
  textOf,
  utteranceOver,
  wait,
  type DialogHarness,
} from './dialog-harness.js';

/*
 * The consent rules of docs/FEATURES.md (F05, section 6.5) and docs/TEST_PLAN.md (T06), through the
 * draft dialog's entry points and the real consent gate, with the scripted playback tracker: the
 * test says when a readback finished playing. Nothing is ever sent without a fresh 1, or a clear yes
 * whose words came late enough after a finished readback and the guard window, with no sign that it
 * was begun before. A clear no cancels. No other speech sends, cancels or ends anything.
 */

/** The line before the question is asked again for a yes that may have come too early. */
const YES_TOO_EARLY = 'That may have come too early, so nothing was sent. Let me ask again.';
/** The same for a 1 while the caller's words are still being worked out. */
const NOT_SENT_YET = 'Nothing was sent yet. Let me ask again.';
/**
 * After the third interrupted readback, in the words of the session itself, which the stand-in flow
 * here and the keypad test flow use. The words of a whole call are held in
 * `conversation/withheld-readback.test.ts`.
 */
const READBACK_STOPPED =
  'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';

type Call = DialogHarness<ScriptedPlaybackTracker>;

/** The sample basket, with "instant coffee from two to one" handed to the draft dialog at the start. */
function coffeeToOne(): Call {
  return createDialogHarness({ propose: (fake) => quantityChange(fake, 'COF-I', 1) });
}

function coffeeName(h: Call): string {
  return spokenNameOf(h.fake, 'COF-I');
}

/** Fails unless the one request sent is "instant coffee to one". */
function expectCoffeeToOneSent(h: Call): void {
  expectOneRequest(h, {
    lineId: lineOf(h.fake, 'COF-I').lineId,
    kind: 'setQuantity',
    proposedQuantity: 1,
  });
}

/**
 * Fails unless the draft's confirmation ended for this reason, with nothing pending after, and the
 * draft was discarded for that reason and is gone.
 */
function expectDraftEnded(h: Call, draftId: DraftId, reason: 'cancelled' | 'paused'): void {
  expect(h.session.gate.pending(), 'no confirmation is pending').toBeNull();
  const endings = h.flow.endings.filter(
    (ending) =>
      ending.confirmation.subject.kind === 'draft' &&
      ending.confirmation.subject.draftId === draftId,
  );
  expect(
    endings.map((ending) => ending.reason),
    'the confirmation ended once, for that reason',
  ).toEqual([reason]);
  const discards = discardCalls(h.fake, draftId);
  expect(
    discards.filter((call) => call.discarded).map((call) => call.reason),
    'the draft was discarded once, for that reason',
  ).toEqual([reason]);
  expect(
    discards.map((call) => call.reason).filter((other) => other !== reason),
    'the draft was discarded for no other reason',
  ).toEqual([]);
  expect(h.fake.draft.current(), 'the draft is gone').toBeNull();
}

describe('[T06] the readback and its confirmation', () => {
  it('[T06] the readback names the item, says the current and proposed counts in words, asks its question and ends with how to answer it; the confirmation is bound to the call, the draft and the line version', () => {
    const h = coffeeToOne();
    const confirmation = pendingOf(h);
    expect(confirmation.call).toBe(h.fake.callHandle);
    expect(confirmation.subject).toEqual({ kind: 'draft', draftId: currentDraftId(h.fake) });
    expect(confirmation.targetVersion).toBe(lineOf(h.fake, 'COF-I').version);
    expect(confirmation.state).toBe('reading');
    expectReadback(readbackText(h), { item: coffeeName(h), counts: ['two', 'one'] });
    expectNothingSent(h);
  });
});

/** A yes that comes before it can count: how it gets there from a readback that is playing. */
const YES_TOO_SOON: readonly {
  readonly when: string;
  readonly say: (h: Call, yes: string) => void;
}[] = [
  { when: 'while the readback plays', say },
  {
    when: 'at the last moment of the guard window',
    say: (h, yes) => {
      finishReadback(h);
      wait(h, GUARD_MS - 1);
      say(h, yes);
    },
  },
  {
    when: 'begun in the guard window, said after it',
    say: (h, yes) => {
      finishReadback(h);
      speakUp(h, yes);
    },
  },
  {
    when: 'just as that window ends, start unknown',
    say: (h, yes) => {
      arm(h);
      say(h, yes);
    },
  },
];

const TWO_FORMS = ['yes', 'send it'] as const;

describe('[T06] of all speech, only a clear yes to a question heard to its end consents', () => {
  it.each(TWO_FORMS)(
    '[T06] a spoken "%s" that certainly began after the readback and its guard window sends exactly one request; the same words again, and a 1, send nothing more (EC-CONS-14)',
    (yes) => {
      const h = coffeeToOne();
      arm(h);
      wait(h, waitToSpeakMs(yes));
      expectNothingSent(h, 'the caller has not answered yet');
      speakUp(h, yes);
      expectCoffeeToOneSent(h);

      speakUp(h, yes);
      press(h, '1');
      wait(h, SPEECH_DRAIN_MS);
      expectCoffeeToOneSent(h);
      expect(h.flow.consents, 'the gate reported one consent').toHaveLength(1);
      expect(submitCalls(h.fake), 'one submit').toHaveLength(1);
    },
  );

  it.each(YES_TOO_SOON.flatMap((moment) => TWO_FORMS.map((yes) => ({ ...moment, yes }))))(
    '[T06] a spoken "$yes" $when sends nothing and ends nothing: the caller hears that it came too early and the question once more, and only a fresh 1 after that reading sends once (EC-CONS-03)',
    ({ yes, say: sayTooSoon }) => {
      const h = coffeeToOne();
      const draftId = currentDraftId(h.fake);
      const first = readbackInFlight(h);
      readbackText(h);
      const mark = h.port.mark();
      sayTooSoon(h, yes);
      expectNothingSent(h);

      const again = readbackInFlight(h);
      expect(again, 'a new reading').not.toBe(first);
      const text = textOf(h, again);
      expectReadback(text, { item: coffeeName(h), counts: ['two', 'one'] });
      expect(h.port.texts(mark), 'what the caller hears').toEqual([YES_TOO_EARLY, text]);
      expect(discardCalls(h.fake), 'the draft is not discarded').toEqual([]);
      expect(h.flow.endings, 'nothing ended').toEqual([]);
      expect(pendingOf(h).subject).toEqual({ kind: 'draft', draftId });

      press(h, '1');
      expectNothingSent(h, 'a 1 while the question is asked again');
      arm(h);
      expectNothingSent(h, 'the yes does not count later');
      press(h, '1');
      expectCoffeeToOneSent(h);
    },
  );

  it.each([
    { no: 'no', when: 'while the readback plays', armFirst: false },
    { no: 'no', when: 'after it has finished', armFirst: true },
    { no: 'cancel it', when: 'while the readback plays', armFirst: false },
    { no: 'cancel it', when: 'after it has finished', armFirst: true },
  ])(
    '[T06] a spoken "$no" $when cancels the draft, and a yes and a 1 after it send nothing (EC-CONS-10)',
    ({ no, armFirst }) => {
      const h = coffeeToOne();
      const draftId = currentDraftId(h.fake);
      if (armFirst) arm(h);
      say(h, no);
      expectDraftEnded(h, draftId, 'cancelled');
      wait(h, SPEECH_DRAIN_MS);
      speakUp(h, 'yes');
      press(h, '1');
      expectNothingSent(h);
    },
  );

  it('[T06] spoken approve, apply, close, decline and withdraw phrases, a yes with other words and a partial yes send nothing and end nothing; a fresh 1 then sends once (EC-CONS-03)', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    arm(h);
    wait(h, waitToSpeakMs('yes but not yet'));
    for (const words of [
      'approve it',
      'yes approve it',
      'apply it',
      'close it',
      'decline it',
      'withdraw it',
      'yes but not yet',
      'yes and the tea',
    ]) {
      speakUp(h, words);
      expectNothingSent(h, words);
    }
    sayPartly(h, 'yes');
    wait(h, SPEECH_DRAIN_MS);
    expectNothingSent(h);
    expect(discardCalls(h.fake), 'speech discards no draft').toEqual([]);
    expect(h.flow.endings, 'speech ends no confirmation').toEqual([]);
    const pending = pendingOf(h);
    expect(pending.subject).toEqual({ kind: 'draft', draftId });
    expect(pending.state).toBe('armed');

    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] a 1 pressed after the caller spoke, before the words were worked out, sends nothing: the caller hears that nothing was sent yet and the question once more, and only a fresh 1 after that reading sends, once (EC-CONS-25)', () => {
    const h = coffeeToOne();
    const question = readbackText(h);
    arm(h);
    h.flow.deferUnderstanding = true;
    const first = readbackInFlight(h);
    say(h, 'wait the filter one');

    const mark = h.port.mark();
    press(h, '1');
    expectNothingSent(h);
    expect(h.flow.gateKeys.at(-1)?.result).toBe('held');
    expect(h.port.texts(mark), 'what the caller hears').toEqual([NOT_SENT_YET, question]);
    expect(readbackInFlight(h), 'a new reading').not.toBe(first);
    expect(pendingOf(h).state, 'the confirmation waits for that reading').toBe('reading');

    press(h, '1');
    expectNothingSent(h, 'a 1 while the question is read again');
    arm(h);
    expectNothingSent(h, 'neither 1 counts later');
    press(h, '1');
    expectCoffeeToOneSent(h);
    expect(submitCalls(h.fake), 'one submit').toHaveLength(1);
  });

  it('[T06] once the words have been worked out, a fresh 1 sends (EC-CONS-25)', () => {
    const h = coffeeToOne();
    arm(h);
    h.flow.deferUnderstanding = true;
    say(h, QUESTION);
    h.flow.understandPending();
    press(h, '1');
    expectCoffeeToOneSent(h);
  });
});

describe('[T06] early, buffered and other keys', () => {
  it('[T06] a 1 pressed while the readback plays is discarded, sends nothing, and does not count once the gate arms (EC-CONS-01)', () => {
    const h = coffeeToOne();
    press(h, '1');
    expect(h.flow.gateKeys.map((report) => report.result)).toEqual(['discarded']);
    arm(h);
    wait(h, 10_000);
    expectNothingSent(h);

    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] a 1 inside the guard window after the readback finished sends nothing; a fresh 1 once the window has passed sends once (EC-CONS-02)', () => {
    const h = coffeeToOne();
    finishReadback(h);
    wait(h, GUARD_MS - 1);
    press(h, '1');
    expectNothingSent(h);
    expect(h.flow.gateKeys.map((report) => report.result)).toEqual(['discarded']);

    wait(h, 1);
    expect(pendingOf(h).state).toBe('armed');
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] digits pressed during the readback and delivered after it ended send nothing and act as no hotkey (EC-CONS-05)', () => {
    const h = coffeeToOne();
    finishReadback(h);
    const keysBefore = h.flow.keys.length;
    press(h, '1', '1', '3', '0', '7');
    expectNothingSent(h);
    expect(h.flow.keys.slice(keysBefore), 'no key reached the call as a hotkey').toEqual([]);
    expect(h.flow.gateKeys.map((report) => report.result)).toEqual([
      'discarded',
      'discarded',
      'discarded',
      'discarded',
      'discarded',
    ]);

    wait(h, GUARD_MS);
    expect(pendingOf(h).state).toBe('armed');
    wait(h, 5000);
    expectNothingSent(h);

    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] after the readback, digits other than 1, 2 and 7, and the hash key, do nothing and act as no hotkey (EC-CONS-12)', () => {
    const h = coffeeToOne();
    arm(h);
    const confirmation = pendingOf(h);
    const keysBefore = h.flow.keys.length;
    press(h, '0', '3', '4', '5', '6', '8', '9', '#');
    expect(h.flow.keys.slice(keysBefore), 'no key reached the call as a hotkey').toEqual([]);
    expect(h.flow.steps, 'the keypad menu did not open').toEqual([]);
    expectNothingSent(h);
    const pending = pendingOf(h);
    expect(pending.id).toBe(confirmation.id);
    expect(pending.state).toBe('armed');

    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] 7 after the readback reads it again, and only a fresh 1 after that reading has finished sends (EC-CONS-11)', () => {
    const h = coffeeToOne();
    arm(h);
    const first = readbackInFlight(h);
    press(h, '7');
    const again = readbackInFlight(h);
    expect(again).not.toBe(first);
    expectReadback(textOf(h, again), { item: coffeeName(h), counts: ['two', 'one'] });
    press(h, '1');
    expectNothingSent(h);

    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });
});

describe('[T06] a fresh 1 sends once', () => {
  it('[T06] a fresh 1 after a finished readback sends exactly one request, and a second 1 sends nothing (EC-CONS-14)', () => {
    const h = coffeeToOne();
    arm(h);
    press(h, '1');
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectCoffeeToOneSent(h);
    expect(h.flow.consents, 'the gate reported one consent').toHaveLength(1);
    expect(submitCalls(h.fake), 'one submit').toHaveLength(1);
  });

  it('[T06] a scan of another item during the readback leaves the consent valid: a fresh 1 sends once (EC-CONS-16)', () => {
    const h = coffeeToOne();
    h.fake.register.scan('TEA');
    settle(h);
    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });
});

describe('[T06] interruptions', () => {
  it('[T06] speech over the readback has it read again and keeps the draft; a 1 before the new reading has finished sends nothing (EC-CONS-09)', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    const first = readbackInFlight(h);
    wait(h, 100);
    utteranceOver(h);
    press(h, '1');
    wait(h, QUIET_MS);

    const replay = readbackInFlight(h);
    expect(replay).not.toBe(first);
    expectReadback(textOf(h, replay), { item: coffeeName(h), counts: ['two', 'one'] });
    press(h, '1');
    expectNothingSent(h);
    expect(discardCalls(h.fake), 'the draft is not discarded').toEqual([]);
    expect(h.flow.endings, 'nothing ended').toEqual([]);
    expect(currentDraftId(h.fake)).toBe(draftId);
    expect(pendingOf(h).subject).toEqual({ kind: 'draft', draftId });

    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] an interruption with no speech after it has the readback read again and keeps the draft (EC-CONS-07)', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    const first = readbackInFlight(h);
    wait(h, 100);
    interruptCall(h);
    wait(h, HOLD_WAIT_MS);

    expect(readbackInFlight(h)).not.toBe(first);
    expect(discardCalls(h.fake), 'the draft is not discarded').toEqual([]);
    expect(currentDraftId(h.fake)).toBe(draftId);

    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] after three interrupted readbacks the replays stop and the caller hears that nothing was sent; 7 then a fresh 1 sends once (EC-CONS-23, EC-CONS-24)', () => {
    const h = coffeeToOne();
    const mark = h.port.mark();
    speakOverReadbacks(h, 3);

    const stopped = pendingOf(h);
    expect(stopped.utteranceId).toBeNull();
    expect(stopped.interruptions).toBe(3);
    expect(
      h.port.texts(mark).filter((text) => text === READBACK_STOPPED),
      'the stopped line is said once',
    ).toHaveLength(1);
    wait(h, 10_000);
    expect(pendingOf(h).utteranceId, 'nothing is read again of its own accord').toBeNull();
    press(h, '1');
    expectNothingSent(h);
    expect(discardCalls(h.fake), 'the draft is not discarded').toEqual([]);

    press(h, '7');
    expectReadback(readbackText(h), { item: coffeeName(h), counts: ['two', 'one'] });
    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] after the replays stopped, 2 cancels the draft and a later 1 sends nothing', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    speakOverReadbacks(h, 3);
    press(h, '2');
    expectDraftEnded(h, draftId, 'cancelled');
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    expectNothingSent(h);
  });

  it('[T06] speech that is a new request replaces the draft, and only a fresh 1 after the new readback sends (EC-CONS-08)', () => {
    const h = coffeeToOne();
    const first = pendingOf(h);
    h.flow.whenSaid('take the bread off', (session) => {
      h.flow.propose(removalChange(h.fake, 'BRD'), session);
    });
    wait(h, 100);
    utteranceOver(h, 'take the bread off');

    expect(h.flow.endings.map((ending) => [ending.confirmation.id, ending.reason])).toEqual([
      [first.id, 'replaced'],
    ]);
    expect(pendingOf(h).subject).toEqual({ kind: 'draft', draftId: currentDraftId(h.fake) });
    expectReadback(readbackText(h), { item: spokenNameOf(h.fake, 'BRD'), counts: ['one'] });
    press(h, '1');
    expectNothingSent(h);

    arm(h);
    press(h, '1');
    expectOneRequest(h, {
      lineId: lineOf(h.fake, 'BRD').lineId,
      kind: 'remove',
      proposedQuantity: 0,
    });
  });
});

describe('[T06] how a draft ends', () => {
  it('[T06] a draft left 45 seconds without consent expires, a later 1 sends nothing, and a fresh readback can then be asked for (EC-CONS-13)', () => {
    const h = coffeeToOne();
    h.flow.whenSaid('make the coffee one', (session) => {
      h.flow.propose(quantityChange(h.fake, 'COF-I', 1), session);
    });
    arm(h);
    h.scheduler.advanceTo(START_MS + DRAFT_LIFETIME_MS);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.flow.endings.map((ending) => ending.reason)).toEqual(['expired']);
    press(h, '1');
    expectNothingSent(h);

    say(h, 'make the coffee one');
    expectReadback(readbackText(h), { item: coffeeName(h), counts: ['two', 'one'] });
    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] a fresh 1 forty-four seconds after the draft was made still sends once (EC-CONS-13)', () => {
    const h = coffeeToOne();
    arm(h);
    h.scheduler.advanceTo(START_MS + DRAFT_LIFETIME_MS - 1000);
    press(h, '1');
    expectCoffeeToOneSent(h);
  });

  it('[T06] 2 after the readback cancels the draft, and a later 1 sends nothing (EC-CONS-10)', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    arm(h);
    press(h, '2');
    expectDraftEnded(h, draftId, 'cancelled');
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectNothingSent(h);
  });

  it('[T06] 2 while the readback is still playing cancels the draft too, and a later 1 sends nothing', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    press(h, '2');
    expectDraftEnded(h, draftId, 'cancelled');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectNothingSent(h);
  });

  it.each([
    { when: 'during the readback', armFirst: false },
    { when: 'after the readback has finished', armFirst: true },
  ])(
    '[T06] pause $when ends the unsent draft, and a later 1 sends nothing (EC-PAUSE-05, EC-PAUSE-06)',
    ({ armFirst }) => {
      const h = coffeeToOne();
      const draftId = currentDraftId(h.fake);
      if (armFirst) arm(h);
      press(h, '*');
      expect(h.session.paused()).toBe(true);
      expectDraftEnded(h, draftId, 'paused');
      press(h, '1');
      press(h, '*');
      expect(h.session.paused()).toBe(false);
      press(h, '1');
      wait(h, SPEECH_DRAIN_MS);
      expectNothingSent(h);
    },
  );

  it('[T06] a change to the target line after the readback means a later 1 sends nothing (EC-CONS-15)', () => {
    const h = coffeeToOne();
    arm(h);
    h.fake.register.scan('COF-I');
    settle(h);
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectNothingSent(h);
  });
});

describe('[T06] requests that give no draft', () => {
  it('[T06] while a request is open, a new change request by voice gives no draft, and the caller hears that they can ask for its status, with no key', () => {
    const h = coffeeToOne();
    arm(h);
    press(h, '1');
    expectCoffeeToOneSent(h);
    h.flow.whenSaid('take the bread off', (session) => {
      h.flow.propose(removalChange(h.fake, 'BRD'), session);
    });
    const drafts = draftsMade(h.fake).length;

    const mark = h.port.mark();
    say(h, 'take the bread off');
    expect(h.flow.proposals.at(-1)?.ok, 'the change is refused').toBe(false);
    expect(draftsMade(h.fake), 'no draft is made').toHaveLength(drafts);
    expect(h.session.gate.pending(), 'nothing is read back').toBeNull();
    expect(h.port.texts(mark), 'the caller is told what to ask').toEqual([
      'A request is already open. You can ask for its status.',
    ]);
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    expect(h.fake.requests.sent(), 'still one request').toHaveLength(1);
  });

  it('[T06] a request to set the quantity a line already has gives no draft and no card', () => {
    const h = createDialogHarness();
    h.flow.whenSaid('make the coffee two', (session) => {
      h.flow.propose(quantityChange(h.fake, 'COF-I', 2), session);
    });
    const spoken = spokenAfter(h, () => {
      say(h, 'make the coffee two');
    });
    expect(h.flow.proposals.map((result) => result.ok)).toEqual([false]);
    expect(draftsMade(h.fake), 'no draft is made').toEqual([]);
    expect(h.session.gate.pending(), 'nothing is read back').toBeNull();
    expect(spoken.trim(), 'the caller is told there is no change').not.toBe('');
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    expectNothingSent(h);
  });
});
