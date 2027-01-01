import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import { SAMPLE_LINES } from '../../../../../../tests/support/fake-facade/index.js';
import type { DraftFacts } from '../../../services/facade.js';
import { INTERRUPT, keyPress, prompt } from '../../session/playback/test-support.js';
import { BREAD, RICE, readingUnderWay, skuOf, type ReadingHarness } from './test-support.js';

/*
 * The reading of the bill after the question of a request that is about no line of the bill
 * (docs/FEATURES.md, F03 and F05). Whoever hears such a question and does not send it has heard of
 * an item that is not on the bill. The reading has nothing to tell of it, and above all not that it
 * was taken off. The draft is made directly, and the question is put by the consent gate.
 */

const ITEM = { sku: skuOf('COF-F'), variant: STANDARD_VARIANT };
const ADD_QUESTION = 'Add one packet of filter coffee to your bill? Please say yes or no.';
const ITEM_SCANNED = 'Filter coffee, two hundred grams, two hundred sixty rupees.';

function drafted<F extends DraftFacts>(made: { readonly ok: boolean; readonly value?: F }): F {
  if (made.value === undefined) throw new Error('expected a draft');
  return made.value;
}

/** The consent gate asks the question of a draft, as the draft dialog has it ask one. */
function ask(h: ReadingHarness, { draft, targetVersion }: DraftFacts, question: string): void {
  h.session.gate.begin({
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion,
    currentTargetVersion: () => h.facades.draft.targetVersion(draft.draftId),
    readback: () => question,
    expiresAt: draft.expiresAt,
  });
}

/** The ways in which a question ends without a yes. Each leaves no confirmation and no request. */
const ENDS: readonly (readonly [string, (h: ReadingHarness) => void])[] = [
  ['a no by voice', (h) => h.hear(prompt('no'))],
  ['a no by key', (h) => h.hear(keyPress('2'))],
  ['the time running out', () => undefined],
  ['an interruption, and then a no', (h) => h.hear(INTERRUPT, prompt('no'))],
  ['an interruption, and then the time running out', (h) => h.hear(INTERRUPT)],
  ['an interruption by a key that is no answer', (h) => h.hear(keyPress('5'), INTERRUPT)],
];

describe('[F05] the question of an addition that is not sent', () => {
  describe.each([
    ['as it is being read', 500],
    ['after it was heard', 12_000],
  ] as const)('[F05] %s', (_, afterMs) => {
    it.each(ENDS)('[F05] %s: the reading says nothing of that item', (__, end) => {
      const h = readingUnderWay({ lines: SAMPLE_LINES });
      const facts = drafted(h.facades.draft.createAddition(ITEM, 1));
      ask(h, facts, ADD_QUESTION);
      h.advance(afterMs);
      expect(h.fresh()).toEqual([ADD_QUESTION]);
      const from = h.lines().length;
      end(h);
      h.heardOut();

      expect(h.session.gate.pending()).toBeNull();
      expect(h.facades.request.latest()).toBeNull();
      const after = h.lines().slice(from);
      expect(after.filter(({ priority }) => priority === 'reading')).toEqual([]);
      const ofTheItem = after.map(({ text }) => text).filter((text) => /filter/iu.test(text));
      expect(ofTheItem.filter((text) => text !== ADD_QUESTION)).toEqual([]);
      expect(h.reading.over()).toBe(true);
    });
  });

  it('[F05] when the item is scanned after that, it is read as any item that comes on the bill, once', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    ask(h, drafted(h.facades.draft.createAddition(ITEM, 1)), ADD_QUESTION);
    h.advance(12_000);
    h.hear(prompt('no'));
    h.heardOut();
    h.facades.register.scan(ITEM.sku);
    const texts = h.heardOut();
    expect(texts[0]).toBe(ITEM_SCANNED);
    expect(texts.filter((text) => /filter/iu.test(text))).toEqual([ITEM_SCANNED]);
  });
});

describe('[F05] the question of a topic that is not sent', () => {
  it('[F05] about nothing of the bill: the reading has nothing to say after it', () => {
    const h = readingUnderWay({ lines: SAMPLE_LINES });
    const question = 'Ask the cashier for a bag? Please say yes or no.';
    ask(h, drafted(h.facades.draft.createTopic({ topic: 'bag', lineId: null })), question);
    h.advance(12_000);
    const from = h.lines().length;
    h.hear(prompt('no'));
    h.heardOut();
    expect(
      h
        .lines()
        .slice(from)
        .filter(({ priority }) => priority === 'reading'),
    ).toEqual([]);
  });

  it('[F05] about a line: as for a change of it, the item was heard of, so its removal is told', () => {
    const h = readingUnderWay({ lines: [{ sku: RICE, quantity: 1 }] });
    // Scanned while the call works something out, so nothing has been read of it yet.
    h.state.workingOut = true;
    const { lineId } = h.facades.register.scan(BREAD);
    const question = 'Ask the cashier about the bread? Please say yes or no.';
    ask(h, drafted(h.facades.draft.createTopic({ topic: 'itemQuestion', lineId })), question);
    h.advance(12_000);
    h.hear(prompt('no'));
    h.facades.register.setQuantity(BREAD, 0);
    h.state.workingOut = false;
    expect(h.heardOut()).toContain('Bread was taken off your bill.');
  });
});
