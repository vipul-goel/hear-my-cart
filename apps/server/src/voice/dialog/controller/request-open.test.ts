import { describe, expect, it } from 'vitest';

import type { FakeLineSeed } from '../../../../../../tests/support/fake-facade/index.js';
import type { SpokenItem, VoiceFacades } from '../../../services/facade.js';
import { draftRefusalText, statusSentence } from '../draft/spoken.js';
import { clarifyText, recoveryText } from '../resolve/spoken.js';
import type { DialogDeps, Resolution, Resolver } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  QUIET_MS,
  scriptedResolver,
  sendRemovalOfFirstItem,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * A question back while a request is open (docs/FEATURES.md, F05; docs/TRD.md, section 10). A
 * question that the resolver marks as belonging to a change is not asked while a request is open:
 * the caller hears only that a request is already open, in the draft dialog's words, and then, while
 * the offer to withdraw waits for its answer, the offer's own question again; the resolver forgets
 * the question back, and the turn counts as worked out. Any other question back is asked, and so is every one while no request is open; a turn answered with a question that is
 * asked does not count as worked out, as the caller's answer is still to come. Whether a request
 * is open is read as the answer is acted on, not as the words were spoken, and only for a marked
 * question: a read that fails leaves the question asked, and the turn does not count as worked out.
 *
 * The open request is a removal of the bread, sent through the keypad menu; the questions are about
 * the coffee.
 */

/** Bread first, so the keypad menu's first item, and so the open request, is the bread. */
const LINES: readonly FakeLineSeed[] = [
  { sku: 'BRD', quantity: 1 },
  { sku: 'COF-I', quantity: 2 },
  { sku: 'COF-F', quantity: 1 },
  { sku: 'TEA', quantity: 1 },
];

/** Long enough for a turn's answer to be acted on and said. */
const TURN_MS = QUIET_MS * 2;

const WORDS = 'Take some of the coffee off.';

/** Said after the line while the offer to withdraw waits: its question, as the gate reads it. */
const OFFER_QUESTION =
  'Do you want to withdraw your request for bread? Please say yes to withdraw it, or no to keep it.';

/** A resolver that answers with what the test sets, and marks what the test says to mark. */
interface MarkingResolver extends Resolver {
  /** The resolution the next utterance gets. */
  next: Resolution;
  /** From now on, the resolver marks this resolution as a question back about a change. */
  mark(resolution: Resolution): void;
  /** Every resolution the controller had the resolver forget, in order. */
  readonly forgotten: readonly Resolution[];
}

function markingResolver(): MarkingResolver {
  const marked = new WeakSet<Resolution>();
  const forgotten: Resolution[] = [];
  const resolver: MarkingResolver = {
    next: { kind: 'abandoned' },
    forgotten,
    mark(resolution) {
      marked.add(resolution);
    },
    resolve(input) {
      return Promise.resolve(input.signal.aborted ? { kind: 'abandoned' } : resolver.next);
    },
    reset: () => undefined,
    asksAboutChange: (resolution) => marked.has(resolution),
    forgetQuestion(resolution) {
      forgotten.push(resolution);
    },
  };
  return resolver;
}

function itemOf(h: ConversationHarness, sku: string): SpokenItem {
  const line = h.fakes.register.line(sku);
  if (line === null) throw new Error(`No ${sku} is on the bill.`);
  return line.item;
}

/** "How many should remain?" about the instant coffee. */
const howMany = (h: ConversationHarness): Resolution => ({
  kind: 'clarify',
  question: { kind: 'howManyRemain', item: itemOf(h, 'COF-I') },
});

/** "Which coffee do you mean: instant coffee or filter coffee?" */
const whichCoffee = (h: ConversationHarness): Resolution => ({
  kind: 'clarify',
  question: { kind: 'whichItem', items: [itemOf(h, 'COF-I'), itemOf(h, 'COF-F')] },
});

/** The words of a question back. */
function asked(resolution: Resolution): string {
  if (resolution.kind !== 'clarify') throw new Error('Not a question back.');
  return clarifyText(resolution.question);
}

/** Sends the bread request through the keypad menu; it is then open. */
async function sendTheBreadRequest(h: ConversationHarness): Promise<void> {
  await sendRemovalOfFirstItem(h);
  await h.settle(TURN_MS);
  expect(h.fakes.request.open()?.status, 'the bread request is open').toBe('QUEUED');
  h.fresh();
  h.freshCalls();
}

/** A staffed call with the test's resolver; with `requestOpen`, the bread request was sent. */
async function callWith(resolver: Resolver, requestOpen: boolean): Promise<ConversationHarness> {
  const h = await staffedCall({ lines: LINES, parts: (real) => ({ ...real, resolver }) });
  if (requestOpen) {
    await sendTheBreadRequest(h);
  } else {
    expect(h.fakes.request.open(), 'an open request').toBeNull();
  }
  h.fresh();
  h.freshCalls();
  return h;
}

/** The steps the conversation logged as failed, oldest first. */
function failedSteps(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed')
    .map((record) => record.step);
}

/** What one utterance led to. */
interface TurnResult {
  /** Every text the caller heard for it. */
  readonly said: readonly string[];
  /** The facade calls it led to: drafts, cards, withdrawals. */
  readonly calls: readonly string[];
  /** The calls into dialog modules, outermost only. */
  readonly modules: readonly string[];
  /** True when the gate was told that the turn was worked out. */
  readonly workedOut: boolean;
}

async function turn(h: ConversationHarness, words: string): Promise<TurnResult> {
  h.fresh();
  h.freshCalls();
  const mark = h.fakes.calls.length;
  h.speak(words);
  await h.settle(TURN_MS);
  const spoken = h.turns.at(-1);
  return {
    said: h.fresh(),
    calls: h.fakes.calls.slice(mark).map((call) => call.method),
    modules: h.freshCalls(),
    workedOut: spoken !== undefined && h.understood.includes(spoken.turn),
  };
}

/**
 * Fails unless the caller heard the line and nothing else, or, with `question`, the line and then the
 * question of the confirmation that waits, once, and no other dialog was reached: the draft dialog
 * is not asked what waits either.
 */
function expectOnlyTheLine(h: ConversationHarness, result: TurnResult, question?: string): void {
  // The line answers speech, so it says in words how to get the status.
  const line = statusSentence(draftRefusalText(h.fakes.query.view(), 'requestOpen', null), 'words');
  expect(line).toBe('A request is already open. You can ask for its status.');
  expect(result.said, 'what the caller heard').toEqual(
    question === undefined ? [line] : [line, question],
  );
  expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
  expect(
    result.modules.filter((call) => !call.startsWith('resolver.')),
    'the dialogs the turn reached',
  ).toEqual([]);
  expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
}

describe('[F05] while a request is open, a question back that belongs to a change is not asked', () => {
  it.each([
    { question: '"How many should remain?"', make: howMany },
    { question: '"Which coffee ...?"', make: whichCoffee },
  ])(
    '[F05] $question, marked, gives only the open-request line; the resolver forgets that question, and the turn counts as worked out',
    async ({ make }) => {
      const resolver = markingResolver();
      const h = await callWith(resolver, true);
      const question = make(h);
      resolver.next = question;
      resolver.mark(question);

      const result = await turn(h, WORDS);
      expectOnlyTheLine(h, result);
      expect(resolver.forgotten, 'the questions forgotten').toHaveLength(1);
      expect(resolver.forgotten[0], 'the question forgotten').toBe(question);
      expect(result.workedOut, 'the turn was reported as worked out').toBe(true);
      expect(h.fakes.request.open()?.status, 'the open request is as it was').toBe('QUEUED');
    },
  );

  it('[F05] with no request open, a marked question back is asked as before, and nothing is forgotten', async () => {
    const resolver = markingResolver();
    const h = await callWith(resolver, false);
    for (const make of [howMany, whichCoffee]) {
      const question = make(h);
      resolver.next = question;
      resolver.mark(question);
      const result = await turn(h, WORDS);
      expect(result.said, 'what the caller heard').toEqual([asked(question)]);
      expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
      expect(result.workedOut, 'the turn was reported as worked out').toBe(false);
    }
    expect(resolver.forgotten, 'the questions forgotten').toEqual([]);
  });

  it('[F05] with a request open, a question back that is not marked is asked, and nothing is forgotten', async () => {
    const resolver = markingResolver();
    const h = await callWith(resolver, true);
    for (const make of [howMany, whichCoffee]) {
      const question = make(h);
      resolver.next = question;
      const result = await turn(h, 'How much is the coffee?');
      expect(result.said, 'what the caller heard').toEqual([asked(question)]);
      expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
    }
    expect(resolver.forgotten, 'the questions forgotten').toEqual([]);

    // A resolver that marks nothing at all, with no method for it.
    const plain = scriptedResolver();
    const other = await callWith(plain, true);
    plain.next = whichCoffee(other);
    const result = await turn(other, WORDS);
    expect(result.said, 'what the caller heard').toEqual([asked(plain.next)]);
  });

  it('[F05] with the offer to withdraw heard to the end, a marked question back gives only the line, and then the question of the offer again; the same offer still waits, a 1 before that was heard withdraws nothing, and one 1 after it withdraws once', async () => {
    const resolver = markingResolver();
    const h = await callWith(resolver, true);
    h.press('6');
    await h.armReadback();
    const offer = h.callSession.gate.pending();
    expect(offer?.subject.kind, 'the offer').toBe('withdrawal');
    expect(offer?.state, 'the offer was heard to the end').toBe('armed');
    const question = whichCoffee(h);
    resolver.next = question;
    resolver.mark(question);

    const result = await turn(h, WORDS);
    expectOnlyTheLine(h, result, OFFER_QUESTION);
    expect(resolver.forgotten, 'the questions forgotten').toEqual([question]);
    const after = h.callSession.gate.pending();
    expect(after?.id, 'the offer still waiting').toBe(offer?.id);
    expect(after?.state, 'its state: read again, so not yet answered').toBe('reading');
    h.press('1');
    await h.settle(TURN_MS);
    expect(h.fakes.request.open()?.status, 'the request is still open').toBe('QUEUED');
    expect(h.trace, 'withdrawn before it was heard').not.toContain('facade request.withdraw');
    await h.armReadback();
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()[0]?.status, 'withdrawn once it was heard').toBe('WITHDRAWN');
    expect(
      h.trace.filter((step) => step === 'facade request.withdraw'),
      'withdrawals',
    ).toHaveLength(1);
  });

  it('[F05] whether a request is open is read as the answer is acted on: a request that closed while the model thought leaves the question asked', async () => {
    let answer: ((resolution: Resolution) => void) | null = null;
    const forgotten: Resolution[] = [];
    let question: Resolution | null = null;
    const resolver: Resolver = {
      resolve: () =>
        new Promise<Resolution>((resolve) => {
          answer = resolve;
        }),
      reset: () => undefined,
      asksAboutChange: (resolution) => resolution === question,
      forgetQuestion(resolution) {
        forgotten.push(resolution);
      },
    };
    const h = await callWith(resolver, true);
    question = whichCoffee(h);

    h.speak(WORDS);
    await h.settle(TURN_MS);
    // The cashier declines the bread request before the answer comes.
    const [request] = h.fakes.requests.sent();
    if (request === undefined) throw new Error('The bread request was not sent.');
    h.fakes.requests.update(request.requestId, { status: 'DECLINED', decision: 'declined' });
    await h.settle(TURN_MS);
    expect(h.fakes.request.open(), 'an open request').toBeNull();
    h.fresh();

    const release = answer as ((resolution: Resolution) => void) | null;
    if (release === null) throw new Error('The resolver was not asked.');
    release(question);
    await h.settle(TURN_MS);
    expect(h.fresh(), 'what the caller heard').toEqual([asked(question)]);
    expect(forgotten, 'the questions forgotten').toEqual([]);
  });

  it('[F05] with the real resolver: "Which coffee ...?" for words that start a change gives only the line, and one for a question about the bill in words that take no request form is asked, whatever its verbs', async () => {
    const h = await staffedCall({ lines: LINES });
    await sendTheBreadRequest(h);

    // The model asks for a clarification of words that start a change.
    h.intents.script('Remove coffee.', { kind: 'intent', intent: { kind: 'clarify' } });
    const removal = await turn(h, 'Remove coffee.');
    expectOnlyTheLine(h, removal);
    expect(removal.workedOut, 'the turn was reported as worked out').toBe(true);

    // "Check" asks about the bill here: the reply is a question, and the words take no request
    // form, so its question back is asked. Any candidate will do, as the words name both coffees.
    h.intents.script('Check how many coffees are on the bill.', {
      kind: 'intent',
      intent: { kind: 'query', field: 'quantity', ref: 'r1' },
    });
    const about = await turn(h, 'Check how many coffees are on the bill.');
    expect(about.said, 'what the caller heard').toEqual([asked(whichCoffee(h))]);
    expect(about.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(about.workedOut, 'the turn was reported as worked out').toBe(false);
    expect(h.fakes.request.open()?.status, 'the open request is as it was').toBe('QUEUED');
  });

  it('[F05] with the real resolver, a watch the model asks about gets its own question while a request is open: no line, nothing forgotten, the turn not worked out until its answer, and the answer sets the watch', async () => {
    const h = await staffedCall({ lines: LINES });
    await sendTheBreadRequest(h);

    h.intents.script('Put a watch on the coffee.', { kind: 'intent', intent: { kind: 'clarify' } });
    const watch = await turn(h, 'Put a watch on the coffee.');
    expect(watch.said, 'what the caller heard').toEqual([asked(whichCoffee(h))]);
    expect(watch.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(watch.modules, 'the mark was asked for').toContain('resolver.asksAboutChange');
    expect(watch.modules, 'nothing forgotten').not.toContain('resolver.forgetQuestion');
    expect(watch.workedOut, 'the turn was reported as worked out').toBe(false);

    // The answer to that question sets the watch, with the request still open. The answer names
    // only the instant coffee, so it is the first candidate.
    h.intents.script('The instant one.', { kind: 'intent', intent: { kind: 'watch', ref: 'r1' } });
    const answer = await turn(h, 'The instant one.');
    expect(answer.modules, 'the dialogs the answer reached').toContain('alerts.watch');
    expect(answer.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(h.fakes.request.open()?.status, 'the open request is as it was').toBe('QUEUED');
  });

  it('[F05] with the real resolver, a question about the price in words that ask for a price review gets only the line while a request is open: its "Which coffee ...?" is forgotten, so "The instant one." after it drafts nothing; with no request open, the question is asked', async () => {
    // A price review asked of the cashier (docs/EDGE_CASES.md, EC-INT-17), replied to as a question
    // about the price. Any candidate will do, as the words name both coffees.
    const words = 'Can they check the coffee price?';
    const replyWithPriceQuestion = (call: ConversationHarness): void => {
      call.intents.script(words, {
        kind: 'intent',
        intent: { kind: 'query', field: 'linePrice', ref: 'r1' },
      });
    };
    const h = await staffedCall({ lines: LINES });
    await sendTheBreadRequest(h);

    replyWithPriceQuestion(h);
    const question = await turn(h, words);
    expectOnlyTheLine(h, question);
    expect(question.modules, 'the question forgotten').toContain('resolver.forgetQuestion');
    expect(question.workedOut, 'the turn was reported as worked out').toBe(true);

    // The answer the question would have had is read on its own: words with no task of their own,
    // with no question pending, get the recovery prompt. They name only the instant coffee, so it
    // is the first candidate.
    h.intents.script('The instant one.', {
      kind: 'intent',
      intent: { kind: 'reviewDraft', ref: 'r1', subject: 'price' },
    });
    const answer = await turn(h, 'The instant one.');
    // It is the first time in a row that the call could not take the words up: no key is named.
    expect(answer.said, 'what the caller heard').toEqual([recoveryText('invalid', 'first')]);
    expect(answer.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(
      answer.modules.filter((call) => !call.startsWith('resolver.')),
      'the dialogs the answer reached',
    ).toEqual([]);
    expect(h.fakes.requests.sent(), 'requests the call has sent').toHaveLength(1);
    expect(h.fakes.request.open()?.status, 'the open request is as it was').toBe('QUEUED');

    // With no request open, the same words get their question back.
    const other = await staffedCall({ lines: LINES });
    expect(other.fakes.request.open(), 'an open request').toBeNull();
    replyWithPriceQuestion(other);
    const asking = await turn(other, words);
    expect(asking.said, 'what the caller heard').toEqual([asked(whichCoffee(other))]);
    expect(asking.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(asking.modules, 'nothing forgotten').not.toContain('resolver.forgetQuestion');
  });

  it('[F05] the request facade is read only for a marked question back; when it cannot be read, the question is asked, the step is logged as failed and the turn is not reported as worked out; read again, only the line', async () => {
    const resolver = markingResolver();
    let failing = false;
    const h = await staffedCall({
      lines: LINES,
      flow: (deps) => {
        const request = deps.facades.request;
        const facades: VoiceFacades = {
          ...deps.facades,
          request: {
            ...request,
            open: () => {
              if (failing) throw new Error('The open request cannot be read.');
              return request.open();
            },
          },
        };
        const withFacades: DialogDeps = { ...deps, facades };
        return createConversationFlow(withFacades, { ...conversationParts(withFacades), resolver });
      },
    });
    await sendTheBreadRequest(h);
    failing = true;

    // A question back that is not marked reads nothing from the facade: it is asked, as ever.
    const unmarked = howMany(h);
    resolver.next = unmarked;
    const plain = await turn(h, WORDS);
    expect(plain.said, 'what the caller heard').toEqual([asked(unmarked)]);
    expect(failedSteps(h), 'the steps logged as failed').toEqual([]);
    expect(plain.workedOut, 'the turn was reported as worked out').toBe(false);

    const question = whichCoffee(h);
    resolver.next = question;
    resolver.mark(question);
    const result = await turn(h, WORDS);
    expect(result.said, 'what the caller heard').toEqual([asked(question)]);
    expect(result.calls, 'drafts, cards and withdrawals').toEqual([]);
    expect(resolver.forgotten, 'the questions forgotten').toEqual([]);
    expect(failedSteps(h), 'the steps logged as failed').toEqual(['request']);
    expect(result.workedOut, 'the turn was reported as worked out').toBe(false);
    expect(h.fakes.request.open()?.status, 'the request is still open').toBe('QUEUED');

    // The facade works again: the same marked question gives only the line, as before.
    failing = false;
    const again = await turn(h, WORDS);
    expectOnlyTheLine(h, again);
    expect(resolver.forgotten, 'the questions forgotten').toEqual([question]);
    expect(again.workedOut, 'the turn was reported as worked out').toBe(true);
    expect(failedSteps(h), 'the steps logged as failed').toEqual(['request']);
  });
});
