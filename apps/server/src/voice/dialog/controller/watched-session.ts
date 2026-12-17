import type {
  FlowSession,
  SpeechPriority,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/types.js';

/*
 * The one view of a call's session that the conversation hands to every dialog module, wrapped
 * by the key places' `statusView` for the draft dialog's consent and end of a confirmation
 * (`conversation.ts`, "Lines that name keys"). Through it, by the ids the queue gives back, the
 * conversation learns which lines a step queued, so that it can withdraw a line that names keys
 * once the call has left the place the line was queued for; whether an answer queued earlier may
 * still be waiting to be sent, so that 7 and a spoken repeat get no line of their own while one is;
 * and whether the last answer sent was marked as a line of the keypad menu, with the last answer
 * sent from outside the menu, so that 7 and a spoken repeat say that one in its place once the menu
 * has closed.
 *
 * The view is the session in every part but its speech queue. The gate, the turns, the input and
 * the playback view are the session's own objects; `ended` is read from the session when asked;
 * `paused`, `setPaused` and `end` call the session's own. The speech queue's four calls go to the
 * session's queue and give back exactly what it gives. A line at the `answer` priority is handed to
 * the queue with its own priority, coalescing key and words, through a render function of the
 * view's own, which notes that the line was rendered, calls the line's own render function, and
 * notes the line as the last answer sent when that gives words (below). Every other line is handed
 * on as it is.
 *
 * Which ids are noted. While the conversation watches (`watch`), `say` notes the id of each answer
 * it queues: in `said` when it has no coalescing key, as every dialog says its lines but for the
 * draft dialog's lines about a key, and in `keyed` when it has one, as those lines have; and
 * `repeat` notes the id of the last answer said again. An alert or an outcome queued meanwhile, as
 * when a read of the view delivers a notice, is never noted, and nothing is noted while the
 * conversation does not watch. A call to the queue that throws gives back no id, and no id is noted
 * for it, though the queue may have queued its line before it threw.
 *
 * Which answers may be waiting (`answerWaiting`). Every answer queued through the view, watched or
 * not, the last answer said again included, counts as waiting from the moment the queue takes it
 * until it is known to have left the queue:
 * - rendered: the queue renders a line only as it sends it, and sends the answers in the order they
 *   were queued, so a line rendered for the first time has left the queue, and so has every answer
 *   queued before it. A render that throws or gives no words, and a send that fails, count the
 *   same: the line was rendered, and the queue drops it. Whether the socket took the words cannot
 *   be seen here, so a line the socket refused, which the queue keeps to send again, counts as
 *   left;
 * - said again: the last answer said again is rendered with the render function of the line it
 *   repeats, a later rendering of that line. At any later rendering of a line, the oldest last
 *   answer said again that still counts as waiting is taken to be the one rendered, and it and
 *   every answer queued before it have left. A copy that the queue sends again after a platform
 *   error, and a line the socket refused, rendered again, are later renderings too, so a last
 *   answer said again may count as left a little before it is sent;
 * - withdrawn: a `cancel` through the view that returns, whatever it returns, leaves the line no
 *   longer waiting: either it was dropped then, or it had left already;
 * - replaced: a line with a coalescing key takes the place of every line with that key still
 *   waiting at its own priority or below, and an answer is below an outcome and a safety line. So
 *   an answer queued through the view with a key leaves no earlier answer with that key counted,
 *   and an outcome or a safety line with a key, handed to the queue through the view, leaves none
 *   counted, even when the queue throws. An answer with the key of such an outcome or safety line
 *   does not count at all, since that line, while it waits, keeps the answer from being queued,
 *   and whether it still waits is not known here;
 * - nothing waiting: once the queue, asked by `answerWaiting`, has nothing waiting, no answer does.
 * An answer whose call to the queue throws does not count, though the queue may have taken it, as
 * no id comes back for it: the call leaves what counts as it was, and so does the first rendering
 * of such an answer queued with `say`.
 * The consent gate's lines, and a copy that the queue sends again after a platform error, never
 * pass through the view, and never count. With nothing pending, the gate has dropped every line of
 * its own that was still waiting.
 *
 * Which answer was sent last (`lastSentIsMenuLine`, `lastSentOutsideMenu`). The speech queue keeps
 * one last answer, the one that `repeat` queues again: the render function of the last answer the
 * socket took from it that is not the consent gate's, which for an answer queued through the view
 * is the view's own. So whenever the view's render function gives words, the view notes its line
 * as the last answer sent: at its first rendering, and at every later one, as when the queue says
 * the line again for a repeat or sends a copy of it after a platform error, since the queue then
 * keeps that line as its last answer again. A render that throws or gives no words is not noted:
 * the queue drops that line and keeps its last answer. Whether the socket took the words cannot be
 * seen here, so the view and the queue can disagree: a line whose send fails is noted all the same,
 * though the queue drops it and keeps its earlier last answer; so is a line the socket refused,
 * which the queue keeps but never sends, since the socket refuses only once it has closed, and it
 * does not open again.
 * - Lines of the keypad menu: the conversation marks them (`markMenuLines`) by their ids as soon as
 *   they are queued, before the queue can render them. A call to the queue that throws gives back
 *   no id, though the queue may have taken its line: that line is not marked, and the view does not
 *   take it for a line of the menu.
 * - From outside the menu: each answer is noted, as it is queued, as queued while a keypad menu was
 *   open or not, as the conversation says (`menuOpen`); the conversation marks the lines that close
 *   the menu as not (`markClosingLines`), by their ids too. The last answer sent from outside the
 *   menu is the last one whose rendering gave words that is not marked as a line of a menu and was
 *   not queued while a menu was open: an answer queued before a menu opened counts though it is
 *   sent after, and so does a line marked as closing a menu. A line whose call threw is taken as it
 *   was noted when queued: a line of the menu queued while no menu was open, as the item line is
 *   when the hash key opens the menu, counts, and a line that closed a menu, queued while it was
 *   open, does not.
 * The view keeps the line's own render function, so that the conversation can queue the line again
 * through the view, to be worded as it is sent.
 */

/** The ids that came back for the lines queued through a view while the conversation watched. */
export interface Queued {
  /** Answers queued with `say`, with no coalescing key. */
  readonly said: readonly UtteranceId[];
  /** Answers queued with `say` with a coalescing key: the draft dialog's lines about a key. */
  readonly keyed: readonly UtteranceId[];
  /** The last answer said again, queued with `repeat`. */
  readonly repeated: readonly UtteranceId[];
}

/**
 * What a watched piece of work gave back, and the ids that came back for the lines it queued, also
 * if it threw.
 */
export type Watched<T> =
  | { readonly threw: false; readonly result: T; readonly queued: Queued }
  | { readonly threw: true; readonly queued: Queued };

/** Views of the sessions of one call, and what was queued through them. */
export interface WatchedSessions {
  /**
   * The view of a session: one frozen object per session, the same on every call. The view of a
   * view is that view.
   */
  viewOf(session: FlowSession): FlowSession;
  /**
   * Runs `work`, and gives back what it returned, or that it threw, with the ids that came back for
   * the lines queued through any of these views while it ran. A watch inside another keeps its own
   * ids. A throw is caught here: the caller decides what it counts as.
   */
  watch<T>(work: () => T): Watched<T>;
  /**
   * True while an answer queued through the view of a session may not have been sent yet (see the
   * header), asked with the view or with the session. False for a session never viewed.
   */
  answerWaiting(view: FlowSession): boolean;
  /**
   * Marks answers just queued with `say` through the view of a session as lines of the keypad menu
   * (see the header). An id of an answer that the view does not count as waiting is passed by. An
   * answer just queued with no coalescing key counts once its id has come back, as the queue
   * renders lines only when its timer fires, never inside a call to it.
   */
  markMenuLines(view: FlowSession, ids: readonly UtteranceId[]): void;
  /**
   * Marks answers just queued with `say` through the view of a session as lines that closed the
   * keypad menu: each counts as from outside the menu, also when it was queued while the menu was
   * open (see the header). An id is passed by as `markMenuLines` passes it by.
   */
  markClosingLines(view: FlowSession, ids: readonly UtteranceId[]): void;
  /**
   * True when the last answer sent through the view of a session is marked as a line of the keypad
   * menu (see the header). False for a session never viewed.
   */
  lastSentIsMenuLine(view: FlowSession): boolean;
  /**
   * The own render function of the last answer sent through the view of a session from outside
   * the keypad menu (see the header); null when none has been sent, and for a session never viewed.
   */
  lastSentOutsideMenu(view: FlowSession): (() => string) | null;
}

interface Noting {
  readonly said: UtteranceId[];
  readonly keyed: UtteranceId[];
  readonly repeated: UtteranceId[];
}

/** What the view keeps of an answer queued with `say`, for 7 and a spoken repeat. */
interface Line {
  /** The line's own render function, as the dialog that queued it gave it. */
  readonly render: () => string;
  /** True for a line marked as one of the keypad menu (`markMenuLines`). */
  menuLine: boolean;
  /** True when it was queued while a keypad menu was open, unless marked as closing it. */
  inMenu: boolean;
}

/** An answer queued through a view, while it may be waiting to be sent. */
interface Answer {
  id: UtteranceId | null;
  readonly key: string | undefined;
  /** The line of an answer queued with `say`; null for the last answer said again. */
  readonly line: Line | null;
  /** True once the queue has rendered it. */
  rendered: boolean;
}

/** What is known about the answers queued through one session's view. */
interface Track {
  readonly session: FlowSession;
  /** The answers that may still be waiting, oldest first. */
  waiting: Answer[];
  /** The coalescing keys of the outcomes and safety lines queued through the view. */
  readonly above: Set<string>;
  /** The line the view takes for the last answer sent (see the header). */
  last: Line | null;
  /** The line of the last answer sent from outside the keypad menu (see the header). */
  outside: Line | null;
}

interface Viewed {
  readonly view: FlowSession;
  readonly track: Track;
}

/** The priorities whose lines the queue sends before any answer. */
const ABOVE_ANSWER: ReadonlySet<SpeechPriority> = new Set<SpeechPriority>(['safety', 'outcome']);

/** True for an id the queue could have given: a string. */
function isId(id: unknown): id is UtteranceId {
  return typeof id === 'string';
}

/**
 * The views of one call's sessions. `menuOpen` says whether a keypad menu is open now; it is read
 * as each answer is queued through a view, and one that throws counts as open, so that the answer
 * is not taken for one from outside the menu unless the conversation marks it as closing the menu.
 */
export function watchSessions(menuOpen: () => boolean): WatchedSessions {
  /** Each viewed session, under the session and under its view. */
  const known = new WeakMap<FlowSession, Viewed>();
  let noting: Noting | null = null;

  const menuOpenNow = (): boolean => {
    try {
      return menuOpen();
    } catch {
      return true;
    }
  };

  const viewOf = (session: FlowSession): FlowSession => {
    const found = known.get(session);
    if (found !== undefined) return found.view;
    const track: Track = {
      session,
      waiting: [],
      above: new Set<string>(),
      last: null,
      outside: null,
    };

    /** `answer` has left the queue: so has every answer queued before it. */
    const leftThrough = (answer: Answer): void => {
      const at = track.waiting.indexOf(answer);
      if (at !== -1) track.waiting.splice(0, at + 1);
    };
    /** A later rendering of a line: the oldest last answer said again still waiting was rendered. */
    const repeatRendered = (): void => {
      const oldest = track.waiting.find((answer) => answer.line === null);
      if (oldest !== undefined) leftThrough(oldest);
    };
    /** A rendering of `line` gave `words`: when they are words, the line is the last answer sent. */
    const noteRendering = (line: Line, words: unknown): void => {
      if (typeof words !== 'string' || words.length === 0) return;
      track.last = line;
      if (!line.menuLine && !line.inMenu) track.outside = line;
    };

    const sayAnswer = (utterance: Utterance, render: () => string): UtteranceId => {
      const key = utterance.coalesceKey;
      const line: Line = { render, menuLine: false, inMenu: menuOpenNow() };
      const answer: Answer = { id: null, key, line, rendered: false };
      const id = session.speech.say({
        ...utterance,
        render: (): string => {
          if (answer.rendered) repeatRendered();
          else {
            answer.rendered = true;
            leftThrough(answer);
          }
          const words = render();
          noteRendering(line, words);
          return words;
        },
      });
      if (typeof key === 'string') {
        track.waiting = track.waiting.filter((other) => other.key !== key);
      }
      if (isId(id)) {
        answer.id = id;
        const outranked = typeof key === 'string' && track.above.has(key);
        if (!answer.rendered && !outranked) track.waiting.push(answer);
        if (noting !== null) (key === undefined ? noting.said : noting.keyed).push(id);
      }
      return id;
    };

    const speech: SpeechQueue = Object.freeze({
      say(utterance: Utterance): UtteranceId {
        // Anything but a well-formed answer goes to the queue as it is, to be queued or refused.
        const shaped = typeof utterance === 'object' && utterance !== null;
        const render: unknown = shaped ? utterance.render : undefined;
        if (shaped && utterance.priority === 'answer' && typeof render === 'function') {
          return sayAnswer(utterance, render as () => string);
        }
        try {
          return session.speech.say(utterance);
        } finally {
          // Also when the queue throws, since it may have dropped the answers with the key, or
          // queued this line, which keeps later ones out, before it threw: too low, never too high.
          const key: unknown = shaped ? utterance.coalesceKey : undefined;
          if (shaped && typeof key === 'string' && ABOVE_ANSWER.has(utterance.priority)) {
            track.above.add(key);
            track.waiting = track.waiting.filter((answer) => answer.key !== key);
          }
        }
      },
      repeat(): UtteranceId | null {
        const id = session.speech.repeat();
        if (isId(id)) {
          track.waiting.push({ id, key: undefined, line: null, rendered: false });
          if (noting !== null) noting.repeated.push(id);
        }
        return id;
      },
      cancel(id: UtteranceId): boolean {
        const dropped = session.speech.cancel(id);
        track.waiting = track.waiting.filter((answer) => answer.id !== id);
        return dropped;
      },
      waiting: (): number => session.speech.waiting(),
    });
    const view: FlowSession = Object.freeze({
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
    const viewed: Viewed = { view, track };
    known.set(session, viewed);
    known.set(view, viewed);
    return view;
  };

  const watch = <T>(work: () => T): Watched<T> => {
    const outer = noting;
    const own: Noting = { said: [], keyed: [], repeated: [] };
    noting = own;
    try {
      const result = work();
      return { threw: false, result, queued: own };
    } catch {
      return { threw: true, queued: own };
    } finally {
      noting = outer;
    }
  };

  const answerWaiting = (view: FlowSession): boolean => {
    const track = known.get(view)?.track;
    if (track === undefined || track.waiting.length === 0) return false;
    try {
      if (track.session.speech.waiting() === 0) {
        track.waiting = [];
        return false;
      }
    } catch {
      // A queue that cannot be read leaves the answers counted as they are.
    }
    return true;
  };

  /** The lines of the answers queued with `say` through a view that it still counts as waiting. */
  const linesOf = (view: FlowSession, ids: readonly UtteranceId[]): Line[] => {
    const track = known.get(view)?.track;
    if (track === undefined) return [];
    const lines: Line[] = [];
    for (const answer of track.waiting) {
      if (answer.line !== null && answer.id !== null && ids.includes(answer.id)) {
        lines.push(answer.line);
      }
    }
    return lines;
  };

  const markMenuLines = (view: FlowSession, ids: readonly UtteranceId[]): void => {
    for (const line of linesOf(view, ids)) line.menuLine = true;
  };

  const markClosingLines = (view: FlowSession, ids: readonly UtteranceId[]): void => {
    for (const line of linesOf(view, ids)) line.inMenu = false;
  };

  const lastSentIsMenuLine = (view: FlowSession): boolean =>
    known.get(view)?.track.last?.menuLine === true;

  const lastSentOutsideMenu = (view: FlowSession): (() => string) | null =>
    known.get(view)?.track.outside?.render ?? null;

  return Object.freeze({
    viewOf,
    watch,
    answerWaiting,
    markMenuLines,
    markClosingLines,
    lastSentIsMenuLine,
    lastSentOutsideMenu,
  });
}
