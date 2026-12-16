import type {
  FlowSession,
  SpeechPriority,
  SpeechQueue,
  Utterance,
  UtteranceId,
} from '../../session/types.js';

/*
 * The one view of a call's session that the conversation hands to every dialog module
 * (`conversation.ts`, "Lines that name keys"). Through it the conversation learns which lines a
 * step queued, so that it can withdraw a line that names keys once the call has left the place the
 * line was queued for, and whether an answer queued earlier may still be waiting to be sent, so
 * that 7 and a spoken repeat say nothing while one is.
 *
 * The view is the session in every part but its speech queue. The gate, the turns, the input and
 * the playback view are the session's own objects; `ended` is read from the session when asked;
 * `paused`, `setPaused` and `end` call the session's own. The speech queue's four calls go to the
 * session's queue and give back exactly what it gives. A line at the `answer` priority is handed to
 * the queue with its own priority, coalescing key and words, through a render function of the
 * view's own, which notes that the line was rendered and then calls the line's own render
 * function. Every other line is handed on as it is.
 *
 * Which ids are noted. While the conversation watches (`watch`), `say` notes the id of each answer
 * it queues: in `said` when it has no coalescing key, as every dialog says its lines but for the
 * draft dialog's lines about a key, and in `keyed` when it has one, as those lines have; and
 * `repeat` notes the id of the last answer said again. An alert or an outcome queued meanwhile, as
 * when a read of the view delivers a notice, is never noted, and nothing is noted while the
 * conversation does not watch.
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
 * The consent gate's lines, and a copy that the queue sends again after a platform error, never
 * pass through the view, and never count. With nothing pending, the gate has dropped every line of
 * its own that was still waiting.
 */

/** The ids of the lines queued through a view while the conversation watched. */
export interface Queued {
  /** Answers queued with `say`, with no coalescing key. */
  readonly said: readonly UtteranceId[];
  /** Answers queued with `say` with a coalescing key: the draft dialog's lines about a key. */
  readonly keyed: readonly UtteranceId[];
  /** The last answer said again, queued with `repeat`. */
  readonly repeated: readonly UtteranceId[];
}

/** What a watched piece of work gave back, and the ids of the lines it queued, also if it threw. */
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
   * Runs `work`, and gives back what it returned, or that it threw, with the ids of the lines
   * queued through any of these views while it ran. A watch inside another keeps its own ids. A
   * throw is caught here: the caller decides what it counts as.
   */
  watch<T>(work: () => T): Watched<T>;
  /**
   * True while an answer queued through the view of a session may not have been sent yet (see the
   * header), asked with the view or with the session. False for a session never viewed.
   */
  answerWaiting(view: FlowSession): boolean;
}

interface Noting {
  readonly said: UtteranceId[];
  readonly keyed: UtteranceId[];
  readonly repeated: UtteranceId[];
}

/** An answer queued through a view, while it may be waiting to be sent. */
interface Answer {
  id: UtteranceId | null;
  readonly key: string | undefined;
  /** True for the last answer said again. */
  readonly repeat: boolean;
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

export function watchSessions(): WatchedSessions {
  /** Each viewed session, under the session and under its view. */
  const known = new WeakMap<FlowSession, Viewed>();
  let noting: Noting | null = null;

  const viewOf = (session: FlowSession): FlowSession => {
    const found = known.get(session);
    if (found !== undefined) return found.view;
    const track: Track = { session, waiting: [], above: new Set<string>() };

    /** `answer` has left the queue: so has every answer queued before it. */
    const leftThrough = (answer: Answer): void => {
      const at = track.waiting.indexOf(answer);
      if (at !== -1) track.waiting.splice(0, at + 1);
    };
    /** A later rendering of a line: the oldest last answer said again still waiting was rendered. */
    const repeatRendered = (): void => {
      const oldest = track.waiting.find((answer) => answer.repeat);
      if (oldest !== undefined) leftThrough(oldest);
    };

    const sayAnswer = (utterance: Utterance, render: () => string): UtteranceId => {
      const key = utterance.coalesceKey;
      const answer: Answer = { id: null, key, repeat: false, rendered: false };
      const id = session.speech.say({
        ...utterance,
        render: (): string => {
          if (answer.rendered) repeatRendered();
          else {
            answer.rendered = true;
            leftThrough(answer);
          }
          return render();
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
          track.waiting.push({ id, key: undefined, repeat: true, rendered: false });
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

  return Object.freeze({ viewOf, watch, answerWaiting });
}
