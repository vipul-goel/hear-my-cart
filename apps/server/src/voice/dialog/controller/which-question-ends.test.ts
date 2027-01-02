import { describe, expect, it } from 'vitest';

import type { IntentProvider } from '../../../ai/index.js';
import { createResolver } from '../resolve/index.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * A question that the call asked back ends with a confirmation (docs/FEATURES.md, F04 and F05;
 * docs/TEST_PLAN.md, T04 and T06). After "Add a coffee." the call asks which coffee is meant. As soon
 * as a confirmation is opened after that, by words or by keys, the question is over, whatever becomes
 * of the confirmation: "The filter one." said afterwards is no answer to it and drafts nothing. A
 * question asked anew can be answered again.
 *
 * The bill has tea and bread, and no coffee; the store sells instant coffee and filter coffee. For
 * "The filter one." the model always proposes the addition of one filter coffee. Those words ask for
 * nothing by themselves, so the proposal is read back only while the question is open: what the
 * caller hears for them tells whether it still is.
 */

const NO_COFFEE = [
  { sku: 'TEA', quantity: 1 },
  { sku: 'BRD', quantity: 1 },
] as const;

const WHICH_COFFEE = 'Which coffee do you mean: instant coffee or filter coffee?';
const ADDS_FILTER =
  'Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? Please say yes to send it, or no to cancel it.';
const REMOVES_TEA =
  'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const SAY_AGAIN = "Sorry, I didn't catch that. Please say it again.";
const CHOICE = 'The filter one.';
/** The keypad menu, its first item, which is the tea, and its removal. */
const REMOVAL_BY_KEYS = '#12';

interface Call {
  readonly h: ConversationHarness;
  /** How many times the resolver was told that its task has ended. */
  readonly ended: () => number;
}

/**
 * The provider of the call, which for "The filter one." proposes the addition of one filter coffee,
 * under the reference that the request itself gives that item. Every other utterance goes to the
 * provider of the call.
 */
function proposingTheFilterOne(inner: IntentProvider): IntentProvider {
  return {
    provider: inner.provider,
    propose(context, signal) {
      const filter = (context.storeItems ?? []).find(({ label }) =>
        label.toLowerCase().startsWith('filter'),
      );
      if (context.utterance !== CHOICE || filter === undefined) {
        return inner.propose(context, signal);
      }
      return Promise.resolve({
        ok: true,
        intent: { kind: 'addDraft', ref: filter.ref, quantity: 1 },
      });
    },
  };
}

/**
 * A staffed call whose resolver asks that provider, and counts how often it is told that its task
 * has ended.
 */
async function call(): Promise<Call> {
  let ended = 0;
  const h = await staffedCall({
    lines: NO_COFFEE,
    parts: (real, deps) => {
      const resolver = createResolver({
        ...deps,
        intents: proposingTheFilterOne(deps.intents),
      });
      return {
        ...real,
        resolver: {
          ...resolver,
          endTask: () => {
            ended += 1;
            resolver.endTask?.();
          },
        },
      };
    },
  });
  return { h, ended: () => ended };
}

/** The words are said, and the call answers them. */
async function says(h: ConversationHarness, words: string): Promise<string[]> {
  h.fresh();
  h.speak(words);
  await h.settle();
  return h.fresh();
}

/** The keys are pressed, and the call answers them. */
async function presses(h: ConversationHarness, keys: string): Promise<string[]> {
  h.fresh();
  h.press(keys);
  await h.settle();
  return h.fresh();
}

/** "Add a coffee.", which the model leaves without its item: the call asks which coffee. */
async function asksWhich(h: ConversationHarness): Promise<void> {
  h.intents.script('Add a coffee.', {
    kind: 'intent',
    intent: { kind: 'clarify', change: 'item' },
  });
  expect(await says(h, 'Add a coffee.')).toEqual([WHICH_COFFEE]);
}

/** "The filter one.", for which the model proposes the addition of one filter coffee. */
function choosesFilter(h: ConversationHarness): Promise<string[]> {
  return says(h, CHOICE);
}

/** What waits for an answer at the consent gate: a request, an offer to withdraw, or nothing. */
const waiting = (h: ConversationHarness): string | null =>
  h.callSession.gate.pending()?.subject.kind ?? null;

/** No line of the call has offered to add the filter coffee. */
function neverOffered(h: ConversationHarness): void {
  expect(h.said()).not.toContain(ADDS_FILTER);
}

describe('[T04] the question which item is to be added ends with a confirmation', () => {
  it('[T04] with nothing opened since the question, the answer is read back as the addition that the model proposes', async () => {
    const { h } = await call();
    await asksWhich(h);
    expect(await choosesFilter(h)).toEqual([ADDS_FILTER]);
    expect(waiting(h)).toBe('draft');
    expect(h.fakes.request.open(), 'nothing is sent by the answer').toBeNull();
  });

  it('[T06] with no question asked, the same words and the same proposal draft nothing', async () => {
    const { h } = await call();
    expect(await choosesFilter(h)).toEqual([SAY_AGAIN]);
    expect(waiting(h)).toBeNull();
    neverOffered(h);
  });

  it('[T06] while the question is open, the same words draft nothing when the model proposes no addition', async () => {
    const { h } = await call();
    await asksWhich(h);
    h.intents.script('Filter coffee.', { kind: 'intent', intent: { kind: 'clarify' } });
    expect(await says(h, 'Filter coffee.')).toEqual([SAY_AGAIN]);
    expect(waiting(h)).toBeNull();
    // The question stays open.
    expect(await choosesFilter(h)).toEqual([ADDS_FILTER]);
  });

  it('[T04] a request drafted by keys ends it, also when that request is cancelled', async () => {
    const { h, ended } = await call();
    await asksWhich(h);
    expect(await presses(h, REMOVAL_BY_KEYS)).toContain(REMOVES_TEA);
    expect(waiting(h)).toBe('draft');
    expect(ended(), 'the resolver was told as the request was read back').toBe(1);

    expect(await presses(h, '2')).toEqual([CANCELLED]);
    expect(await choosesFilter(h)).toEqual([SAY_AGAIN]);
    expect(waiting(h)).toBeNull();
    neverOffered(h);
  });

  it('[T04] a request drafted by keys ends it, also when that request is sent', async () => {
    const { h } = await call();
    await asksWhich(h);
    await presses(h, REMOVAL_BY_KEYS);
    await h.armReadback();
    await presses(h, '1');
    expect(h.fakes.request.open(), 'the removal is sent').not.toBeNull();

    expect(await choosesFilter(h)).not.toContain(ADDS_FILTER);
    expect(waiting(h)).toBeNull();
    neverOffered(h);
  });

  it('[T04] a request read back for other words ends it, also when the caller says no to it', async () => {
    const { h } = await call();
    await asksWhich(h);
    // The built-in rules of the mock provider read these words as the removal of the tea.
    expect(await says(h, 'Remove the tea.')).toEqual([REMOVES_TEA]);
    expect(waiting(h)).toBe('draft');

    await presses(h, '2');
    expect(await choosesFilter(h)).toEqual([SAY_AGAIN]);
    expect(waiting(h)).toBeNull();
    neverOffered(h);
  });

  it('[T04] the same question asked anew afterwards can be answered again', async () => {
    const { h } = await call();
    await asksWhich(h);
    await presses(h, REMOVAL_BY_KEYS);
    expect(await presses(h, '2')).toEqual([CANCELLED]);

    await asksWhich(h);
    expect(await choosesFilter(h)).toEqual([ADDS_FILTER]);
    expect(waiting(h)).toBe('draft');
  });

  it('[T06] the resolver is told once for each confirmation that is opened: not when the same one is read again, and not before it was handed any words', async () => {
    const keysOnly = await call();
    await presses(keysOnly.h, REMOVAL_BY_KEYS);
    expect(waiting(keysOnly.h)).toBe('draft');
    expect(keysOnly.ended(), 'a resolver that was asked nothing has no question').toBe(0);

    const { h, ended } = await call();
    await asksWhich(h);
    await presses(h, REMOVAL_BY_KEYS);
    expect(ended()).toBe(1);
    await h.armReadback();
    await presses(h, '7');
    expect(waiting(h)).toBe('draft');
    expect(ended(), 'the same confirmation, read again').toBe(1);
  });

  it('[T06] an offer to withdraw an open request is a confirmation too', async () => {
    const { h, ended } = await call();
    await presses(h, REMOVAL_BY_KEYS);
    await h.armReadback();
    await presses(h, '1');
    expect(h.fakes.request.open()).not.toBeNull();
    // Words are handed to the resolver, so that it may have asked something back.
    await choosesFilter(h);
    const before = ended();

    await presses(h, '6');
    expect(waiting(h)).toBe('withdrawal');
    expect(ended() - before, 'told as the offer was opened').toBe(1);
    await presses(h, '2');
    expect(h.fakes.request.open(), 'the request stays open').not.toBeNull();
    neverOffered(h);
  });
});
