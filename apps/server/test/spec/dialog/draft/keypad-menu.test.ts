import { describe, expect, it } from 'vitest';

import {
  SPEECH_DRAIN_MS,
  arm,
  createDialogHarness,
  currentDraftId,
  discardCalls,
  expectNothingSent,
  expectOneRequest,
  lineOf,
  pendingOf,
  press,
  quantityChange,
  speakOverReadbacks,
  submitCalls,
  wait,
} from './dialog-harness.js';

/*
 * Opening the keypad menu ends a pending draft (docs/FEATURES.md, section 6.5; docs/TRD.md,
 * section 9.4). After three interrupted readbacks the replays stop and the caller is offered 7, 2
 * or the keypad menu (EC-CONS-23). The hash key then opens the menu, and the pending draft ends as
 * if the caller had pressed 2: it is recorded as cancelled, and ending it sends nothing. Before the
 * replays stop, the hash key is one of the keys a pending confirmation takes without acting on.
 */

function coffeeToOne() {
  return createDialogHarness({ propose: (fake) => quantityChange(fake, 'COF-I', 1) });
}

describe('[T06] the keypad menu after the replays stopped', () => {
  it('[T06] after three interrupted readbacks, the hash key opens the keypad menu, the draft ends as cancelled, nothing is sent, and a later 1 sends nothing', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    const confirmation = pendingOf(h);
    speakOverReadbacks(h, 3);
    expect(pendingOf(h).utteranceId, 'the replays have stopped').toBeNull();

    press(h, '#');
    expect(h.flow.steps, 'the keypad menu opened').toEqual([
      { kind: 'menu', context: 'guidedItems' },
    ]);
    expect(h.session.gate.pending(), 'no confirmation is pending').toBeNull();
    expect(
      h.flow.endings.map((ending) => [ending.confirmation.id, ending.reason]),
      'the confirmation ended once, as cancelled',
    ).toEqual([[confirmation.id, 'cancelled']]);
    expect(
      discardCalls(h.fake, draftId)
        .filter((call) => call.discarded)
        .map((call) => call.reason),
      'the draft was discarded once, as cancelled',
    ).toEqual(['cancelled']);
    expect(
      discardCalls(h.fake, draftId)
        .map((call) => call.reason)
        .filter((reason) => reason !== 'cancelled'),
      'the draft was discarded for no other reason',
    ).toEqual([]);
    expect(h.fake.draft.current(), 'the draft is gone').toBeNull();
    expectNothingSent(h);
    expect(submitCalls(h.fake), 'ending the draft submits nothing').toEqual([]);

    // The menu's own keys, then out of the menu, then the keys that would have sent the draft.
    press(h, '1');
    press(h, '0', '0');
    press(h, '7', '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectNothingSent(h);
    expect(submitCalls(h.fake), 'nothing is submitted later').toEqual([]);
  });

  it('[T06] before the replays have stopped, the hash key does not open the keypad menu and the draft stays', () => {
    const h = coffeeToOne();
    const draftId = currentDraftId(h.fake);
    speakOverReadbacks(h, 1);
    press(h, '#');
    arm(h);
    press(h, '#');

    expect(h.flow.steps, 'the keypad menu did not open').toEqual([]);
    expect(discardCalls(h.fake), 'the draft is not discarded').toEqual([]);
    expect(h.flow.endings).toEqual([]);
    expect(pendingOf(h).subject).toEqual({ kind: 'draft', draftId });

    press(h, '1');
    expectOneRequest(h, {
      lineId: lineOf(h.fake, 'COF-I').lineId,
      kind: 'setQuantity',
      proposedQuantity: 1,
    });
  });
});
