import type { RequestKind, Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../src/services/requests/test-support.js';
import type { DtmfKey } from '../../../../src/voice/twilio/types.js';
import {
  SPEECH_DRAIN_MS,
  arm,
  createCalls,
  createDialogHarness,
  draftsMade,
  expectKeysNamed,
  expectNothingSent,
  expectOneRequest,
  expectReadback,
  keyNamed,
  lineOf,
  pendingOf,
  press,
  quantityChange,
  readbackText,
  spokenAfter,
  spokenNameOf,
  wait,
  type ModelBehaviour,
} from '../draft/dialog-harness.js';
import { wholeWords } from '../queries/spoken.js';
import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';

/*
 * The guided request menu, the keypad path to a change (docs/FEATURES.md, sections 6.2 and 6.4;
 * docs/TEST_PLAN.md, T12): `#` opens it at the first item on the bill, 1 chooses, 2 moves to the
 * next item and from the last back to the first, 0 goes back one level, then 1 quantity, 2 remove,
 * 3 price review or 4 discount review. A quantity is digits then `#`. Every change still goes to
 * the readback and needs a fresh 1. None of it needs the language model.
 *
 * The sample basket is, in register order: instant coffee 2, rice 1, bread 1, tea 1.
 */

/** The sample basket with rice first, so that 2 is needed to reach instant coffee. */
const COFFEE_SECOND: readonly FakeLineSeed[] = [
  { sku: 'RIC', quantity: 1 },
  { sku: 'COF-I', quantity: 2 },
  { sku: 'BRD', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

/** Opens the menu at instant coffee on the sample basket, chooses it, and chooses quantity. */
const COFFEE_QUANTITY_ENTRY: readonly DtmfKey[] = ['#', '1', '1'];

describe('[T12] the keypad path to a change', () => {
  it.each<ModelBehaviour>(['timeout', 'malformed'])(
    '[T12] keypad only: the hash key, 2 to instant coffee, 1, 1, then 1 and the hash key, the readback, and a fresh 1 sends one request, with no model call while the model gives %s (EC-PAUSE-12)',
    (model) => {
      const h = createDialogHarness({ lines: COFFEE_SECOND, model });
      const opened = spokenAfter(h, () => {
        press(h, '#');
      });
      expect(opened, 'the menu opens at the first item').toMatch(
        wholeWords(spokenNameOf(h.fake, 'RIC')),
      );
      const next = spokenAfter(h, () => {
        press(h, '2');
      });
      expect(next, '2 offers the next item').toMatch(wholeWords(spokenNameOf(h.fake, 'COF-I')));

      press(h, '1', '1', '1', '#');
      expectReadback(readbackText(h), {
        item: spokenNameOf(h.fake, 'COF-I'),
        counts: ['two', 'one'],
      });
      press(h, '1');
      expectNothingSent(h, 'a 1 during the readback sends nothing');
      arm(h);
      press(h, '1');
      expectOneRequest(h, {
        lineId: lineOf(h.fake, 'COF-I').lineId,
        kind: 'setQuantity',
        proposedQuantity: 1,
      });
      expect(h.intents.calls, 'no model call').toBe(0);
    },
  );

  it('[T12] 0 then the hash key gives a removal readback (EC-PAUSE-14)', () => {
    const h = createDialogHarness();
    press(h, ...COFFEE_QUANTITY_ENTRY, '0', '#');
    const drafts = draftsMade(h.fake);
    expect(drafts.map((made) => [made.draft.lineId, made.draft.kind])).toEqual([
      [lineOf(h.fake, 'COF-I').lineId, 'remove'],
    ]);
    expect(pendingOf(h).subject).toEqual({ kind: 'draft', draftId: drafts[0]?.draft.draftId });
    expectReadback(readbackText(h), { item: spokenNameOf(h.fake, 'COF-I'), counts: ['two'] });
  });

  it('[T12] the current quantity then the hash key gives a no-change message, no draft and no card (EC-PAUSE-15)', () => {
    const h = createDialogHarness();
    press(h, ...COFFEE_QUANTITY_ENTRY);
    const spoken = spokenAfter(h, () => {
      press(h, '2', '#');
    });
    expect(spoken.trim(), 'the caller is told there is no change').not.toBe('');
    expect(draftsMade(h.fake), 'no draft').toEqual([]);
    expect(h.session.gate.pending(), 'nothing is read back').toBeNull();
    press(h, '1');
    wait(h, SPEECH_DRAIN_MS);
    press(h, '1');
    expectNothingSent(h);
  });

  it.each<{ readonly entry: string; readonly keys: readonly DtmfKey[] }>([
    { entry: 'a value above 99', keys: ['1', '0', '0', '#'] },
    { entry: 'the hash key alone', keys: ['#'] },
  ])(
    '[T12] $entry in the quantity entry prompts again, and a valid quantity then gives the readback (EC-PAUSE-16, EC-PAUSE-17)',
    ({ keys }) => {
      const h = createDialogHarness();
      press(h, ...COFFEE_QUANTITY_ENTRY);
      const steps = h.flow.steps.length;
      const spoken = spokenAfter(h, () => {
        press(h, ...keys);
      });
      expect(spoken.trim(), 'the caller is prompted again').not.toBe('');
      expect(h.flow.steps.slice(steps), 'the quantity entry is open again').toEqual([
        { kind: 'menu', context: 'guidedQuantity' },
      ]);
      expect(draftsMade(h.fake), 'no draft').toEqual([]);
      expect(h.session.gate.pending(), 'nothing is read back').toBeNull();

      press(h, '1', '#');
      expectReadback(readbackText(h), {
        item: spokenNameOf(h.fake, 'COF-I'),
        counts: ['two', 'one'],
      });
    },
  );

  it('[T12] in the quantity entry, 3 and 5 are digits of the quantity, not hotkeys (EC-PAUSE-18)', () => {
    const h = createDialogHarness();
    press(h, ...COFFEE_QUANTITY_ENTRY);
    const keys = h.flow.keys.length;
    press(h, '3', '5', '#');
    expect(h.flow.keys.slice(keys), 'no key reached the call as a hotkey').toEqual([]);
    expect(createCalls(h.fake).map((call) => call.proposal)).toEqual([
      { kind: 'setQuantity', quantity: 35 },
    ]);
    expectReadback(readbackText(h), { item: spokenNameOf(h.fake, 'COF-I'), counts: ['two'] });
  });

  it('[T12] 2 at the last item returns to the first item and says so (EC-PAUSE-24)', () => {
    const h = createDialogHarness();
    press(h, '#', '2', '2');
    const last = spokenAfter(h, () => {
      press(h, '2');
    });
    expect(last).toMatch(wholeWords(spokenNameOf(h.fake, 'TEA')));
    const wrapped = spokenAfter(h, () => {
      press(h, '2');
    });
    expect(wrapped, 'back at the first item').toMatch(wholeWords(spokenNameOf(h.fake, 'COF-I')));
    expect(wrapped, 'and the caller is told so').toMatch(/\b(?:first|start|beginning|top)\b/i);

    press(h, '1', '2');
    expect(draftsMade(h.fake).map((made) => [made.draft.lineId, made.draft.kind])).toEqual([
      [lineOf(h.fake, 'COF-I').lineId, 'remove'],
    ]);
  });

  it('[T12] 0 goes back one level: from the action menu to the item list, and from the item list out of the menu (EC-PAUSE-20)', () => {
    const h = createDialogHarness();
    press(h, '#', '1', '0', '0');
    expect(h.flow.steps).toEqual([
      { kind: 'menu', context: 'guidedItems' },
      { kind: 'menu', context: 'guidedAction' },
      { kind: 'menu', context: 'guidedItems' },
      { kind: 'closed' },
    ]);
    expect(h.flow.context).toBe('linked');
    expect(draftsMade(h.fake)).toEqual([]);
  });

  it('[T12] each guided menu says its keys (EC-PAUSE-21)', () => {
    const h = createDialogHarness();
    const items = spokenAfter(h, () => {
      press(h, '#');
    });
    expectKeysNamed(items, ['1', '2', '0'], 'the item list');
    const actions = spokenAfter(h, () => {
      press(h, '1');
    });
    expectKeysNamed(actions, ['1', '2', '3', '4'], 'the action menu');
    const quantity = spokenAfter(h, () => {
      press(h, '1');
    });
    expectKeysNamed(quantity, ['#'], 'the quantity prompt');
  });
});

interface KindCase {
  readonly name: string;
  readonly keys: readonly DtmfKey[];
  readonly sku: Sku;
  readonly kind: RequestKind;
  readonly counts: readonly string[];
  /** For a review, the word that names its exact type in the readback (EC-CONS-22). */
  readonly review: RegExp | null;
}

const KINDS: readonly KindCase[] = [
  {
    name: 'quantity',
    keys: ['#', '1', '1', '1', '#'],
    sku: 'COF-I',
    kind: 'setQuantity',
    counts: ['two', 'one'],
    review: null,
  },
  {
    name: 'removal',
    keys: ['#', '2', '2', '1', '2'],
    sku: 'BRD',
    kind: 'remove',
    counts: ['one'],
    review: null,
  },
  {
    name: 'price review',
    keys: ['#', '2', '1', '3'],
    sku: 'RIC',
    kind: 'priceReview',
    counts: [],
    review: /\bprice/i,
  },
  {
    name: 'discount review',
    keys: ['#', '2', '1', '4'],
    sku: 'RIC',
    kind: 'discountReview',
    counts: [],
    review: /\bdiscount/i,
  },
];

describe('[F04] the four request kinds by keypad', () => {
  it.each(KINDS)(
    '[F04] a $name by keypad gives its readback for that item, and a fresh 1 sends it (EC-PAUSE-13, EC-PAUSE-19, EC-CONS-22)',
    ({ keys, sku, kind, counts, review }) => {
      const h = createDialogHarness({ model: 'timeout' });
      press(h, ...keys);
      const line = lineOf(h.fake, sku);
      expect(draftsMade(h.fake).map((made) => [made.draft.lineId, made.draft.kind])).toEqual([
        [line.lineId, kind],
      ]);
      const readback = readbackText(h);
      expectReadback(readback, { item: spokenNameOf(h.fake, sku), counts });
      if (review !== null) expect(readback, 'the readback names the review type').toMatch(review);
      arm(h);
      press(h, '1');
      const [request] = h.fake.requests.sent().map(lineChange);
      expect(h.fake.requests.sent()).toHaveLength(1);
      expect([request?.lineId, request?.kind]).toEqual([line.lineId, kind]);
      expect(h.intents.calls, 'no model call').toBe(0);
    },
  );
});

describe('[F05] the keypad path while a request is open', () => {
  it('[F05] while a request is open, a change by keypad gives no draft and the caller hears that 6 gives its status', () => {
    const h = createDialogHarness({ propose: (fake) => quantityChange(fake, 'COF-I', 1) });
    arm(h);
    press(h, '1');
    expect(h.fake.requests.sent()).toHaveLength(1);
    wait(h, SPEECH_DRAIN_MS);
    const drafts = draftsMade(h.fake).length;

    const spoken = spokenAfter(h, () => {
      press(h, '#', '1', '2');
    });
    expect(draftsMade(h.fake), 'no draft').toHaveLength(drafts);
    expect(h.session.gate.pending(), 'nothing is read back').toBeNull();
    expect(spoken, 'the caller is told that 6 gives the status').toMatch(keyNamed('6'));
    expect(h.fake.requests.sent(), 'still one request').toHaveLength(1);
  });
});
