/*
 * When a line of a call may name a key (docs/FEATURES.md, sections 6.1, 6.5, 6.7 and 6.8), as one
 * check over the record of a call from its link on.
 *
 * - In answer to a key a line names keys as it always did. The question itself, and the line in its
 *   place while the bill cannot be checked, have their keys there only for the reasons that they have
 *   them after speech. That line has one reason more: the key did nothing.
 * - In answer to speech, and when the call speaks by itself, it names none: the caller hears words
 *   that they can say. A few lines are excepted, each by its own name below, and each only where it
 *   applies. A failure of the language model is not one of them.
 * - From the second time in a row on that the call did not get what was said, it names the keys. While
 *   a question waits that the call no longer reads by itself, they are the keys of that question.
 * - Such a count is kept for the call and for the question that waits, by one rule. The offer of the
 *   keypad after two questions back makes it two at least. A turn that the call understood sets it back
 *   to none, also when the call asks something back. What was said once is counted once. None of this
 *   changes whether the caller has asked for the keys.
 * - Where the keys are due, a line without them is wrong too: the question itself, the line in its
 *   place, and the line for what the call did not get.
 * - While speech is paused every line names keys, because only they work.
 *
 * The check is pure: it is given what happened and what was said, and gives the lines that break this.
 */

/** What the caller did last before a line that is about it, or nothing: the call spoke by itself. */
export type Before = 'speech' | 'key' | 'nothing';

export type CallEvent =
  | {
      readonly at: number;
      readonly kind: 'speech';
      readonly words: string;
      /** A question was read, and the call cannot tell that it was over: the words cut it off. */
      readonly over?: boolean;
    }
  | { readonly at: number; readonly kind: 'key'; readonly key: string }
  /** The caller cut off a question that was being read. */
  | { readonly at: number; readonly kind: 'cut' }
  /** The bill can be checked again, or no longer. */
  | { readonly at: number; readonly kind: 'bill'; readonly readable: boolean }
  | {
      readonly at: number;
      readonly kind: 'line';
      readonly text: string;
      readonly before: Before;
    };

export interface Breach {
  readonly at: number;
  readonly text: string;
  readonly why: string;
}

/** "press 1", "star", "the hash key", or a digit that stands for a key: "3 for the total". */
const NAMES_A_KEY =
  /\bpress(?:ing)?\b|\bstar\b|\bhash\b|(?<![\d,.])\b\d(?= (?:for|to)\b)|\bthe key \d\b/i;

export const namesAKey = (text: string): boolean => NAMES_A_KEY.test(text);

/* The two forms of a sentence. */
const KEY_FORMS = ['Press 6 for its status.', 'Press 7 to hear it again.'] as const;
const WORD_FORMS = ['You can ask for its status.', 'Say repeat to hear it again.'] as const;

/*
 * The lines about a question that is not read give the words, and where they have the keys, those come
 * after the words, also in answer to a key. Only while speech is paused they, and the question itself,
 * give the keys alone.
 */
const WORDS_THEN_KEYS = 'Say repeat or press 7';
const NOT_READ =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent.';
/** In place of a question that cannot be read, because the bill cannot be checked. */
const WITHHELD = `${NOT_READ} Say repeat to try again, or say no to cancel it.`;
const WITHHELD_WITH_KEYS = `${NOT_READ} ${WORDS_THEN_KEYS} to try again, or say no or press 2 to cancel it.`;
const isWithheld = (text: string): boolean => text === WITHHELD || text === WITHHELD_WITH_KEYS;
const KEYS_ALONE =
  /^(?:The message was interrupted three times, so (?:nothing was sent|your request was not withdrawn)\.|I cannot check the bill right now, so I cannot read your request back\. Nothing was sent\.) Press 7 |\? Press 1 for yes, 2 for no\.$/;

/** Lines that the call says by itself, also when a key was the last thing the caller did. */
const BY_ITSELF =
  /^Your basket (?:cannot be marked ready yet|is marked ready|was marked ready|is no longer marked ready)|^The checkout cannot be finished yet/;

/* What the call says when it did not get what was said, with nothing waiting. */
const FIRST_FAILURES: ReadonlySet<string> = new Set([
  "Sorry, I didn't catch that. Please say it again.",
  "I can't help with that. Say help to hear what you can ask.",
  // With the bill at hand the call also says what it can do: with no request open, and with one.
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.",
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and how your request stands. Say help for examples.",
  'I did not catch that. Please say it again.',
]);
const LATER_FAILURES: ReadonlySet<string> = new Set([
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.",
  "I can't help with that. Press 0 for help.",
  'I did not catch that. Press the hash key for the keypad menu, or 0 for help.',
]);
/** The call did not catch the words, in every form of that line. */
const NOT_CAUGHT = /^(?:Sorry, I didn't catch that\.|I did not catch that\.)/;
/** After two questions back on one task: it counts as the second failure, whatever was before. */
const OFFERS_KEYPAD = 'You can use the keypad instead.';
const TWO_QUESTIONS_BACK = `${OFFERS_KEYPAD} Press the hash key for the keypad menu, or 0 for help.`;

/** The failures in a row once this line has told of one more. The offer of the keypad makes two. */
const oneMore = (failures: number, line: string | null): number =>
  line?.startsWith(OFFERS_KEYPAD) === true ? Math.max(2, failures + 1) : failures + 1;

/* The question of a request or of an offer to withdraw one, and what is said before it is asked again. */
const QUESTION = /(?:Ask the cashier .+\?|Do you want to withdraw your request for .+\?)/;
const WITH_KEYS = /\? Say yes or no, or press 1 for yes, 2 for no\.$/;
/** The question itself, without its keys: another one belongs to another confirmation. */
const bare = (question: string): string => question.replace(/\?[^?]*$/, '?');
/** What says that a confirmation is over: answered, cancelled, timed out, or no longer true. */
const CONFIRMATION_OVER =
  /^(?:Sending your request\.|Request cancelled\.|Your request for .+ was cancelled\. Nothing was sent\.|You withdrew your request\b|Your request was not withdrawn(?! yet\b)|That request timed out\.|The offer to withdraw timed out\.|The status of your request changed, so it was not withdrawn\.|.+ changed on the bill\. Nothing was sent\.|Speech is paused\.)/;
/** An answer to a question about the bill: it states an amount. The walks ask for nothing else. */
const STATES_A_FACT = /\brupees?\b/;
/**
 * Said for a yes, for a 1 and by itself, of a request and of an offer to withdraw one. Only the yes was
 * an answer in words that came to nothing.
 */
const CANNOT_CONFIRM: ReadonlySet<string> = new Set([
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
]);
/** From here on the call does not read the question again by itself. */
const GIVES_UP = /^I still cannot tell whether you heard the whole question, so I cannot /;
/** The failure to take up some words from then on, with the ways to go on with that question. */
const KEYS_OF_GIVEN_UP =
  /^(Sorry, I didn't catch that\.|I can't help with that\.|I did not catch that\.|You can use the keypad instead\.) (Say repeat or press 7 to .+)$/;
const WAYS_ON = {
  request: 'Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.',
  offer:
    'Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.',
  notRead: 'Say repeat or press 7 to try again, or say no or press 2 to cancel it.',
} as const;
const FAILED_ANSWERS: ReadonlySet<string> = new Set([
  'Nothing was sent yet. Let me ask again.',
  'Your request was not withdrawn yet. Let me ask again.',
  'That may have come too early, so nothing was sent. Let me ask again.',
  'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
  ...CANNOT_CONFIRM,
  "Sorry, I didn't catch that.",
  "I can't help with that.",
  'I did not catch that.',
  OFFERS_KEYPAD,
]);
/** Said for "okay" and the like, which are failed answers too, and also after a silence, which is none. */
const SAY_YES_OR_NO = 'Please say yes or no.';
/** Keys with no action, and keys that came too early, change no count. */
const NO_ACTION =
  /^That key (?:does nothing here|came too early)|^The message was interrupted, so that key did not count\./;

/** Comes by itself when the 45 seconds are up, also right after some words, and answers nothing. */
const TIME_IS_UP = /^(?:That request timed out\.|The offer to withdraw timed out\.)/;

/** The lines of the keypad menu, each in answer to a key. */
const MENU = /^Keypad menu\.|^You chose |\bEnter the new quantity for\b|\bPress 1 to choose it\b/;
/** What 0 gives, and "which keys". */
const LIST_OF_KEYS = /^Press 0 to hear these keys again\b/;

/** What the call is like as a line is sent. */
interface State {
  paused: boolean;
  billReadable: boolean;
  inMenu: boolean;
  /** How often the question that waits was cut off since the line for the third time was last said. */
  cuts: number;
  /** That line was said for this question: one more reading that is cut off brings it again. */
  stopped: boolean;
  /** How often in a row the call did not get what was said, with nothing waiting. */
  failures: number;
  /** The same for the question that waits. */
  failedAnswers: number;
  /** What the caller did last is in that count: no line after it counts it once more. */
  counted: boolean;
  /**
   * The caller asked which keys there are. It holds for the confirmation that waits, until a question
   * about the bill was answered or that confirmation is over.
   */
  askedForKeys: boolean;
  /** The last thing the caller did was to ask which keys there are. */
  asksForKeys: boolean;
  /** The last thing the caller did was to ask, in words, to hear the last answer again. */
  asksToRepeat: boolean;
  /** The last thing that happened to the call was that the caller cut a question off. */
  cutLast: boolean;
  /**
   * The call asked back, and took up nothing else since: words that it did not catch are on no task, so
   * they change nothing here. The keypad is offered in place of the second question back in a row, so
   * one before it is enough.
   */
  askedBack: boolean;
  /** The question that waits for its answer, without its keys. */
  question: string | null;
  /** A request waits whose question was never read: the bill could not be checked from its start. */
  unread: boolean;
  /** The line at hand is the first one about a request or an offer. */
  opensNow: boolean;
  /** The call has said that it does not read the question that waits again by itself. */
  gaveUp: boolean;
  /** What the line at hand answers. */
  before: Before;
  /** The last key that was pressed. */
  lastKey: string | null;
  /** The caller asked to hear it again, or which keys there are, or has just cut the question off. */
  saidAgain: boolean;
  /** The last thing the caller did was to say something else than "repeat" or "which keys". */
  newWords: boolean;
  /** The last answer to speech or to a key, which a repeat gives again. */
  lastAnswer: string;
  /** The line before this one, when both answer the same thing. */
  previous: string | null;
}

/** The line said just before the question, in answer to the same thing, was about an answer in vain. */
function cameToNothing({ previous, before, newWords, counted }: State): boolean {
  // Read by itself, the question answers nothing: not even a sound that the call did not catch.
  if (previous === null || before === 'nothing' || counted) return false;
  // Said for a yes, and also for a key, or before the reading that "repeat" and "which keys" bring.
  if (CANNOT_CONFIRM.has(previous) || previous === SAY_YES_OR_NO) {
    return before === 'speech' && newWords;
  }
  return FAILED_ANSWERS.has(previous);
}

/** The question has its keys: after two answers in a row that came to nothing, or when asked for. */
function keysAreDue(state: State): boolean {
  const { askedForKeys, before, failedAnswers, previous } = state;
  if (askedForKeys) return true;
  if (cameToNothing(state)) return oneMore(failedAnswers, previous) >= 2;
  return (before === 'nothing' || changesNoCount(previous)) && failedAnswers >= 2;
}

/**
 * What was said before the question without being an answer: nothing, or the line for a 1 whose reading
 * was not heard. A question that the call asked back has set the count to none as it was said.
 */
const changesNoCount = (previous: string | null): boolean =>
  previous === null || CANNOT_CONFIRM.has(previous);

/** A failure told in answer to a key, or to "repeat", is the last answer again, and no new failure. */
const saysAgain = ({ before, asksToRepeat }: State): boolean =>
  before === 'key' || (before === 'speech' && asksToRepeat);

/**
 * Why this line should have named the keys and does not, or null. The question has them when they are
 * due. The line for what the call did not get has them from the second time in a row on, and once the
 * call has given up on a question the offer of the keypad always has them.
 */
function keysMissing(text: string, state: State): string | null {
  const { before, question, unread, gaveUp, failures, failedAnswers } = state;
  if (text === WITHHELD || (QUESTION.test(text) && !WITH_KEYS.test(text))) {
    return keysAreDue(state) ? 'the question comes without its keys, though they are due' : null;
  }
  if (gaveUp && text === OFFERS_KEYPAD) return 'the keypad is offered, and no key is named';
  if (!FIRST_FAILURES.has(text)) return null;
  const waits = question !== null || unread;
  const again = waits
    ? gaveUp && before !== 'nothing' && failedAnswers >= 1
    : !saysAgain(state) && failures >= 1;
  return again ? 'the second failure in a row names no key' : null;
}

/** A key that did nothing to a request that waits. 7 asks for the reading, and the menu makes a new one. */
const keyDidNothing = ({ before, previous, lastKey, inMenu, opensNow }: State): boolean =>
  before === 'key' && previous === null && lastKey !== '7' && !inMenu && !opensNow;

/** The line once three readings were cut off, with speech on: of a request, and of an offer. */
const THREE_CUTS = {
  request:
    /^The message was interrupted three times, so nothing was sent\. Say repeat or press 7 to (?:hear the request again|try again), say no or press 2 to cancel it, or press the hash key for the keypad menu\.$/,
  offer:
    /^The message was interrupted three times, so your request was not withdrawn\. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu\.$/,
} as const;

/** The question that waits is an offer to withdraw a request. */
const offerWaits = ({ question }: State): boolean =>
  question?.startsWith('Do you want to withdraw ') === true;

/** How the caller can go on with the question that waits and is not read again. */
function wayOn(state: State): string {
  if (offerWaits(state)) return WAYS_ON.offer;
  return state.billReadable ? WAYS_ON.request : WAYS_ON.notRead;
}

/**
 * The lines that may name a key though they answer speech or come by themselves. Each takes the line
 * and says whether this is that line and the call is where it applies.
 */
export const EXCEPTIONS = {
  /** A question was cut off three times: speech may be the trouble, so both ways are named. */
  threeInterruptions: (text: string, state: State): boolean =>
    state.cutLast &&
    state.cuts >= (state.stopped ? 1 : 3) &&
    THREE_CUTS[offerWaits(state) ? 'offer' : 'request'].test(text),
  /** Speech in the keypad menu, which takes only keys. */
  keypadMenu: (text: string, { inMenu }: State): boolean =>
    inMenu && /^In the keypad menu, please use the keys\./.test(text),
  /**
   * The question with its keys: after two answers in a row that came to nothing, or when asked for. The
   * line in its place, while the bill cannot be checked, for the same reasons or after a key in vain.
   */
  questionWithKeys: (text: string, state: State): boolean => {
    if (text === WITHHELD_WITH_KEYS) {
      return !state.billReadable && (keysAreDue(state) || keyDidNothing(state));
    }
    return WITH_KEYS.test(text) && QUESTION.test(text) && keysAreDue(state);
  },
  /**
   * The call does not read the question again by itself, and for the second time in a row it did not
   * get what was said, or it has asked back twice: the ways to go on with that very question.
   */
  questionGivenUp: (text: string, state: State): boolean => {
    const [, failure, way] = KEYS_OF_GIVEN_UP.exec(text) ?? [];
    if (failure === undefined || !state.gaveUp || way !== wayOn(state)) return false;
    return failure === OFFERS_KEYPAD ? state.askedBack : state.failedAnswers + 1 >= 2;
  },
  /** The caller stopped the call from listening, so only a key can start it again. */
  pausedJustNow: (text: string): boolean =>
    /^Speech is paused\./.test(text) && /\bPress star to resume\b/.test(text),
  /** The caller asked for the keys, or for the last answer again, which was the keys. */
  keysAskedFor: (
    text: string,
    { asksForKeys, asksToRepeat, lastAnswer, previous }: State,
  ): boolean =>
    (asksForKeys || (asksToRepeat && LIST_OF_KEYS.test(lastAnswer))) &&
    previous === null &&
    LIST_OF_KEYS.test(text),
  /** The caller asked for the last answer again, and that was about a key without an action. */
  keyWithoutActionAgain: (text: string, { lastAnswer, asksToRepeat, previous }: State): boolean =>
    asksToRepeat && previous === null && text === lastAnswer && NO_ACTION.test(text),
} as const satisfies Readonly<Record<string, (text: string, state: State) => boolean>>;

const WHICH_KEYS = /^(?:um )?(?:please )?which keys(?: are there)?(?: please)?$/;
const YES = /^(?:um )?(?:yes|yeah|yep)(?: please)?$/;
const REPEAT = /^(?:um )?(?:please )?(?:repeat|repeat that|say that again|again)(?: please)?$/;
const plain = (words: string): string =>
  words
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Why this line may not be said like that here, or null when it may. */
function wrong(text: string, before: Before, state: State): string | null {
  if (isWithheld(text) && state.billReadable) {
    return 'in place of a question, though the bill can be checked';
  }
  if (state.paused) {
    return text === WITHHELD || [...WORD_FORMS, WORDS_THEN_KEYS].some((form) => text.includes(form))
      ? 'speech is paused, and the line names words to say'
      : null;
  }
  if (KEYS_ALONE.test(text)) return 'the keys alone, though speech is on';
  const missing = keysMissing(text, state);
  if (missing !== null) return missing;
  const own = BY_ITSELF.test(text);
  if (before === 'key' && !own) {
    // A question, and the line in its place, name the keys for the same reasons as after speech.
    const keyed = WITH_KEYS.test(text) || text === WITHHELD_WITH_KEYS;
    if (keyed && !EXCEPTIONS.questionWithKeys(text, state)) {
      return 'the question names its keys after a key, without a reason';
    }
    return text.includes(WORD_FORMS[0]) ? 'the answer to a key names words to say' : null;
  }
  if (!namesAKey(text)) return null;
  if (state.gaveUp && (LATER_FAILURES.has(text) || text === TWO_QUESTIONS_BACK)) {
    return 'a question waits, and the keys are those of a call with none';
  }
  if (LATER_FAILURES.has(text)) {
    return state.failures >= 1 ? null : 'the first failure names a key';
  }
  if (text === TWO_QUESTIONS_BACK) {
    return state.askedBack ? null : 'the keypad is offered, though nothing was asked back before';
  }
  if (Object.values(EXCEPTIONS).some((allows) => allows(text, state))) return null;
  if (KEY_FORMS.some((form) => text.includes(form))) return 'the key form of a sentence';
  return before === 'speech' ? 'the answer to speech names a key' : 'said by itself, names a key';
}

/**
 * A question that is not the one that waits opens a confirmation, for which nobody asked for keys, and
 * of which no reading was cut off.
 */
function opening(text: string, state: State): void {
  state.opensNow = false;
  const withheld = isWithheld(text);
  if (!withheld && !QUESTION.test(text)) return;
  const waits = state.question !== null || state.unread;
  // Said alone, for words that did not ask to hear it again or for a key of the menu, it is a new one,
  // also when a sound cut the one before it off just before those words, and in the same words.
  const alone = state.previous === null;
  const anew =
    (state.before === 'speech' && alone && state.newWords) ||
    (state.before === 'key' && alone && state.inMenu);
  if ((withheld ? waits : bare(text) === state.question) && !anew) return;
  if (!withheld && state.unread && !anew) {
    // The request that waited unread is read for the first time.
    state.question = bare(text);
    state.unread = false;
    return;
  }
  state.question = withheld ? null : bare(text);
  state.unread = withheld;
  state.opensNow = true;
  state.gaveUp = false;
  state.askedForKeys = false;
  state.failedAnswers = 0;
  state.cuts = 0;
  state.stopped = false;
}

/** What a line changes for the ones after it. */
function after(text: string, before: Before, state: State): void {
  if (/^Speech is paused\./.test(text)) state.paused = true;
  if (/^Speech is on again\b/.test(text)) state.paused = false;
  if (before === 'key' && !NO_ACTION.test(text)) state.inMenu = MENU.test(text);
  if (/^The message was interrupted three times\b/.test(text)) {
    state.cuts = 0;
    state.stopped = true;
  }
  if (text === 'One moment.') return;
  if (text === SAY_YES_OR_NO) {
    // The question that follows it in answer to the same words tells one from the other.
    if (before === 'speech') state.previous = text;
    return;
  }
  if (before !== 'nothing') state.lastAnswer = text;
  const asksBack = before === 'speech' && /\?$/.test(text) && !QUESTION.test(text);
  const givenUp = KEYS_OF_GIVEN_UP.exec(text);
  const answers =
    !TIME_IS_UP.test(text) && (before === 'speech' || (before === 'key' && !NO_ACTION.test(text)));
  if (asksBack) {
    // The call understood that there was something to ask: for the question that waits too.
    state.askedBack = true;
    state.failedAnswers = 0;
  } else if (answers && !NOT_CAUGHT.test(text) && !QUESTION.test(text) && !isWithheld(text)) {
    state.askedBack = false;
  }

  if (QUESTION.test(text) || isWithheld(text)) {
    if (cameToNothing(state)) {
      // An answer that came to nothing has its line before the question, and so has any other answer.
      state.failedAnswers = oneMore(state.failedAnswers, state.previous);
      state.counted = true;
    } else if (state.previous !== null) {
      // Read again by itself it is no answer.
      const understood = !changesNoCount(state.previous) && !FAILED_ANSWERS.has(state.previous);
      if (before !== 'nothing' && understood) state.failedAnswers = 0;
    } else if (before !== 'nothing' && !state.saidAgain && !isWithheld(text)) {
      // The question alone is a new one, unless it was asked for again or cut off just before.
      state.failedAnswers = 0;
      state.askedForKeys = false;
    }
    state.failures = 0;
  } else if (GIVES_UP.test(text)) {
    state.gaveUp = true;
    // A yes that did not count, once more. A 1 there is no answer in words.
    if (before === 'speech' && !state.counted) state.failedAnswers += 1;
    state.counted = true;
    state.failures = 0;
  } else if (
    state.gaveUp &&
    (givenUp !== null || FIRST_FAILURES.has(text) || LATER_FAILURES.has(text))
  ) {
    // A sound of which no words came is no failure.
    if (before !== 'nothing' && !state.counted) {
      state.failedAnswers = oneMore(state.failedAnswers, text);
      state.counted = true;
    }
  } else if (FIRST_FAILURES.has(text) || LATER_FAILURES.has(text)) {
    state.failures = saysAgain(state) ? 0 : state.failures + 1;
  } else if (text === TWO_QUESTIONS_BACK) {
    state.failures = saysAgain(state) ? 0 : oneMore(state.failures, text);
  } else if (before === 'speech' || (before === 'key' && !NO_ACTION.test(text))) {
    state.failures = 0;
    // No question follows by itself any more, so the answer alone shows that the turn was understood.
    if (state.gaveUp && !FAILED_ANSWERS.has(text)) state.failedAnswers = 0;
    if (before === 'speech' && STATES_A_FACT.test(text)) state.askedForKeys = false;
  }
  if (CONFIRMATION_OVER.test(text)) {
    state.question = null;
    state.unread = false;
    state.gaveUp = false;
    state.askedForKeys = false;
  }
  state.previous = text;
}

/** Every line of the call that names a key where it may not, or does not where it should. */
export function wrongKeyNaming(record: readonly CallEvent[]): Breach[] {
  const state: State = {
    paused: false,
    billReadable: true,
    inMenu: false,
    cuts: 0,
    stopped: false,
    failures: 0,
    failedAnswers: 0,
    counted: false,
    askedForKeys: false,
    asksForKeys: false,
    asksToRepeat: false,
    cutLast: false,
    askedBack: false,
    question: null,
    unread: false,
    opensNow: false,
    gaveUp: false,
    before: 'nothing',
    lastKey: null,
    saidAgain: false,
    newWords: false,
    lastAnswer: '',
    previous: null,
  };
  let cutJustNow = false;
  const breaches: Breach[] = [];
  for (const event of record) {
    switch (event.kind) {
      case 'speech': {
        const words = plain(event.words);
        const forKeys = WHICH_KEYS.test(words);
        state.previous = null;
        state.counted = false;
        state.askedForKeys ||= forKeys;
        state.asksForKeys = forKeys;
        state.asksToRepeat = REPEAT.test(words);
        // A yes over the question is a failed answer, not an interruption.
        state.cutLast = event.over === true && !YES.test(words);
        if (state.cutLast) state.cuts += 1;
        state.newWords = !forKeys && !state.asksToRepeat;
        state.saidAgain = forKeys || state.asksToRepeat || cutJustNow;
        cutJustNow = false;
        break;
      }
      case 'key':
        state.lastKey = event.key;
        state.previous = null;
        state.counted = false;
        state.asksForKeys = false;
        state.asksToRepeat = false;
        state.cutLast = false;
        state.newWords = false;
        state.saidAgain = event.key === '7' || cutJustNow;
        cutJustNow = false;
        break;
      case 'cut':
        state.cuts += 1;
        state.cutLast = true;
        cutJustNow = true;
        // The question is read again for the sound, as it was, and not in answer to the line before.
        state.previous = null;
        state.saidAgain = true;
        state.newWords = false;
        break;
      case 'bill':
        state.billReadable = event.readable;
        break;
      case 'line': {
        const { at, text, before } = event;
        state.before = before;
        opening(text, state);
        // The line that says speech is paused is itself said as it is paused.
        const why = wrong(text, before, state);
        if (why !== null) breaches.push({ at, text, why });
        after(text, before, state);
        break;
      }
    }
  }
  return breaches;
}
