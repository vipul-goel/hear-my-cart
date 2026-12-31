import type { Request } from '@hear-my-cart/contracts';
import { expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import type {
  CallFlow,
  FlowConsentGate,
  FlowSession,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/index.js';
import type { DtmfKey } from '../../twilio/types.js';
import { createDraftDialog } from '../draft/index.js';
import type { Resolution, ResolveRefusal } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  AFTER_MS,
  COFFEE,
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  answerArrives,
  coalesceMs,
  cutIn,
  holdWaitMs,
  lineOf,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  stageOf,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * "7 to try again" while the bill cannot be checked (docs/FEATURES.md, section 6.5, F03, F04 and
 * F05). While the call cannot check the bill, a 7 does not read a draft back: the call says in its
 * place that it cannot check the bill, that nothing was sent, and "Say repeat to try again, or say
 * no to cancel it.". Once two answers in a row came to nothing, and for a key that does nothing
 * then, that line names the keys as well: "Say repeat or press 7 to try again, or say no or press 2
 * to cancel it.". So every line that names 7 for a draft waiting for its answer says what a 7 does
 * at the moment the line is sent: "7 to try again" while the bill cannot be checked then, and the
 * words for hearing the request again, as always, while it can. Nothing else in the line changes.
 * The lines, as they are said while the bill can be checked:
 * 1. nothing of the kind after a refusal of something the call understood, or for a 1 that did not
 *    count because words of the caller were still open: the refusal, or "Nothing was sent yet. Let me
 *    ask again.", names no key and is followed by the question itself, read again;
 * 2. once three interrupted readbacks have stopped the replays: the line that stops them, which the
 *    call says by itself, "Say repeat or press 7 to hear the request again, say no or press 2 to
 *    cancel it, or press the hash key for the keypad menu.", and the line for a key that did not
 *    count, which answers a key with the keys alone, "Press 7 to hear the request again, 2 to cancel
 *    it, or the hash key for the keypad menu.";
 * 3. nothing of the kind either after words that asked for nothing the call can take up: their line,
 *    "I can't help with that.", "Sorry, I didn't catch that." or, after two questions back, "You can
 *    use the keypad instead.", names no key and is followed by the question itself, read again; the
 *    last of these counts as the second answer in a row that came to nothing, so the question after
 *    it names its keys;
 * 4. nothing of the kind for a spoken repeat or spoken help, when the call's closed lists do not
 *    hold their words: a repeat has the question itself read again, as 7 does, and help says what
 *    the caller can say, with no key, and is followed by the question, read again. While the bill
 *    cannot be checked as help is sent, a request's question cannot be read and no yes can count,
 *    so help offers the no alone: "You can say no to cancel your request. To hear the keys, say,
 *    which keys.";
 * 5. the keypad menu's keys, said for words heard in the keypad menu's input mode once the call is
 *    in the context of a draft: "In the keypad menu, please use the keys. Press 1 to send the
 *    request, 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key
 *    for the keypad menu.", which names every key of that context, 1 among them, in any state.
 * While the bill cannot be checked they say "7 to try again" in the lines of 2 and in the keypad
 * menu's keys, and the question read again in 1, 3 and 4 is the line said in its place. When the
 * conversation cannot read the consent gate as the line that stops the replays is sent, the keypad
 * context stands in for what waits: that line says "7 to try again" in the context of a draft while
 * the bill cannot be checked, and is as always in the context of an offer to withdraw.
 *
 * What stays as it is while the bill cannot be checked: every line of an offer to withdraw a
 * request, whose 7 reads the offer again either way; the readback, which is said only while the
 * bill can be checked; the line said in place of the readback; and the lines that name no key while
 * a readback is being read or is about to be read again, and while a reading not read because the
 * bill could not be checked has had none read since. While the request of an offer no longer stands
 * as offered, words end the offer, which the call says, and the line for them is worded as for a call
 * with nothing waiting.
 *
 * The calls are staffed calls on the sample basket, whose first item is instant coffee (two
 * packets). The caller asks for the removal of the instant coffee, and a test resolver answers each
 * utterance as the test says, with no model. The bill cannot be checked once the fake register's
 * source is stale, or, where a test name says so, once its events have a gap; it can be checked
 * again once the source is fresh. As the source turns stale, the call says the feed-loss notice by
 * itself, once, before any other line that waits then; it says nothing by itself for a gap, or as the
 * bill can be checked again. Each input comes once every line said for the one before it has been
 * sent, except where a test makes a line wait: the line for a key that did not count waits out its
 * coalescing window before it is sent, and the others are sent in a moment of their own, just after
 * the input, so the bill can change between the moment a line is queued and the moment it is sent. Words heard in the keypad menu's input mode are acted on in the context of a confirmation
 * when the caller speaks just as keys pressed in the menu open it: there the caller presses keys and
 * speaks while the call is still acting on a key before them, so the session takes those inputs in
 * turn once that work is done, hears the words in the input mode the call is in then, and hands the
 * call each input after the ones before it. Where a test name says the conversation cannot read the
 * consent gate, every read of the gate it is handed fails for that stretch, except while a line the
 * conversation queued is being sent. Every expected line is built here from words written out in
 * full, never from the call's own wording. No test looks at which module a line came from.
 *
 * Not here: help by 0, since the consent gate takes every digit while a request waits for its key;
 * and the two lines that a request is already open (said in place of a question back, and the draft
 * dialog's refusal of a change) while a draft waits, since no draft is made while a request is
 * open, and a request opens only when its draft is sent. Nor the keypad menu's keys once a draft
 * was heard to the end or its replays stopped: here, words heard in the keypad menu reach the
 * context of a draft only right after the key that made it, while its first reading is being read.
 *
 * Tags: [F05] for the lines of the confirmation (docs/FEATURES.md, section 6.5, to which F05
 * points), [F04] for the recovery prompt, the line after two questions back and the keypad menu's
 * keys (section 6.4, to which F04 points), [F03] for help and a spoken repeat, and [T06] where a
 * test checks what a key sends or does not send, or that the question is read again.
 */

/* ------------------------------------------------------------------------------------------ *
 * What the call says, word for word
 * ------------------------------------------------------------------------------------------ */

/** The readback of the removal of instant coffee. */
const READBACK =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
/** The same once two answers in a row came to nothing. */
const READBACK_WITH_KEYS =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Say yes or no, or press 1 for yes, 2 for no.';

/** Said in place of that readback while the bill cannot be checked. */
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The same with its keys: once two answers in a row came to nothing, and for a key that did nothing. */
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

/** The feed-loss notice, which the call says by itself as the source of the bill turns stale. */
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';

/** The status of the removal once it was sent. */
const SENDING = 'Sending your request.';

/** The offer to withdraw that request. */
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
/** The same once two answers in a row came to nothing. */
const OFFER_WITH_KEYS =
  'Do you want to withdraw your request for instant coffee? Say yes or no, or press 1 for yes, 2 for no.';

/** A line for a draft waiting for its key, as it is sent while the bill can and cannot be checked. */
interface Worded {
  readonly canCheck: string;
  readonly cannotCheck: string;
}

/** The same words either way. */
function same(words: string): Worded {
  return { canCheck: words, cannotCheck: words };
}

/** Two parts of a line, one after the other, each as the bill is when the line is sent. */
function then(first: Worded, second: Worded): Worded {
  return {
    canCheck: `${first.canCheck} ${second.canCheck}`,
    cannotCheck: `${first.cannotCheck} ${second.cannotCheck}`,
  };
}

/* The kinds of line. Only the words for 7 differ, but for the question itself. */

/** 2. The keys once the replays have stopped, as the answer to a key names them. */
const STOPPED_KEYS: Worded = {
  canCheck:
    'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  cannotCheck: 'Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.',
};

/** 2. The same as the call says it by itself: what to say, then the key, for each. */
const STOPPED_CHOICES: Worded = {
  canCheck:
    'Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
  cannotCheck:
    'Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
};

/** 1, 3 and 4. The question itself, read again. */
const QUESTION_AGAIN: Worded = { canCheck: READBACK, cannotCheck: WITHHELD };

/** The same once two answers in a row came to nothing: with its keys. */
const QUESTION_WITH_KEYS: Worded = {
  canCheck: READBACK_WITH_KEYS,
  cannotCheck: WITHHELD_WITH_KEYS,
};

/** 4. Spoken help while a question waits and the bill can be checked: what can be said, no key. */
const WAITING_HELP =
  'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.';
/**
 * The same for a request while the bill cannot be checked as the line is sent: its question cannot
 * be read then, so no yes can count, and the bill cannot be asked about. Only the no is offered.
 */
const UNCHECKED_HELP = 'You can say no to cancel your request. To hear the keys, say, which keys.';
const HELP_LINE: Worded = { canCheck: WAITING_HELP, cannotCheck: UNCHECKED_HELP };

/**
 * 5. The keypad menu's keys, said for words heard in the keypad menu's input mode once the call is
 * in the context of a draft: every key of that context, 1 among them, whatever state it is in.
 */
const MENU_KEYS_FOR_DRAFT: Worded = then(same('In the keypad menu, please use the keys.'), {
  canCheck:
    'Press 1 to send the request, 2 to cancel it, 7 to hear the request again, star to pause speech, or the hash key for the keypad menu.',
  cannotCheck:
    'Press 1 to send the request, 2 to cancel it, 7 to try again, star to pause speech, or the hash key for the keypad menu.',
});

/* The lines that hold them. */

/** Said once three interrupted readbacks have stopped the replays. */
const STOPPED_LINE = then(
  same('The message was interrupted three times, so nothing was sent.'),
  STOPPED_CHOICES,
);

/** A key that did not count once the replays have stopped. */
const STOPPED_KEY_LINE = then(same('That key did not count. Nothing was sent.'), STOPPED_KEYS);

/* Lines that name no key: the same whether the bill can be checked or not. */

/** The recovery prompt, while a confirmation waits. */
const SORRY_ALONE = "Sorry, I didn't catch that.";
/** The line after two questions back, while a confirmation waits. */
const KEYPAD_LINE_ALONE = 'You can use the keypad instead.';
/** The refusal of an unsupported request, while a confirmation waits. */
const UNSUPPORTED_ALONE = "I can't help with that.";
const CANNOT_CHECK_WORDS = 'I cannot check the bill right now.';
const TOO_EARLY = 'That key came too early, so it did not count. Nothing was sent.';
/** A 1 right after the caller spoke, with the request heard to the end: the question follows. */
const NOT_SENT = 'Nothing was sent yet. Let me ask again.';
/** Spoken help with nothing waiting, while a request is open and the bill cannot be checked. */
const HELP_REQUEST_OPEN =
  'I cannot check the bill right now. You can still ask how your request stands. To hear the keys, say, which keys.';

/* The lines of an offer to withdraw, as they always are. */

/** A 1 right after the caller spoke, with the offer heard to the end: the offer follows. */
const NOT_WITHDRAWN = 'Your request was not withdrawn yet. Let me ask again.';
const OFFER_STOPPED_KEYS =
  'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.';
/** Said once three interrupted readings of the offer have stopped its replays. */
const OFFER_STOPPED_LINE =
  'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.';
/** In answer to speech: how to get the status is said in words. */
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
/** The end of an offer whose request the cashier approved, said once the call finds that out. */
const OFFER_GONE =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';
/** The keypad menu's keys, said for words heard in the keypad menu, once the offer waits. */
const MENU_KEYS_FOR_OFFER =
  'In the keypad menu, please use the keys. Press 1 to withdraw the request, 2 to keep it, 7 to hear the offer again, star to pause speech, or the hash key for the keypad menu.';

/* The keypad menu's own lines. */

/** The hash key opens the keypad menu at instant coffee. */
const MENU_AT_COFFEE =
  'Keypad menu. Instant coffee, two packets. Press 1 to choose it, 2 for the next item, or 0 to leave the menu.';
/** 0 in the item list. */
const MENU_LEFT = 'You have left the keypad menu.';

/* ------------------------------------------------------------------------------------------ *
 * What the caller says, and how the resolver answers it
 * ------------------------------------------------------------------------------------------ */

const HELP: Resolution = Object.freeze({ kind: 'help' });
const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });
const TIMED_OUT: Resolution = Object.freeze({ kind: 'recover', reason: 'timeout' });
const TWO_QUESTIONS_BACK: Resolution = Object.freeze({
  kind: 'recover',
  reason: 'clarificationLimit',
});
/** Words the resolver drops: the turn is not worked out, so the confirmation stays held. */
const DROPPED: Resolution = Object.freeze({ kind: 'abandoned' });

function refused(reason: ResolveRefusal, item: SpokenItem | null): Resolution {
  return { kind: 'refuse', reason, item };
}

/** The removal of instant coffee. */
function removal(h: ConversationHarness): Resolution {
  return {
    kind: 'change',
    change: { lineId: lineOf(h, COFFEE).lineId, proposal: { kind: 'remove' } },
  };
}

/** Instant coffee at two packets: the quantity the bill shows already. */
function coffeeAtTwo(h: ConversationHarness): Resolution {
  return {
    kind: 'change',
    change: { lineId: lineOf(h, COFFEE).lineId, proposal: { kind: 'setQuantity', quantity: 2 } },
  };
}

/** "How many should remain?" about instant coffee: a question back that belongs to a change. */
function howManyRemain(h: ConversationHarness): Resolution {
  return { kind: 'clarify', question: { kind: 'howManyRemain', item: lineOf(h, COFFEE).item } };
}

/** A refusal, and its own words as the bill is when they are said. */
interface Refusal {
  /** As the test names say it. */
  readonly what: string;
  answer(h: ConversationHarness): Resolution;
  readonly words: Worded;
}

/**
 * Every reason the resolver refuses a request it understood with, then a change the draft service
 * refuses. The resolver names instant coffee for an item, which the bill shows: an item not on the
 * bill is then refused with "Nothing was sent." alone. The draft service is asked to make instant
 * coffee two, the quantity on the bill, and refuses it as no change while the bill can be checked,
 * and because the bill cannot be checked otherwise.
 */
const REFUSALS: readonly Refusal[] = [
  {
    what: 'words that are no request',
    answer: () => refused('notARequest', null),
    words: same('I did not take that as a request. Nothing was sent.'),
  },
  {
    what: 'an item not on the bill',
    answer: (h) => refused('notOnBill', lineOf(h, COFFEE).item),
    words: same('Nothing was sent.'),
  },
  {
    what: 'a quantity out of range',
    answer: (h) => refused('quantityOutOfRange', lineOf(h, COFFEE).item),
    words: same('A quantity must be from zero to ninety-nine. Nothing was sent.'),
  },
  {
    what: 'the quantity already on the bill',
    answer: (h) => refused('noChange', lineOf(h, COFFEE).item),
    words: {
      canCheck: 'Nothing was sent. The bill shows two packets of instant coffee.',
      cannotCheck: 'Nothing was sent.',
    },
  },
  {
    what: 'a question while the bill cannot be checked',
    answer: () => refused('unavailable', null),
    words: same(CANNOT_CHECK_WORDS),
  },
  {
    what: 'a change by the draft service',
    answer: coffeeAtTwo,
    words: {
      canCheck: 'Nothing was sent. The bill shows two packets of instant coffee.',
      cannotCheck: CANNOT_CHECK_WORDS,
    },
  },
];

/** Words that asked for nothing the call can take up, and the line they get while a request waits. */
interface NothingAsked {
  /** As the test names say it. */
  readonly what: string;
  readonly tags: string;
  readonly resolution: Resolution;
  readonly line: string;
  /**
   * True when it counts as the second in a row whatever came before it, so that the question, or the
   * line in its place, comes with its keys.
   */
  readonly withKeys: boolean;
  /**
   * What follows it in the same line once nothing waits, the first time in a row that the call
   * could not take the words up: what to say, and no key, but after two questions back.
   */
  readonly endOnceNothingWaits: string;
  /** That, as the test names say it. */
  readonly ends: string;
}

const MENU_OR_HELP = 'Press the hash key for the keypad menu, or 0 for help.';

const NOTHING_ASKED: readonly NothingAsked[] = [
  {
    what: 'the refusal of an unsupported request',
    tags: '[T06][F05]',
    resolution: refused('unsupported', null),
    line: UNSUPPORTED_ALONE,
    withKeys: false,
    endOnceNothingWaits: 'Say help to hear what you can ask.',
    ends: 'says how to ask for help, with no key',
  },
  {
    what: '"Sorry, I didn\'t catch that."',
    tags: '[T06][F04]',
    resolution: TIMED_OUT,
    line: SORRY_ALONE,
    withKeys: false,
    endOnceNothingWaits: 'Please say it again.',
    ends: 'asks for the words again, with no key',
  },
  {
    what: 'the line after two questions back',
    tags: '[T06][F04]',
    resolution: TWO_QUESTIONS_BACK,
    line: KEYPAD_LINE_ALONE,
    withKeys: true,
    endOnceNothingWaits: MENU_OR_HELP,
    ends: 'names the keys that act once nothing waits',
  },
];

/** Help or a repeat, asked for in speech. */
interface Asking {
  /** As the test names say it. */
  readonly what: string;
  readonly words: string;
  readonly resolution: Resolution;
}

const SPOKEN_HELP: Asking = { what: 'spoken help', words: HELP_IN_OTHER_WORDS, resolution: HELP };
const SPOKEN_REPEAT: Asking = {
  what: 'a spoken repeat',
  words: REPEAT_IN_OTHER_WORDS,
  resolution: REPEAT,
};
const ASKINGS: readonly Asking[] = [SPOKEN_HELP, SPOKEN_REPEAT];

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** A staffed call whose speech the test resolver answers. */
async function staffed(): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver };
}

/** A staffed call whose draft dialog sees the open request as the request book holds it. */
interface ApprovalCall extends Call {
  /** The cashier approves the open request. The call is not told of it. */
  approveUnheard(): void;
}

async function callWithUnheardApproval(): Promise<ApprovalCall> {
  let approved: Request | null = null;
  const resolver = wordsResolver();
  const h = await staffedCall({
    parts: (real, deps) => ({
      ...real,
      resolver,
      draft: createDraftDialog({
        ...deps,
        facades: {
          ...deps.facades,
          request: {
            ...deps.facades.request,
            open: () => approved ?? deps.facades.request.open(),
          },
        },
      }),
    }),
  });
  return {
    h,
    resolver,
    approveUnheard() {
      const open = h.fakes.request.open();
      if (open === null) throw new Error('expected the request open');
      approved = { ...open, status: 'APPROVED_PENDING', version: open.version + 1 };
    },
  };
}

/** Whether the conversation can read the consent gate it is handed. */
interface GateAccess {
  /** While false, the gate cannot be read, except while a line is being sent. */
  readable: boolean;
}

/** The flow, handed a view of the session whose gate can be read only as `access` says. */
function gateReadAs(flow: CallFlow, access: GateAccess): CallFlow {
  let wrapped: FlowSession | null = null;
  let sending = 0;
  const view = (session: FlowSession): FlowSession => {
    if (wrapped !== null) return wrapped;
    const speech: SpeechQueue = Object.freeze({
      say: (utterance: Utterance): UtteranceId =>
        session.speech.say({
          ...utterance,
          render: () => {
            sending += 1;
            try {
              return utterance.render();
            } finally {
              sending -= 1;
            }
          },
        }),
      repeat: (): UtteranceId | null => session.speech.repeat(),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
      waiting: (): number => session.speech.waiting(),
    });
    const gate: FlowConsentGate = Object.freeze({
      begin: (request) => session.gate.begin(request),
      pending: () => {
        if (!access.readable && sending === 0) throw new Error('The gate cannot be read.');
        return session.gate.pending();
      },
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
    wrapped = Object.freeze({
      handle: session.handle,
      turns: session.turns,
      input: session.input,
      speech,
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
    return wrapped;
  };
  return {
    prompts: flow.prompts,
    started(session) {
      flow.started(view(session));
    },
    key(key, session) {
      flow.key(key, view(session));
    },
    digitsCollected(entry, session) {
      flow.digitsCollected(entry, view(session));
    },
    speech(spoken, session) {
      flow.speech(spoken, view(session));
    },
    consented(confirmation, session) {
      flow.consented(confirmation, view(session));
    },
    confirmationEnded(confirmation, reason, session) {
      flow.confirmationEnded(confirmation, reason, view(session));
    },
    gateKey(result, pending, session) {
      flow.gateKey?.(result, pending, view(session));
    },
    ended(source, session) {
      flow.ended(source, view(session));
    },
  };
}

interface GateAccessCall extends Call {
  readonly access: GateAccess;
}

/** A staffed call whose consent gate the test can make unreadable to the conversation. */
async function callWithGateAccess(): Promise<GateAccessCall> {
  const access: GateAccess = { readable: true };
  const resolver = wordsResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateReadAs(createConversationFlow(deps, { ...conversationParts(deps), resolver }), access),
  });
  return { h, resolver, access };
}

/** Inputs the caller gives while the call is still acting on a key, by that key. */
type Inbox = Map<DtmfKey, () => void>;

/**
 * The flow, which gives the inputs `inbox` holds for a key once the call has acted on that key,
 * while the call's work on it still goes on. The session takes each of them in turn once that work
 * is done: it hears words among them in the input mode the call is in when it takes them, and hands
 * the call each input after the ones taken before it.
 */
function inputsWhileBusy(flow: CallFlow, inbox: Inbox): CallFlow {
  return {
    prompts: flow.prompts,
    started(session) {
      flow.started(session);
    },
    key(key, session) {
      flow.key(key, session);
      const given = inbox.get(key);
      inbox.delete(key);
      given?.();
    },
    digitsCollected(entry, session) {
      flow.digitsCollected(entry, session);
    },
    speech(spoken, session) {
      flow.speech(spoken, session);
    },
    consented(confirmation, session) {
      flow.consented(confirmation, session);
    },
    confirmationEnded(confirmation, reason, session) {
      flow.confirmationEnded(confirmation, reason, session);
    },
    gateKey(result, pending, session) {
      flow.gateKey?.(result, pending, session);
    },
    ended(source, session) {
      flow.ended(source, session);
    },
  };
}

interface InboxCall extends Call {
  readonly inbox: Inbox;
}

/** A staffed call whose caller can give inputs while the call is still acting on a key. */
async function callWithInbox(): Promise<InboxCall> {
  const inbox: Inbox = new Map();
  const resolver = wordsResolver();
  const h = await staffedCall({
    flow: (deps) =>
      inputsWhileBusy(
        createConversationFlow(deps, { ...conversationParts(deps), resolver }),
        inbox,
      ),
  });
  return { h, resolver, inbox };
}

/* ------------------------------------------------------------------------------------------ *
 * One input at a time
 * ------------------------------------------------------------------------------------------ */

/** The caller says something the resolver answers with `resolution`: every line sent for it. */
function speak(
  c: Call,
  resolution: Resolution,
  words = 'Can you help me with this?',
): Promise<string[]> {
  c.resolver.next = resolution;
  return sayWords(c.h, words);
}

/** One key, and every line sent for it once its coalescing window has passed. */
async function keyAnswer(c: Call, key: DtmfKey): Promise<string[]> {
  const atOnce = await pressKey(c.h, key);
  const later = await saidWithin(c.h, coalesceMs(c.h));
  return [...atOnce, ...later];
}

/**
 * The bill cannot be checked from now on: its source is stale, or its events have a gap. The call
 * says exactly the feed-loss notice for a stale source, and nothing for a gap. The notice is read
 * here, so the lists of the tests hold only what comes after it.
 */
async function billUnavailable(c: Call, reason: 'stale' | 'gap' = 'stale'): Promise<void> {
  c.h.fakes.register.setAvailability(reason);
  expect(await saidWithin(c.h, 0), 'what is said as the bill can no longer be checked').toEqual(
    reason === 'stale' ? [FEED_LOSS] : [],
  );
}

/** The bill can be checked again from now on. Nothing is said for it. */
async function billAvailable(c: Call): Promise<void> {
  c.h.fakes.register.setAvailability(null);
  expect(await saidWithin(c.h, 0), 'what is said as the bill can be checked again').toEqual([]);
}

/**
 * The caller cuts into the reading, and the bill cannot be checked from then until the wait for the
 * replay ends: every line sent for the interruption and, as the source turns stale, the feed-loss
 * notice.
 */
async function cutInAsTheBillIsLost(c: Call): Promise<string[]> {
  expect(c.h.fresh(), 'lines sent before the interruption').toEqual([]);
  c.h.interrupt();
  await c.h.settle();
  const atOnce = c.h.fresh();
  c.h.fakes.register.setAvailability('stale');
  await c.h.settle(holdWaitMs(c.h));
  return [...atOnce, ...c.h.fresh()];
}

/** Nothing follows by itself, and the same request still waits for its key, in the state given. */
async function nothingFollows(c: Call, stage: 'armed' | 'stopped' | 'reading'): Promise<void> {
  const id = pendingOf(c.h).id;
  expect(await saidWithin(c.h, AFTER_MS), 'what follows by itself').toEqual([]);
  expect(pendingOf(c.h).id, 'the same request waits for its key').toBe(id);
  expect(stageOf(c.h), 'its state').toBe(stage);
}

/** The status of every request sent, oldest first. */
function statuses(c: Call): string[] {
  return c.h.fakes.requests.sent().map((request) => request.status);
}

/* ------------------------------------------------------------------------------------------ *
 * Bringing a call to a state
 * ------------------------------------------------------------------------------------------ */

/** The caller asks for the removal of instant coffee: its readback is being read. */
async function draftRemoval(c: Call): Promise<void> {
  const said = await speak(c, removal(c.h), 'Please take that off.');
  expect(said, 'the readback of the removal').toEqual([READBACK]);
  expect(pendingOf(c.h).subject.kind, 'a draft waits for its key').toBe('draft');
  expect(stageOf(c.h), 'the readback is being read').toBe('reading');
}

/** The reading in flight is heard to the end and the guard window passes. Nothing is said. */
async function heardToTheEnd(c: Call): Promise<void> {
  expect(c.h.fresh(), 'lines sent before the reading was heard to the end').toEqual([]);
  await c.h.armReadback();
  expect(c.h.fresh(), 'what is said as the reading is heard to the end').toEqual([]);
  expect(stageOf(c.h), 'heard to the end').toBe('armed');
}

/**
 * The caller cuts into the reading three times: it is read again after the first two, and the
 * replays stop after the third.
 */
async function stopReplays(
  c: Call,
  reading: string,
  stopped = STOPPED_LINE.canCheck,
): Promise<void> {
  expect(await cutIn(c.h), 'what the first interruption gets').toEqual([reading]);
  expect(await cutIn(c.h), 'what the second interruption gets').toEqual([reading]);
  expect(await cutIn(c.h), 'what the third interruption gets').toEqual([stopped]);
  expect(stageOf(c.h), 'the replays stopped').toBe('stopped');
}

/** A staffed call whose draft is being read. */
async function draftBeingRead(): Promise<Call> {
  const c = await staffed();
  await draftRemoval(c);
  return c;
}

/** A staffed call whose draft was heard to the end. */
async function draftHeard(): Promise<Call> {
  const c = await draftBeingRead();
  await heardToTheEnd(c);
  return c;
}

/** A staffed call whose draft had its replays stopped by three interruptions. */
async function draftStopped(): Promise<Call> {
  const c = await draftBeingRead();
  await stopReplays(c, READBACK);
  return c;
}

/** The removal heard to the end and sent with 1; its status was heard to the end. */
async function sendTheRemoval(c: Call): Promise<void> {
  await draftRemoval(c);
  await heardToTheEnd(c);
  expect(await pressKey(c.h, '1'), 'the status of the request sent').toEqual([SENDING]);
  expect(statuses(c), 'the requests sent').toEqual(['QUEUED']);
  // Heard to the end, so that no later interruption keeps it to say again.
  c.h.tracker.finish();
  expect(c.h.callSession.gate.pending(), 'nothing waits for a key').toBeNull();
}

/** 6: the status of the request, then the offer to withdraw it, which is being read. */
async function offerBeingRead(c: Call): Promise<void> {
  expect(await pressKey(c.h, '6'), 'the status, then the offer').toEqual([SENDING, OFFER]);
  expect(pendingOf(c.h).subject.kind, 'the offer waits for its key').toBe('withdrawal');
  expect(stageOf(c.h), 'the offer is being read').toBe('reading');
}

/** A staffed call whose offer to withdraw the request was heard to the end. */
async function offerHeard(): Promise<Call> {
  const c = await staffed();
  await sendTheRemoval(c);
  await offerBeingRead(c);
  await heardToTheEnd(c);
  return c;
}

/** A staffed call whose offer to withdraw the request had its replays stopped. */
async function offerStopped(): Promise<Call> {
  const c = await staffed();
  await sendTheRemoval(c);
  await offerBeingRead(c);
  await stopReplays(c, OFFER, OFFER_STOPPED_LINE);
  return c;
}

/** The hash key opens the keypad menu at instant coffee. */
async function openTheMenu(c: Call): Promise<void> {
  expect(await pressKey(c.h, '#'), 'the keypad menu opens').toEqual([MENU_AT_COFFEE]);
}

/** The latest words were heard in the keypad menu's input mode. */
function heardInTheMenu(c: Call): void {
  expect(c.h.turns.at(-1)?.mode, 'the input mode the words were heard in').toBe('menu');
}

/**
 * The keypad menu at instant coffee. The caller presses 1, then, while the call is still acting on
 * the 1, presses 2 and speaks: the words are heard in the keypad menu's input mode, and the call
 * acts on them once it has acted on the 2, which drafts the removal of instant coffee. `afterTwo`
 * runs once the call has acted on the 2, before it acts on the words. Nothing has been sent for any
 * of them yet.
 */
async function speakAsTheMenuDrafts(c: InboxCall, afterTwo: (c: Call) => void): Promise<void> {
  await openTheMenu(c);
  c.inbox.set('1', () => {
    c.h.press('2');
    c.h.speak('Take the coffee off.');
  });
  c.inbox.set('2', () => {
    afterTwo(c);
  });
  c.h.press('1');
  expect(c.inbox.size, 'inputs not given').toBe(0);
  heardInTheMenu(c);
  expect(pendingOf(c.h).subject.kind, 'a draft waits for its key').toBe('draft');
}

/**
 * With the removal of instant coffee open, the caller presses the hash key, then, while the call is
 * still acting on it, presses 0 and 6 and speaks: the words are heard in the keypad menu's input
 * mode, and the call acts on them once it has acted on the 0, which leaves the menu, and on the 6,
 * which says the status of the request and offers to withdraw it. `afterSix` runs once the call has
 * acted on the 6, before it acts on the words. Nothing has been sent for any of them yet.
 */
async function speakAsSixOffers(c: InboxCall, afterSix: (c: Call) => void): Promise<void> {
  await sendTheRemoval(c);
  c.inbox.set('#', () => {
    c.h.press('06');
    c.h.speak('Take it back.');
  });
  c.inbox.set('6', () => {
    afterSix(c);
  });
  c.h.press('#');
  expect(c.inbox.size, 'inputs not given').toBe(0);
  heardInTheMenu(c);
  expect(pendingOf(c.h).subject.kind, 'the offer waits for its key').toBe('withdrawal');
}

/* ------------------------------------------------------------------------------------------ *
 * The bill as a line is sent
 * ------------------------------------------------------------------------------------------ */

interface Bill {
  /** As the test names say it. */
  readonly when: string;
  /** What the test names say of the words. */
  readonly says: string;
  /** What the test names say follows a line after which the question is read again. */
  readonly again: string;
  /** The same once two answers in a row came to nothing. */
  readonly againWithKeys: string;
  /** Which words a line for a draft has then. */
  readonly words: keyof Worded;
  /** Brings the bill to that state, once the call is in the state the test needs. */
  readonly make: (c: Call) => Promise<void>;
}

const CANNOT_CHECK: Bill = {
  when: 'while the bill cannot be checked',
  says: 'with "7 to try again"',
  again: 'the line in place of the readback, with "repeat to try again"',
  againWithKeys: 'the line in place of the readback, with its keys',
  words: 'cannotCheck',
  make: (c) => billUnavailable(c),
};

const CAN_CHECK: Bill = {
  when: 'while the bill can be checked',
  says: 'word for word as always',
  again: 'the readback, word for word as always',
  againWithKeys: 'the readback, with its keys',
  words: 'canCheck',
  make: () => Promise.resolve(),
};

const BILLS: readonly Bill[] = [CANNOT_CHECK, CAN_CHECK];

/* ------------------------------------------------------------------------------------------ *
 * 1. The question itself, after a refusal and for a 1 that did not count
 * ------------------------------------------------------------------------------------------ */

/** A 1 now sends nothing: the question, or the line in its place, has not been heard. */
async function oneSendsNothing(c: Call): Promise<void> {
  await keyAnswer(c, '1');
  expect(statuses(c), 'the requests sent by a 1 now').toEqual([]);
}

for (const bill of BILLS) {
  for (const refusal of REFUSALS) {
    it(`[T06][F05] a readback heard to the end, ${bill.when}: the refusal of ${refusal.what} names no key, and is followed by ${bill.again}; a 1 then sends nothing`, async () => {
      const c = await draftHeard();
      await bill.make(c);
      const said = await speak(c, refusal.answer(c.h));
      expect(said).toEqual([refusal.words[bill.words], QUESTION_AGAIN[bill.words]]);
      await nothingFollows(c, 'reading');
      await oneSendsNothing(c);
    });
  }

  it(`[T06][F05] a readback heard to the end, ${bill.when}: a 1 right after words the call dropped sends nothing and gets the line for a 1 that did not count, followed by ${bill.again}; another 1 then sends nothing either`, async () => {
    const c = await draftHeard();
    await bill.make(c);
    expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
    expect(await keyAnswer(c, '1')).toEqual([NOT_SENT, QUESTION_AGAIN[bill.words]]);
    expect(statuses(c), 'the requests sent').toEqual([]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * 2. The keys once the replays have stopped
 * ------------------------------------------------------------------------------------------ */

it(`[F05] a readback cut into three times, the bill no longer checkable from the third interruption on: the line that stops the replays, with "7 to try again"`, async () => {
  const c = await draftBeingRead();
  expect(await cutIn(c.h), 'what the first interruption gets').toEqual([READBACK]);
  expect(await cutIn(c.h), 'what the second interruption gets').toEqual([READBACK]);
  expect(await cutInAsTheBillIsLost(c)).toEqual([FEED_LOSS, STOPPED_LINE.cannotCheck]);
  await nothingFollows(c, 'stopped');
});

it(`[F05] a readback cut into three times while the bill can be checked: the line that stops the replays, word for word as always`, async () => {
  const c = await draftBeingRead();
  expect(await cutIn(c.h), 'what the first interruption gets').toEqual([READBACK]);
  expect(await cutIn(c.h), 'what the second interruption gets').toEqual([READBACK]);
  expect(await cutIn(c.h)).toEqual([STOPPED_LINE.canCheck]);
  await nothingFollows(c, 'stopped');
});

/**
 * The caller cuts into the reading for the third time. From then until the line that stops the
 * replays has been sent, the conversation cannot read the consent gate, and the bill is as `bill`
 * makes it: every line sent for the interruption.
 */
async function thirdCutInUnreadable(c: GateAccessCall, bill: Bill): Promise<string[]> {
  expect(c.h.fresh(), 'lines sent before the interruption').toEqual([]);
  c.h.interrupt();
  await c.h.settle();
  const atOnce = c.h.fresh();
  c.access.readable = false;
  await bill.make(c);
  await c.h.settle(holdWaitMs(c.h));
  c.access.readable = true;
  return [...atOnce, ...c.h.fresh()];
}

for (const bill of BILLS) {
  it(`[F05] a readback cut into three times, with the conversation unable to read the consent gate from the third interruption until the line that stops the replays is sent, ${bill.when}: the line that stops the replays, ${bill.says}`, async () => {
    const c = await callWithGateAccess();
    await draftRemoval(c);
    expect(await cutIn(c.h), 'what the first interruption gets').toEqual([READBACK]);
    expect(await cutIn(c.h), 'what the second interruption gets').toEqual([READBACK]);
    expect(await thirdCutInUnreadable(c, bill)).toEqual([STOPPED_LINE[bill.words]]);
    await nothingFollows(c, 'stopped');
  });

  it(`[F05] an offer to withdraw cut into three times, with the conversation unable to read the consent gate from the third interruption until the line that stops the replays is sent, ${bill.when}: the line that stops the replays, word for word as always`, async () => {
    const c = await callWithGateAccess();
    await sendTheRemoval(c);
    await offerBeingRead(c);
    expect(await cutIn(c.h), 'what the first interruption gets').toEqual([OFFER]);
    expect(await cutIn(c.h), 'what the second interruption gets').toEqual([OFFER]);
    expect(await thirdCutInUnreadable(c, bill)).toEqual([OFFER_STOPPED_LINE]);
    await nothingFollows(c, 'stopped');
  });
}

/** The digits the gate takes without acting on them once the replays have stopped. */
const KEYS_AFTER_STOP: readonly DtmfKey[] = ['0', '1', '3', '4', '5', '6', '8', '9'];

for (const bill of BILLS) {
  for (const key of KEYS_AFTER_STOP) {
    it(`[T06][F05] a readback whose replays stopped, ${bill.when}: ${key} sends nothing and gets the line for a key that did not count, with its keys, ${bill.says}`, async () => {
      const c = await draftStopped();
      await bill.make(c);
      expect(await keyAnswer(c, key)).toEqual([STOPPED_KEY_LINE[bill.words]]);
      expect(statuses(c), 'the requests sent').toEqual([]);
      await nothingFollows(c, 'stopped');
    });
  }

  for (const refusal of REFUSALS) {
    it(`[T06][F05] a readback whose replays stopped, ${bill.when}: the refusal of ${refusal.what} names no key, and is followed by ${bill.again}; a 1 then sends nothing`, async () => {
      const c = await draftStopped();
      await bill.make(c);
      const said = await speak(c, refusal.answer(c.h));
      expect(said).toEqual([refusal.words[bill.words], QUESTION_AGAIN[bill.words]]);
      // With no reading read, the gate's own count still has the replays stopped, as after a 7.
      await nothingFollows(c, bill.words === 'canCheck' ? 'reading' : 'stopped');
      await oneSendsNothing(c);
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * 3. The question itself, after words that asked for nothing the call can take up
 * ------------------------------------------------------------------------------------------ */

for (const bill of BILLS) {
  for (const { what, tags, resolution, line, withKeys } of NOTHING_ASKED) {
    const again = withKeys ? bill.againWithKeys : bill.again;
    const question = (withKeys ? QUESTION_WITH_KEYS : QUESTION_AGAIN)[bill.words];

    it(`${tags} a readback heard to the end, ${bill.when}: ${what} names no key, and is followed by ${again}`, async () => {
      const c = await draftHeard();
      await bill.make(c);
      expect(await speak(c, resolution)).toEqual([line, question]);
      await nothingFollows(c, 'reading');
    });

    it(`${tags} a readback whose replays stopped, ${bill.when}: ${what} names no key, and is followed by ${again}`, async () => {
      const c = await draftStopped();
      await bill.make(c);
      expect(await speak(c, resolution)).toEqual([line, question]);
      // With no reading read, the gate's own count still has the replays stopped, as after a 7.
      await nothingFollows(c, bill.words === 'canCheck' ? 'reading' : 'stopped');
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * 4. A spoken repeat, which has the question read again, and spoken help, which it follows
 * ------------------------------------------------------------------------------------------ */

for (const bill of BILLS) {
  it(`[T06][F03] a readback heard to the end, ${bill.when}: a spoken repeat says no line of its own and gets ${bill.again}, as 7 does; a 1 then sends nothing`, async () => {
    const c = await draftHeard();
    await bill.make(c);
    const { resolution, words } = SPOKEN_REPEAT;
    expect(await speak(c, resolution, words)).toEqual([QUESTION_AGAIN[bill.words]]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });

  it(`[T06][F03] a readback whose replays stopped, ${bill.when}: a spoken repeat says no line of its own and gets ${bill.again}, as 7 does; a 1 then sends nothing`, async () => {
    const c = await draftStopped();
    await bill.make(c);
    const { resolution, words } = SPOKEN_REPEAT;
    expect(await speak(c, resolution, words)).toEqual([QUESTION_AGAIN[bill.words]]);
    // With no reading read, the gate's own count still has the replays stopped, as after a 7.
    await nothingFollows(c, bill.words === 'canCheck' ? 'reading' : 'stopped');
    await oneSendsNothing(c);
  });

  it(`[T06][F03] a readback heard to the end, ${bill.when}: spoken help says what the caller can say then, with no key, and is followed by ${bill.again}; a 1 then sends nothing`, async () => {
    const c = await draftHeard();
    await bill.make(c);
    const { resolution, words } = SPOKEN_HELP;
    expect(await speak(c, resolution, words)).toEqual([
      HELP_LINE[bill.words],
      QUESTION_AGAIN[bill.words],
    ]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });

  it(`[T06][F03] a readback whose replays stopped, ${bill.when}: spoken help says what the caller can say then, with no key, and is followed by ${bill.again}; a 1 then sends nothing`, async () => {
    const c = await draftStopped();
    await bill.make(c);
    const { resolution, words } = SPOKEN_HELP;
    expect(await speak(c, resolution, words)).toEqual([
      HELP_LINE[bill.words],
      QUESTION_AGAIN[bill.words],
    ]);
    // With no reading read, the gate's own count still has the replays stopped, as after a 7.
    await nothingFollows(c, bill.words === 'canCheck' ? 'reading' : 'stopped');
    await oneSendsNothing(c);
  });

  for (const asking of ASKINGS) {
    const hears =
      asking.resolution === HELP
        ? 'says what the caller can say, with no key and nothing of 7'
        : 'says nothing';
    it(`[F03] a readback heard to the end, ${bill.when}: ${asking.what} in a turn the gate could not be read for as the words were routed ${hears}, and the question is not read again for it`, async () => {
      const c = await callWithGateAccess();
      await draftRemoval(c);
      await heardToTheEnd(c);
      await bill.make(c);
      c.access.readable = false;
      const said = await speak(c, asking.resolution, asking.words);
      c.access.readable = true;
      // The line is worded as it is sent, when the gate can be read again.
      expect(said).toEqual(asking.resolution === HELP ? [HELP_LINE[bill.words]] : []);
      await nothingFollows(c, 'armed');
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * 5. The keypad menu's keys, said for words heard in the keypad menu once a draft waits
 * ------------------------------------------------------------------------------------------ */

/** Leaves the bill as it is. */
function unchanged(): void {
  // Nothing changes.
}

/**
 * The bill can no longer be checked. The feed-loss notice is queued for it, and sent before every
 * line that waits then, also when the bill can be checked again by that time.
 */
function lost(c: Call): void {
  c.h.fakes.register.setAvailability('stale');
}

/** The bill can be checked again. Nothing is said for it. */
function regained(c: Call): void {
  c.h.fakes.register.setAvailability(null);
}

/** The bill as the call acts on the words, and as the line said for them is sent. */
interface MenuMoment {
  /** As the test names say it. */
  readonly how: string;
  readonly says: string;
  /**
   * Once the call has acted on the key that opened the confirmation, before it acts on the words.
   */
  readonly afterKey: (c: Call) => void;
  /** Once every line is queued, before any is sent. */
  readonly beforeSent: (c: Call) => void;
  /** What is said first, as the source turned stale meanwhile or not. */
  readonly notice: readonly string[];
  /** What is said for the first reading of the removal. */
  readonly reading: string;
  readonly words: keyof Worded;
}

const MENU_MOMENTS: readonly MenuMoment[] = [
  {
    how: 'while the bill cannot be checked',
    says: 'with "7 to try again"',
    afterKey: lost,
    beforeSent: unchanged,
    notice: [FEED_LOSS],
    reading: WITHHELD,
    words: 'cannotCheck',
  },
  {
    how: 'while the bill can be checked',
    says: 'word for word as always',
    afterKey: unchanged,
    beforeSent: unchanged,
    notice: [],
    reading: READBACK,
    words: 'canCheck',
  },
  {
    how: 'queued while the bill could be checked and sent once it could not',
    says: 'with "7 to try again"',
    afterKey: unchanged,
    beforeSent: lost,
    notice: [FEED_LOSS],
    reading: WITHHELD,
    words: 'cannotCheck',
  },
  {
    how: 'queued while the bill could not be checked and sent once it could',
    says: 'word for word as always',
    afterKey: lost,
    beforeSent: regained,
    notice: [FEED_LOSS],
    reading: READBACK,
    words: 'canCheck',
  },
];

for (const moment of MENU_MOMENTS) {
  it(`[F04] words heard in the keypad menu as its 2 drafts the removal of instant coffee: the menu's keys said for them, ${moment.how}, name every key of the draft, 1 among them, ${moment.says}`, async () => {
    const c = await callWithInbox();
    await speakAsTheMenuDrafts(c, moment.afterKey);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      moment.reading,
      MENU_KEYS_FOR_DRAFT[moment.words],
    ]);
    await nothingFollows(c, 'reading');
  });
}

const OFFER_MENU_MOMENTS: readonly MenuMoment[] = MENU_MOMENTS.filter(
  (moment) => moment.words === 'cannotCheck',
);

for (const moment of OFFER_MENU_MOMENTS) {
  it(`[F04] words heard in the keypad menu as its 0, then 6, offer to withdraw the open request: the menu's keys said for them, ${moment.how}, name every key of the offer, word for word as always`, async () => {
    const c = await callWithInbox();
    await speakAsSixOffers(c, moment.afterKey);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      MENU_LEFT,
      SENDING,
      OFFER,
      MENU_KEYS_FOR_OFFER,
    ]);
    await nothingFollows(c, 'reading');
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The words follow the bill at the moment the line is sent
 * ------------------------------------------------------------------------------------------ */

/** The bill as a line is queued, and as it is sent. */
interface Moment {
  /** As the test names say it. */
  readonly how: string;
  readonly says: string;
  /** What the test names say follows a line after which the question is read again. */
  readonly again: string;
  /** The same once two answers in a row came to nothing. */
  readonly againWithKeys: string;
  readonly queued: (c: Call) => Promise<void>;
  /** Changes the bill while the line waits, without letting any time pass. */
  readonly beforeSent: (c: Call) => void;
  /** What is said first, as the source turned stale while the line waited or before it did. */
  readonly notice: readonly string[];
  readonly words: keyof Worded;
}

const MOMENTS: readonly Moment[] = [
  {
    how: 'queued while the bill could be checked and sent once it could not',
    says: 'says "7 to try again"',
    again: 'the line in place of the readback, with "repeat to try again"',
    againWithKeys: 'the line in place of the readback, with its keys',
    queued: () => Promise.resolve(),
    beforeSent: (c) => {
      c.h.fakes.register.setAvailability('stale');
    },
    notice: [FEED_LOSS],
    words: 'cannotCheck',
  },
  {
    how: 'queued while the bill could not be checked and sent once it could',
    says: 'is word for word as always',
    again: 'the readback, word for word as always',
    againWithKeys: 'the readback, with its keys',
    queued: (c) => billUnavailable(c),
    beforeSent: (c) => {
      c.h.fakes.register.setAvailability(null);
    },
    // Said as the source turned stale, and read by `queued`.
    notice: [],
    words: 'canCheck',
  },
];

/** The caller says something, and the call has its answer; nothing for it has been sent yet. */
async function answeredButUnsent(c: Call, resolution: Resolution, words: string): Promise<void> {
  c.resolver.next = resolution;
  c.h.speak(words);
  await answerArrives();
}

for (const moment of MOMENTS) {
  it(`[T06][F05] a readback heard to the end: the line for a 1 that did not count and the question again, ${moment.how}: the line names no key, and what follows is ${moment.again}; nothing is sent`, async () => {
    const c = await draftHeard();
    await moment.queued(c);
    expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
    c.h.press('1');
    expect(c.h.fresh(), 'what is sent before the bill changes').toEqual([]);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      NOT_SENT,
      QUESTION_AGAIN[moment.words],
    ]);
    expect(statuses(c), 'the requests sent').toEqual([]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });

  it(`[T06][F05] a readback whose replays stopped: the line for a key that did not count, ${moment.how}, ${moment.says}; nothing is sent`, async () => {
    const c = await draftStopped();
    await moment.queued(c);
    expect(await pressKey(c.h, '5'), 'what is sent before the line').toEqual([]);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      STOPPED_KEY_LINE[moment.words],
    ]);
    expect(statuses(c), 'the requests sent').toEqual([]);
    await nothingFollows(c, 'stopped');
  });

  it(`[T06][F04] a readback heard to the end: "Sorry, I didn't catch that." for words that came before the line for a 1 that did not count was sent, ${moment.how}: it takes the place of that line and names no key, and what follows is ${moment.againWithKeys}, as the 1 and the words both came to nothing`, async () => {
    const c = await draftHeard();
    await moment.queued(c);
    expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
    c.h.press('1');
    await answeredButUnsent(c, TIMED_OUT, 'Can you help me with this?');
    expect(c.h.fresh(), 'what is sent before the bill changes').toEqual([]);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      SORRY_ALONE,
      QUESTION_WITH_KEYS[moment.words],
    ]);
    expect(statuses(c), 'the requests sent').toEqual([]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });

  it(`[T06][F03] a readback heard to the end: spoken help for words that came before the line for a 1 that did not count was sent, ${moment.how}: it takes the place of that line and names no key, and what follows is ${moment.again}`, async () => {
    const c = await draftHeard();
    await moment.queued(c);
    expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
    c.h.press('1');
    await answeredButUnsent(c, HELP, HELP_IN_OTHER_WORDS);
    expect(c.h.fresh(), 'what is sent before the bill changes').toEqual([]);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      // Worded by the bill as the line is sent, not as it was asked for.
      HELP_LINE[moment.words],
      QUESTION_AGAIN[moment.words],
    ]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });

  it(`[T06][F03] a readback heard to the end: what a spoken repeat has read again, ${moment.how}, is ${moment.again}; a 1 then sends nothing`, async () => {
    const c = await draftHeard();
    await moment.queued(c);
    await answeredButUnsent(c, REPEAT, REPEAT_IN_OTHER_WORDS);
    expect(c.h.fresh(), 'what is sent before the bill changes').toEqual([]);
    moment.beforeSent(c);
    expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([
      ...moment.notice,
      QUESTION_AGAIN[moment.words],
    ]);
    await nothingFollows(c, 'reading');
    await oneSendsNothing(c);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * What 7 does after a line that said how to try again
 * ------------------------------------------------------------------------------------------ */

/**
 * While the bill cannot be checked, 7 gets the line said in place of the readback and sends
 * nothing; once the bill can be checked again, 7 reads the request back, and once that reading has
 * been heard to the end, one fresh 1 sends it once.
 */
async function sevenTriesAgain(c: Call): Promise<void> {
  expect(await keyAnswer(c, '7'), 'what 7 gets while the bill cannot be checked').toEqual([
    WITHHELD,
  ]);
  expect(statuses(c), 'the requests sent after that 7').toEqual([]);
  expect(pendingOf(c.h).subject.kind, 'the draft still waits for its key').toBe('draft');
  await billAvailable(c);
  expect(await keyAnswer(c, '7'), 'what 7 gets once the bill can be checked again').toEqual([
    READBACK,
  ]);
  await heardToTheEnd(c);
  expect(await pressKey(c.h, '1'), 'what one fresh 1 gets').toEqual([SENDING]);
  expect(statuses(c), 'the requests sent after that 1').toEqual(['QUEUED']);
}

it('[T06][F05] a readback heard to the end, while the bill cannot be checked: after the line in place of the readback, for a 1 that did not count, said how to try again, 7 gets that line again; once the bill can be checked again, 7 reads the request back and one fresh 1 sends it once', async () => {
  const c = await draftHeard();
  await billUnavailable(c);
  expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
  expect(await keyAnswer(c, '1'), 'the lines for the 1').toEqual([NOT_SENT, WITHHELD]);
  await sevenTriesAgain(c);
});

it('[T06][F05] a readback cut into three times, the bill no longer checkable from the third interruption on: after the line that stops the replays said "7 to try again", 7 gets the line said in place of the readback; once the bill can be checked again, 7 reads the request back and one fresh 1 sends it once', async () => {
  const c = await draftBeingRead();
  expect(await cutIn(c.h), 'what the first interruption gets').toEqual([READBACK]);
  expect(await cutIn(c.h), 'what the second interruption gets').toEqual([READBACK]);
  expect(
    await cutInAsTheBillIsLost(c),
    'the feed-loss notice, then the line that stops the replays',
  ).toEqual([FEED_LOSS, STOPPED_LINE.cannotCheck]);
  await sevenTriesAgain(c);
});

it(`[T06][F04][F05] a readback heard to the end, while the bill cannot be checked: after "Sorry, I didn't catch that." the line in place of the readback said how to try again, 7 gets that line again; once the bill can be checked again, 7 reads the request back and one fresh 1 sends it once`, async () => {
  const c = await draftHeard();
  await billUnavailable(c);
  expect(await speak(c, TIMED_OUT), 'the recovery prompt, then the line').toEqual([
    SORRY_ALONE,
    WITHHELD,
  ]);
  await sevenTriesAgain(c);
});

for (const { what, words, resolution } of ASKINGS) {
  const [says, lines] =
    resolution === HELP
      ? ['the line in place of the readback, after spoken help,', [UNCHECKED_HELP, WITHHELD]]
      : ['the line in place of the readback, for a spoken repeat,', [WITHHELD]];
  it(`[T06][F03][F05] a readback heard to the end, while the bill cannot be checked: after ${says} said how to try again, 7 gets the line said in place of the readback; once the bill can be checked again, 7 reads the request back and one fresh 1 sends it once`, async () => {
    const c = await draftHeard();
    await billUnavailable(c);
    expect(await speak(c, resolution, words), what).toEqual(lines);
    await sevenTriesAgain(c);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The bill cannot be checked for a gap in its events, as when its source is stale
 * ------------------------------------------------------------------------------------------ */

it('[T06][F05] a readback heard to the end, while the bill cannot be checked for a gap in its events: a 1 right after words the call dropped sends nothing and gets the line for a 1 that did not count, and then the line in place of the readback, with "repeat to try again"', async () => {
  const c = await draftHeard();
  await billUnavailable(c, 'gap');
  expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
  expect(await keyAnswer(c, '1')).toEqual([NOT_SENT, WITHHELD]);
  expect(statuses(c), 'the requests sent').toEqual([]);
  await nothingFollows(c, 'reading');
});

it(`[T06][F04] a readback whose replays stopped, while the bill cannot be checked for a gap in its events: "Sorry, I didn't catch that." names no key, and is followed by the line in place of the readback, with "repeat to try again"`, async () => {
  const c = await draftStopped();
  await billUnavailable(c, 'gap');
  expect(await speak(c, TIMED_OUT)).toEqual([SORRY_ALONE, WITHHELD]);
  // With no reading read, the gate's own count still has the replays stopped, as after a 7.
  await nothingFollows(c, 'stopped');
});

it('[F05] a readback heard to the end, while the bill cannot be checked for a gap in its events: 7 gets the line said in place of the readback, word for word', async () => {
  const c = await draftHeard();
  await billUnavailable(c, 'gap');
  expect(await keyAnswer(c, '7')).toEqual([WITHHELD]);
});

/* ------------------------------------------------------------------------------------------ *
 * An offer to withdraw, while the bill cannot be checked: its lines as always
 * ------------------------------------------------------------------------------------------ */

interface OfferLine {
  /** Its tags, as the test name starts. */
  readonly tags: string;
  /** As the test names say it. */
  readonly what: string;
  ask(c: Call): Promise<string[]>;
  /** Every line for it, with the offer heard to the end and with its replays stopped. */
  readonly heard: readonly string[];
  readonly stopped: readonly string[];
  /** Whether the offer is read again for it. */
  readonly readsAgain: boolean;
}

/** An answer in every state of the offer: the line, and then the offer itself, read again. */
const answeredWith = (line: string): Pick<OfferLine, 'heard' | 'stopped' | 'readsAgain'> => ({
  heard: [line, OFFER],
  stopped: [line, OFFER],
  readsAgain: true,
});

const OFFER_LINES: readonly OfferLine[] = [
  {
    tags: '[T06][F05]',
    what: 'the refusal of a question while the bill cannot be checked names no key, and is followed by the offer',
    ask: (c) => speak(c, refused('unavailable', null)),
    ...answeredWith(CANNOT_CHECK_WORDS),
  },
  {
    tags: '[T06][F05]',
    what: 'the refusal of a change by the draft service names no key, and is followed by the offer',
    ask: (c) => speak(c, coffeeAtTwo(c.h)),
    ...answeredWith(CANNOT_CHECK_WORDS),
  },
  {
    tags: '[T06][F05]',
    what: 'the open-request line in place of a question back is followed by the offer',
    ask: (c) => {
      c.resolver.marksQuestions = true;
      return speak(c, howManyRemain(c.h));
    },
    ...answeredWith(REQUEST_OPEN),
  },
  {
    tags: '[T06][F03]',
    what: 'spoken help says what the caller can say, with no key, and is followed by the offer',
    ask: (c) => speak(c, HELP, HELP_IN_OTHER_WORDS),
    ...answeredWith(WAITING_HELP),
  },
  {
    tags: '[T06][F03]',
    what: 'a spoken repeat says no line of its own and has the offer read again, as 7 does',
    ask: (c) => speak(c, REPEAT, REPEAT_IN_OTHER_WORDS),
    heard: [OFFER],
    stopped: [OFFER],
    readsAgain: true,
  },
];

for (const line of OFFER_LINES) {
  it(`${line.tags} an offer to withdraw heard to the end, while the bill cannot be checked: ${line.what}, word for word as always`, async () => {
    const c = await offerHeard();
    await billUnavailable(c);
    expect(await line.ask(c)).toEqual(line.heard);
    await nothingFollows(c, line.readsAgain ? 'reading' : 'armed');
    if (!line.readsAgain) return;
    await keyAnswer(c, '1');
    expect(statuses(c), 'the request, after a 1 before the offer was heard').toEqual(['QUEUED']);
  });

  it(`${line.tags} an offer to withdraw whose replays stopped, while the bill cannot be checked: ${line.what}, word for word as always`, async () => {
    const c = await offerStopped();
    await billUnavailable(c);
    expect(await line.ask(c)).toEqual(line.stopped);
    await nothingFollows(c, line.readsAgain ? 'reading' : 'stopped');
  });
}

for (const { what, tags, resolution, line, withKeys } of NOTHING_ASKED) {
  const again = withKeys ? 'the offer, with its keys' : 'the offer, word for word as always';
  const offer = withKeys ? OFFER_WITH_KEYS : OFFER;

  it(`${tags} an offer to withdraw heard to the end, while the bill cannot be checked: ${what} names no key, and is followed by ${again}`, async () => {
    const c = await offerHeard();
    await billUnavailable(c);
    expect(await speak(c, resolution)).toEqual([line, offer]);
    await nothingFollows(c, 'reading');
  });

  it(`${tags} an offer to withdraw whose replays stopped, while the bill cannot be checked: ${what} names no key, and is followed by ${again}`, async () => {
    const c = await offerStopped();
    await billUnavailable(c);
    expect(await speak(c, resolution)).toEqual([line, offer]);
    await nothingFollows(c, 'reading');
  });
}

it('[T06][F05] an offer to withdraw heard to the end, while the bill cannot be checked: a 1 right after words the call dropped withdraws nothing and gets the line for a 1 that did not count, followed by the offer, word for word as always; another 1 then withdraws nothing either', async () => {
  const c = await offerHeard();
  await billUnavailable(c);
  expect(await speak(c, DROPPED, 'Hmm.'), 'what is said for the words').toEqual([]);
  expect(await keyAnswer(c, '1')).toEqual([NOT_WITHDRAWN, OFFER]);
  await nothingFollows(c, 'reading');
  await keyAnswer(c, '1');
  expect(statuses(c), 'the requests').toEqual(['QUEUED']);
});

it('[T06][F05] an offer to withdraw whose replays stopped, while the bill cannot be checked: 5 withdraws nothing and gets the line for a key that did not count, with the keys of the offer, word for word as always', async () => {
  const c = await offerStopped();
  await billUnavailable(c);
  expect(await keyAnswer(c, '5')).toEqual([
    `That key did not count. Your request was not withdrawn. ${OFFER_STOPPED_KEYS}`,
  ]);
  expect(statuses(c), 'the requests').toEqual(['QUEUED']);
  await nothingFollows(c, 'stopped');
});

it('[F05] an offer to withdraw cut into three times, the bill no longer checkable from the third interruption on: the line that stops the replays, word for word as always', async () => {
  const c = await staffed();
  await sendTheRemoval(c);
  await offerBeingRead(c);
  expect(await cutIn(c.h), 'what the first interruption gets').toEqual([OFFER]);
  expect(await cutIn(c.h), 'what the second interruption gets').toEqual([OFFER]);
  expect(await cutInAsTheBillIsLost(c)).toEqual([FEED_LOSS, OFFER_STOPPED_LINE]);
  await nothingFollows(c, 'stopped');
});

const OFFER_STATES: readonly { readonly state: string; readonly reach: () => Promise<Call> }[] = [
  { state: 'heard to the end', reach: offerHeard },
  { state: 'whose replays stopped', reach: offerStopped },
];

for (const { state, reach } of OFFER_STATES) {
  it(`[F05] an offer to withdraw ${state}, while the bill cannot be checked: 7 reads the offer again, word for word as always`, async () => {
    const c = await reach();
    await billUnavailable(c);
    expect(await keyAnswer(c, '7')).toEqual([OFFER]);
    expect(pendingOf(c.h).subject.kind, 'the offer still waits for its key').toBe('withdrawal');
    expect(stageOf(c.h), 'the offer is being read').toBe('reading');
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Lines that name no key, while the bill cannot be checked
 * ------------------------------------------------------------------------------------------ */

/** A state of a draft in which the lines below name no key. */
interface KeylessState {
  /** As the test names say it. */
  readonly name: string;
  /** Brings a staffed call to the state, with the bill no longer checkable. */
  reach(): Promise<Call>;
}

const KEYLESS_STATES: readonly KeylessState[] = [
  {
    name: 'a readback being read when the bill can no longer be checked, which the caller cuts into',
    reach: async () => {
      const c = await draftBeingRead();
      await billUnavailable(c);
      return c;
    },
  },
  {
    name: 'a readback not read because the bill could not be checked, with none read since',
    reach: async () => {
      const c = await draftHeard();
      await billUnavailable(c);
      expect(await keyAnswer(c, '7'), 'what 7 gets').toEqual([WITHHELD]);
      return c;
    },
  },
  {
    name: 'a readback not read because the bill could not be checked after the replays stopped, with none read since',
    reach: async () => {
      const c = await draftStopped();
      await billUnavailable(c);
      expect(await keyAnswer(c, '7'), 'what 7 gets').toEqual([WITHHELD]);
      return c;
    },
  },
];

/** An offer heard to the end; the cashier then approved its request, which the call has not heard. */
async function offerForAnApprovedRequest(): Promise<Call> {
  const c = await callWithUnheardApproval();
  await sendTheRemoval(c);
  await offerBeingRead(c);
  await heardToTheEnd(c);
  c.approveUnheard();
  await billUnavailable(c);
  return c;
}

interface KeylessLine {
  readonly tags: string;
  /** As the test names say it. */
  readonly what: string;
  readonly resolution: Resolution;
  readonly words: string;
  /** The same as the test names say it, and its words, once nothing waits. */
  readonly whatOnceNothingWaits: string;
  readonly onceNothingWaits: string;
}

const KEYLESS_LINES: readonly KeylessLine[] = [
  {
    tags: '[T06][F05]',
    what: 'the refusal of a question while the bill cannot be checked is said alone, as always',
    resolution: refused('unavailable', null),
    words: CANNOT_CHECK_WORDS,
    whatOnceNothingWaits: 'the refusal of a question while the bill cannot be checked',
    onceNothingWaits: CANNOT_CHECK_WORDS,
  },
  {
    tags: '[T06][F03]',
    what: 'spoken help offers the no alone, with no key, since no yes can count and the bill cannot be asked about',
    resolution: HELP,
    words: UNCHECKED_HELP,
    whatOnceNothingWaits: 'spoken help',
    onceNothingWaits: HELP_REQUEST_OPEN,
  },
];

for (const state of KEYLESS_STATES) {
  for (const line of KEYLESS_LINES) {
    it(`${line.tags} ${state.name}, while the bill cannot be checked: ${line.what}, and is followed at once by the line in place of the readback, said once`, async () => {
      const c = await state.reach();
      const stage = stageOf(c.h);
      expect(await speak(c, line.resolution)).toEqual([line.words, WITHHELD]);
      await nothingFollows(c, stage);
      expect(pendingOf(c.h).subject.kind, 'what still waits for its key').toBe('draft');
    });
  }

  for (const { what, tags, resolution, line, withKeys } of NOTHING_ASKED) {
    it(`${tags} ${state.name}, while the bill cannot be checked: ${what} names no key, and is followed at once by the line in place of the readback${withKeys ? ' with its keys' : ''}, said once`, async () => {
      const c = await state.reach();
      const stage = stageOf(c.h);
      expect(await speak(c, resolution)).toEqual([line, withKeys ? WITHHELD_WITH_KEYS : WITHHELD]);
      await nothingFollows(c, stage);
      expect(pendingOf(c.h).subject.kind, 'what still waits for its key').toBe('draft');
    });
  }
}

for (const { tags, whatOnceNothingWaits, resolution, onceNothingWaits } of KEYLESS_LINES) {
  it(`${tags} an offer to withdraw heard to the end, whose request the cashier approved before the call heard of it, while the bill cannot be checked: words that get ${whatOnceNothingWaits} end the offer, which the call says; the line is worded as once nothing waits, and no key withdraws the request`, async () => {
    const c = await offerForAnApprovedRequest();
    expect(await speak(c, resolution)).toEqual([onceNothingWaits, OFFER_GONE]);
    expect(c.h.callSession.gate.pending(), 'nothing waits for its key').toBeNull();
    expect(await saidWithin(c.h, AFTER_MS), 'what follows by itself').toEqual([]);
    await keyAnswer(c, '1');
    expect(statuses(c), 'the requests').toEqual(['QUEUED']);
  });
}

for (const { what, tags, resolution, line, endOnceNothingWaits, ends } of NOTHING_ASKED) {
  it(`${tags} an offer to withdraw heard to the end, whose request the cashier approved before the call heard of it, while the bill cannot be checked: words that get ${what} end the offer, which the call says; the line is worded as once nothing waits, and ${ends}`, async () => {
    const c = await offerForAnApprovedRequest();
    expect(await speak(c, resolution)).toEqual([`${line} ${endOnceNothingWaits}`, OFFER_GONE]);
    expect(c.h.callSession.gate.pending(), 'nothing waits for its key').toBeNull();
    expect(await saidWithin(c.h, AFTER_MS), 'what follows by itself').toEqual([]);
    expect(statuses(c), 'the requests').toEqual(['QUEUED']);
  });
}

it('[T06][F05] a readback being read when the bill can no longer be checked: a 1 sends nothing and gets the line that it came too early, which names no key', async () => {
  const c = await draftBeingRead();
  await billUnavailable(c);
  expect(await keyAnswer(c, '1')).toEqual([TOO_EARLY]);
  expect(statuses(c), 'the requests sent').toEqual([]);
  expect(stageOf(c.h), 'the readback is still being read').toBe('reading');
});

it('[T06][F05] a readback not read because the bill could not be checked, with none read since: a 1 sends nothing and gets the line said in place of the readback again, with its keys', async () => {
  const c = await draftHeard();
  await billUnavailable(c);
  expect(await keyAnswer(c, '7'), 'what 7 gets').toEqual([WITHHELD]);
  expect(await keyAnswer(c, '1')).toEqual([WITHHELD_WITH_KEYS]);
  expect(statuses(c), 'the requests sent').toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The readback, and the line said in its place
 * ------------------------------------------------------------------------------------------ */

it('[F05] while the bill can be checked, the readback is read word for word, ending with its keys: the first reading, 7 once it was heard to the end, and the replay after the caller cut in', async () => {
  const c = await draftHeard();
  expect(await keyAnswer(c, '7'), 'what 7 gets').toEqual([READBACK]);
  expect(await cutIn(c.h), 'what the interruption gets').toEqual([READBACK]);
});

it('[F05] while the bill cannot be checked, the first reading of a draft made just before is not read: the line is said in its place, word for word', async () => {
  const c = await staffed();
  c.resolver.next = removal(c.h);
  c.h.speak('Please take that off.');
  await answerArrives();
  c.h.fakes.register.setAvailability('stale');
  await c.h.settle();
  expect(c.h.fresh()).toEqual([FEED_LOSS, WITHHELD]);
  expect(pendingOf(c.h).subject.kind, 'the draft waits for its key').toBe('draft');
});

it('[F05] while the bill cannot be checked, 7 once the readback was heard to the end gets the line said in place of the readback, word for word', async () => {
  const c = await draftHeard();
  await billUnavailable(c);
  expect(await keyAnswer(c, '7')).toEqual([WITHHELD]);
});

it('[F05] while the bill cannot be checked, the replay after the caller cut in is not read: the line is said in its place, word for word', async () => {
  const c = await draftBeingRead();
  expect(await cutInAsTheBillIsLost(c)).toEqual([FEED_LOSS, WITHHELD]);
});

it('[F05] a reading 7 asked for while the bill could not be checked, sent once it could, is the readback word for word', async () => {
  const c = await draftHeard();
  await billUnavailable(c);
  c.h.press('7');
  c.h.fakes.register.setAvailability(null);
  expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([READBACK]);
});

it('[F05] a reading 7 asked for while the bill could be checked, sent once it could not, is not read: the line is said in its place, word for word', async () => {
  const c = await draftHeard();
  c.h.press('7');
  c.h.fakes.register.setAvailability('stale');
  expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([FEED_LOSS, WITHHELD]);
});
