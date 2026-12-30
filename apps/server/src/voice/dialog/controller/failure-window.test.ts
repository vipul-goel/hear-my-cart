import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { LineFacts, SpokenItem, VoiceFacades } from '../../../services/facade.js';
import type { Confirmation, FlowConsentGate, FlowSession } from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { createDraftDialog } from '../draft/index.js';
import type { DraftDialog, Resolution } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
  type ScriptedResolver,
} from './test-support.js';

/*
 * A failure that the draft dialog catches and logs fails only the speech turn that the call is
 * handling when it is logged: as the caller's words arrive, or while their answer is acted on
 * (docs/TRD.md, section 9.4). Words handled after it, on which nothing failed, are worked out as
 * ever: they are reported to the gate, the question of the confirmation is read again after the
 * answer to them, and one 1 counts once that was heard to its end. That holds after words on which
 * the dialog failed, and after a key on which it failed.
 *
 * Each call is a staffed call on the sample basket, whose first item is instant coffee. The
 * resolver answers each utterance as the test says, with no model. The steps that fail are test
 * doubles: the draft facade's create throws, or the gate throws as the draft dialog opens an offer
 * to withdraw.
 */

/** Long enough for an answer to be acted on and said: past every coalescing and quiet window. */
const TURN_MS = 5_000;

/* What the call says, word for word. */

const CANNOT_CHECK = 'I cannot check the bill right now.';
const FILTER_NOT_ON_BILL = 'Filter coffee is not on the bill.';
const OFFER_FAILED = 'I could not offer to withdraw your request. Your request was not withdrawn.';
const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
const OFFER_TOO_EARLY =
  'That key came too early, so it did not count. Your request was not withdrawn.';
const DRAFT_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const OFFER_QUESTION =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

/* Steps that fail. */

/** A step a test makes fail: it fails once for each time it was armed. */
interface Fault {
  /** How many more times the step fails. */
  armed: number;
  /** How many times it has failed. */
  fired: number;
}

/** True when the step fails now; each failure is counted. */
function trip(step: Fault): boolean {
  if (step.armed <= 0) return false;
  step.armed -= 1;
  step.fired += 1;
  return true;
}

/** What a test makes fail in its call. Nothing fails until a test says so. */
interface Doubles {
  /** The draft facade's create: it throws. */
  readonly create: Fault;
  /** The gate of the session the draft dialog is handed to offer a withdrawal: it throws on open. */
  readonly offerBegin: Fault;
}

/** The session as it is, with the gate given in place of its own. */
function withGate(session: FlowSession, gate: FlowConsentGate): FlowSession {
  return Object.freeze({
    handle: session.handle,
    turns: session.turns,
    input: session.input,
    speech: session.speech,
    playback: session.playback,
    gate,
    get ended(): boolean {
      return session.ended;
    },
    paused: () => session.paused(),
    setPaused: (next: boolean) => {
      session.setPaused(next);
    },
    end: () => {
      session.end();
    },
  });
}

/**
 * The draft dialog, handed a view of the session whose gate throws as it opens a confirmation
 * whenever the dialog offers to withdraw a request while `offerBegin` is armed. Every other method
 * of the dialog gets the session as it is.
 */
function failingOffers(dialog: DraftDialog, offerBegin: Fault): DraftDialog {
  const views = new WeakMap<FlowSession, FlowSession>();
  const failing = (session: FlowSession): FlowSession => {
    const known = views.get(session);
    if (known !== undefined) return known;
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => {
        if (trip(offerBegin)) throw new Error('The gate cannot open this confirmation.');
        return session.gate.begin(request);
      },
      pending: () => session.gate.pending(),
      interrupted: (signal) => {
        session.gate.interrupted(signal);
      },
      end: (reason) => {
        session.gate.end(reason);
      },
      understood: (turn, then) => {
        session.gate.understood(turn, then);
      },
    });
    const view = withGate(session, gate);
    views.set(session, view);
    return view;
  };
  return Object.freeze({
    ...dialog,
    offerWithdrawal: (request: Request, session: FlowSession) => {
      dialog.offerWithdrawal(request, failing(session));
    },
  });
}

/* The call. */

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: ScriptedResolver;
  readonly doubles: Doubles;
}

/** A staffed call with the test's resolver and the real draft dialog over failing doubles. */
async function call(): Promise<Call> {
  const resolver = scriptedResolver();
  const doubles: Doubles = { create: { armed: 0, fired: 0 }, offerBegin: { armed: 0, fired: 0 } };
  const h = await staffedCall({
    flow: (deps) => {
      const drafts = deps.facades.draft;
      const facades: VoiceFacades = {
        ...deps.facades,
        draft: {
          ...drafts,
          create: (lineId, proposal) => {
            if (trip(doubles.create)) throw new Error('The draft facade failed on this change.');
            return drafts.create(lineId, proposal);
          },
        },
      };
      const draft = failingOffers(createDraftDialog({ ...deps, facades }), doubles.offerBegin);
      return createConversationFlow(deps, { ...conversationParts(deps), resolver, draft });
    },
  });
  return { h, resolver, doubles };
}

/** Checks that a confirmation of the kind waits armed. */
function expectArmed(h: ConversationHarness, kind: Confirmation['subject']['kind']): void {
  const pending = h.callSession.gate.pending();
  expect(pending?.subject.kind, 'what waits for its key').toBe(kind);
  expect(pending?.state, 'it was heard to the end').toBe('armed');
  h.fresh();
}

function lineOf(h: ConversationHarness, sku: string): LineFacts {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error('That item is not on the bill.');
  return line;
}

/** The catalog's item for a SKU, as the call's view of the bill names it. */
function catalogItem(h: ConversationHarness, sku: string): SpokenItem {
  const view = h.fakes.query.view();
  const item = view.available ? view.catalog.find((entry) => entry.sku === sku) : undefined;
  if (item === undefined) throw new Error('The catalog has no such item.');
  return item;
}

/** Words that remove the rice, a line other than the one a request is waiting for. */
const removeRice = (h: ConversationHarness): Resolution => ({
  kind: 'change',
  change: { lineId: lineOf(h, 'RIC').lineId, proposal: { kind: 'remove' } },
});

/** The resolver's refusal of filter coffee, which is not on the bill. */
const filterNotOnBill = (h: ConversationHarness): Resolution => ({
  kind: 'refuse',
  reason: 'notOnBill',
  item: catalogItem(h, 'COF-F'),
});

/* What the call did. */

/** What the call did with one utterance. */
interface Heard {
  /** Every text the caller heard for it. */
  readonly said: string[];
  /** True when the gate was told, by the time the call was quiet again, that it was worked out. */
  readonly reported: boolean;
}

/** The caller says the words, and the call answers them. */
async function speak(h: ConversationHarness, words: string): Promise<Heard> {
  h.fresh();
  const before = h.turns.length;
  h.speak(words);
  await h.settle(TURN_MS);
  const spoken = h.turns[before];
  if (spoken === undefined || h.turns.length !== before + 1) {
    throw new Error('The words did not reach the conversation as one turn.');
  }
  return { said: h.fresh(), reported: h.understood.includes(spoken.turn) };
}

/** The caller presses keys; gives what the caller heard until the call was quiet again. */
async function pressed(h: ConversationHarness, keys: string): Promise<string[]> {
  h.fresh();
  h.press(keys);
  await h.settle(TURN_MS);
  return h.fresh();
}

/** Every send and withdrawal through the request facade, oldest first. */
function consents(h: ConversationHarness): string[] {
  return h.trace.filter(
    (entry) => entry === 'facade request.submit' || entry === 'facade request.withdraw',
  );
}

/** The steps the conversation, then the draft dialog, logged as failed, oldest first. */
function failures(h: ConversationHarness): readonly [unknown[], unknown[]] {
  const records = h.capture.records();
  const steps = (event: string): unknown[] =>
    records.filter((record) => record.event === event).map((record) => record.step);
  return [steps('conversationFailed'), steps('draftDialogFailed')];
}

/** What the conversation, then the draft dialog, logged as failed since the earlier `failures`. */
function failedSince(
  h: ConversationHarness,
  since: readonly [unknown[], unknown[]],
): readonly [unknown[], unknown[]] {
  const [conversation, dialog] = failures(h);
  return [conversation.slice(since[0].length), dialog.slice(since[1].length)];
}

describe('[T06] a failure the draft dialog catches fails only the words handled as it is logged', () => {
  it('[T06] with the removal of the instant coffee armed, words on which the draft facade throws as it makes a draft, then words the resolver refuses on which nothing fails: the first are not reported and get the refusal alone; the second are reported, and the question comes again after the refusal; a 1 before that was heard sends nothing, and one 1 after it sends the removal once', async () => {
    const { h, resolver, doubles } = await call();
    h.press('#');
    h.press('1');
    h.press('2');
    await h.armReadback();
    expectArmed(h, 'draft');

    resolver.next = removeRice(h);
    doubles.create.armed = 1;
    let since = failures(h);
    const first = await speak(h, 'Remove the rice.');
    expect(doubles.create.fired, 'the draft facade threw').toBe(1);
    expect(failedSince(h, since), 'what was logged as failed for the first words').toEqual([
      [],
      ['create'],
    ]);
    expect(
      first,
      'what the caller hears for the first words, and whether they were reported',
    ).toEqual({
      said: [CANNOT_CHECK],
      reported: false,
    });

    resolver.next = filterNotOnBill(h);
    since = failures(h);
    const second = await speak(h, 'Remove the filter coffee.');
    expect(failedSince(h, since), 'what was logged as failed for the second words').toEqual([
      [],
      [],
    ]);
    expect(
      second,
      'what the caller hears for the second words, and whether they were reported',
    ).toEqual({
      said: [FILTER_NOT_ON_BILL, DRAFT_QUESTION],
      reported: true,
    });

    const mark = consents(h).length;
    expect(await pressed(h, '1'), 'what a 1 gets before the question was heard').toEqual([
      TOO_EARLY,
    ]);
    expect(consents(h).slice(mark), 'sent by that 1').toEqual([]);
    await h.armReadback();
    await pressed(h, '1');
    expect(consents(h).slice(mark), 'sent by one 1').toEqual(['facade request.submit']);
  });

  it('[T06] the removal of the instant coffee sent; 6 cannot open the offer to withdraw it, as the gate throws; a later 6 opens it and it is heard to the end; then words the resolver refuses on which nothing fails: the words are reported, and the question comes again after the refusal; a 1 before that was heard withdraws nothing, and one 1 after it withdraws the request once', async () => {
    const { h, resolver, doubles } = await call();
    await sendRemovalOfFirstItem(h);
    await h.settle(TURN_MS);
    expect(h.fakes.request.open(), 'the request is open').not.toBeNull();

    doubles.offerBegin.armed = 1;
    const since = failures(h);
    const failedOffer = await pressed(h, '6');
    expect(doubles.offerBegin.fired, 'the gate threw as the offer was opened').toBe(1);
    expect(failedSince(h, since), 'what was logged as failed for the 6').toEqual([[], ['offer']]);
    expect(failedOffer, 'what the caller hears for the 6').toEqual([
      requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
      OFFER_FAILED,
    ]);
    expect(h.callSession.gate.pending(), 'nothing waits for its key').toBeNull();

    h.press('6');
    await h.settle();
    await h.armReadback();
    expectArmed(h, 'withdrawal');

    resolver.next = filterNotOnBill(h);
    const before = failures(h);
    const heard = await speak(h, 'Remove the filter coffee.');
    expect(failedSince(h, before), 'what was logged as failed for the words').toEqual([[], []]);
    expect(heard, 'what the caller hears for the words, and whether they were reported').toEqual({
      said: [FILTER_NOT_ON_BILL, OFFER_QUESTION],
      reported: true,
    });

    const mark = consents(h).length;
    expect(await pressed(h, '1'), 'what a 1 gets before the question was heard').toEqual([
      OFFER_TOO_EARLY,
    ]);
    expect(consents(h).slice(mark), 'withdrawn by that 1').toEqual([]);
    await h.armReadback();
    await pressed(h, '1');
    expect(consents(h).slice(mark), 'withdrawn by one 1').toEqual(['facade request.withdraw']);
  });
});
