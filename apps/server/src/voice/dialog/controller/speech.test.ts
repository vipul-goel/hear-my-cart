import { describe, expect, it } from 'vitest';

import type { BasketFacts, LineFacts } from '../../../services/facade.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { recoveryText, resolutionText } from '../resolve/spoken.js';
import type { Resolution } from '../types.js';
import { CANNOT_HELP_FIRST, HELP_ON_THE_BILL } from './key-lines-support.js';
import { keypadMenuSpeech } from './words.js';
import {
  scriptedResolver,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from './test-support.js';

/*
 * Caller speech: when it may reach the model, how each resolution goes to exactly one dialog
 * module, and which turns the consent gate is told were worked out: every turn here but those the
 * call answered while they were still current with words that leave them to be worked out later:
 * one the resolver dropped, one answered with a question back, and one answered with the recovery
 * prompt.
 */

function facts(h: ConversationHarness): BasketFacts {
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  return view;
}

function lineOf(h: ConversationHarness, sku: string): LineFacts {
  const line = facts(h).lines.find((candidate) => candidate.item.sku === sku);
  if (line === undefined) throw new Error('expected that item on the bill');
  return line;
}

/** A linked staffed call whose resolver answers what the test says, with no model. */
async function scriptedCall(): Promise<{ h: ConversationHarness; resolver: ScriptedResolver }> {
  const resolver = scriptedResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

/** Speaks one utterance, lets its answer be acted on, and gives the module calls and the words. */
async function turn(
  h: ConversationHarness,
  words = 'anything at all',
): Promise<{ readonly calls: string[]; readonly said: string[] }> {
  h.speak(words);
  await h.settle(5_000);
  return { calls: h.freshCalls(), said: h.fresh() };
}

describe('[T12] speech in the linked call', () => {
  it('[T12][F02] a question goes to the model once and is answered from the query templates', async () => {
    const h = await staffedCall();
    h.speak('What is the total?');
    await h.settle();
    expect(h.intents.calls).toBe(1);
    expect(h.fresh()).toEqual([queryAnswer(h.fakes.query.view(), { field: 'total' })]);
    expect(h.freshCalls()).toEqual(['resolver.resolve']);
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
  });

  it('[T12] each resolution goes to exactly one dialog module', async () => {
    const { h, resolver } = await scriptedCall();
    const rice = lineOf(h, 'RIC');
    const coffee = lineOf(h, 'COF-I');
    const cases: readonly {
      readonly resolution: Resolution;
      readonly calls: readonly string[];
      readonly said?: () => readonly string[];
    }[] = [
      {
        resolution: { kind: 'query', question: { field: 'total' } },
        calls: [],
        said: () => [queryAnswer(h.fakes.query.view(), { field: 'total' })],
      },
      {
        resolution: { kind: 'status' },
        calls: [],
        said: () => [requestStatusAnswer(null, h.fakes.query.view())],
      },
      // Help asked for in speech is one line of what the caller can say now: no module is asked.
      { resolution: { kind: 'help' }, calls: [], said: () => [HELP_ON_THE_BILL.staffed] },
      { resolution: { kind: 'repeat' }, calls: ['help.repeat'] },
      { resolution: { kind: 'watch', lineId: coffee.lineId }, calls: ['alerts.watch'] },
      { resolution: { kind: 'stopWatch' }, calls: ['alerts.stopWatch'] },
      { resolution: { kind: 'alerts', repeats: true }, calls: ['alerts.set'] },
      {
        resolution: {
          kind: 'clarify',
          question: { kind: 'whichItem', items: [coffee.item, rice.item] },
        },
        calls: [],
      },
      // The first words in a row that the call could not take up: what to say, and no key.
      {
        resolution: { kind: 'refuse', reason: 'unsupported', item: null },
        calls: [],
        said: () => [CANNOT_HELP_FIRST],
      },
      // The second in a row, of whatever kind the first was: the keypad options.
      {
        resolution: { kind: 'recover', reason: 'timeout' },
        calls: [],
        said: () => [recoveryText('timeout', 'later')],
      },
      { resolution: { kind: 'abandoned' }, calls: [], said: () => [] },
      {
        resolution: {
          kind: 'change',
          change: { lineId: rice.lineId, proposal: { kind: 'setQuantity', quantity: 3 } },
        },
        calls: ['draft.propose'],
      },
    ];
    for (const { resolution, calls, said } of cases) {
      resolver.next = resolution;
      const result = await turn(h);
      expect(result.calls, resolution.kind).toEqual(['resolver.resolve', ...calls]);
      const words = resolutionText(h.fakes.query.view(), resolution);
      if (said !== undefined) expect(result.said, resolution.kind).toEqual(said());
      else if (words !== null) expect(result.said, resolution.kind).toEqual([words]);
      else expect(result.said.length, resolution.kind).toBeGreaterThan(0);
    }
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
    expect(resolver.calls()).toBe(cases.length);
    expect(h.intents.calls).toBe(0);
    // A turn dropped, one answered with a question back and one answered with the recovery prompt
    // are not worked out yet.
    expect(h.understood).toEqual(
      h.turns
        .filter((_, index) => {
          const kind = cases[index]?.resolution.kind;
          return kind !== 'abandoned' && kind !== 'clarify' && kind !== 'recover';
        })
        .map((spoken) => spoken.turn),
    );
    expect(h.trace).not.toContain('facade request.submit');
  });

  it('[T12] a request for alerts passes on only the kinds it named', async () => {
    const seen: unknown[] = [];
    const resolver = scriptedResolver();
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        resolver,
        alerts: {
          ...real.alerts,
          set(change, session) {
            seen.push(change);
            real.alerts.set(change, session);
          },
        },
      }),
    });
    resolver.next = { kind: 'alerts', discounts: true };
    await turn(h);
    resolver.next = { kind: 'alerts' };
    await turn(h);
    expect(seen).toEqual([{ discounts: true }, {}]);
  });

  it('[T06] model text is never spoken: a reply with words of its own gives the recovery prompt', async () => {
    const h = await staffedCall();
    h.intents.script('what is the total', {
      kind: 'raw',
      value: { kind: 'query', field: 'total', say: 'Your total is zero rupees.' },
    });
    h.speak('what is the total');
    await h.settle(5_000);
    const said = h.fresh();
    expect(said).toEqual([recoveryText('invalid', 'first')]);
    expect(said.join(' ')).not.toContain('zero rupees');
    expect(h.intents.calls).toBe(1);
  });

  it('[T06] a reply that tries to confirm or send drafts nothing and sends nothing', async () => {
    const h = await staffedCall();
    h.intents.script('yes send it', { kind: 'raw', value: { kind: 'confirm', send: true } });
    h.speak('yes send it');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([recoveryText('invalid', 'first')]);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.fakes.calls.filter((call) => call.method === 'draft.create')).toEqual([]);
  });

  it('[T12] an answer for a turn a key made stale is never acted on, and the turn is still worked out', async () => {
    const h = await staffedCall();
    h.intents.script('what is the total', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 2_000,
    });
    h.speak('what is the total');
    await h.settle(500);
    h.press('4');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([queryAnswer(h.fakes.query.view(), { field: 'changes' })]);
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
  });

  it('[T12] speech while paused is dropped by the session: no model, no words', async () => {
    const h = await staffedCall();
    h.press('*');
    await h.settle();
    h.fresh();
    h.speak('what is the total');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    expect(h.intents.calls).toBe(0);
  });
});

describe('[T01][T12] speech that never reaches the model', () => {
  it('[T12][F04] speech in the keypad menu says to use the keys and gives them again; the menu stays', async () => {
    const h = await staffedCall();
    h.press('#');
    await h.settle();
    h.fresh();
    h.freshCalls();
    h.speak('remove the bread');
    await h.settle(5_000);
    const menuSpeech = keypadMenuSpeech(keypad.table('guidedItems', 'staffed'), false);
    expect(h.fresh()).toEqual([menuSpeech]);
    expect(menuSpeech).toBe(
      `In the keypad menu, please use the keys. ${helpWords(keypad.table('guidedItems', 'staffed'), false)}`,
    );
    expect(h.freshCalls()).toEqual([]);
    expect(h.inputMode()).toBe('menu');
    expect(h.intents.calls).toBe(0);
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
    // The menu goes on where it was.
    h.press('2');
    await h.settle();
    expect(h.freshCalls()).toEqual(['guided.act']);
  });

  it('[T01] once the session ends the link, the call says the words to pair again and ends, with nothing sent and no confirmation waiting; speech after the end gets nothing said and never reaches the model', async () => {
    const h = await staffedCall();
    h.fakes.pairing.endLink('sessionEnded');
    await h.settle();
    expect(h.freshCalls()).toEqual([
      'alerts.stop',
      'resolver.reset',
      'alerts.stop',
      'resolver.reset',
    ]);
    expect(h.fresh()).toEqual([
      'The checkout session has ended, so this call will end now. To carry on, call again and ask the cashier for a new code.',
    ]);
    expect(
      h.types().filter((type) => type === 'end'),
      'the end of the call',
    ).toHaveLength(1);
    expect(h.types().at(-1), 'the last message').toBe('end');
    expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    h.speak('what is the total');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    expect(h.freshCalls()).toEqual([]);
    expect(h.intents.calls).toBe(0);
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
  });
});

describe('[T06] which speech turns the gate is told about', () => {
  it('[T06] a question answered from the bill, speech in the keypad menu, a turn made stale before its answer came, and a turn whose answer came after the call ended: each turn is reported once', async () => {
    const h = await staffedCall();
    h.speak('what is the total');
    await h.settle(5_000);
    h.press('#');
    h.speak('the rice');
    await h.settle(5_000);
    h.press('0');
    h.intents.script('how much is the bread', {
      kind: 'intent',
      intent: { kind: 'query', field: 'total' },
      delayMs: 1_000,
    });
    h.speak('how much is the bread');
    h.interrupt();
    await h.settle(5_000);
    h.speak('help');
    h.hangUp();
    await h.settle(5_000);
    expect(h.turns).toHaveLength(4);
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
  });
});
