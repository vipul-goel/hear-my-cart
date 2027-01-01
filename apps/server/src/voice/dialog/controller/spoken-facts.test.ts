import {
  CallHandleSchema,
  CallSidSchema,
  LineIdSchema,
  type LineId,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it, vi } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import type {
  BasketFacts,
  BasketNotice,
  BasketView,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { createQueryFacade } from '../../../services/query/index.js';
import {
  SKU,
  createTestRegister,
  type TestRegister,
} from '../../../services/query/test-support.js';
import type * as FactsModule from '../../session/facts/index.js';
import type {
  CreateSpokenFacts,
  FactsSession,
  SaidLine,
  SpokenFacts,
  SpokenFactsDeps,
} from '../../session/facts/types.js';
import { ERRORS_FOR_FEED_LOSS } from '../../session/call/call-session.js';
import {
  createCallSession,
  createScriptedPlaybackTracker,
  type CallFlow,
  type CallSession,
  type FlowSession,
  type SpeechPriority,
  type Utterance,
} from '../../session/index.js';
import { CHECKOUT_COMPLETED } from '../../templates/outcomes/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { welcome } from '../../templates/welcome.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { draftEndedText, READBACK_WITHHELD_WORDS } from '../draft/spoken.js';
import { MENU_LEFT, actionLine, quantityPrompt } from '../guided/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { recoveryText, refusalText } from '../resolve/index.js';
import {
  lineChangeKey,
  type CallMode,
  type DialogDeps,
  type Resolution,
  type ResolveRefusal,
} from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { conversationParts, createConversationFlow, type NoticeListener } from './index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  answerArrives,
  draftRemoval,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  repromptLine,
  sendRemoval,
  stopReplays,
  wordsResolver,
} from './key-lines-support.js';
import {
  MODES,
  REMOVAL,
  afterClosed,
  catalogItem,
  failedSteps,
  lastLinesHeard,
  sendFromMenu,
  workedOut,
  type Call,
} from './menu-repeat-support.js';
import { recordListener } from './notice-listeners.js';
import {
  about,
  approve,
  billOf,
  listenerFault,
  listenerFaults,
  mostKeys,
  openRequest,
  platformError,
  recording,
  verifyRemoval,
  watchedFacades,
  type Recording,
  type Told,
} from './spoken-facts-support.js';
import {
  QUIET_MS,
  configFor,
  conversationHarness,
  partsWithoutReading,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import { CONNECTED, SOLO_STARTED } from './words.js';

/*
 * What a call tells its record of spoken facts, and what the record can do (docs/TRD.md, section
 * 10; docs/EDGE_CASES.md, EC-FRESH-01 and EC-FRESH-07; session/facts/types.ts is the contract).
 *
 * What the call's own record says by itself is in `test/spec/dialog/conversation/freshness.test.ts`,
 * and how it decides that in `session/facts/record.test.ts`. The records here are the tests' own,
 * but for the last tests, which are about the one a call is built with: listeners that write down
 * what they are told, fail, or queue lines. Each line is checked whole: its
 * priority, its exact words, the questions it states, the time on the call's clock as it was
 * rendered, and the revision of the view it was given, which is the one the words came from.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * at revision one, with a resolver the test drives and no model. Where the view itself matters, the
 * call has the real query facade over a test register. Where the words leave out a value that the
 * register never gives, the call reads a bill made by hand.
 */

const TOTAL: Question = { field: 'total' };
const CHANGES: Question = { field: 'changes' };
const DISCOUNTS: Question = { field: 'discount' };
const REPEATS: Question = { field: 'repeats' };

const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const TWO_LOAVES = 'Two loaves of bread are on the register.';
const SENDING = 'Sending your request.';
const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';
/** The review total is the call's own line: it says what to say to hear it again. */
const READY_1140 = `Your basket is marked ready for checkout. ${TOTAL_1140} Say repeat to hear it again.`;
const STALE_TOTAL =
  'The total is unavailable right now, because the register has stopped sending updates.';
const FEED_LOSS = sessionPrompts.feedLoss();

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

interface HarnessCall extends Call {
  readonly h: ConversationHarness;
}

/**
 * A linked call with these listeners of its notices, and a resolver the test drives. `track` wraps
 * the playback tracker of the call.
 */
async function callWith(
  mode: CallMode,
  listeners: readonly NoticeListener[],
  track?: ConversationHarnessOptions['track'],
): Promise<HarnessCall> {
  const resolver = wordsResolver();
  const options: ConversationHarnessOptions = {
    parts: (real) => ({ ...real, resolver, noticeListeners: listeners }),
    ...(track === undefined ? {} : { track }),
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode };
}

/** A linked call with a record of the test's own. What it was told so far is not in `fresh`. */
async function recordedCall(
  mode: CallMode = 'staffed',
  track?: ConversationHarnessOptions['track'],
): Promise<HarnessCall & { readonly record: Recording }> {
  const record = recording();
  const call = await callWith(mode, [record.listener], track);
  record.fresh();
  return { ...call, record };
}

/**
 * A call over the fake facades, linked to a lane, that has not started: the conversation the test
 * builds, and a real call session over a socket that can refuse a message.
 */
function bareCall(build: (deps: DialogDeps) => CallFlow): {
  readonly scheduler: FakeScheduler;
  readonly session: CallSession;
  /** Whether the socket takes a message now. */
  readonly socket: { open: boolean };
  /** Every text the socket took, oldest first. */
  said(): string[];
} {
  const scheduler = createFakeScheduler(1_000_000);
  const config = configFor();
  const call = CallHandleSchema.parse('barecall');
  const logger = createLogger({ destination: createLineCapture().destination }).child({ call });
  const { modelTimeoutMs } = config.timing;
  const flow = build({
    call,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents: createFakeIntentProvider({
      clock: scheduler,
      scheduler,
      logger,
      timeoutMs: modelTimeoutMs,
    }),
    facades: createFakeFacades({ clock: scheduler, call, start: 'linked' }),
  });
  const socket = { open: true };
  const said: string[] = [];
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle: call, callSid: CallSidSchema.parse('CA' + 'e'.repeat(32)) },
    port: {
      get open() {
        return socket.open;
      },
      send(message) {
        if (!socket.open) return false;
        if (message.type === 'text') said.push(message.token);
        return true;
      },
      close() {
        socket.open = false;
      },
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker: createScriptedPlaybackTracker(),
    flow,
  });
  return { scheduler, session, socket, said: () => [...said] };
}

/* ------------------------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------------------------ */

/** A line as the record should have been told it, rendered now. */
function line(
  h: ConversationHarness,
  priority: SpeechPriority,
  words: string,
  states: readonly Question[],
  bill: Told['bill'],
): Told {
  return { priority, words, states, at: h.scheduler.now(), bill };
}

/** A key, then the call's timers. */
async function press(h: ConversationHarness, key: string): Promise<void> {
  h.press(key);
  await h.settle();
}

/** The caller says something, which the resolver answers with this, then the call's timers. */
async function say({ h, resolver }: HarnessCall, next: Resolution): Promise<void> {
  resolver.next = next;
  h.speak('Some words of the caller.');
  await h.settle();
}

const ask = (call: HarnessCall, question: Question): Promise<void> =>
  say(call, { kind: 'query', question });

const askAgain = (call: HarnessCall): Promise<void> => say(call, { kind: 'repeat' });

/** Every line the socket took, and whether it was the consent gate's, as the queue logged it. */
function sentLines(h: ConversationHarness): { words: string; priority: unknown; gate: unknown }[] {
  const sent = h.capture.records().filter((record) => record.event === 'speechSent');
  const words = h.said();
  expect(sent, 'one log line for each line sent').toHaveLength(words.length);
  return sent.map(({ priority, gate }, index) => ({ words: words[index] ?? '', priority, gate }));
}

/* ------------------------------------------------------------------------------------------ *
 * What it is told
 * ------------------------------------------------------------------------------------------ */

describe('[F08] the record is told each line as it is rendered: its words, what they state, when, and from which bill', () => {
  it('[F08] the first lines of a call, which state nothing: the welcome, before the call has a bill, then the first line of a solo demo', async () => {
    const record = recording();
    const h = conversationHarness({
      parts: (real) => ({ ...real, noticeListeners: [record.listener] }),
    });
    expect(record.told, 'before the welcome is rendered').toEqual([]);
    await h.settle();
    expect(record.fresh()).toEqual([line(h, 'answer', welcome(), [], 'notLinked')]);
    await press(h, '1');
    expect(record.fresh()).toEqual([line(h, 'answer', SOLO_STARTED, [], 1)]);
    expect(h.said()).toEqual([welcome(), SOLO_STARTED]);
  });

  it('[F08] the answers to 3, 4 and 5 state the total, the latest changes and the discounts, each from the bill as it is then', async () => {
    const { h, record } = await recordedCall();
    await press(h, '3');
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_1140, [TOTAL], 1)]);
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.settle(1_000);
    await press(h, '3');
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_900, [TOTAL], 2)]);
    await press(h, '4');
    expect(record.fresh()).toEqual([
      line(
        h,
        'answer',
        'Here is the latest change. Instant coffee changed from two packets to one packet.',
        [CHANGES],
        2,
      ),
    ]);
    await press(h, '5');
    expect(record.fresh()).toEqual([
      line(
        h,
        'answer',
        'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
        [DISCOUNTS],
        2,
      ),
    ]);
    h.fakes.register.setDiscount(RICE, 4_000);
    await press(h, '5');
    expect(record.fresh()).toEqual([
      line(h, 'answer', 'Rice has a discount of forty rupees.', [DISCOUNTS], 3),
    ]);
  });

  it('[F08] the answers to questions asked in speech state the question that was asked, with its line', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { lineId } = lineOf(h, COFFEE);
    const answers: readonly (readonly [Question, string])[] = [
      [about('quantity', lineId), 'Instant coffee. Two packets are on the register.'],
      [about('size', lineId), 'Instant coffee comes in a 200 g packet.'],
      [
        about('unitPrice', lineId),
        'The unit price of instant coffee is two hundred forty rupees, for one packet.',
      ],
      [
        about('linePrice', lineId),
        'The line price of instant coffee is four hundred eighty rupees, for two packets.',
      ],
      [about('discount', lineId), 'No item discount is listed for instant coffee.'],
      [REPEATS, 'Instant coffee. Two packets are on the register.'],
      [TOTAL, TOTAL_1140],
    ];
    for (const [question, words] of answers) {
      await ask(call, question);
      expect(record.fresh()).toEqual([line(h, 'answer', words, [question], 1)]);
    }
  });

  it('[F08] an answer said again, by 7 or for a repeat in speech, is told again, with the same question and the words, the time and the bill of the new rendering', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const coffee = about('quantity', lineOf(h, COFFEE).lineId);
    await ask(call, coffee);
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.settle(1_000);
    record.fresh();
    await press(h, '7');
    const one = 'Instant coffee. One packet is on the register.';
    expect(record.fresh()).toEqual([line(h, 'answer', one, [coffee], 2)]);
    h.fakes.register.setQuantity(COFFEE, 3);
    await h.settle(1_000);
    await askAgain(call);
    const three = 'Instant coffee. Three packets are on the register.';
    expect(record.fresh()).toEqual([line(h, 'answer', three, [coffee], 3)]);
  });

  it('[F08] an answer said by 7 in place of a line of the keypad menu states what it stated before the menu, from the bill as it is now', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    await press(h, '3');
    h.fresh();
    await sendFromMenu(call, REMOVAL);
    // The last answer is a line of the menu. Why Ready is refused is said after the request's
    // status, so that 7 goes to the last answer, not to the status.
    const { requestId } = openRequest(h);
    h.fakes.pairing.deliver({
      kind: 'announcement',
      announcement: { kind: 'closeBlocked', requestId, action: 'ready' },
    });
    await h.settle();
    h.fakes.register.setQuantity(TEA, 2);
    await h.settle();
    record.fresh();
    h.fresh();
    await press(h, '7');
    const words = queryAnswer(h.fakes.query.view(), TOTAL);
    expect(words).not.toBe(TOTAL_1140);
    expect(h.fresh()).toEqual([words]);
    expect(record.fresh()).toEqual([line(h, 'answer', words, [TOTAL], 2)]);
  });

  it('[F08] a line is worded from the bill as it is sent, not as it was asked for, and that is the bill the record is given', async () => {
    const { h, record } = await recordedCall();
    h.press('3');
    h.fakes.register.setQuantity(COFFEE, 1);
    expect(record.fresh(), 'before the line is rendered').toEqual([]);
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_900]);
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_900, [TOTAL], 2)]);
  });

  it('[F08] the status of a request: while it is open it states nothing; declined, it states the quantity, as the outcome, for 6 and for a repeat after it, each from the bill as it is then', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const quantity = about('quantity', lineOf(h, COFFEE).lineId);
    await draftRemoval(h);
    await hearToTheEnd(h);
    record.fresh();
    await press(h, '1');
    expect(record.fresh()).toEqual([line(h, 'outcome', SENDING, [], 1)]);
    h.tracker.finish();
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', SENDING, [], 1)]);

    const declined = (count: string): string =>
      `The cashier declined your request for instant coffee. ${count} on the register.`;
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DECLINED', decision: 'declined' });
    await h.settle();
    expect(record.fresh()).toEqual([
      line(h, 'outcome', declined('Two packets are'), [quantity], 1),
    ]);
    h.tracker.finish();
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.settle(1_000);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', declined('One packet is'), [quantity], 2)]);
    h.fakes.register.setQuantity(COFFEE, 3);
    await h.settle(1_000);
    await press(h, '6');
    expect(record.fresh()).toEqual([
      line(h, 'answer', declined('Three packets are'), [quantity], 3),
    ]);
    // A repeat asked for in speech goes to the last answer, the status, and words it again.
    h.fakes.register.setQuantity(COFFEE, 2);
    await h.settle(1_000);
    await askAgain(call);
    expect(record.fresh()).toEqual([line(h, 'answer', declined('Two packets are'), [quantity], 4)]);
  });

  for (const mode of MODES) {
    it(`[F08] ${mode} call: a verified removal states the quantity and the total, as the outcome and for a repeat and 6 after it`, async () => {
      const call = await recordedCall(mode);
      const { h, record } = call;
      const quantity = about('quantity', lineOf(h, COFFEE).lineId);
      await sendFromMenu(call, REMOVAL);
      approve(h);
      h.fakes.register.setQuantity(COFFEE, 0);
      verifyRemoval(h);
      record.fresh();
      // The line is held while other lines about the same write may come, and told as it is sent.
      const sentAt = h.scheduler.now() + h.config.timing.coalesceMs;
      await h.settle(AFTER_MS);
      const after = afterClosed(mode);
      expect(record.fresh()).toEqual([
        { ...line(h, 'outcome', COFFEE_GONE, [quantity, TOTAL], 2), at: sentAt },
        ...after.map((words) => ({ ...line(h, 'outcome', words, [], 2), at: sentAt })),
      ]);
      lastLinesHeard(h, 1 + after.length);
      for (const key of ['7', '6']) {
        await press(h, key);
        expect(record.fresh(), key).toEqual([line(h, 'answer', COFFEE_GONE, [quantity, TOTAL], 2)]);
      }
    });
  }

  it('[F08] the review total states the total, also said again by 7; so does the notice that it no longer stands, with the total then', async () => {
    const { h, record } = await recordedCall();
    h.fakes.register.setState('READY');
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await h.settle();
    expect(record.fresh()).toEqual([line(h, 'answer', READY_1140, [TOTAL], 2)]);
    await h.settle(1_000);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', READY_1140, [TOTAL], 2)]);

    h.fakes.register.setState('SCANNING');
    h.fakes.register.setQuantity(COFFEE, 1);
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
    await h.settle();
    expect(record.fresh()).toEqual([
      line(
        h,
        'outcome',
        `Your basket changed after it was marked ready, so the earlier review total no longer stands. ${TOTAL_900}`,
        [TOTAL],
        4,
      ),
    ]);
  });

  it('[F08] alerts: turning them on states the quantities it mentions, and an alert states what it tells of its line: the quantity, the discount, or both; each once, when it is said', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    await say(call, { kind: 'alerts', repeats: true, discounts: true });
    expect(record.fresh()).toEqual([
      line(
        h,
        'answer',
        'Repeat and discount alerts are on. Two packets of instant coffee are on the register.',
        [REPEATS],
        1,
      ),
    ]);
    await say(call, { kind: 'watch', lineId: lineOf(h, TEA).lineId });
    expect(record.fresh()).toEqual([
      line(h, 'answer', 'I am now following tea. I will tell you when it changes.', [], 1),
    ]);
    await h.settle(AFTER_MS);
    const bread = about('quantity', lineOf(h, BREAD).lineId);
    const tea = about('quantity', lineOf(h, TEA).lineId);
    const rice = about('discount', lineOf(h, RICE).lineId);

    /** The alert, told once, as it is said: once its hold has passed. */
    const alertSaid = async (said: string, states: Question[], bill: number): Promise<void> => {
      expect(record.fresh(), 'before the alert is said').toEqual([]);
      const at = h.scheduler.now() + h.config.timing.coalesceMs;
      await h.settle(AFTER_MS);
      expect(record.fresh()).toEqual([{ ...line(h, 'alert', said, states, bill), at }]);
    };
    h.fakes.register.scan(BREAD);
    await alertSaid('Two loaves of bread are on the register.', [bread], 2);
    h.fakes.register.setDiscount(RICE, 4_000);
    await alertSaid('Rice now has a discount of forty rupees.', [rice], 3);
    h.fakes.register.setQuantity(TEA, 0);
    await alertSaid('Tea is no longer on the bill. I have stopped following it.', [tea], 4);
  });

  it('[F08] the item line of the keypad menu states the quantity of its item; the action line and the quantity prompt state nothing', async () => {
    const { h, record } = await recordedCall();
    const coffee = lineOf(h, COFFEE);
    const rice = lineOf(h, RICE);
    await press(h, '#');
    expect(record.fresh()).toEqual([
      line(h, 'answer', itemLineOf(h, 'opened', COFFEE), [about('quantity', coffee.lineId)], 1),
    ]);
    h.fakes.register.setQuantity(RICE, 4);
    await h.settle();
    await press(h, '2');
    const four =
      'Rice, four bags. Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';
    expect(record.fresh()).toEqual([line(h, 'answer', four, [about('quantity', rice.lineId)], 2)]);
    await press(h, '1');
    expect(record.fresh()).toEqual([line(h, 'answer', actionLine(rice.item), [], 2)]);
    await press(h, '1');
    expect(record.fresh()).toEqual([line(h, 'answer', quantityPrompt(rice.item), [], 2)]);
  });

  it('[F08] lines that state no fact of the bill are told with nothing stated: help, a key with no action, pause and back', async () => {
    const { h, record } = await recordedCall();
    const said: string[] = [];
    for (const key of ['0', '1', '*', '*']) {
      h.fresh();
      await press(h, key);
      const [words, ...more] = h.fresh();
      expect(more).toEqual([]);
      said.push(words ?? '');
      expect(record.fresh(), key).toEqual([line(h, 'answer', words ?? '', [], 1)]);
    }
    expect(new Set(said).size).toBe(4);
    expect(said.slice(2)).toEqual([SPEECH_PAUSED, SPEECH_RESUMED]);
  });

  it('[F08] while the bill cannot be checked an answer, the review total and the item line state nothing; the answer said again once it can states the total', async () => {
    const { h, record } = await recordedCall();
    h.fakes.register.setAvailability('stale');
    await press(h, '3');
    expect(record.fresh()).toEqual([line(h, 'answer', STALE_TOTAL, [], 'stale')]);
    h.fakes.register.setAvailability('gap');
    await press(h, '7');
    expect(record.fresh()).toEqual([
      line(
        h,
        'answer',
        'The total is unavailable right now, because some updates from the register were missed.',
        [],
        'gap',
      ),
    ]);
    h.fakes.register.setAvailability(null);
    h.fakes.register.setQuantity(COFFEE, 1);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_900, [TOTAL], 2)]);

    h.press('#');
    h.fakes.register.setAvailability('stale');
    await h.settle();
    const [item] = record.fresh();
    expect(item).toEqual(line(h, 'answer', item?.words ?? '', [], 'stale'));
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await h.settle();
    expect(record.fresh()).toEqual([
      line(h, 'answer', `Your basket was marked ready for checkout. ${STALE_TOTAL}`, [], 'stale'),
    ]);
  });

  it('[F08] while the store’s prices or discounts are incomplete, the answer to 3, the review total and the notice that it no longer stands only say why, and state nothing, also said again by 7; once they are complete, 7 states the total', async () => {
    const { h, record } = await recordedCall();
    const complete = (prices: boolean, discounts: boolean): void => {
      h.fakes.register.setCompleteness({ prices, discounts });
    };
    const noPrices = 'The total is unavailable, because the price information is incomplete.';
    const noDiscounts = 'The total is unavailable, because the discount information is incomplete.';
    complete(false, true);
    await press(h, '3');
    expect(record.fresh()).toEqual([line(h, 'answer', noPrices, [], 1)]);
    complete(true, false);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', noDiscounts, [], 1)]);
    complete(true, true);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_1140, [TOTAL], 1)]);

    // The review total is the call's own line: in words, also when 7 says it again.
    const ready = (why: string): string =>
      `Your basket is marked ready for checkout. ${why} Say repeat to hear it again.`;
    complete(false, true);
    h.fakes.register.setState('READY');
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await h.settle();
    expect(record.fresh()).toEqual([line(h, 'answer', ready(noPrices), [], 2)]);
    complete(true, false);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', ready(noDiscounts), [], 2)]);
    complete(true, true);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', READY_1140, [TOTAL], 2)]);

    complete(false, true);
    h.fakes.register.setState('SCANNING');
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
    await h.settle();
    const withdrawn = `Your basket changed after it was marked ready, so the earlier review total no longer stands. ${noPrices}`;
    expect(record.fresh()).toEqual([line(h, 'outcome', withdrawn, [], 3)]);
  });

  it('[F08] a price asked for in speech: stated while the prices are complete, nothing while they are not, and for an item off the bill its quantity, as the words say only that it is gone', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { lineId } = lineOf(h, COFFEE);
    const price = about('unitPrice', lineId);
    await ask(call, price);
    const given = 'The unit price of instant coffee is two hundred forty rupees, for one packet.';
    expect(record.fresh()).toEqual([line(h, 'answer', given, [price], 1)]);
    h.fakes.register.setCompleteness({ prices: false, discounts: true });
    await askAgain(call);
    const withheld =
      'The unit price of instant coffee is unavailable, because the price information is incomplete.';
    expect(record.fresh()).toEqual([line(h, 'answer', withheld, [], 1)]);
    h.fakes.register.setCompleteness({ prices: true, discounts: true });
    h.fakes.register.setQuantity(COFFEE, 0);
    await askAgain(call);
    const gone = 'Instant coffee is no longer on the bill.';
    expect(record.fresh()).toEqual([line(h, 'answer', gone, [about('quantity', lineId)], 2)]);
  });

  it('[F08] an outcome the caller cut into is told again when it is said again, and a copy sent after a platform error is told again, each from the bill as it is then', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const quantity = about('quantity', lineOf(h, COFFEE).lineId);
    await sendFromMenu(call, REMOVAL);
    record.fresh();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DECLINED', decision: 'declined' });
    await h.settle();
    const declined =
      'The cashier declined your request for instant coffee. Two packets are on the register.';
    expect(record.fresh()).toEqual([line(h, 'outcome', declined, [quantity], 1)]);
    h.interrupt();
    h.fakes.register.setQuantity(COFFEE, 1);
    await h.settle(QUIET_MS);
    const now =
      'The cashier declined your request for instant coffee. One packet is on the register.';
    expect(record.fresh()).toEqual([line(h, 'outcome', now, [quantity], 2)]);
    h.tracker.finish();

    await press(h, '3');
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_900, [TOTAL], 2)]);
    h.fakes.register.setQuantity(COFFEE, 2);
    platformError(h);
    await h.settle();
    expect(record.fresh()).toEqual([line(h, 'answer', TOTAL_1140, [TOTAL], 3)]);
    expect(h.said().slice(-2)).toEqual([TOTAL_900, TOTAL_1140]);
  });

  it('[F08] a line the socket refused is told, though it is not heard, and told again each time the queue tries it again', async () => {
    const record = recording();
    const call = bareCall((deps) =>
      createConversationFlow(deps, {
        ...conversationParts(deps),
        noticeListeners: [record.listener],
      }),
    );
    call.session.start();
    call.socket.open = false;
    await call.scheduler.advanceByAsync(0);
    expect(record.fresh().map(({ words }) => words)).toEqual([welcome()]);
    expect(call.said()).toEqual([]);
    call.socket.open = true;
    call.session.speech.say({ priority: 'answer', render: () => 'Another line.' });
    await call.scheduler.advanceByAsync(0);
    // The other line was queued with the session itself, so it is not the conversation's.
    expect(call.said()).toEqual([welcome(), 'Another line.']);
    expect(record.fresh().map(({ words }) => words)).toEqual([welcome()]);
  });

  for (const mode of MODES) {
    it(`[F08] ${mode} call with most keys: the record is told every line that is not the consent gate’s, once for each time it is sent, in the same order, with the same words and priority`, async () => {
      const record = recording();
      const call = await callWith(mode, [record.listener]);
      await mostKeys(call);
      const sent = sentLines(call.h);
      const own = sent.filter(({ gate }) => gate === false);
      expect(sent.length - own.length, 'lines of the gate’s: a readback and an offer').toBe(2);
      expect(own.length).toBeGreaterThan(25);
      expect(record.told.map(({ words, priority }) => ({ words, priority, gate: false }))).toEqual(
        own,
      );
      const times = record.told.map(({ at }) => at);
      expect(times).toEqual([...times].sort((a, b) => a - b));
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * Lines that give a fact only sometimes
 * ------------------------------------------------------------------------------------------ */

/**
 * From now on the call reads its bill as it is made here from the register's own, each time it
 * reads it; `time` counts the readings from one. For a value the register does not take, and for a
 * bill that is another at every reading.
 */
function readsBillAs(
  h: ConversationHarness,
  made: (bill: BasketFacts, time: number) => BasketView,
): void {
  const { query } = h.fakes;
  const own = query.view.bind(query);
  let time = 0;
  vi.spyOn(query, 'view').mockImplementation(() => {
    const bill = own();
    if (!bill.available) return bill;
    time += 1;
    return made(bill, time);
  });
}

/** The bill with these facts of an item's line changed by hand. */
function withLine(bill: BasketFacts, sku: string, changes: Partial<LineFacts>): BasketFacts {
  const lines = bill.lines.map((each) => (each.item.sku === sku ? { ...each, ...changes } : each));
  return { ...bill, lines };
}

const NOTHING_SENT = 'Nothing was sent.';
const billShows = (count: string): string =>
  `${NOTHING_SENT} The bill shows ${count} of instant coffee.`;

describe('[F08] a request for the quantity the bill already shows: "The bill shows two packets of instant coffee." states the quantity of the line it is said of', () => {
  /** Two packets asked for while two are on the bill; the refusal is queued and not yet sent. */
  const WAYS: readonly {
    readonly way: string;
    readonly ask: (call: HarnessCall) => Promise<void>;
  }[] = [
    {
      way: 'entered in the keypad menu',
      async ask({ h }) {
        for (const key of ['#', '1', '1']) await press(h, key);
        h.press('2#');
      },
    },
    {
      way: 'asked for in speech and refused as it is drafted',
      async ask({ h, resolver }) {
        const { lineId } = lineOf(h, COFFEE);
        resolver.next = {
          kind: 'change',
          change: { lineId, proposal: { kind: 'setQuantity', quantity: 2 } },
        };
        h.speak('Some words of the caller.');
        await answerArrives();
      },
    },
    {
      way: 'asked for in speech and refused by the resolver',
      async ask({ h, resolver }) {
        resolver.next = { kind: 'refuse', reason: 'noChange', item: lineOf(h, COFFEE).item };
        h.speak('Some words of the caller.');
        await answerArrives();
      },
    },
  ];

  for (const { way, ask: askFor } of WAYS) {
    /** The call once the refusal is queued, with what it was told before forgotten. */
    const refusedCall = async (): Promise<HarnessCall & { readonly record: Recording }> => {
      const call = await recordedCall();
      await askFor(call);
      call.record.fresh();
      call.h.fresh();
      return call;
    };

    it(`[F08] ${way}: told with the quantity; said again by 7, for a repeat in speech and after a platform error, with the quantity as it is then`, async () => {
      const call = await refusedCall();
      const { h, record } = call;
      const coffee = about('quantity', lineOf(h, COFFEE).lineId);
      await h.settle();
      expect(h.fresh()).toEqual([billShows('two packets')]);
      expect(record.fresh()).toEqual([line(h, 'answer', billShows('two packets'), [coffee], 1)]);
      h.fakes.register.setQuantity(COFFEE, 3);
      await press(h, '7');
      expect(record.fresh()).toEqual([line(h, 'answer', billShows('three packets'), [coffee], 2)]);
      h.fakes.register.setQuantity(COFFEE, 1);
      await askAgain(call);
      expect(record.fresh()).toEqual([line(h, 'answer', billShows('one packet'), [coffee], 3)]);
      h.fakes.register.setQuantity(COFFEE, 4);
      platformError(h);
      await h.settle();
      expect(record.fresh()).toEqual([line(h, 'answer', billShows('four packets'), [coffee], 4)]);
    });

    it(`[F08] ${way}: changed on the bill between the asking and the line, it is told with the quantity the words give, from the bill they came from`, async () => {
      const { h, record } = await refusedCall();
      const coffee = about('quantity', lineOf(h, COFFEE).lineId);
      h.fakes.register.setQuantity(COFFEE, 3);
      expect(record.fresh(), 'before the line is sent').toEqual([]);
      await h.settle();
      expect(record.fresh()).toEqual([line(h, 'answer', billShows('three packets'), [coffee], 2)]);
    });

    it(`[F08] ${way}: its item taken off and scanned again before the line, it is told with the quantity of the new line, the one shown; off the bill and scanned once more, by 7, with that of the line then`, async () => {
      const { h, record } = await refusedCall();
      const { register } = h.fakes;
      const asked = lineOf(h, COFFEE).lineId;
      register.setQuantity(COFFEE, 0);
      const second = register.scan(COFFEE).lineId;
      await h.settle();
      const one = billShows('one packet');
      expect(record.fresh()).toEqual([line(h, 'answer', one, [about('quantity', second)], 3)]);
      register.setQuantity(COFFEE, 0);
      const third = register.scan(COFFEE).lineId;
      await press(h, '7');
      expect(record.fresh()).toEqual([line(h, 'answer', one, [about('quantity', third)], 5)]);
      expect(new Set([asked, second, third]).size).toBe(3);
    });

    it(`[F08] ${way}: "Nothing was sent." alone states nothing, as while its item is off the bill, the bill cannot be checked or its quantity cannot be said; by 7 the quantity is told once the words give it, and no longer once they do not`, async () => {
      const { h, record } = await refusedCall();
      const { register } = h.fakes;
      register.setQuantity(COFFEE, 0);
      await h.settle();
      expect(record.fresh()).toEqual([line(h, 'answer', NOTHING_SENT, [], 2)]);
      const coffee = about('quantity', register.scan(COFFEE).lineId);
      await press(h, '7');
      const one = billShows('one packet');
      expect(record.fresh()).toEqual([line(h, 'answer', one, [coffee], 3)]);
      for (const reason of ['stale', 'gap'] as const) {
        register.setAvailability(reason);
        await press(h, '7');
        expect(record.fresh()).toEqual([line(h, 'answer', NOTHING_SENT, [], reason)]);
      }
      register.setAvailability(null);
      await press(h, '7');
      expect(record.fresh()).toEqual([line(h, 'answer', one, [coffee], 3)]);
      readsBillAs(h, (bill) => withLine(bill, COFFEE, { quantity: 100 }));
      await press(h, '7');
      expect(record.fresh()).toEqual([line(h, 'answer', NOTHING_SENT, [], 3)]);
    });

    it(`[F08] ${way}: from a bill that is another at every reading, it is told with the line of the very reading the words came from`, async () => {
      const { h, record } = await refusedCall();
      const { item } = lineOf(h, COFFEE);
      const readings: { readonly words: string; readonly lineId: LineId }[] = [];
      readsBillAs(h, (bill, time) => {
        const lineId = LineIdSchema.parse(`line-read-${String(time)}`);
        const read = withLine(bill, COFFEE, { quantity: time, lineId });
        readings.push({ words: refusalText(read, 'noChange', item), lineId });
        return read;
      });
      await h.settle();
      await press(h, '7');
      const told = record.fresh();
      expect(told).toHaveLength(2);
      expect(new Set(told.map(({ words }) => words)).size).toBe(2);
      for (const { words, states } of told) {
        const from = readings.filter((reading) => reading.words === words);
        expect(from, words).toHaveLength(1);
        expect(states).toEqual(from.map(({ lineId }) => about('quantity', lineId)));
      }
    });
  }

  for (const { way, ask: askFor } of WAYS.slice(1)) {
    it(`[F08] ${way} while a request for another item waits for its key: told with the quantity of the item shown, and nothing of the item that waits`, async () => {
      const call = await recordedCall();
      const { h, record, resolver } = call;
      const proposal = { kind: 'setQuantity', quantity: 3 } as const;
      resolver.next = { kind: 'change', change: { lineId: lineOf(h, TEA).lineId, proposal } };
      h.speak('Some words of the caller.');
      await h.settle();
      await h.armReadback();
      record.fresh();
      const [question] = h.fresh().slice(-1);
      await askFor(call);
      await h.settle();
      const words = billShows('two packets');
      const coffee = about('quantity', lineOf(h, COFFEE).lineId);
      expect(record.fresh()).toEqual([line(h, 'answer', words, [coffee], 1)]);
      // The question of the tea comes again after it. It is the gate's line, and no answer.
      expect(question).toBe(
        'Tea, 250 g box. Ask the cashier to change one box to three? Please say yes to send it, or no to cancel it.',
      );
      expect(h.fresh()).toEqual([words, question]);
    });
  }
});

describe('[F08] every other refusal, a question back and the recovery prompt state nothing', () => {
  it('[F08] in the resolver’s words', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const coffee = lineOf(h, COFFEE).item;
    const filter = catalogItem(h, 'COF-F');
    const refused = (
      reason: Exclude<ResolveRefusal, 'noChange'>,
      item: SpokenItem | null,
    ): Resolution => ({ kind: 'refuse', reason, item });
    // Each is said, and then said again by 7, a key that acts: so each is the first in a row of
    // words that the call could not take up, and a line said again keeps its words.
    const sayHelp =
      "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
    const cases: readonly (readonly [Resolution, string])[] = [
      [refused('unsupported', null), sayHelp],
      [refused('unsupported', coffee), sayHelp],
      [refused('notARequest', coffee), `I did not take that as a request. ${NOTHING_SENT}`],
      [refused('notOnBill', filter), 'Filter coffee is not on the bill.'],
      [refused('notOnBill', coffee), NOTHING_SENT],
      [
        refused('quantityOutOfRange', coffee),
        `A quantity must be from zero to ninety-nine. ${NOTHING_SENT}`,
      ],
      [refused('unavailable', coffee), 'I cannot check the bill right now.'],
      [
        { kind: 'clarify', question: { kind: 'whichItem', items: [coffee, filter] } },
        'Which coffee do you mean: instant coffee or filter coffee?',
      ],
      [
        { kind: 'clarify', question: { kind: 'howManyRemain', item: coffee } },
        'How many should remain?',
      ],
      [{ kind: 'recover', reason: 'timeout' }, recoveryText('timeout', 'first')],
      // The line after two questions back keeps its keypad options, whatever came before it.
      [{ kind: 'recover', reason: 'clarificationLimit' }, recoveryText('clarificationLimit')],
    ];
    for (const [resolution, words] of cases) {
      await say(call, resolution);
      expect(record.fresh()).toEqual([line(h, 'answer', words, [], 1)]);
      await press(h, '7');
      expect(record.fresh(), 'said again').toEqual([line(h, 'answer', words, [], 1)]);
    }
  });

  it('[F08] in the draft dialog’s words', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { register } = h.fakes;
    const { lineId } = lineOf(h, COFFEE);
    const refuses = async (quantity: number, words: string, bill: Told['bill']): Promise<void> => {
      record.fresh();
      const proposal = { kind: 'setQuantity', quantity } as const;
      await say(call, { kind: 'change', change: { lineId, proposal } });
      expect(record.fresh()).toEqual([line(h, 'answer', words, [], bill)]);
    };
    const range = `A quantity must be from zero to ninety-nine. ${NOTHING_SENT}`;
    await refuses(100, range, 1);
    register.setAvailability('stale');
    await refuses(1, 'I cannot check the bill right now.', 'stale');
    register.setAvailability(null);
    h.fresh();
    await sendFromMenu(call, REMOVAL);
    // In answer to speech: the status is asked for in words.
    const open = 'A request is already open. You can ask for its status.';
    await refuses(1, open, 1);
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DECLINED', decision: 'declined' });
    await h.settle(AFTER_MS);
    register.setQuantity(COFFEE, 0);
    await refuses(1, 'Instant coffee is not on the bill.', 2);
    // Its item is on the bill again, though the line asked about is not: nothing is claimed.
    register.scan(COFFEE);
    await refuses(1, NOTHING_SENT, 3);
    register.setState('CLOSED');
    await refuses(1, `The checkout is closed. ${NOTHING_SENT}`, 4);
  });
});

describe('[F08] an alert and the item line of the keypad menu state a fact only when their words say it', () => {
  it('[F08] "was updated" and "changed" state nothing: a quantity that cannot be said, and a discount that cannot be said or is not complete; the other fact of the same alert is stated', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { register } = h.fakes;
    await say(call, { kind: 'alerts', repeats: true, discounts: true });
    await h.settle(AFTER_MS);
    record.fresh();
    const bread = lineOf(h, BREAD).lineId;
    let byHand: Partial<LineFacts> = {};
    readsBillAs(h, (bill) => withLine(bill, BREAD, byHand));

    /** The one alert about bread after this, as it is told. */
    const alerted = async (
      change: () => void,
      words: string,
      states: readonly Question[],
      bill: number,
    ): Promise<void> => {
      change();
      const at = h.scheduler.now() + h.config.timing.coalesceMs;
      await h.settle(AFTER_MS);
      expect(record.fresh()).toEqual([{ ...line(h, 'alert', words, states, bill), at }]);
    };
    const scan = (): void => void register.scan(BREAD);
    const discount = (paise: number): void => void register.setDiscount(BREAD, paise);
    const changed = 'The discount on bread changed.';

    byHand = { quantity: 100 };
    await alerted(scan, 'Bread was updated.', [], 2);
    byHand = {};
    const three = 'Three loaves of bread are on the register.';
    await alerted(scan, three, [about('quantity', bread)], 3);

    byHand = { discountPaise: 0.5 };
    await alerted(() => discount(1_000), changed, [], 4);
    byHand = {};
    register.setCompleteness({ prices: true, discounts: false });
    await alerted(() => discount(2_000), changed, [], 5);

    const scanAndDiscount = (paise: number) => (): void => {
      scan();
      discount(paise);
    };
    const four = `Four loaves of bread are on the register. ${changed}`;
    await alerted(scanAndDiscount(1_000), four, [about('quantity', bread)], 7);
    register.setCompleteness({ prices: true, discounts: true });
    byHand = { quantity: 100 };
    const thirty = 'Bread was updated. Bread now has a discount of thirty rupees.';
    await alerted(scanAndDiscount(3_000), thirty, [about('discount', bread)], 9);
  });

  it('[F08] an alert about a line taken off the bill before it is said states its quantity, whatever it had to tell', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { register } = h.fakes;
    await say(call, { kind: 'alerts', repeats: true, discounts: true });
    await h.settle(AFTER_MS);
    record.fresh();
    const rice = about('quantity', lineOf(h, RICE).lineId);
    register.setDiscount(RICE, 4_000);
    register.setQuantity(RICE, 0);
    const at = h.scheduler.now() + h.config.timing.coalesceMs;
    await h.settle(AFTER_MS);
    const gone = 'Rice is no longer on the bill.';
    expect(record.fresh()).toEqual([{ ...line(h, 'alert', gone, [rice], 3), at }]);
  });

  it('[F08] an alert about a line taken off the bill whose item is scanned again before it is said: with how many there are now it states the quantity, under that line; with only a discount to tell it states nothing', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { register } = h.fakes;
    await say(call, { kind: 'alerts', discounts: true });
    const coffee = lineOf(h, COFFEE).lineId;
    await say(call, { kind: 'watch', lineId: coffee });
    await h.settle(AFTER_MS);
    record.fresh();
    /** The one alert once the line of an item is removed and the item scanned again, as it is told. */
    const alerted = async (
      sku: typeof COFFEE,
      words: string,
      states: readonly Question[],
      bill: number,
    ): Promise<void> => {
      const { lineId } = lineOf(h, sku);
      register.setQuantity(sku, 0);
      expect(register.scan(sku).lineId, 'the new line').not.toBe(lineId);
      const at = h.scheduler.now() + h.config.timing.coalesceMs;
      await h.settle(AFTER_MS);
      expect(record.fresh()).toEqual([{ ...line(h, 'alert', words, states, bill), at }]);
    };
    const again =
      'Instant coffee was removed and added again. One packet of instant coffee is on the register. I have stopped following it.';
    await alerted(COFFEE, again, [about('quantity', coffee)], 3);
    register.setDiscount(RICE, 4_000);
    await alerted(RICE, 'Rice was removed and added again.', [], 6);
  });

  it('[F08] asked to follow an item taken off the bill: the reply, and 7 after it, say what the bill shows then, off it or removed and added again, and state nothing', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    const { register } = h.fakes;
    const bread = lineOf(h, BREAD).lineId;
    register.setQuantity(BREAD, 0);
    await say(call, { kind: 'watch', lineId: bread });
    const gone = 'Bread is no longer on the bill, so I cannot follow it.';
    expect(record.fresh()).toEqual([line(h, 'answer', gone, [], 2)]);
    register.scan(BREAD);
    await press(h, '7');
    expect(record.fresh()).toEqual([
      line(h, 'answer', 'Bread was removed and added again.', [], 3),
    ]);
    register.setQuantity(BREAD, 0);
    await press(h, '7');
    expect(record.fresh()).toEqual([line(h, 'answer', gone, [], 4)]);
  });

  const KEYS = 'Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';

  it('[F08] the item line states nothing when only the name is said: its item off the bill as the line is sent, scanned again as another line, or with a quantity that cannot be said; and the quantity when the words give it again', async () => {
    const { h, record } = await recordedCall();
    const { register } = h.fakes;
    /** The menu opened at its first item, with this done before its line is sent; then left. */
    const opened = async (change: () => void = () => undefined): Promise<Told[]> => {
      h.press('#');
      change();
      await h.settle();
      const told = record.fresh();
      await press(h, '0');
      expect(record.fresh()).toEqual([
        line(h, 'answer', MENU_LEFT, [], billOf(h.deps.facades.query.view())),
      ]);
      return told;
    };
    const offered = (item: string): string => `Keypad menu. ${item}. ${KEYS}`;
    expect(await opened(() => register.setQuantity(COFFEE, 0))).toEqual([
      line(h, 'answer', offered('Instant coffee'), [], 2),
    ]);
    const rice = lineOf(h, RICE).lineId;
    expect(
      await opened(() => {
        register.setQuantity(RICE, 0);
        expect(register.scan(RICE).lineId).not.toBe(rice);
      }),
    ).toEqual([line(h, 'answer', offered('Rice'), [], 4)]);

    let quantity = 100;
    readsBillAs(h, (bill) => withLine(bill, BREAD, { quantity }));
    expect(await opened()).toEqual([line(h, 'answer', offered('Bread'), [], 4)]);
    quantity = 99;
    const bread = about('quantity', lineOf(h, BREAD).lineId);
    expect(await opened()).toEqual([
      line(h, 'answer', offered('Bread, ninety nine loaves'), [bread], 4),
    ]);
  });

  for (const first of ['said', 'not said'] as const) {
    it(`[F08] from a bill whose quantity can be said at every second reading, ${first} at the first: an alert and the item line are told with the quantity exactly when the words give it`, async () => {
      const call = await recordedCall();
      const { h, record } = call;
      await say(call, { kind: 'alerts', repeats: true });
      await h.settle(AFTER_MS);
      record.fresh();
      const odd = first === 'said' ? 1 : 0;
      readsBillAs(h, (bill, time) => {
        const quantity = time % 2 === odd ? 2 : 100;
        return withLine(withLine(bill, COFFEE, { quantity }), BREAD, { quantity });
      });
      const bread = about('quantity', lineOf(h, BREAD).lineId);
      const coffee = about('quantity', lineOf(h, COFFEE).lineId);
      h.fakes.register.scan(BREAD);
      await h.settle(AFTER_MS);
      h.press('#');
      await h.settle();
      const [alert, item, ...more] = record.fresh();
      expect(more).toEqual([]);
      const given = (words = '', patterns: readonly string[], of: Question): Question[] => {
        expect(patterns).toContain(words);
        return words === patterns[0] ? [of] : [];
      };
      const alerts = ['Two loaves of bread are on the register.', 'Bread was updated.'];
      const items = [
        `Keypad menu. Instant coffee, two packets. ${KEYS}`,
        `Keypad menu. Instant coffee. ${KEYS}`,
      ];
      expect(alert?.states, alert?.words).toEqual(given(alert?.words, alerts, bread));
      expect(item?.states, item?.words).toEqual(given(item?.words, items, coffee));
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * What it is never told
 * ------------------------------------------------------------------------------------------ */

describe('[F08] what the record is never told', () => {
  it('[F08] the readback of a draft, though it states the quantity, also when it is read again after a cut, and the line that stops the readings; then that the draft was cancelled is told', async () => {
    const { h, record } = await recordedCall();
    const reading = draftReadback(await draftRemoval(h));
    expect(reading).toContain('two packets');
    // Told of the menu's two lines before it: the item line and the action line.
    expect(record.fresh()).toHaveLength(2);
    // The reading again after each cut but the last, then the line that stops them.
    await stopReplays(h, () => reading);
    await press(h, '7');
    expect(h.fresh(), 'read again for 7').toEqual([reading]);
    await h.settle(AFTER_MS);
    expect(record.fresh(), 'what the record was told of all of it').toEqual([]);
    await press(h, '2');
    const cancelled = draftEndedText('cancelled', lineOf(h, COFFEE).item);
    expect(h.fresh()).toEqual([cancelled]);
    expect(record.fresh()).toEqual([line(h, 'answer', cancelled ?? '', [], 1)]);
  });

  it('[F08] the prompt after a key that came while the call cannot tell whether the readback finished, and the words said in place of a reading while the bill cannot be checked', async () => {
    let lost = false;
    const { h, record } = await recordedCall('staffed', (scripted) => ({
      ...scripted,
      answer: (id) => (lost ? 'unknown' : scripted.answer(id)),
    }));
    const reading = draftReadback(await draftRemoval(h));
    record.fresh();
    lost = true;
    await press(h, '1');
    await h.settle(AFTER_MS);
    expect(h.fresh(), 'a key while the call cannot tell').toEqual([repromptLine(), reading]);
    lost = false;
    h.fakes.register.setAvailability('stale');
    h.interrupt();
    await h.settle(AFTER_MS);
    expect(h.fresh(), 'in place of a reading').toEqual([READBACK_WITHHELD_WORDS]);
    expect(record.fresh(), 'what the record was told of all of it').toEqual([]);
  });

  it('[F08] the offer to withdraw a request, said after the status that 6 gives, which is told', async () => {
    const call = await recordedCall();
    const { h, record } = call;
    await sendFromMenu(call, REMOVAL);
    record.fresh();
    await press(h, '6');
    expect(h.fresh()).toEqual([SENDING, withdrawOffer(lineOf(h, COFFEE).item)]);
    expect(record.fresh()).toEqual([line(h, 'answer', SENDING, [], 1)]);
  });

  it('[F08] the session’s own feed-loss notice, after platform errors in a row', async () => {
    const { h, record } = await recordedCall();
    h.fresh();
    for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) platformError(h);
    await h.settle();
    // The first error also sends the line before it again, which the record is told.
    expect(h.fresh()).toEqual([FEED_LOSS, CONNECTED]);
    expect(record.fresh()).toEqual([line(h, 'answer', CONNECTED, [], 1)]);
  });

  it('[F08] a line withdrawn before it is rendered: the item line of the keypad menu, as the menu moves on at once, and a line the record itself takes back', async () => {
    const { h, record } = await recordedCall();
    const coffee = lineOf(h, COFFEE);
    h.press('#');
    h.press('1');
    await h.settle();
    expect(h.fresh()).toEqual([actionLine(coffee.item)]);
    expect(record.fresh()).toEqual([line(h, 'answer', actionLine(coffee.item), [], 1)]);

    h.fakes.register.setAvailability(null);
    const { speech } = record.session();
    const kept = speech.say({ priority: 'answer', render: () => 'A line kept.' });
    const id = speech.say({ priority: 'answer', render: () => 'A line taken back.' });
    expect(speech.cancel(id)).toBe(true);
    await h.settle();
    expect(speech.cancel(kept), 'once it was sent').toBe(false);
    expect(h.fresh()).toEqual(['A line kept.']);
    expect(record.fresh()).toEqual([line(h, 'answer', 'A line kept.', [], 1)]);
  });

  it('[F08] an alert that gives way to the outcome about the same write', async () => {
    const call = await recordedCall();
    const { h, resolver, record } = call;
    resolver.next = { kind: 'watch', lineId: lineOf(h, COFFEE).lineId };
    h.speak('Follow the coffee.');
    await h.settle(AFTER_MS);
    h.fresh();
    await sendFromMenu(call, REMOVAL);
    record.fresh();
    approve(h);
    h.fakes.register.setQuantity(COFFEE, 0);
    verifyRemoval(h);
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([COFFEE_GONE]);
    expect(record.fresh().map(({ priority, words }) => [priority, words])).toEqual([
      ['outcome', COFFEE_GONE],
    ]);
  });

  it('[F08] a line that renders to no words or whose rendering throws, at every priority; the lines around it are told', async () => {
    const record = recording();
    const { h } = await callWith('staffed', [
      record.listener,
      {
        noticed(_notice, { speech }) {
          for (const priority of ['safety', 'outcome', 'answer', 'alert'] as const) {
            const states = (): Question[] => [TOTAL];
            speech.say({ priority, states, render: () => `${priority} before` });
            speech.say({ priority, states, render: () => '' });
            speech.say({
              priority,
              states,
              render: () => {
                throw new Error('No words.');
              },
            });
            speech.say({ priority, states, render: () => `${priority} after` });
          }
        },
      },
    ]);
    record.fresh();
    h.fakes.register.setAvailability(null);
    await h.settle();
    const lines = (['safety', 'outcome', 'answer', 'alert'] as const).flatMap((priority) => [
      line(h, priority, `${priority} before`, [TOTAL], 1),
      line(h, priority, `${priority} after`, [TOTAL], 1),
    ]);
    expect(h.fresh()).toEqual(lines.map(({ words }) => words));
    expect(record.fresh()).toEqual(lines);
  });

  it('[F08] anything once the call is over: a line still waiting, a line queued after, a notice, a second end; and nothing is asked of those lines', async () => {
    const { h, record } = await recordedCall();
    const asked: string[] = [];
    const waiting: Utterance = {
      priority: 'answer',
      render: () => {
        asked.push('words');
        return 'A line.';
      },
      states: () => {
        asked.push('states');
        return [];
      },
    };
    h.fakes.register.setAvailability(null);
    const { speech } = record.session();
    // The same line is told while the call goes on.
    speech.say(waiting);
    await h.settle();
    expect(asked.splice(0)).toEqual(['words', 'states']);
    expect(record.fresh()).toEqual([line(h, 'answer', 'A line.', [], 1)]);

    speech.say(waiting);
    h.press('3');
    const notices = record.notices.length;
    h.hangUp();
    expect(record.stops()).toBe(1);
    speech.say(waiting);
    h.fakes.register.setAvailability('stale');
    h.flow.ended('socket', h.view());
    await h.settle(AFTER_MS);
    expect(asked).toEqual([]);
    expect(record.fresh()).toEqual([]);
    expect(record.notices).toHaveLength(notices);
    expect(record.stops()).toBe(1);
  });

  it('[F08] a line the session still says, and a notice the facade still delivers, after `stop`: what they ask is not asked, and the line is said as it is', async () => {
    const record = recording();
    const delivering: ((notice: BasketNotice) => void)[] = [];
    const h = await staffedCall({
      flow: (deps) => {
        // A facade whose subscriptions never end, so that only the conversation can stop them.
        const query: DialogDeps['facades']['query'] = {
          ...deps.facades.query,
          onNotice: (listener) => {
            delivering.push(listener);
            return () => undefined;
          },
        };
        const routed: DialogDeps = { ...deps, facades: { ...deps.facades, query } };
        const parts = conversationParts(routed);
        return createConversationFlow(routed, { ...parts, noticeListeners: [record.listener] });
      },
    });
    const notify = (): void => {
      for (const deliver of delivering) {
        deliver({ kind: 'availability', view: h.fakes.query.view() });
      }
    };
    notify();
    expect(record.notices).toHaveLength(1);
    const { speech } = record.session();
    record.fresh();
    h.flow.ended('socket', h.view());
    expect(record.stops()).toBe(1);
    const asked: string[] = [];
    speech.say({
      priority: 'answer',
      render: () => 'A line after the end.',
      states: () => {
        asked.push('states');
        return [TOTAL];
      },
    });
    notify();
    await h.settle();
    expect(h.said().at(-1)).toBe('A line after the end.');
    expect(asked).toEqual([]);
    expect(record.fresh()).toEqual([]);
    expect(record.notices).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The view of a line
 * ------------------------------------------------------------------------------------------ */

const reads = (calls: readonly string[]): number =>
  calls.filter((call) => call === 'query.view').length;

/**
 * A linked call whose facade calls are written down, with the listeners as built, or these. It reads
 * nothing of the bill by itself: what is asked for in its own lines is what these tests are about.
 */
async function watchedCall(
  mode: CallMode,
  listeners?: readonly NoticeListener[],
): Promise<HarnessCall & { readonly calls: string[] }> {
  const resolver = wordsResolver();
  const calls: string[] = [];
  const flow = (deps: DialogDeps): CallFlow => {
    const watched = watchedFacades(deps, calls);
    return createConversationFlow(watched, {
      ...partsWithoutReading(watched),
      resolver,
      ...(listeners === undefined ? {} : { noticeListeners: listeners }),
    });
  };
  const h = mode === 'solo' ? await soloCall({ flow }) : await staffedCall({ flow });
  return { h, resolver, mode, calls };
}

/** A staffed call over the real query facade of a test register, with every view it reads. */
async function registerCall(listener: (register: TestRegister) => NoticeListener): Promise<{
  readonly h: ConversationHarness;
  readonly register: TestRegister;
  readonly read: readonly BasketView[];
}> {
  const register = createTestRegister();
  register.loadSample();
  register.source.link(register.scope());
  const read: BasketView[] = [];
  const h = await staffedCall({
    flow: (deps) => {
      const real = createQueryFacade({ catalog: register.catalog, source: register.source });
      const query = {
        ...real,
        view: () => {
          const view = real.view();
          read.push(view);
          return view;
        },
      };
      const routed: DialogDeps = { ...deps, facades: { ...deps.facades, query } };
      const parts = partsWithoutReading(routed);
      return createConversationFlow(routed, { ...parts, noticeListeners: [listener(register)] });
    },
  });
  return { h, register, read };
}

/** An event missed and the next one delivered, with no snapshot to be had: the view is a gap. */
function openGap(register: TestRegister): void {
  register.source.snapshotsFrom('none');
  register.source.holdEvents();
  register.scan(SKU.tea);
  register.source.deliver(register.scan(SKU.bread));
}

describe('[F08] the view a line is told with', () => {
  it('[F08] is the same view the words came from, not a later one: live, stale and not linked, with the words and the revision of that view', async () => {
    const heard: { line: SaidLine; view: BasketView; from: BasketView | undefined }[] = [];
    const { h, register, read } = await registerCall(() => ({
      noticed: () => undefined,
      said(told) {
        const from = read.at(-1);
        heard.push({ line: told, from, view: told.view() });
      },
    }));
    heard.length = 0;
    const steps: readonly (readonly [() => void, Told['bill'], readonly Question[]])[] = [
      [() => undefined, register.basket().revision, [TOTAL]],
      [() => register.setQuantity(SKU.coffee, 1), register.basket().revision + 1, [TOTAL]],
      [() => register.health('stale'), 'stale', []],
      [() => register.source.link(null), 'notLinked', []],
    ];
    for (const [change, bill, states] of steps) {
      change();
      await press(h, '3');
      const [one, ...more] = heard.splice(0);
      if (one === undefined) throw new Error('expected a line told');
      expect(more).toEqual([]);
      expect(one.view, 'the object the words came from').toBe(one.from);
      expect(billOf(one.view)).toBe(bill);
      expect(one.line.states).toEqual(states);
      expect(one.line.words).toBe(queryAnswer(one.view, TOTAL));
    }
  });

  it('[F08] in a gap: a snapshot the line’s own rendering gets is noticed before the line is told, with its words from it; one that only the record’s read gets is noticed inside `said`, and the line, worded without facts, states nothing', async () => {
    const order: string[] = [];
    const told: (Pick<SaidLine, 'words' | 'states'> & { readonly view: BasketView })[] = [];
    let heal = false;
    const { h, register } = await registerCall((of) => ({
      noticed({ kind, ...notice }) {
        if (kind !== 'availability' || !('view' in notice)) return;
        order.push(`noticed ${notice.view.available ? 'live' : notice.view.reason}`);
      },
      said({ words, states, view }) {
        order.push('told');
        if (heal) of.source.snapshotsFrom('register');
        told.push({ words, states, view: view() });
        order.push('end of told');
      },
    }));
    order.length = 0;
    told.length = 0;

    openGap(register);
    heal = true;
    await press(h, '3');
    expect(order).toEqual(['noticed gap', 'told', 'noticed live', 'end of told']);
    const worded = queryAnswer({ available: false, reason: 'gap' }, TOTAL);
    expect(told.map(({ words, states }) => ({ words, states }))).toEqual([
      { words: worded, states: [] },
    ]);
    expect(told.map(({ view }) => billOf(view))).toEqual([register.basket().revision]);
    told.length = 0;

    heal = false;
    order.length = 0;
    openGap(register);
    register.source.snapshotsFrom('register');
    await press(h, '3');
    expect(order).toEqual(['noticed gap', 'noticed live', 'told', 'end of told']);
    const [last, ...more] = told;
    if (last === undefined) throw new Error('expected a line told');
    expect(more).toEqual([]);
    expect(billOf(last.view)).toBe(register.basket().revision);
    expect(last.states).toEqual([TOTAL]);
    expect(last.words).toBe(queryAnswer(last.view, TOTAL));
  });

  it('[F08] once the line has been told its view reads nothing and gives no facts, also when the record kept it or failed', async () => {
    const kept: SaidLine[] = [];
    const inside: Told['bill'][] = [];
    let fails = false;
    const { h, calls } = await watchedCall('staffed', [
      {
        noticed: () => undefined,
        said(told) {
          kept.push(told);
          inside.push(billOf(told.view()));
          if (fails) throw new Error('The record failed.');
        },
      },
    ]);
    kept.length = 0;
    inside.length = 0;
    await press(h, '3');
    fails = true;
    await press(h, '4');
    expect(kept).toHaveLength(2);
    expect(inside, 'inside `said`').toEqual([1, 1]);
    const before = calls.length;
    for (const told of kept) {
      const view = told.view();
      expect(view.available).toBe(false);
      expect(Object.keys(view).sort()).toEqual(['available', 'reason']);
    }
    expect(calls.slice(before), 'what the facades were asked').toEqual([]);
  });

  for (const fails of [false, true]) {
    const first = fails ? 'throws at each line' : 'returns';
    it(`[F08] two records that take lines, the first of which ${first}: each is told every line, with an object of its own; the view of the first reads nothing once its own \`said\` is over, also while the second is told, whose own view reads`, async () => {
      const alone = recording();
      await mostKeys(await callWith('staffed', [alone.listener]));

      /** What the first was told, and what its view gave inside its own `said`. */
      const early: { readonly told: SaidLine; readonly bill: Told['bill'] }[] = [];
      /** What the second was told, what its view gave, and what the first's gave then. */
      const late: {
        readonly told: SaidLine;
        readonly bill: Told['bill'];
        readonly firstReads: boolean;
        readonly readsByFirst: number;
        readonly readsByOwn: number;
      }[] = [];
      let calls: readonly string[] = [];
      const call = await watchedCall('staffed', [
        {
          noticed: () => undefined,
          said(told) {
            early.push({ told, bill: billOf(told.view()) });
            if (fails) throw new Error('The first record failed.');
          },
        },
        {
          noticed: () => undefined,
          said(told) {
            const before = reads(calls);
            const firstReads = early.at(-1)?.told.view().available ?? true;
            const between = reads(calls);
            const bill = billOf(told.view());
            const readsByOwn = reads(calls) - between;
            late.push({ told, bill, firstReads, readsByFirst: between - before, readsByOwn });
          },
        },
      ]);
      // What was said up to the link is told as well; the calls of the facades are counted from here.
      const linked = late.length;
      expect(linked).toBeGreaterThan(0);
      calls = call.calls;
      await mostKeys(call);

      const asTold = (each: { readonly told: SaidLine; readonly bill: Told['bill'] }): Told => {
        const { priority, words, states, at } = each.told;
        return { priority, words, states, at, bill: each.bill };
      };
      expect(alone.told.length).toBeGreaterThan(25);
      expect(early.map(asTold)).toEqual(alone.told);
      expect(late.map(asTold)).toEqual(alone.told);
      expect(late.filter(({ told }, index) => told === early[index]?.told)).toEqual([]);
      expect(late.filter(({ firstReads }) => firstReads)).toEqual([]);
      const counted = late.slice(linked).map(({ readsByFirst, readsByOwn }) => ({
        readsByFirst,
        readsByOwn,
      }));
      expect(counted).toEqual(counted.map(() => ({ readsByFirst: 0, readsByOwn: 1 })));
      const faults = fails ? alone.told.map(() => listenerFault('said')) : [];
      expect(listenerFaults(call.h.capture)).toEqual(faults);
    });
  }

  for (const mode of MODES) {
    it(`[F08] ${mode} call with most keys: a record that takes every line and never asks for its view causes no call of any facade; one that asks causes one read for each line it is told`, async () => {
      const without = await watchedCall(mode, []);
      await mostKeys(without);
      expect(reads(without.calls)).toBeGreaterThan(10);

      let taken = 0;
      const silent = await watchedCall(mode, [
        { noticed: () => undefined, said: () => void (taken += 1), stop: () => undefined },
      ]);
      await mostKeys(silent);
      expect(taken).toBeGreaterThan(25);
      expect(silent.calls).toEqual(without.calls);

      const record = recording();
      const asking = await watchedCall(mode, [record.listener]);
      await mostKeys(asking);
      expect(record.told).toHaveLength(taken);
      expect(reads(asking.calls)).toBe(reads(without.calls) + taken);
      expect(asking.calls.filter((call) => call !== 'query.view')).toEqual(
        without.calls.filter((call) => call !== 'query.view'),
      );
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * A record that fails
 * ------------------------------------------------------------------------------------------ */

/** What fails, with the words of the line in the error, which must never be logged. */
const throwing = (what: string): never => {
  throw new Error(`The record failed: ${what}`);
};

describe('[F08] a record that fails costs the call nothing', () => {
  const FAULTS: readonly {
    readonly at: 'noticed' | 'said' | 'stop';
    readonly listener: NoticeListener;
    /** How often it is called in a whole call. */
    readonly times: (record: Recording) => number;
  }[] = [
    {
      at: 'noticed',
      listener: { noticed: (notice) => throwing(notice.kind) },
      times: (record) => record.notices.length,
    },
    {
      at: 'said',
      listener: { noticed: () => undefined, said: ({ words }) => throwing(words) },
      times: (record) => record.told.length,
    },
    {
      at: 'stop',
      listener: { noticed: () => undefined, stop: () => throwing('stop') },
      times: () => 1,
    },
  ];
  for (const mode of MODES) {
    for (const { at, listener, times } of FAULTS) {
      it(`[F08] ${mode} call with most keys, the record throwing each time at \`${at}\`: the same words in the same order, no failed step and every turn reported as without it; one log line of fixed words each time; the record after it is told everything`, async () => {
        const without = await callWith(mode, []);
        await mostKeys(without);
        const alone = recording();
        await mostKeys(await callWith(mode, [alone.listener]));

        const after = recording();
        const failing = await callWith(mode, [listener, after.listener]);
        await mostKeys(failing);
        expect(failing.h.said()).toEqual(without.h.said());
        expect(failing.h.types()).toEqual(without.h.types());
        expect(failing.h.understood).toHaveLength(without.h.understood.length);
        expect(failing.h.understood.length).toBeGreaterThan(2);
        expect(failedSteps(failing.h)).toEqual([]);
        const count = times(alone);
        expect(count).toBeGreaterThan(0);
        expect(listenerFaults(failing.h.capture)).toEqual(
          Array.from({ length: count }, () => listenerFault(at === 'noticed' ? undefined : at)),
        );
        expect(after.told).toEqual(alone.told);
        expect(after.notices).toHaveLength(alone.notices.length);
        expect(after.stops()).toBe(1);
      });
    }
  }

  it('[F08] a line whose `states` throws is said all the same, and told with its words and nothing stated; one log line of fixed words, nothing of the line', async () => {
    const queued = async (states: Utterance['states']) => {
      const record = recording();
      const call = await callWith('staffed', [record.listener]);
      const { h } = call;
      h.fakes.register.setAvailability(null);
      record.fresh();
      h.press('3');
      const own = { priority: 'answer', render: () => 'Two packets of instant coffee.' } as const;
      record.session().speech.say(states === undefined ? own : { ...own, states });
      h.press('4');
      await h.settle();
      return { h, record };
    };
    const without = await queued(() => []);
    const failing = await queued(() => throwing('Two packets of instant coffee.'));
    expect(failing.h.said()).toEqual(without.h.said());
    expect(failing.h.said()).toContain('Two packets of instant coffee.');
    expect(failing.record.fresh()).toEqual(without.record.fresh());
    expect(listenerFaults(without.h.capture)).toEqual([]);
    expect(listenerFaults(failing.h.capture)).toEqual([listenerFault('states')]);
    expect(failedSteps(failing.h)).toEqual([]);
  });

  it('[F08] what a line states is asked once for each rendering, after its words, and of no line while nothing takes lines', async () => {
    for (const taken of [true, false]) {
      const asked: string[] = [];
      const record = recording();
      const untold: NoticeListener = {
        noticed: (notice, session) => {
          record.listener.noticed(notice, session);
        },
      };
      const { h } = await callWith('staffed', [taken ? record.listener : untold]);
      h.fakes.register.setAvailability(null);
      record.session().speech.say({
        priority: 'answer',
        render: () => {
          asked.push('words');
          return 'A line.';
        },
        states: () => {
          asked.push('states');
          return [TOTAL];
        },
      });
      await h.settle();
      await press(h, '7');
      const once = taken ? ['words', 'states'] : ['words'];
      expect(asked).toEqual([...once, ...once]);
    }
  });

  const SILENT: NoticeListener = { noticed: () => undefined };
  const CONSENT_FAULTS: readonly (readonly [string, NoticeListener])[] = [
    ['`noticed`', { noticed: (notice) => throwing(notice.kind) }],
    ['`said`', { noticed: () => undefined, said: ({ words }) => throwing(words) }],
    [
      'the `states` of a line it queues',
      {
        noticed(_notice, { speech }) {
          const states = (): never => throwing('states');
          speech.say({ priority: 'answer', render: () => 'A line of the record.', states });
        },
        said: () => undefined,
      },
    ],
  ];
  for (const [what, listener] of CONSENT_FAULTS) {
    it(`[T06] with a request read back and heard, words answered while the record fails at ${what}: the turn is still reported to the consent gate, so the question comes again, and a 1 sends the request, once, when that was heard`, async () => {
      const sendAfterSpeech = async (heardBy: NoticeListener) => {
        const resolver = wordsResolver();
        // A notice arrives as the words are worked out, and another as their answer is acted on.
        const h: ConversationHarness = await staffedCall({
          parts: (real) => ({
            ...real,
            resolver: {
              ...resolver,
              resolve: (input) => {
                h.fakes.register.scan(TEA);
                return resolver.resolve(input);
              },
            },
            alerts: {
              ...real.alerts,
              watch: (lineId, session) => {
                h.fakes.register.scan(TEA);
                real.alerts.watch(lineId, session);
              },
            },
            noticeListeners: [heardBy],
          }),
        });
        await draftRemoval(h);
        await hearToTheEnd(h);
        resolver.next = { kind: 'watch', lineId: lineOf(h, BREAD).lineId };
        h.speak('Follow the bread.');
        await h.settle();
        expect(workedOut(h), 'the turn reported').toBe(true);
        await press(h, '1');
        expect(h.fakes.requests.sent(), 'sent before the question was heard again').toEqual([]);
        expect(h.fresh().at(-1), 'the last line said').toMatch(
          /^Instant coffee, .*\? Please say yes to send it, or no to cancel it\.$/u,
        );
        await hearToTheEnd(h);
        await press(h, '1');
        expect(failedSteps(h)).toEqual([]);
        return h;
      };
      const h = await sendAfterSpeech(listener);
      expect(h.fakes.requests.sent()).toHaveLength(1);
      expect(listenerFaults(h.capture).length).toBeGreaterThan(0);
      const without = await sendAfterSpeech(SILENT);
      const own = h.said().filter((words) => words !== 'A line of the record.');
      expect(own).toEqual(without.said());
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * A record that speaks
 * ------------------------------------------------------------------------------------------ */

/** A record of the test's own that does only this with each notice. */
const recordThat = (noticed: SpokenFacts['noticed']): NoticeListener =>
  recordListener({ noticed, said: () => undefined, stop: () => undefined });

describe('[F08] a record that queues lines as it hears a notice', () => {
  /** Says the feed-loss notice each time the source turns stale. */
  const feedLossNotice = recordThat((notice, { speech }) => {
    if (notice.kind !== 'availability' || notice.view.available) return;
    speech.say({ priority: 'safety', render: () => FEED_LOSS }, { replaces: 'feedLoss' });
  });

  it('[F08] a feed-loss notice with `replaces` as the source turns stale is said once, before the answer already waiting, also when the source turns stale twice before it is said', async () => {
    const record = recording();
    const { h } = await callWith('staffed', [feedLossNotice, record.listener]);
    record.fresh();
    h.press('3');
    h.fakes.register.setAvailability('stale');
    await h.settle();
    expect(h.fresh()).toEqual([FEED_LOSS, STALE_TOTAL]);
    expect(record.fresh()).toEqual([
      line(h, 'safety', FEED_LOSS, [], 'stale'),
      line(h, 'answer', STALE_TOTAL, [], 'stale'),
    ]);

    h.fakes.register.setAvailability(null);
    h.press('3');
    h.fakes.register.setAvailability('stale');
    h.fakes.register.setAvailability(null);
    h.fakes.register.setAvailability('stale');
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([FEED_LOSS, STALE_TOTAL]);
  });

  it('[F08] a stale source and platform errors in a row at one time give one feed-loss notice, whichever comes first', async () => {
    for (const staleFirst of [true, false]) {
      const { h } = await callWith('staffed', [feedLossNotice]);
      await press(h, '3');
      h.fresh();
      const errors = (): void => {
        for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) platformError(h);
      };
      if (!staleFirst) errors();
      h.fakes.register.setAvailability('stale');
      if (staleFirst) errors();
      await h.settle(AFTER_MS);
      // The answer sent last before the errors is sent again after them.
      expect(h.fresh()).toEqual([FEED_LOSS, STALE_TOTAL]);
    }
  });

  const CORRECTION = 'That has changed since I said it.';
  /** Corrects each change of a line, under the key of that write, at once or from a timer. */
  const correcting = (later: boolean, scheduler: () => ConversationHarness['scheduler']) =>
    recordThat((notice, { speech }) => {
      if (notice.kind !== 'applied' || notice.event.kind !== 'lineChanged') return;
      const { lineId, version } = notice.event.payload.after;
      const correct = (): void => {
        speech.say({
          priority: 'answer',
          coalesceKey: lineChangeKey(lineId, version),
          render: () => CORRECTION,
        });
      };
      if (later) scheduler().schedule(0, correct);
      else correct();
    });

  for (const later of [false, true]) {
    const when = later ? 'from a timer, after' : 'at the notice, before';

    it(`[F08] a correction queued under the key of the write ${when} the alert about it is said once, in place of the alert, which is less urgent`, async () => {
      const record = recording();
      const call: HarnessCall = await callWith('staffed', [
        correcting(later, () => call.h.scheduler),
        record.listener,
      ]);
      const { h } = call;
      await say(call, { kind: 'alerts', repeats: true });
      await h.settle(AFTER_MS);
      h.fresh();
      record.fresh();
      h.fakes.register.scan(BREAD);
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([CORRECTION]);
      expect(record.fresh().map(({ priority, words }) => [priority, words])).toEqual([
        ['answer', CORRECTION],
      ]);
    });

    it(`[F08] a correction queued under the key of the write ${when} the outcome of the request about it gives way to the outcome, which is more urgent: the call speaks once`, async () => {
      const record = recording();
      const call: HarnessCall = await callWith('staffed', [
        correcting(later, () => call.h.scheduler),
        record.listener,
      ]);
      const { h } = call;
      await sendFromMenu(call, REMOVAL);
      record.fresh();
      approve(h);
      h.fakes.register.setQuantity(COFFEE, 0);
      verifyRemoval(h);
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([COFFEE_GONE]);
      expect(record.fresh().map(({ priority, words }) => [priority, words])).toEqual([
        ['outcome', COFFEE_GONE],
      ]);
    });
  }

  it('[F08] once the end of the call was asked, a safety line of the record is said before the words that end the call, and its answer is dropped with one log line, named by an id that takes back nothing, and not told', async () => {
    const taken: boolean[] = [];
    const record = recording();
    const { h } = await callWith('staffed', [
      recordThat((notice, { speech }) => {
        if (notice.kind !== 'availability') return;
        const id = speech.say({ priority: 'answer', render: () => 'An answer of the record.' });
        speech.say({ priority: 'safety', render: () => FEED_LOSS }, { replaces: 'feedLoss' });
        taken.push(speech.cancel(id));
      }),
      record.listener,
    ]);
    record.fresh();
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
    h.fakes.register.setAvailability('stale');
    await h.settle();
    expect(h.fresh()).toEqual([FEED_LOSS, CHECKOUT_COMPLETED]);
    expect(h.types().at(-1)).toBe('end');
    expect(record.fresh().map(({ words }) => words)).toEqual([FEED_LOSS, CHECKOUT_COMPLETED]);
    expect(taken).toEqual([false]);
    const dropped = h.capture
      .records()
      .filter((logged) => logged.event === 'conversationLineDropped');
    expect(dropped.map(({ event, priority }) => ({ event, priority }))).toEqual([
      { event: 'conversationLineDropped', priority: 'answer' },
    ]);
    expect(JSON.stringify(dropped)).not.toContain('An answer');
  });

  it('[F08] a line the record queues as it is told of another is said after that one, once, and told too', async () => {
    const heard: string[] = [];
    let session: FactsSession | null = null;
    const { h } = await callWith('staffed', [
      recordListener({
        noticed(_notice, handed) {
          session = handed;
        },
        said({ words }) {
          heard.push(words);
          if (words !== TOTAL_1140) return;
          session?.speech.say({ priority: 'safety', render: () => 'A line of the record.' });
        },
        stop: () => undefined,
      }),
    ]);
    h.fakes.register.setAvailability(null);
    h.fresh();
    heard.length = 0;
    h.press('3');
    h.press('5');
    await h.settle(AFTER_MS);
    const all = h.fresh();
    expect(all).toHaveLength(3);
    expect(all.slice(0, 2)).toEqual([TOTAL_1140, 'A line of the record.']);
    expect(heard).toEqual(all);
  });

  it('[F08] the record sees that speech is paused and that the call is over, on the session it kept from its first notice', async () => {
    const sessions: FactsSession[] = [];
    const { h } = await callWith('staffed', [
      recordThat((_notice, session) => {
        sessions.push(session);
      }),
    ]);
    h.fakes.register.setAvailability(null);
    const [session] = sessions;
    if (session === undefined) throw new Error('expected a session handed');
    expect([session.paused(), session.ended]).toEqual([false, false]);
    await press(h, '*');
    expect([session.paused(), session.ended]).toEqual([true, false]);
    await press(h, '*');
    expect(session.paused()).toBe(false);
    h.hangUp();
    expect(session.ended).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The end of the call
 * ------------------------------------------------------------------------------------------ */

describe('[F08] the record is told once that the call is over', () => {
  for (const started of [true, false]) {
    const name = started ? 'a call that started' : 'a call that never started';
    it(`[F08] ${name}: one \`stop\`, before the query facade is closed, however often the end is reported; nothing is told after it`, async () => {
      const order: string[] = [];
      const record = recording();
      const listener: NoticeListener = {
        noticed: () => undefined,
        said: () => void order.push('said'),
        stop: () => void order.push('stop'),
      };
      let flow: CallFlow | null = null;
      const call = bareCall((deps) => {
        const watched = watchedFacades(deps, order);
        flow = createConversationFlow(watched, {
          ...conversationParts(watched),
          noticeListeners: [listener, record.listener],
        });
        return flow;
      });
      if (started) {
        call.session.start();
        await call.scheduler.advanceByAsync(0);
      }
      const atTheEnd = order.length;
      expect(order.includes('said')).toBe(started);
      call.session.onClosed('socket');
      call.session.onClosed('socket');
      (flow as CallFlow | null)?.ended('socket', {} as FlowSession);
      await call.scheduler.advanceByAsync(AFTER_MS);
      expect(order.slice(atTheEnd).filter((step) => !step.startsWith('query.view'))).toEqual([
        'stop',
        'query.close',
      ]);
      expect(order.filter((step) => step === 'stop')).toEqual(['stop']);
      expect(record.stops()).toBe(1);
    });
  }

  it('[F08] a record is told of the end also when another part of the call fails as it ends', async () => {
    const record = recording();
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        alerts: { ...real.alerts, stop: () => throwing('alerts') },
        noticeListeners: [
          { noticed: () => undefined, stop: () => throwing('stop') },
          record.listener,
        ],
      }),
    });
    h.hangUp();
    expect(record.stops()).toBe(1);
    expect(h.fakes.closed).toBe(true);
    expect(listenerFaults(h.capture)).toEqual([listenerFault('stop')]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The record a call is built with
 * ------------------------------------------------------------------------------------------ */

/** Records every record built, and lets a test build its own in place of the one built today. */
const factory = vi.hoisted(() => ({
  deps: [] as SpokenFactsDeps[],
  own: null as CreateSpokenFacts | null,
}));

vi.mock('../../session/facts/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof FactsModule>();
  const createSpokenFacts: CreateSpokenFacts = (deps) => {
    factory.deps.push(deps);
    return (factory.own ?? real.createSpokenFacts)(deps);
  };
  return { ...real, createSpokenFacts };
});

/** Builds calls while every record is built this way, and gives back what the work gives. */
async function buildingRecords<T>(own: CreateSpokenFacts, work: () => Promise<T>): Promise<T> {
  factory.own = own;
  try {
    return await work();
  } finally {
    factory.own = null;
  }
}

describe('[F08] the record a call is built with', () => {
  it('[F08] the dialog modules of a call come with exactly one listener, the one record built for that call; another call gets another', () => {
    factory.deps.length = 0;
    const h = conversationHarness({
      flow: (deps) => createConversationFlow(deps, conversationParts(deps)),
    });
    expect(factory.deps).toHaveLength(1);
    const first = conversationParts(h.deps).noticeListeners ?? [];
    const second = conversationParts(h.deps).noticeListeners ?? [];
    expect(factory.deps).toHaveLength(3);
    expect([first.length, second.length]).toEqual([1, 1]);
    expect(first[0]).not.toBe(second[0]);
    expect(Object.isFrozen(first)).toBe(true);
  });

  it('[F08] the record of a call is told its notices, its lines and its end, and nothing of another call', async () => {
    const heard: string[][] = [];
    const building: CreateSpokenFacts = () => {
      const own: string[] = [];
      heard.push(own);
      return {
        noticed: (notice) => void own.push(notice.kind),
        said: ({ words }) => void own.push(words),
        stop: () => void own.push('stop'),
      };
    };
    const [one, other] = await buildingRecords(building, async () => [
      await staffedCall(),
      await staffedCall(),
    ]);
    if (one === undefined || other === undefined) throw new Error('expected two calls');
    expect(heard).toEqual([
      [welcome(), CONNECTED],
      [welcome(), CONNECTED],
    ]);
    await press(one, '3');
    one.fakes.register.setAvailability('stale');
    one.hangUp();
    expect(heard).toEqual([
      [welcome(), CONNECTED, TOTAL_1140, 'availability', 'stop'],
      [welcome(), CONNECTED],
    ]);
  });

  it('[F08] it is built with the call’s clock, timers and log, a read of the bill that never throws, the call’s own words for an answer and the feed-loss notice, the key of a write and the speaking time; with no facade and nothing else', () => {
    factory.deps.length = 0;
    const harness = conversationHarness();
    let broken = false;
    const { deps } = harness;
    const query = {
      ...deps.facades.query,
      view: () => (broken ? throwing('view') : deps.facades.query.view()),
    };
    factory.deps.length = 0;
    conversationParts({ ...deps, facades: { ...deps.facades, query } });
    const [given] = factory.deps;
    if (given === undefined) throw new Error('expected a record built');
    expect(Object.keys(given).sort()).toEqual([
      'clock',
      'lineChangeKey',
      'logger',
      'scheduler',
      'speakingMs',
      'view',
      'words',
    ]);
    expect(given.clock).toBe(deps.clock);
    expect(given.scheduler).toBe(deps.scheduler);
    expect(given.logger).toBe(deps.logger);
    expect(given.lineChangeKey).toBe(lineChangeKey);
    expect(given.speakingMs).toBe(estimatedSpeakingMs);
    expect(Object.keys(given.words).sort()).toEqual(['answer', 'feedLoss']);
    expect(given.words.feedLoss()).toBe(FEED_LOSS);
    expect(given.view()).toEqual({ available: false, reason: 'notLinked' });
    broken = true;
    expect(given.view()).toEqual({ available: false, reason: 'gap' });
  });

  it('[F02] its words for an answer are the call’s own; that the cashier can be asked for an offer is left out of them while a request of the caller is open, and when that cannot be read', async () => {
    factory.deps.length = 0;
    const h = await staffedCall();
    const words = factory.deps.at(-1)?.words;
    if (words === undefined) throw new Error('expected a record built');
    const view = h.fakes.query.view();
    const lineIds = view.available ? view.lines.map(({ lineId }) => lineId) : [];
    const questions: readonly Question[] = [
      ...(['total', 'repeats', 'changes', 'discount'] as const).map((field) => ({ field })),
      ...lineIds.flatMap((lineId) =>
        (['quantity', 'size', 'unitPrice', 'linePrice', 'discount'] as const).map((field) => ({
          field,
          lineId,
        })),
      ),
    ];
    const same = (mayAsk: boolean): void => {
      for (const question of questions) {
        const said = words.answer(view, question);
        expect(said, JSON.stringify(question)).toBe(queryAnswer(view, question, mayAsk));
      }
    };
    same(true);
    expect(words.answer(view, DISCOUNTS)).toContain('You can ask the cashier for it.');
    await sendRemoval(h);
    same(false);
    expect(words.answer(view, DISCOUNTS)).not.toContain('ask the cashier');
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DECLINED', decision: 'declined' });
    same(true);

    const { deps } = conversationHarness();
    factory.deps.length = 0;
    const request = { ...deps.facades.request, open: () => throwing('open') };
    conversationParts({ ...deps, facades: { ...deps.facades, request } });
    const unread = factory.deps.at(-1)?.words;
    expect(unread?.answer(view, DISCOUNTS)).toBe(queryAnswer(view, DISCOUNTS, false));
  });

  it('[T13][F02] a discount that goes off the bill as it is being told is corrected with the offer that waits now; that the cashier can be asked for it is said with no request open, and not with one open', async () => {
    const offered = 'Rice has an offer of forty rupees off, which is not on your bill yet.';
    for (const open of [false, true]) {
      const h = await staffedCall();
      h.fakes.register.setDiscount(RICE, 4_000);
      await h.settle(5_000);
      if (open) await sendRemoval(h);
      await h.settle(20_000);
      h.fresh();
      await press(h, '5');
      expect(h.fresh()).toEqual(['Rice has a discount of forty rupees.']);
      h.fakes.register.setDiscount(RICE, 0);
      await h.settle(3_000);
      const said = h.fresh();
      expect(said, String(open)).toContain(
        open ? offered : `${offered} You can ask the cashier for it.`,
      );
      expect(said.join(' ').includes('You can ask the cashier'), String(open)).toBe(!open);
    }
  });

  it('[T06] the session it is handed with a notice has speech, whether speech is paused and whether the call is over, and no more: no consent gate, no input, no turns and no end of the call; each is frozen', async () => {
    const sessions: FactsSession[] = [];
    const h = await buildingRecords(
      () => ({
        noticed: (_notice, session) => void sessions.push(session),
        said: () => undefined,
        stop: () => undefined,
      }),
      () => staffedCall(),
    );
    h.fakes.register.setAvailability('stale');
    h.fakes.register.setAvailability(null);
    expect(sessions).toHaveLength(2);
    for (const session of sessions) {
      expect(Reflect.ownKeys(session).sort()).toEqual(['ended', 'paused', 'speech']);
      expect(Reflect.ownKeys(session.speech).sort()).toEqual(['cancel', 'say']);
      expect(Object.getPrototypeOf(session)).toBe(Object.prototype);
      expect(Object.isFrozen(session) && Object.isFrozen(session.speech)).toBe(true);
      for (const name of ['gate', 'input', 'turns', 'playback', 'handle', 'end', 'setPaused']) {
        expect(name in session, name).toBe(false);
      }
    }
  });

  it('[T06] with a request read back and heard, a record that says the readback’s own words, asking for the gate’s place, sends nothing and withdraws nothing; the 1 that follows still sends once', async () => {
    const sessions: FactsSession[] = [];
    const h = await buildingRecords(
      () => ({
        noticed: (_notice, session) => void sessions.push(session),
        said: () => undefined,
        stop: () => undefined,
      }),
      () => staffedCall(),
    );
    h.fakes.register.setAvailability(null);
    const reading = draftReadback(await draftRemoval(h));
    const options = { replaces: 'feedLoss', gate: true, replaceKey: 'readback' } as const;
    for (const priority of ['safety', 'outcome', 'answer'] as const) {
      const spoken = sessions[0]?.speech.say({ priority, render: () => reading }, options);
      expect(typeof spoken).toBe('string');
      await h.settle();
      h.tracker.finish(spoken);
    }
    await h.settle(1_000);
    expect(h.fresh()).toEqual([reading, reading, reading]);
    // The first reading is the gate's own; none of the three lines of the record is.
    expect(sentLines(h).slice(-4)).toEqual([
      { words: reading, priority: 'answer', gate: true },
      { words: reading, priority: 'safety', gate: false },
      { words: reading, priority: 'outcome', gate: false },
      { words: reading, priority: 'answer', gate: false },
    ]);
    expect(h.callSession.gate.pending()?.state, 'heard only from the record').toBe('reading');
    await press(h, '1');
    expect(h.fakes.requests.sent()).toEqual([]);
    expect(h.fakes.calls.map(({ method }) => method)).toEqual(['draft.create']);
    await h.armReadback();
    await press(h, '1');
    expect(h.fakes.requests.sent()).toHaveLength(1);
  });

  /**
   * How many more times the view is read in the call with most keys, for the record alone: once for
   * each of the 21 lines that state a fact of the bill, for what they stated; once for the welcome,
   * which says whether the call is a solo demo; once for each of the four register events, to
   * compare; and twice for the correction, for its words and for what they stated. The loss of the
   * source and its return bring their view with them.
   */
  const EXTRA_READS: Readonly<Record<CallMode, number>> = { solo: 28, staffed: 28 };

  for (const mode of MODES) {
    const adds =
      mode === 'solo'
        ? 'one correction to what it says, and no notice'
        : 'one correction and one notice to what it says';
    it(`[T13][F08] ${mode} call with most keys: the call’s own record adds ${adds}, each in its place; every other line, message and facade call is the same, in the same order, as with no listener at all, and what it asks for more is the view alone`, async () => {
      factory.deps.length = 0;
      const built = await watchedCall(mode);
      expect(factory.deps).toHaveLength(1);
      await mostKeys(built);
      const without = await watchedCall(mode, []);
      await mostKeys(without);
      const said = without.h.said();
      expect(said.length).toBeGreaterThan(25);

      // What the record adds, and before which line of the call without one. The bread is scanned as
      // the total may still be playing by the call's estimate, for it was sent in one go with the
      // long help before it: the total is corrected (EC-FRESH-07), after the alert that told how
      // many loaves there are now. And the register's source is lost (EC-FRESH-01), which a solo
      // demo has no words for, as its source is always live (EC-FRESH-12).
      const added = [
        { words: TOTAL_1240, at: said.indexOf(TWO_LOAVES) + 1 },
        ...(mode === 'solo' ? [] : [{ words: FEED_LOSS, at: said.indexOf(STALE_TOTAL) }]),
      ];
      for (const line of [TWO_LOAVES, STALE_TOTAL]) {
        expect(said.filter((words) => words === line)).toHaveLength(1);
      }
      const whole = said.flatMap((words, at) => [
        ...added.filter((line) => line.at === at).map((line) => line.words),
        words,
      ]);
      expect(whole).toHaveLength(said.length + added.length);
      expect(built.h.said()).toEqual(whole);

      // The messages: one text for each added line, in the same places, and nothing else.
      let text = -1;
      const messages = without.h.types().flatMap((type) => {
        if (type !== 'text') return [type];
        text += 1;
        return [...added.filter(({ at }) => at === text).map(() => 'text'), type];
      });
      expect(messages).toHaveLength(without.h.types().length + added.length);
      expect(built.h.types()).toEqual(messages);

      // The facades: the record takes no step. It reads the view for what it compares and words.
      const others = (calls: readonly string[]): string[] =>
        calls.filter((call) => call !== 'query.view');
      expect(others(built.calls)).toEqual(others(without.calls));
      const reads = ({ calls }: typeof built): number => calls.length - others(calls).length;
      expect(reads(built) - reads(without)).toBe(EXTRA_READS[mode]);
      expect(listenerFaults(built.h.capture)).toEqual([]);
    });
  }

  it('[F08] a record that cannot be built leaves the call without one: it is logged once as a failed step, with fixed words, and the call says the same', async () => {
    const without = await callWith('staffed', []);
    await mostKeys(without);
    const failing = await buildingRecords(
      () => throwing('building it'),
      () => watchedCall('staffed'),
    );
    await mostKeys(failing);
    expect(failing.h.said()).toEqual(without.h.said());
    expect(failedSteps(failing.h)).toEqual(['spokenFacts']);
    expect(listenerFaults(failing.h.capture)).toEqual([]);
  });
});
