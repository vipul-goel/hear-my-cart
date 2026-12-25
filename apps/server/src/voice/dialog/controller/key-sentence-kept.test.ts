import { describe, expect, it } from 'vitest';

import { withdrawOffer } from '../../templates/readback/index.js';
import type { ConversationParts } from './index.js';
import type { KeyPlaces } from './key-places.js';
import {
  COFFEE,
  hearToTheEnd,
  lineOf,
  pressKey,
  saidWithin,
  sayWords,
  wordsResolver,
} from './key-lines-support.js';
import { coffeeRemoval, openNow, receive } from './key-sentence-support.js';
import { BY_SEVEN, isReadback, sendHeard, type Call } from './menu-repeat-support.js';
import { soloCall, type ConversationHarness } from './test-support.js';

/*
 * The line for a 2 at the offer to withdraw a request in a solo demo (docs/FEATURES.md, F06 "Solo
 * mode" and F08), when the object that says whether the call is still where 9 works fails. Nothing
 * says then that 9 reaches the simulated cashier, so the line is said without the sentence that names
 * it. The 2 counts as ever: the request is kept and still open, and 9 has it reviewed.
 */

const RECEIVED_ALONE = 'The simulated cashier received your request.';
const NAMES_NINE = 'Press 9 to have them review it.';
const KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';

const failed = (): never => {
  throw new Error('The key places failed.');
};

/** One way the key places fail, at every use of it. Null: they work. */
interface Fault {
  readonly how: string;
  readonly places: Partial<Pick<KeyPlaces, 'line' | 'statusView'>> | null;
}

const FAULTS: readonly Fault[] = [
  { how: 'the place of a line cannot be taken', places: { line: failed } },
  { how: 'the check of a line fails as the line is sent', places: { line: () => failed } },
  { how: 'the session cannot be wrapped for the draft dialog', places: { statusView: failed } },
  {
    how: 'no place can be taken and the session cannot be wrapped',
    places: { line: failed, statusView: failed },
  },
];
const NO_FAULT: Fault = { how: 'the key places as they are', places: null };

/** A solo call whose request was received by the simulated cashier, the receipt heard. */
async function received({ places }: Fault): Promise<Call & { readonly h: ConversationHarness }> {
  const resolver = wordsResolver();
  const parts = (real: ConversationParts): ConversationParts => {
    if (real.keyPlaces === undefined) throw new Error('expected the key places of the call');
    return { ...real, resolver, keyPlaces: { ...real.keyPlaces, ...places } };
  };
  const h = await soloCall({ parts });
  resolver.next = coffeeRemoval(h);
  isReadback(h, await sayWords(h, 'Remove the coffee.'));
  await sendHeard(h);
  receive(h);
  expect(await saidWithin(h, 0), 'the receipt').toHaveLength(1);
  h.tracker.finish();
  return { h, resolver, mode: 'solo' };
}

/** What the call asked of the request and of the simulated cashier since `mark`. */
function askedSince(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls
    .slice(mark)
    .map(({ method }) => method)
    .filter((method) =>
      ['request.submit', 'request.withdraw', 'session.soloSignal'].includes(method),
    );
}

const PRESSES = [
  { when: 'once the offer was heard', heard: true },
  { when: 'while the offer is being read', heard: false },
] as const;

describe('[F06][F08] the line for a 2 at the offer to withdraw, when it cannot be told that 9 works', () => {
  for (const fault of [...FAULTS, NO_FAULT]) {
    const line = fault.places === null ? `${KEPT} ${NAMES_NINE}` : KEPT;
    const named = fault.places === null ? 'with' : 'without';
    it.each(PRESSES)(
      `[F06][F08] solo call, ${fault.how}: 2 $when keeps the request, which is still open, and its line is said ${named} the sentence that names 9, also said again by 7; 9 then reaches the simulated cashier once`,
      async ({ heard }) => {
        const c = await received(fault);
        const { h } = c;
        const { requestId } = openNow(h);
        const mark = h.fakes.calls.length;
        expect(await pressKey(h, '6'), 'the status, then the offer').toEqual([
          RECEIVED_ALONE,
          withdrawOffer(lineOf(h, COFFEE).item),
        ]);
        if (heard) await hearToTheEnd(h);

        expect(await pressKey(h, '2'), 'what the 2 says').toEqual([line]);
        expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
        expect(openNow(h), 'the request').toMatchObject({ requestId, status: 'DELIVERED' });
        expect(await BY_SEVEN.ask(c), 'what 7 says').toEqual([line]);
        expect(askedSince(h, mark), 'nothing sent, withdrawn or reviewed').toEqual([]);

        await pressKey(h, '9');
        expect(askedSince(h, mark), 'what the 9 asks for').toEqual(['session.soloSignal']);
      },
    );
  }
});
