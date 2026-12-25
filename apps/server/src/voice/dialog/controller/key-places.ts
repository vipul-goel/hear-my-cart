import type {
  FlowSayOptions,
  FlowSession,
  FlowSpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/types.js';
import { withoutStatusKey } from '../draft/spoken.js';
import type { PauseKeys } from '../pause/index.js';
import type { KeypadContext } from '../types.js';

/*
 * Where the call stands for the lines that end with a sentence naming a key, and whether that
 * sentence is said as such a line is sent (`conversation.ts`, "Lines that name keys"). One object
 * per call, built with the call's dialog modules: the conversation tells it every move of the
 * call, and the pause dialog every star that changed whether speech is paused.
 *
 * Such a line is said with its key sentence only while the call is still in the place that
 * sentence was queued for, and otherwise without it; every other sentence of the line is said as
 * it is. The places (`KeyPlace`):
 * - `linked`: the linked call, with no confirmation waiting and no keypad menu, for the solo start
 *   line and "Connected.", which name 0 for help, and for the line after a 2 that keeps a request
 *   in a solo demo, which names 9;
 * - `paused`: speech paused and the call outside the keypad menu, for the pause message, which
 *   names star to resume;
 * - `status`: outside the keypad menu and a draft's readback, for the receipt of a request in a
 *   solo demo, which names 9, and the draft dialog's lines that name 6. An offer to withdraw that
 *   waits does not leave it. When the keypad menu is open as the place is taken, the place is the
 *   menu where it stood, and any move of the menu leaves it. 9 does nothing while an offer waits,
 *   so the receipt that 6 gives, and any receipt said again while an offer waits, a copy sent after
 *   a platform error included, leave that sentence out whatever the check gives; so does a receipt
 *   that 6 has said again before its offer (`conversation.ts`, `sayStatus`, `sayOutcome`).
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
   * left out (`withoutStatusKey`).
   */
  statusView(session: FlowSession): FlowSession;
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
 * its status." when that gives false (`withoutStatusKey`). Every line is handed on with all else it
 * was queued with, and with what its caller asked for beside it (`FlowSayOptions`). What an answer
 * states (`Utterance.states`) holds with that sentence and without it, as it states no fact about
 * the bill.
 */
function statusKeyChecked(session: FlowSession, check: () => () => boolean): FlowSession {
  const handOn = (utterance: Utterance, options: FlowSayOptions | undefined): UtteranceId =>
    options === undefined ? session.speech.say(utterance) : session.speech.say(utterance, options);
  const speech: FlowSpeechQueue = Object.freeze({
    say(utterance: Utterance, options?: FlowSayOptions): UtteranceId {
      if (utterance.priority !== 'answer') return handOn(utterance, options);
      const own = utterance.render;
      const namesKey = check();
      return handOn(
        {
          ...utterance,
          render: (): string => {
            const keyed = namesKey();
            const words = own();
            return keyed ? words : withoutStatusKey(words);
          },
        },
        options,
      );
    },
    repeat: (): UtteranceId | null => session.speech.repeat(),
    cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
    waiting: (): number => session.speech.waiting(),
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

  const statusView = (session: FlowSession): FlowSession => {
    const made = mark('status');
    return statusKeyChecked(session, () => lineOf(made));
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
