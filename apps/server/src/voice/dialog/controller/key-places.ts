import type {
  FlowSayOptions,
  FlowSession,
  FlowSpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/types.js';
import { statusSentence } from '../draft/spoken.js';
import type { PauseKeys } from '../pause/index.js';
import type { KeypadContext } from '../types.js';

/*
 * Where the call stands for the lines whose last sentence says how to go on from a place, by a key
 * or in words, and whether that sentence is said as such a line is sent (`conversation.ts`, "Lines
 * that name keys"). One object per call, built with the call's dialog modules: the conversation
 * tells it every move of the call, and the pause dialog every star that changed whether speech is
 * paused.
 *
 * Such a line is said with that sentence only while the call is still in the place the sentence
 * was queued for, and otherwise without it; every other sentence of the line is said as it is.
 * Whether the sentence names the key or what to say is not decided here: the conversation says
 * which, as the line is sent (`conversation.ts`, "When a line names a key"). The places
 * (`KeyPlace`):
 * - `linked`: the linked call, with no confirmation waiting and no keypad menu, for the last
 *   sentence of "Connected.", which says what to ask, and for the outcomes dialog's lines about
 *   Ready, End and the review total. The solo start line has no such sentence;
 * - `paused`: speech paused and the call outside the keypad menu, for the pause message, which
 *   names star to resume;
 * - `status`: outside the keypad menu and a draft's readback, for the draft dialog's lines that
 *   point to the status of a request. An offer to withdraw that waits does not leave it. When the
 *   keypad menu is open as the place is taken, the place is the menu where it stood, and any move
 *   of the menu leaves it.
 * A line of the outcomes dialog is queued for the place the dialog gives it, any of the three
 * (`conversation.ts`, `sayOutcome`).
 * The welcome's choices are not counted here: they follow the welcome menu, said while it has not
 * been stopped and has not said goodbye and the call is not on the staffed path
 * (`welcome/index.ts`).
 *
 * The place of a line is taken as the call stands once the input that queued it has been handled
 * (`during`): a key, a digit entry or the end of a partial code, a speech turn as it arrives and as
 * its answer is acted on, a message, a notice, a consent, or the end of a confirmation. So the
 * moves of that input itself do not count, and a single input keeps today's words. A line queued
 * later, when a promise settles, takes the place of the input that asked for it: the draft dialog's
 * refusal of a withdrawal, the consent's (`statusView`).
 *
 * Each line has its own check, run each time the speech queue renders the line (`line`):
 * - the first time, as the line is first sent: true when the call was in the place as the place
 *   was taken and has not left it since. A call that has left it and come back says the line
 *   without its key sentence;
 * - every later time, as the line is said again (by 7 or a repeat asked for in speech, also in
 *   place of a line of the keypad menu, as a kept outcome released, or as a copy that the speech
 *   queue sends again after a platform error): true when the call is in the place then, or, when
 *   the keypad menu was open as the place was taken, while the menu has not moved since.
 * A check reads only what this object was told: no gate, no facade and no session, and it logs
 * nothing. A fault inside it, or a place not taken yet as the line is sent, gives false: nothing
 * says then that the key does what the sentence says. A check of an object that no conversation has
 * used yet gives true, so that a dialog handed one keeps its whole lines.
 */

/** The places a key sentence can be queued for (see the header). */
export type KeyPlace = 'linked' | 'paused' | 'status';

/**
 * How the sentence about a request's status is said in a line that has it: with the key, "Press 6
 * for its status.", or in words, "You can ask for its status.".
 */
export type StatusSaid = 'key' | 'words';

/**
 * Gives, for one line as it is queued, what says how its status sentence is said each time the
 * line is sent (`StatusSaid`).
 */
export type StatusSaying = () => () => StatusSaid;

/** Every status sentence with its key: the words as the draft dialog gives them. */
const WITH_KEY: StatusSaying = () => () => 'key';

/** Where the call stands for the lines that end with a sentence naming a key (see the header). */
export interface KeyPlaces {
  /**
   * Runs the handling of one input. The place of each line queued while it runs is taken once the
   * outermost such handling has returned, also when it throws; what it throws is thrown on.
   */
  during(work: () => void): void;
  /** The call moved to the keypad context `next`; the context it is in already is no move. */
  entered(next: KeypadContext): void;
  /**
   * The keypad menu moved to another place: another item, or another of its menus. A move that
   * `entered` tells too is counted twice, which changes nothing: any move leaves the place.
   */
  menuMoved(): void;
  /**
   * The check of one line queued now for `place`, run each time the line is rendered: true when
   * its key sentence is said (see the header).
   */
  line(place: KeyPlace): () => boolean;
  /**
   * A view of `session` for one consent or one end of a confirmation, handed to the draft dialog:
   * the session itself in every part but one. Each answer queued through it, then or when a
   * promise settles, has its own check of the `status` place, taken once the input handled now
   * has been handled; when the check gives false, a last sentence "Press 6 for its status." is
   * left out. When it gives true, the sentence is said as `saying` gives for that line as it is
   * sent, with the key when left out (`statusSentence`).
   */
  statusView(session: FlowSession, saying?: StatusSaying): FlowSession;
  /** What the pause dialog built with these key places tells them and asks them. */
  readonly pause: PauseKeys;
}

const MENU_CONTEXTS: ReadonlySet<KeypadContext> = new Set<KeypadContext>([
  'guidedItems',
  'guidedAction',
  'guidedQuantity',
]);

const PLACES: readonly KeyPlace[] = ['linked', 'paused', 'status'];

/** Where the call stood for one place, once the input that queued a line had been handled. */
interface Taken {
  /** True when the call was in the place. */
  readonly held: boolean;
  /** For `status`: true when the keypad menu was open, so that the place is where it stood. */
  readonly inMenu: boolean;
  /** How many times the call had left the place, or, in the menu, how often the menu had moved. */
  readonly count: number;
}

/** The place of the lines queued for one input; taken once the input has been handled. */
interface Mark {
  readonly place: KeyPlace;
  taken: Taken | null;
}

/**
 * `session` in every part but one: each answer queued through its speech queue gets a check of its
 * own from `check`, run each time the answer is rendered, and loses a last sentence "Press 6 for
 * its status.", or the same in words, when that gives false. When it gives true, the sentence is
 * said as `saying` gives for the line then: with the key, or in words (`statusSentence`), in
 * whichever form the dialog worded it. A fault in that gives the line without the sentence. Every
 * line is handed on with all else it was queued with, and with what its caller asked for beside it
 * (`FlowSayOptions`). What an answer states (`Utterance.states`) holds with that sentence, in either
 * form, and without it, as it states no fact about the bill. An aside, such as the line that names a
 * request another one replaced, is handed on as it is, since no such line has that sentence.
 */
function statusKeyChecked(
  session: FlowSession,
  check: () => () => boolean,
  saying: StatusSaying = WITH_KEY,
): FlowSession {
  const handOn = (utterance: Utterance, options: FlowSayOptions | undefined): UtteranceId =>
    options === undefined ? session.speech.say(utterance) : session.speech.say(utterance, options);
  const { sayAside } = session.speech;
  const speech: FlowSpeechQueue = Object.freeze({
    say(utterance: Utterance, options?: FlowSayOptions): UtteranceId {
      if (utterance.priority !== 'answer') return handOn(utterance, options);
      const own = utterance.render;
      const namesKey = check();
      let said: (() => StatusSaid) | null;
      try {
        said = saying();
      } catch {
        said = null;
      }
      return handOn(
        {
          ...utterance,
          render: (): string => {
            const keyed = namesKey();
            const words = own();
            // Asked each time the line is sent, also when the sentence is then left out: what a
            // line is about is counted from the first time it is sent.
            let form: StatusSaid | 'none' = 'none';
            try {
              if (said !== null) form = said();
            } catch {
              form = 'none';
            }
            return statusSentence(words, keyed ? form : 'none');
          },
        },
        options,
      );
    },
    repeat: (): UtteranceId | null => session.speech.repeat(),
    cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
    waiting: (): number => session.speech.waiting(),
    ...(sayAside === undefined ? {} : { sayAside }),
  });
  return Object.freeze({
    handle: session.handle,
    turns: session.turns,
    input: session.input,
    speech,
    playback: session.playback,
    gate: session.gate,
    get ended(): boolean {
      return session.ended;
    },
    paused: (): boolean => session.paused(),
    setPaused: (next: boolean): void => {
      session.setPaused(next);
    },
    end: (): void => {
      session.end();
    },
  });
}

/**
 * The view of `session` that stands in for `KeyPlaces.statusView` when the key places fail: no
 * answer queued through it carries a last sentence "Press 6 for its status.", since nothing says
 * then whether 6 gives the status where the call is. It asks no key places.
 */
export function withoutStatusKeyView(session: FlowSession): FlowSession {
  return statusKeyChecked(session, () => () => false);
}

/**
 * The view of `session` for a line whose status sentence follows no place of its own, since the
 * conversation withdraws the whole line once its place is left: each answer queued through it has
 * a last sentence "Press 6 for its status." said as `saying` gives for the line as it is sent. It
 * asks no key places.
 */
export function statusSayingView(session: FlowSession, saying: StatusSaying): FlowSession {
  return statusKeyChecked(session, () => () => true, saying);
}

/** Builds the key places of one call. */
export function createKeyPlaces(): KeyPlaces {
  let context: KeypadContext = 'welcome';
  let paused = false;
  /** How many times the call has left each place: each time it was in it and is no longer. */
  const left: Record<KeyPlace, number> = { linked: 0, paused: 0, status: 0 };
  /** How many times the keypad menu has moved: to another item or menu, or out of the menu. */
  let menuMoves = 0;
  /** How deep the handling of inputs runs now, and the marks to take once it has returned. */
  let depth = 0;
  let pending: Mark[] = [];
  /** True once a conversation has used this object: until then every check gives true. */
  let used = false;

  const inPlace = (place: KeyPlace): boolean => {
    const inMenu = MENU_CONTEXTS.has(context);
    switch (place) {
      case 'linked':
        return context === 'linked';
      case 'paused':
        return paused && !inMenu;
      case 'status':
        return !inMenu && context !== 'draftConfirmation';
    }
  };

  /** Applies a move, and counts each place the call was in before it and is not in after it. */
  const move = (apply: () => void): void => {
    const before = PLACES.map(inPlace);
    apply();
    PLACES.forEach((place, index) => {
      if (before[index] === true && !inPlace(place)) left[place] += 1;
    });
  };

  const take = (place: KeyPlace): Taken => {
    if (place === 'status' && MENU_CONTEXTS.has(context)) {
      return { held: true, inMenu: true, count: menuMoves };
    }
    return { held: inPlace(place), inMenu: false, count: left[place] };
  };

  const takePending = (): void => {
    const marks = pending;
    pending = [];
    for (const mark of marks) mark.taken = take(mark.place);
  };

  const mark = (place: KeyPlace): Mark => {
    const made: Mark = { place, taken: null };
    if (depth === 0) made.taken = take(place);
    else pending.push(made);
    return made;
  };

  /** The first rendering: in the place when it was taken, and not left since. */
  const first = (made: Mark): boolean => {
    const { taken } = made;
    if (taken === null) return false;
    const count = taken.inMenu ? menuMoves : left[made.place];
    return taken.held && count === taken.count;
  };

  /** A later rendering: in the place now, or in the menu that has not moved since. */
  const later = (made: Mark): boolean => {
    if (inPlace(made.place)) return true;
    const { taken } = made;
    return taken !== null && taken.inMenu && menuMoves === taken.count;
  };

  const lineOf = (made: Mark): (() => boolean) => {
    let rendered = false;
    return () => {
      try {
        const firstTime = !rendered;
        rendered = true;
        if (!used) return true;
        return firstTime ? first(made) : later(made);
      } catch {
        return false;
      }
    };
  };

  const statusView = (session: FlowSession, saying?: StatusSaying): FlowSession => {
    const made = mark('status');
    return statusKeyChecked(session, () => lineOf(made), saying);
  };

  const pause: PauseKeys = Object.freeze({
    toggled: (now: boolean): void => {
      move(() => {
        paused = now;
      });
    },
    message: (): (() => boolean) => lineOf(mark('paused')),
  });

  return Object.freeze({
    during(work: () => void): void {
      used = true;
      depth += 1;
      try {
        work();
      } finally {
        depth -= 1;
        if (depth === 0) takePending();
      }
    },
    entered(next: KeypadContext): void {
      if (next === context) return;
      move(() => {
        if (MENU_CONTEXTS.has(context)) menuMoves += 1;
        context = next;
      });
    },
    menuMoved(): void {
      menuMoves += 1;
    },
    line: (place: KeyPlace): (() => boolean) => lineOf(mark(place)),
    statusView,
    pause,
  });
}
