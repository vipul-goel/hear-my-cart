import { describe, expect, it } from 'vitest';

import type { LineFacts } from '../../../services/facade.js';
import { MAX_INTERRUPTED_READBACKS, REPLAY_HOLD_LIMIT_MS } from '../../session/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { keyResultText } from '../draft/spoken.js';
import { actionLine, itemLine } from '../guided/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import { HELP_IN_OTHER_WORDS } from './key-lines-support.js';
import {
  QUIET_MS,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from './test-support.js';

/*
 * Consent: a request is sent or withdrawn only from inside the draft dialog's `consented`, after
 * the consent gate's one consent: a fresh 1, as here, or a clear yes that the gate takes
 * (./spoken-answer.test.ts). Nothing else the call flow hears (a key that reaches it, any other
 * speech, a model reply) sends or withdraws anything.
 */

/** How long the gate waits before it reads an interrupted readback again. */
const HOLD_WAIT_MS = Math.max(REPLAY_HOLD_LIMIT_MS, QUIET_MS);

/** The innermost module call open at each facade step of the trace, in order. */
function enclosing(trace: readonly string[], step: string): (string | null)[] {
  const open: string[] = [];
  const found: (string | null)[] = [];
  for (const entry of trace) {
    if (entry === `facade ${step}`) found.push(open.at(-1) ?? null);
    else if (entry.startsWith('facade ')) continue;
    else if (entry.startsWith('/')) open.pop();
    else open.push(entry);
  }
  return found;
}

/** The first two items the keypad menu lists: the lines on the bill, in order. */
function onBill(h: ConversationHarness): readonly [LineFacts, LineFacts] {
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  const [first, second] = view.lines.filter((line) => line.quantity > 0);
  if (first === undefined || second === undefined) throw new Error('expected two items');
  return [first, second];
}

/** Opens the readback of a removal through the keypad menu. */
async function readbackPending(h: ConversationHarness): Promise<void> {
  h.press('#');
  h.press('1');
  h.press('2');
  await h.settle();
  expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
}

/** Interrupts the readback until the gate stops reading it again. */
async function stopReplays(h: ConversationHarness): Promise<void> {
  for (let round = 0; round < MAX_INTERRUPTED_READBACKS; round += 1) {
    await h.settle();
    h.interrupt();
    await h.settle();
    await h.settle(HOLD_WAIT_MS);
  }
  expect(h.said().at(-1)).toBe(sessionPrompts.readbackStopped());
}

describe('[T06] a request is sent or withdrawn only by consent', () => {
  it("[T06] the request is sent once, from inside the draft dialog's consented", async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    expect(enclosing(h.trace, 'request.submit')).toEqual(['draft.consented']);
    expect(h.fakes.requests.sent()).toHaveLength(1);
    expect(h.intents.calls).toBe(0);
  });

  it("[T06] a withdrawal is made once, from inside the draft dialog's consented", async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    h.press('6');
    await h.armReadback();
    h.press('1');
    await h.settle();
    expect(enclosing(h.trace, 'request.withdraw')).toEqual(['draft.consented']);
    expect(h.fakes.requests.sent()[0]?.status).toBe('WITHDRAWN');
  });

  it('[T06] a 1 that reaches the key handler sends nothing, and the readback stays pending', async () => {
    const h = await staffedCall();
    await readbackPending(h);
    const pending = h.callSession.gate.pending();
    // Keys of the confirmation handed straight to the flow, past the gate: none of them acts.
    for (const key of ['1', '2', '7'] as const) h.flow.key(key, h.view());
    await h.settle(5_000);
    expect(h.callSession.gate.pending()?.id).toBe(pending?.id);
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.fakes.calls.filter((call) => call.method === 'draft.discard')).toEqual([]);
    expect(
      h.capture.records().filter((record) => record.event === 'consentKeyNotActed'),
    ).toHaveLength(3);
  });

  it('[T06] a 1 that reaches the key handler withdraws nothing', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    h.press('6');
    await h.settle();
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    h.flow.key('1', h.view());
    h.flow.key('2', h.view());
    await h.settle(5_000);
    expect(h.trace).not.toContain('facade request.withdraw');
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    expect(h.fakes.requests.sent()[0]?.status).toBe('QUEUED');
  });

  it('[T06] a 1 in the linked call is a key with no action: nothing is sent', async () => {
    const h = await staffedCall();
    h.press('#');
    h.press('1');
    h.press('2');
    await h.armReadback();
    h.press('2');
    await h.settle();
    expect(h.callSession.gate.pending()).toBeNull();
    h.press('1');
    await h.settle(5_000);
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[T06] speech over an armed readback that is no clear yes, or a yes that cannot be told to have begun after it, never consents', async () => {
    const h = await staffedCall();
    await readbackPending(h);
    await h.armReadback();
    for (const words of ['yes', 'send it', 'one', 'press one', 'confirm']) {
      h.speak(words);
      await h.settle(5_000);
    }
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.understood).toEqual(h.turns.map((spoken) => spoken.turn));
  });

  it('[T06] star pauses during a readback: the draft ends and nothing is sent', async () => {
    const h = await staffedCall();
    await readbackPending(h);
    await h.armReadback();
    h.fresh();
    h.press('*');
    await h.settle();
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.inputMode()).toBe('conversation');
    h.press('1');
    await h.settle(5_000);
    expect(h.trace).not.toContain('facade request.submit');
  });

  it('[T06] the hash key after the replays stopped: the cancellation is said first, then the keypad menu, whose keys work from its first line', async () => {
    const h = await staffedCall();
    await readbackPending(h);
    await stopReplays(h);
    const [first, second] = onBill(h);
    const discards = (): number =>
      h.fakes.calls.filter((call) => call.method === 'draft.discard').length;
    const discardsBefore = discards();
    h.fresh();
    h.freshCalls();
    h.press('#');
    await h.settle();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.inputMode()).toBe('menu');
    // The draft dialog's word that nothing was sent, then the menu's first line: the last thing
    // the caller hears before pressing a key is the menu's keys.
    expect(h.fresh()).toEqual([
      'Request cancelled. Nothing was sent.',
      itemLine('opened', first.item, first.quantity),
    ]);
    expect(h.freshCalls()).toEqual(['draft.confirmationEnded', 'guided.open']);
    // The draft ended as cancelled once.
    const ends = h.capture.records().filter((record) => record.event === 'confirmationEnded');
    expect(ends.map((record) => record.reason)).toEqual(['cancelled']);
    expect(discards()).toBe(discardsBefore + 1);
    // The menu's keys work from its first line: 2 is the next item, and 1 then chooses it; no key
    // acts on the ended draft.
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([itemLine('plain', second.item, second.quantity)]);
    h.press('1');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([actionLine(second.item)]);
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.fakes.requests.sent()).toEqual([]);
    expect(h.inputMode()).toBe('menu');
    expect(discards()).toBe(discardsBefore + 1);
  });
});

describe('[T06][F03] help while a confirmation is pending names only the keys the gate acts on', () => {
  /**
   * Heard to the end, before the replays stop: 1, 2, 7 and star. The gate keeps the hash key until
   * then.
   */
  const DRAFT_HELP_BEFORE_STOP =
    'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, or star to pause speech.';
  /** After the replays stop: 2, 7, star and the hash key. The gate drops every 1 then. */
  const DRAFT_HELP_AFTER_STOP =
    'Press 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key for the keypad menu.';
  const OFFER_HELP_BEFORE_STOP =
    'Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, or star to pause speech.';
  const OFFER_HELP_AFTER_STOP =
    'Press 2 to keep it, 7 to hear the offer again, star to pause speech, or the hash key for the keypad menu.';

  /** A staffed call whose resolver answers every utterance with help, with no model. */
  async function helpCall(): Promise<ConversationHarness> {
    const resolver: ScriptedResolver = scriptedResolver();
    resolver.next = { kind: 'help' };
    return staffedCall({ parts: (real) => ({ ...real, resolver }) });
  }

  /** The same call with a request sent and the offer to withdraw it pending. */
  async function offerPending(): Promise<ConversationHarness> {
    const h = await helpCall();
    await sendRemovalOfFirstItem(h);
    h.press('6');
    await h.settle();
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    return h;
  }

  /** Asks for help in speech and gives the words said for it. */
  async function askForHelp(h: ConversationHarness): Promise<string[]> {
    h.fresh();
    h.freshCalls();
    h.speak(HELP_IN_OTHER_WORDS);
    await h.settle();
    expect(h.freshCalls()).toEqual(['resolver.resolve', 'draft.waiting']);
    return h.fresh();
  }

  it('[T06][F03] a readback before its replays stop: help gives 2 and star while it is read, and 1, 2, 7 and star once it is heard to the end; the hash key does nothing, and the 1 that help offers sends', async () => {
    /** While the readback is read or waits to be read again: 2 and star, the keys that act then. */
    const DRAFT_HELP_WHILE_READ = 'Press 2 to cancel it, or star to pause speech.';
    const h = await helpCall();
    await readbackPending(h);
    // While the readback is read: the speech cuts into it, and the help is said before it is read
    // again, so it names only the keys that act until then: 2 and star.
    expect(await askForHelp(h)).toEqual([DRAFT_HELP_WHILE_READ]);
    expect(h.callSession.gate.pending()?.interruptions).toBe(1);
    // Armed: 1, 2, 7 and star.
    await h.settle(HOLD_WAIT_MS);
    await h.armReadback();
    expect(h.callSession.gate.pending()?.state).toBe('armed');
    expect(await askForHelp(h)).toEqual([DRAFT_HELP_BEFORE_STOP]);
    // The hash key, pressed now, does nothing: the gate keeps it, and the call hears of it only as
    // the gate's report of a key it ignored. No menu opens and nothing is said.
    h.press('#');
    await h.settle();
    expect(h.callSession.gate.pending()?.state).toBe('armed');
    expect(h.freshCalls()).toEqual(['draft.gateKey']);
    expect(h.fresh()).toEqual([]);
    expect(h.inputMode()).toBe('conversation');
    expect(h.trace).not.toContain('facade request.submit');
    // The 1 that the help offered once the readback was heard to the end sends the request, once,
    // by consent.
    h.press('1');
    await h.settle();
    expect(enclosing(h.trace, 'request.submit')).toEqual(['draft.consented']);
    expect(h.fakes.requests.sent()).toHaveLength(1);
    expect(h.intents.calls).toBe(0);
  });

  it('[T06][F03] a readback after its replays stopped: help gives 2, 7, star and the hash key, never 1; a 1 then sends nothing and reads nothing', async () => {
    const h = await helpCall();
    await readbackPending(h);
    await stopReplays(h);
    const stopped = h.callSession.gate.pending();
    expect(await askForHelp(h)).toEqual([DRAFT_HELP_AFTER_STOP]);
    // The gate drops the 1: nothing is sent and the readback is not read again; the draft dialog
    // says that the key did not count.
    h.press('1');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([keyResultText('stopped', 'draft')]);
    expect(h.callSession.gate.pending()?.id).toBe(stopped?.id);
    expect(h.callSession.gate.pending()?.utteranceId).toBeNull();
    expect(h.trace).not.toContain('facade request.submit');
    expect(h.fakes.requests.sent()).toEqual([]);
    // The hash key the help offered opens the keypad menu.
    h.press('#');
    await h.settle();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.inputMode()).toBe('menu');
    expect(h.trace).not.toContain('facade request.submit');
  });

  it('[T06][F03] a withdraw offer before its replays stop: help gives 2 and star while it is read, and 1, 2, 7 and star once it is heard to the end, and the 1 that help offers withdraws', async () => {
    /** While the offer is read or waits to be read again: 2 and star, the keys that act then. */
    const OFFER_HELP_WHILE_READ = 'Press 2 to keep it, or star to pause speech.';
    const h = await offerPending();
    // The speech cuts into the offer, and the help is said before it is read again, so it names
    // only the keys that act until then: 2 and star.
    expect(await askForHelp(h)).toEqual([OFFER_HELP_WHILE_READ]);
    expect(h.trace).not.toContain('facade request.withdraw');
    // The offer is read again once the caller is quiet. Heard to the end, help gives 1, 2, 7 and
    // star, and the 1 it offers then withdraws the request, once, by consent.
    await h.settle(HOLD_WAIT_MS);
    await h.armReadback();
    expect(await askForHelp(h)).toEqual([OFFER_HELP_BEFORE_STOP]);
    h.press('1');
    await h.settle();
    expect(enclosing(h.trace, 'request.withdraw')).toEqual(['draft.consented']);
    expect(h.fakes.requests.sent()[0]?.status).toBe('WITHDRAWN');
  });

  it('[T06][F03] a withdraw offer after its replays stopped: help gives 2, 7, star and the hash key, never 1; a 1 then withdraws nothing and reads nothing', async () => {
    const h = await offerPending();
    await stopReplays(h);
    const stopped = h.callSession.gate.pending();
    expect(await askForHelp(h)).toEqual([OFFER_HELP_AFTER_STOP]);
    h.press('1');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([keyResultText('stopped', 'withdrawal')]);
    expect(h.callSession.gate.pending()?.id).toBe(stopped?.id);
    expect(h.callSession.gate.pending()?.utteranceId).toBeNull();
    expect(h.trace).not.toContain('facade request.withdraw');
    expect(h.fakes.requests.sent()[0]?.status).toBe('QUEUED');
    // The 2 the help offered keeps the request.
    h.press('2');
    await h.settle();
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.trace).not.toContain('facade request.withdraw');
    expect(h.fakes.requests.sent()[0]?.status).toBe('QUEUED');
  });
});
