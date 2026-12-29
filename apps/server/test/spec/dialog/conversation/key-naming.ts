/*
 * When a line of a call may name a key (docs/FEATURES.md, sections 6.1, 6.5, 6.7 and 6.8), as one
 * check over the record of a call from its link on.
 *
 * - In answer to a key a line names keys as it always did. The two lines in place of a question that
 *   is not read name the words before the keys there too, and the question itself has its keys only for
 *   the reasons that it has them after speech.
 * - In answer to speech, and when the call speaks by itself, it names none: the caller hears words
 *   that they can say. A few lines are excepted, each by its own name below, and each only where it
 *   applies. A failure of the language model is not one of them.
 * - From the second time in a row on that the call did not get what was said, it names the keys.
 * - While speech is paused every line names keys, because only they work.
 *
 * The check is pure: it is given what happened and what was said, and gives the lines that break this.
 */

/** What the caller did last before a line that is about it, or nothing: the call spoke by itself. */
export type Before = 'speech' | 'key' | 'nothing';

export type CallEvent =
  | { readonly at: number; readonly kind: 'speech'; readonly words: string }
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
 * The two lines in place of a question that is not read give the words first and then the keys, also
 * in answer to a key. Only while speech is paused they, and the question itself, give the keys alone.
 */
const WORDS_THEN_KEYS = 'Say repeat or press 7';
const KEYS_ALONE =
  /^(?:The message was interrupted three times, so nothing was sent\.|I cannot check the bill right now, so I cannot read your request back\. Nothing was sent\.) Press 7 |\? Press 1 for yes, 2 for no\.$/;

/** Lines that the call says by itself, also when a key was the last thing the caller did. */
const BY_ITSELF =
  /^Your basket (?:cannot be marked ready yet|is marked ready|was marked ready|is no longer marked ready)|^The checkout cannot be finished yet/;

/* What the call says when it did not get what was said, with nothing waiting. */
const FIRST_FAILURES: ReadonlySet<string> = new Set([
  "Sorry, I didn't catch that. Please say it again.",
  "I can't help with that. Say help to hear what you can ask.",
  'I did not catch that. Please say it again.',
]);
const LATER_FAILURES: ReadonlySet<string> = new Set([
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.",
  "I can't help with that. Press 0 for help.",
  'I did not catch that. Press the hash key for the keypad menu, or 0 for help.',
]);
/** After two questions back on one task: it counts as the second failure, whatever was before. */
const TWO_QUESTIONS_BACK =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';

/* The question of a request or of an offer to withdraw one, and what is said before it is asked again. */
const QUESTION = /(?:Ask the cashier .+\?|Do you want to withdraw your request for .+\?)/;
const WITH_KEYS = /\? Say yes or no, or press 1 for yes, 2 for no\.$/;
/** The question itself, without its keys: another one belongs to another confirmation. */
const bare = (question: string): string => question.replace(/\?[^?]*$/, '?');
/** What says that a confirmation is over: answered, cancelled, timed out, or no longer true. */
const CONFIRMATION_OVER =
  /^(?:Sending your request\.|Request cancelled\.|Your request for .+ was cancelled\. Nothing was sent\.|You withdrew your request\b|Nothing was sent\. Your request was not withdrawn\b|That request timed out\.|The offer to withdraw timed out\.|The status of your request changed, so it was not withdrawn\.|.+ changed on the bill\. Nothing was sent\.|Speech is paused\.)/;
/** An answer to a question about the bill: it states an amount. The walks ask for nothing else. */
const STATES_A_FACT = /\brupees?\b/;
const FAILED_ANSWERS: ReadonlySet<string> = new Set([
  'Nothing was sent yet. Let me ask again.',
  'Your request was not withdrawn yet. Let me ask again.',
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  "Sorry, I didn't catch that.",
  "I can't help with that.",
  'I did not catch that.',
  'You can use the keypad instead.',
]);
const MAKES_NO_DIFFERENCE: ReadonlySet<string> = new Set(['One moment.', 'Please say yes or no.']);
/** Keys with no action, and keys that came too early, change no count. */
const NO_ACTION =
  /^That key (?:does nothing here|came too early)|^The message was interrupted, so that key did not count\./;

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
   * The call asked back, and since then it neither answered a question about the bill nor offered the
   * keypad for two questions back.
   */
  askedBack: boolean;
  /** The question that waits for its answer, without its keys. */
  question: string | null;
  /** The caller asked to hear it again, or which keys there are, or has just cut the question off. */
  saidAgain: boolean;
  /** The last answer to speech or to a key, which a repeat gives again. */
  lastAnswer: string;
  /** The line before this one, when both answer the same thing. */
  previous: string | null;
}

/**
 * The lines that may name a key though they answer speech or come by themselves. Each takes the line
 * and says whether this is that line and the call is where it applies.
 */
export const EXCEPTIONS = {
  /** A question was cut off three times: speech may be the trouble, so both ways are named. */
  threeInterruptions: (text: string, { cuts, cutLast, stopped }: State): boolean =>
    cutLast &&
    cuts >= (stopped ? 1 : 3) &&
    /^The message was interrupted three times, so nothing was sent\. Say repeat or press 7 to (?:hear the request again|hear the offer again|try again), say no or press 2 to (?:cancel it|keep your request), or press the hash key for the keypad menu\.$/.test(
      text,
    ),
  /** In place of a question that cannot be read, because the bill cannot be checked. */
  withheldReading: (text: string, { billReadable }: State): boolean =>
    !billReadable &&
    text ===
      'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.',
  /** Speech in the keypad menu, which takes only keys. */
  keypadMenu: (text: string, { inMenu }: State): boolean =>
    inMenu && /^In the keypad menu, please use the keys\./.test(text),
  /** The question with its keys: after two answers in a row that came to nothing, or when asked for. */
  questionWithKeys: (text: string, { failedAnswers, askedForKeys, previous }: State): boolean => {
    if (!WITH_KEYS.test(text) || !QUESTION.test(text)) return false;
    if (askedForKeys) return true;
    if (previous === null) return failedAnswers >= 2;
    return FAILED_ANSWERS.has(previous) && failedAnswers + 1 >= 2;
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
const REPEAT = /^(?:um )?(?:please )?(?:repeat|repeat that|say that again|again)(?: please)?$/;
const plain = (words: string): string =>
  words
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** Why this line may not be said like that here, or null when it may. */
function wrong(text: string, before: Before, state: State): string | null {
  if (state.paused) {
    return [...WORD_FORMS, WORDS_THEN_KEYS].some((form) => text.includes(form))
      ? 'speech is paused, and the line names words to say'
      : null;
  }
  if (KEYS_ALONE.test(text)) return 'the keys alone, though speech is on';
  const own = BY_ITSELF.test(text);
  if (before === 'key' && !own) {
    // A question names its keys for the same reasons after a key as after speech.
    if (WITH_KEYS.test(text) && !EXCEPTIONS.questionWithKeys(text, state)) {
      return 'the question names its keys after a key, without a reason';
    }
    return text.includes(WORD_FORMS[0]) ? 'the answer to a key names words to say' : null;
  }
  if (!namesAKey(text)) return null;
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
  if (!QUESTION.test(text) || bare(text) === state.question) return;
  state.question = bare(text);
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
  if (MAKES_NO_DIFFERENCE.has(text)) return;
  if (before !== 'nothing') state.lastAnswer = text;
  if (text === TWO_QUESTIONS_BACK) state.askedBack = false;
  else if (before === 'speech' && /\?$/.test(text) && !QUESTION.test(text)) state.askedBack = true;

  if (QUESTION.test(text)) {
    if (state.previous !== null) {
      // An answer that came to nothing has its line before the question, and so has any other answer.
      state.failedAnswers = FAILED_ANSWERS.has(state.previous) ? state.failedAnswers + 1 : 0;
    } else if (before !== 'nothing' && !state.saidAgain) {
      // The question alone is a new one, unless it was asked for again or cut off just before.
      state.failedAnswers = 0;
      state.askedForKeys = false;
    }
    state.failures = 0;
  } else if (FIRST_FAILURES.has(text) || LATER_FAILURES.has(text)) {
    state.failures += 1;
  } else if (text === TWO_QUESTIONS_BACK) {
    state.failures = Math.max(2, state.failures + 1);
  } else if (before === 'speech' || (before === 'key' && !NO_ACTION.test(text))) {
    state.failures = 0;
    if (before === 'speech' && STATES_A_FACT.test(text)) {
      state.askedForKeys = false;
      state.askedBack = false;
    }
  }
  if (CONFIRMATION_OVER.test(text)) {
    state.question = null;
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
    askedForKeys: false,
    asksForKeys: false,
    asksToRepeat: false,
    cutLast: false,
    askedBack: false,
    question: null,
    saidAgain: false,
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
        state.askedForKeys ||= forKeys;
        state.asksForKeys = forKeys;
        state.asksToRepeat = REPEAT.test(words);
        state.cutLast = false;
        state.saidAgain = forKeys || state.asksToRepeat || cutJustNow;
        cutJustNow = false;
        break;
      }
      case 'key':
        state.previous = null;
        state.asksForKeys = false;
        state.asksToRepeat = false;
        state.cutLast = false;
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
        break;
      case 'bill':
        state.billReadable = event.readable;
        break;
      case 'line': {
        const { at, text, before } = event;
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
