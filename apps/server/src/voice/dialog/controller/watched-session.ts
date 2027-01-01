import { createIdSequence } from '../../session/ids.js';
import {
  SPEECH_PRIORITIES,
  type FlowSayOptions,
  type FlowSession,
  type FlowSpeechQueue,
  type SpeechPriority,
  type Utterance,
  type UtteranceId,
} from '../../session/types.js';
import { NOTHING_SENT } from '../draft/spoken.js';

/*
 * The one view of a call's session that the conversation hands to every dialog module, wrapped
 * by the key places' `statusView` for the draft dialog's consent and end of a confirmation
 * (`conversation.ts`, "Lines that name keys"). Through it, by the ids the queue gives back, the
 * conversation learns which lines a step queued, so that it can withdraw a line that names keys
 * once the call has left the place the line was queued for; whether an answer queued earlier may
 * still be waiting to be sent, so that 7 and a spoken repeat get no line of their own while one is;
 * whether the last answer sent was marked as a line of the keypad menu, with the last answer sent
 * from outside the menu, so that 7 and a spoken repeat say that one in its place once the menu has
 * closed; which line, of any priority, was said last, leaving out the lines of the menu, so that 7
 * and a spoken repeat after a request's outcome say the request's status; and whether the answer
 * that a repeat would say told that nothing was sent before a request was sent, or told something of
 * a request that no longer holds, so that they say the status then too. It is also told of each line
 * as it is rendered to words, for the call's record of spoken facts (`session/facts/types.ts`).
 *
 * The view is the session in every part but its speech queue. The gate, the turns, the input and
 * the playback view are the session's own objects; `ended` is read from the session when asked;
 * `paused`, `setPaused` and `end` call the session's own, and `end` first notes that the end of the
 * call was asked. The speech queue's four calls go to the session's queue and give back exactly
 * what it gives, but for the lines the view drops, and `repeat`, once the end of the call was asked
 * (see "The end of the call" below). A line at the `answer` priority is handed to the queue with
 * its own priority, coalescing key and words, through a render function of the view's own, which
 * notes that the line was rendered, calls the line's own render function, and notes the line as
 * the last answer sent when that gives words (below). A line of another priority is handed on the
 * same way, through a render function that only notes the line as the last one said when it gives
 * words. Anything that is no well-formed line is handed on as it is, for the queue to refuse. What
 * a caller asks for beside the line (`FlowSayOptions`) is handed on with it as it is, for the
 * session to read; nothing is noted of it. An aside (`FlowSpeechQueue.sayAside`), such as "One
 * moment." or the line that names a request another one replaced, is handed on as it is, and the view
 * notes nothing of the line itself. It is not watched, never counts as waiting, as the last answer
 * sent or as the last line said, and is not told to `rendered`. Once the end of the call was asked,
 * the session does not queue it. What the session says of the lines it has sent (`cutUnheard`,
 * `askedBackLast`) is asked of it each time; where it does not say it, the answer is no. What waits
 * before a line of the reading (`aheadOfReading`) is asked of it as well, and is only there when the
 * session has it.
 *
 * Which ids are noted. While the conversation watches (`watch`), `say` notes the id of each answer
 * it queues: in `said` when it has no coalescing key, as every dialog says its lines but for the
 * draft dialog's lines about a key, and in `keyed` when it has one, as those lines have; and
 * `repeat` notes the id of the last answer said again. An alert or an outcome queued meanwhile, as
 * when a read of the view delivers a notice, is never noted, and nothing is noted while the
 * conversation does not watch. A call to the queue that throws gives back no id, and no id is noted
 * for it, though the queue may have queued its line before it threw: such an answer is only counted
 * (`lost`), as is one for which the queue gave back anything but an id.
 *
 * Which answers may be waiting (`answerWaiting`). Every answer queued through the view, watched or
 * not, the last answer said again included, counts as waiting from the moment the queue takes it
 * until it is known to have left the queue:
 * - rendered: the queue renders a line only as it sends it, and sends the answers in the order they
 *   were queued, so a line rendered for the first time has left the queue, and so has every answer
 *   queued before it. A render that throws or gives no words, and a send that fails, count the
 *   same: the line was rendered, and the queue drops it. Whether the socket took the words cannot
 *   be seen here, so a line the socket refused, which the queue keeps to send again, counts as
 *   left. Two answers are not sent in their order, since they wait while a confirmation is pending:
 *   - one that the call says by itself (`Utterance.byItself`), as the review total. It counts as
 *     waiting until it is rendered itself, whatever answer is rendered before it. When the queue has to
 *     pass it over with its words made (`Utterance.heldBack`), it was not sent, and waits again;
 *   - the correction of a value already said, while speech is paused (`Utterance.corrects`), which
 *     goes after every other answer. It can count as left a little too early, as an answer queued
 *     after it is rendered; with nothing pending it goes in the same step as that answer;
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
 *   they are queued, before the queue can render them. It marks the line that the menu was left,
 *   said for 0 in the item list, the same way, so that a repeat passes over that line too, though
 *   it closes the menu. So it marks "Please say yes or no.", said for "okay" to a question that
 *   waits, since that line has no words once the question has been settled. A call to the queue that
 *   throws gives back no id, though the queue may have taken its line: that line is not marked, and
 *   the view does not take it for a line of the menu.
 * - From outside the menu: each answer is noted, as it is queued, as queued while a keypad menu was
 *   open or not, as the conversation says (`menuOpen`); the conversation marks as not the other
 *   lines that close the menu, and the answers of the outcomes dialog, such as the review total,
 *   which are no lines of the menu (`markClosingLines`), by their ids too. The last answer sent from
 *   outside the menu is the last one whose rendering gave words that is not marked as a line of a
 *   menu and was not queued while a menu was open: an answer queued before a menu opened counts
 *   though it is sent after, and so does a line marked with `markClosingLines`. A line whose call
 *   threw is taken as it was noted when queued: a line of the menu queued while no menu was open, as
 *   the item line is when the hash key opens the menu, counts, and a line that closed a menu, or the
 *   review total, queued while a menu was open, does not.
 * The view keeps the line's own render function, so that the conversation can queue the line again
 * through the view, to be worded as it is sent, and with it what the line states (`states`), so
 * that the line said again states it too, whether it still holds (`stillTrue`), and whether it is a
 * question asked back (`asksBack`), so that it is asked back again. Where that is asked of each
 * wording, the line said again is asked too.
 *
 * What the last answer was sent as (`lastAnswer`). With the last answer sent, when it is from outside
 * the menu, the view gives the id the queue sent it under: its own for the first rendering, and for
 * one said again by `repeat`, the id that `repeat` gave. A copy that the queue sends again after a
 * platform error has an id the view does not see, so the line then has none.
 *
 * Which line was said last (`lastSaid`). The last line of any priority, the reading of the bill
 * included, queued through the view and not marked as a line of the keypad menu, whose rendering
 * gave words, at its first rendering or a later one: an outcome that the queue kept and says again
 * counts again. The view gives the line's own render function, by which the conversation knows the
 * line, also when the call that queued it threw. Whether the socket took the words cannot be seen
 * here either. The lines of the consent gate and of the session itself do not pass through the view,
 * and never count.
 *
 * Whether a repeat would say "Nothing was sent." too late (`sentSinceNothingSent`). The conversation
 * tells the view of each request sent (`requestSent`). The view notes of each answer whether the
 * words it last gave say "Nothing was sent.", and how many requests had been sent when it was first
 * said: a copy that the queue sends again after a platform error does not make it newer. A line
 * queued before a send and first said after it counts as said after it.
 *
 * Whether an answer still holds (`noLongerTrue`). A line that says that a request was not withdrawn
 * does not say "Nothing was sent.", and is untrue once that request has been withdrawn, approved or
 * closed, or taken for another one once a new request was sent. So the dialog that queues such a line
 * hands it over with a say on that (`Utterance.stillTrue`), and the view asks for it:
 * - as a repeat is asked for, for the answer that it would say, so that the conversation says the
 *   status of the latest request in its place;
 * - each time the line is rendered, since things can change after it was asked for, and since a copy
 *   that the queue sends again after a platform error, and a line said again because nobody heard it,
 *   ask nobody first. When the line no longer holds, its words are not said: what `inPlace` gives is
 *   said in their place, with what those words state, or nothing. That counts as the line being said.
 * A line that is queued again is queued with that say, so that it holds for the line said again too.
 * The first time a line is said, the dialog's say on it is always yes. One that throws counts as no.
 *
 * What is told of each rendering (`rendered`). Each time a line of any priority that counts as said
 * is rendered, the first time or a later one, `rendered` is told its priority, its words, whether it
 * was queued as the correction of a value already said (`Utterance.corrects`), and the function the
 * line was queued with that says what the words state (`Utterance.states`), if any.
 * The telling comes last: the line's own render function has returned and the view has made its
 * notes, and nothing but those notes runs in between. Then the words go to the queue as the line
 * gave them, whatever `rendered` does: one that throws is passed by, so it never costs the caller
 * the line. A rendering that throws or gives no words is not told.
 *
 * The end of the call. Once the end of the call has been asked through the view (`endAfter`, or the
 * view's own `end`), the view hands the queue only the lines that the queue would send before the
 * words that end the call while those words still wait. The queue sends the most urgent line
 * first, and the oldest first within a priority, so a line queued later goes before those words
 * only when it is more urgent than the least urgent of them; alerts and lines of the reading are not
 * counted among them, since the queue drops both as it ends the call. The words are the priorities
 * `endAfter` is given. With none, and when `end` is called alone, as the welcome menu does just
 * after it queues its goodbye, an answer, they count as an answer, so that only safety lines and
 * outcomes are handed on.
 * - Every other line is dropped by the view: it is not handed to the queue, not noted, and never
 *   counted as waiting, and it gets an id of the view's own, which names nothing sent; `cancel`
 *   with that id drops nothing and gives false. Each line the view drops is told to `dropped` once,
 *   with its priority, and the conversation logs it.
 * - `repeat` repeats nothing and gives null, as when there is nothing to repeat, and nothing is
 *   told to `dropped`: the line said again would follow those words, and the queue releases the
 *   outcomes it kept as it ends the call.
 * - A line whose priority is none that there is is handed on as before, for the queue to refuse.
 * - The lines handed on are the queue's. Once the queue has sent the end of the call, it drops
 *   every later line itself and leaves no trace of it: a safety line or an outcome handed on then,
 *   and a copy that it would send again after a platform error, are not said and not logged.
 * An end asked again keeps what it was first asked with. A call to `end` that throws leaves no end
 * asked. The consent gate's lines never pass through the view.
 */

/** A line queued through a view, as it has just been rendered to words (see the header). */
export interface RenderedLine {
  readonly priority: SpeechPriority;
  readonly words: string;
  /** True for the correction of a value that the call has already said (`Utterance.corrects`). */
  readonly corrects: boolean;
  /** Says what the words state; undefined for a line queued without it. */
  readonly states: Utterance['states'];
}

/** An answer sent through a view: its own render function, what it states, and the id it had. */
export interface SentAnswer extends Pick<Utterance, 'render' | 'states' | 'stillTrue'> {
  readonly id: UtteranceId;
  /** True for the answer to a request to follow a line of the bill (`markWatchLines`). */
  readonly aboutWatch: boolean;
}

/** An answer that was sent, as the conversation queues it again. */
export type AnswerAgain = Pick<Utterance, 'render' | 'states' | 'asksBack' | 'stillTrue'>;

/** What is said in place of an answer that is no longer true: its words, and what they state. */
export interface InPlace {
  /** Empty when there is nothing to say: then nothing is said for the answer. */
  readonly words: string;
  readonly states?: Utterance['states'];
}

/** The ids that came back for the lines queued through a view while the conversation watched. */
export interface Queued {
  /** Answers queued with `say`, with no coalescing key. */
  readonly said: readonly UtteranceId[];
  /** Answers queued with `say` with a coalescing key: the draft dialog's lines about a key. */
  readonly keyed: readonly UtteranceId[];
  /** The last answer said again, queued with `repeat`. */
  readonly repeated: readonly UtteranceId[];
  /** How many answers queued with `say` came back with no id, as when the queue threw. */
  readonly lost: number;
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
   * Marks answers just queued with `say` through the view of a session as lines of the keypad menu,
   * the line that the menu was left included, and the line for "okay" to a question that waits (see
   * the header). An id of an answer that the view does not count as waiting is passed by. An answer
   * just queued with no coalescing key counts once its id has come back, as the queue renders lines
   * only when its timer fires, never inside a call to it.
   */
  markMenuLines(view: FlowSession, ids: readonly UtteranceId[]): void;
  /**
   * Marks answers just queued with `say` through the view of a session as lines that closed the
   * keypad menu, but for the line that the menu was left (`markMenuLines`), or that are no lines of
   * it, as the review total is: each counts as from outside the menu, also when it was queued while
   * the menu was open (see the header). An id is passed by as `markMenuLines` passes it by.
   */
  markClosingLines(view: FlowSession, ids: readonly UtteranceId[]): void;
  /**
   * Marks answers just queued with `say` through the view of a session as answers to a request to
   * follow a line of the bill (`SentAnswer.aboutWatch`). An id is passed by as `markMenuLines` passes
   * it by.
   */
  markWatchLines(view: FlowSession, ids: readonly UtteranceId[]): void;
  /**
   * True when the last answer sent through the view of a session is marked as a line of the keypad
   * menu (see the header). False for a session never viewed.
   */
  lastSentIsMenuLine(view: FlowSession): boolean;
  /**
   * The last answer sent through the view of a session from outside the keypad menu (see the
   * header): its own render function, what it was queued with to say what its words state, and
   * whether it is a question asked back. Null when none has been sent, and for a session never
   * viewed.
   */
  lastSentOutsideMenu(view: FlowSession): AnswerAgain | null;
  /**
   * The last answer sent through the view of a session, with the id it was sent under (see the
   * header). Null when that answer is a line of the keypad menu or has no known id, when none has
   * been sent, and for a session never viewed.
   */
  lastAnswer(view: FlowSession): SentAnswer | null;
  /**
   * The own render function of the last line, of any priority, said through the view of a session,
   * leaving out the lines marked as lines of the keypad menu (see the header); null when none has
   * been said, and for a session never viewed.
   */
  lastSaid(view: FlowSession): (() => string) | null;
  /**
   * How many lines `lastSaid` has counted, each time a line is said again included; 0 for a session
   * never viewed. While it stays the same, `lastSaid` is still the same saying of the same line.
   */
  saidCount(view: FlowSession): number;
  /** Tells the view of a session that a request was just sent. Nothing for one never viewed. */
  requestSent(view: FlowSession): void;
  /**
   * True when the answer that a repeat would say outside the keypad menu, the last one sent or the
   * one that stands in for a line of the menu, said "Nothing was sent." as it was last said, and a
   * request was sent after it was said (see the header). False for a session never viewed.
   */
  sentSinceNothingSent(view: FlowSession): boolean;
  /**
   * True when that same answer was queued with a say on whether it still holds
   * (`Utterance.stillTrue`), and no longer does (see the header). False for a session never viewed.
   */
  noLongerTrue(view: FlowSession): boolean;
  /**
   * Asks the session of a view to end the call once the words just queued for that end have been
   * said, given by their priorities (`closing`): from then on the view hands the queue only the
   * lines it sends before those words (see the header, "The end of the call"). What the session's
   * `end` throws is thrown on, and leaves no end asked. A session never viewed is asked through
   * the object given.
   */
  endAfter(view: FlowSession, closing: readonly SpeechPriority[]): void;
}

interface Noting {
  readonly said: UtteranceId[];
  readonly keyed: UtteranceId[];
  readonly repeated: UtteranceId[];
  lost: number;
}

/** What the view keeps of an answer queued with `say`, for 7 and a spoken repeat. */
interface Line {
  /** The line's own render function, as the dialog that queued it gave it. */
  readonly render: () => string;
  /** What the line was queued with to say what its words state, if anything. */
  readonly states?: Utterance['states'];
  /** What the line was queued with to say whether it still holds, if anything. */
  readonly stillTrue?: Utterance['stillTrue'];
  /** Whether it is a question that the call asked back, or what says so of each wording. */
  readonly asksBack: NonNullable<Utterance['asksBack']>;
  /** The id it was last sent under; null while that is not known. */
  sentAs: UtteranceId | null;
  /** True for a line marked as one of the keypad menu (`markMenuLines`). */
  menuLine: boolean;
  /** True when it was queued while a keypad menu was open, unless marked (`markClosingLines`). */
  inMenu: boolean;
  /** True for a line marked as the answer to a request to follow a line (`markWatchLines`). */
  aboutWatch: boolean;
  /** How many requests had been sent when the line was first said; null until it is. */
  firstSaidAfter: number | null;
  /** True when the words the line last gave say "Nothing was sent.". */
  nothingSent: boolean;
}

/** An answer queued through a view, while it may be waiting to be sent. */
interface Answer {
  id: UtteranceId | null;
  readonly key: string | undefined;
  /** The line of an answer queued with `say`; null for the last answer said again. */
  readonly line: Line | null;
  /** True for one that the call says by itself: answers queued after it can go before it. */
  readonly byItself: boolean;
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
  /** The own render function of the last line said, of any priority (`lastSaid`). */
  said: (() => string) | null;
  /** How many times such a line has been said (`saidCount`). */
  saidCount: number;
  /** How many requests have been sent (`requestSent`). */
  requestsSent: number;
  /**
   * Null until the end of the call is asked through the view; then the rank (`rankOf`) from which
   * a line is dropped, as it would be said after the words that end the call (see the header).
   */
  endFrom: number | null;
  /** The ids the view gave the lines it dropped: `cancel` drops nothing for them. */
  readonly dropped: Set<string>;
}

interface Viewed {
  readonly view: FlowSession;
  readonly track: Track;
}

/** The priorities whose lines the queue sends before any answer. */
const ABOVE_ANSWER: ReadonlySet<SpeechPriority> = new Set<SpeechPriority>(['safety', 'outcome']);

/** Every priority in the order of the queue, the most urgent first. */
const IN_ORDER: readonly SpeechPriority[] = [...SPEECH_PRIORITIES, 'reading'];

/** Where a priority stands in the queue's order: 0 for the most urgent; -1 for none of them. */
function rankOf(priority: unknown): number {
  return (IN_ORDER as readonly unknown[]).indexOf(priority);
}

const ANSWER_RANK = rankOf('answer');

const NOTHING_IN_PLACE: InPlace = Object.freeze({ words: '' });

/**
 * The rank from which a line queued once the end is asked would be said after the words that end
 * the call: the least urgent of those words, alerts and the reading aside; an answer when there are
 * none.
 */
function endFromOf(closing: readonly SpeechPriority[]): number {
  let from: number | null = null;
  for (const priority of closing) {
    const rank = rankOf(priority);
    if (rank === -1 || priority === 'alert' || priority === 'reading') continue;
    from = from === null ? rank : Math.max(from, rank);
  }
  return from ?? ANSWER_RANK;
}

/**
 * Asks the session to end the call, with the rank from which lines are dropped noted first,
 * unless an end was asked already; a call that throws leaves the track as it was.
 */
function askEnd(track: Track, from: number): void {
  const before = track.endFrom;
  track.endFrom ??= from;
  let asked = false;
  try {
    track.session.end();
    asked = true;
  } finally {
    if (!asked) track.endFrom = before;
  }
}

/** True when a line says of itself that it no longer holds; so it is when that cannot be told. */
function isOver({ stillTrue }: Line): boolean {
  try {
    return stillTrue !== undefined && !stillTrue();
  } catch {
    return true;
  }
}

/** True for an id the queue could have given: a string. */
function isId(id: unknown): id is UtteranceId {
  return typeof id === 'string';
}

/**
 * The views of one call's sessions. `menuOpen` says whether a keypad menu is open now; it is read
 * as each answer is queued through a view, and one that throws counts as open, so that the answer
 * is not taken for one from outside the menu unless the conversation marks it as closing the menu.
 * `dropped` is told of each line dropped because the end of the call was asked, and `rendered` of
 * each line each time it is rendered to words (see the header); one that throws is passed by.
 * `inPlace` gives what is said in place of an answer that no longer holds (see the header); without
 * it, or when it throws, nothing is said for such an answer.
 */
export function watchSessions(
  menuOpen: () => boolean,
  dropped: (priority: SpeechPriority) => void = () => undefined,
  rendered: (line: RenderedLine) => void = () => undefined,
  inPlace: () => InPlace = () => NOTHING_IN_PLACE,
): WatchedSessions {
  /** Each viewed session, under the session and under its view. */
  const known = new WeakMap<FlowSession, Viewed>();
  let noting: Noting | null = null;
  /** The view's own ids, for the lines it drops once the end of the call was asked. */
  const droppedId = createIdSequence('drop');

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
      said: null,
      saidCount: 0,
      requestsSent: 0,
      endFrom: null,
      dropped: new Set<string>(),
    };

    /** True for a line of this priority once the end was asked, when it would follow its words. */
    const afterEnd = (priority: unknown): boolean => {
      const rank = rankOf(priority);
      return track.endFrom !== null && rank !== -1 && rank >= track.endFrom;
    };
    /** Drops a line queued once the end was asked (see the header), and gives the view's own id. */
    const drop = (priority: SpeechPriority): UtteranceId => {
      try {
        dropped(priority);
      } catch {
        // A failing report never stops the call.
      }
      const id = droppedId() as UtteranceId;
      track.dropped.add(id);
      return id;
    };

    /**
     * `answer` has left the queue: so has every answer queued before it, but for one that the call
     * says by itself and that has not been rendered.
     */
    const leftThrough = (answer: Answer): void => {
      const at = track.waiting.indexOf(answer);
      track.waiting = track.waiting.filter(
        (other, place) => place > at || (other !== answer && other.byItself && !other.rendered),
      );
    };
    /**
     * A later rendering of a line: the oldest last answer said again still waiting was rendered.
     * Gives its id, or null when none was waiting.
     */
    const repeatRendered = (): UtteranceId | null => {
      const oldest = track.waiting.find((answer) => answer.line === null);
      if (oldest === undefined) return null;
      leftThrough(oldest);
      return oldest.id;
    };
    /** True when a rendering gave words. */
    const isWords = (words: unknown): words is string =>
      typeof words === 'string' && words.length > 0;
    /** A line that is none of the menu was rendered to words: it is the last one said. */
    const noteSaid = (render: () => string): void => {
      track.said = render;
      track.saidCount += 1;
    };
    /** A rendering of an answer: when it gave words, the line is the last answer sent. */
    const noteRendering = (line: Line, words: unknown): boolean => {
      if (!isWords(words)) return false;
      if (!line.menuLine) noteSaid(line.render);
      line.firstSaidAfter ??= track.requestsSent;
      line.nothingSent = words.includes(NOTHING_SENT);
      track.last = line;
      if (!line.menuLine && !line.inMenu) track.outside = line;
      return true;
    };
    /** Tells `rendered` of a line that counts as said, once every note of it is made. */
    const tell = (
      { priority, corrects }: Utterance,
      words: string,
      states: Utterance['states'],
    ): void => {
      try {
        rendered({ priority, words, corrects: corrects === true, states });
      } catch {
        // Whoever is told of a line never costs the caller the line.
      }
    };

    /**
     * Hands a line to the session's queue, with what its caller asked for beside it: alone when
     * nothing was, so that the call is the one it was asked for.
     */
    const handOn = (utterance: Utterance, options: FlowSayOptions | undefined): UtteranceId =>
      options === undefined
        ? session.speech.say(utterance)
        : session.speech.say(utterance, options);

    /** Queues a line of another priority than `answer`, noted as the last one said (`lastSaid`). */
    const sayOther = (
      utterance: Utterance,
      render: () => string,
      options: FlowSayOptions | undefined,
    ): UtteranceId =>
      handOn(
        {
          ...utterance,
          render: (): string => {
            const words = render();
            if (isWords(words)) {
              noteSaid(render);
              tell(utterance, words, utterance.states);
            }
            return words;
          },
        },
        options,
      );

    /** What is said in place of an answer that no longer holds. */
    const inItsPlace = (): InPlace => {
      try {
        return inPlace();
      } catch {
        return NOTHING_IN_PLACE;
      }
    };

    const sayAnswer = (
      utterance: Utterance,
      render: () => string,
      options: FlowSayOptions | undefined,
    ): UtteranceId => {
      const { coalesceKey: key, states, stillTrue } = utterance;
      const line: Line = {
        render,
        states,
        stillTrue,
        asksBack: utterance.asksBack ?? false,
        sentAs: null,
        menuLine: false,
        inMenu: menuOpenNow(),
        aboutWatch: false,
        firstSaidAfter: null,
        nothingSent: false,
      };
      const byItself = utterance.byItself === true;
      const answer: Answer = { id: null, key, line, byItself, rendered: false };
      /** The line has to wait: words that it had by then were not sent, and it waits as before. */
      const heldBack = (): void => {
        if (answer.rendered) {
          answer.rendered = false;
          line.sentAs = null;
          track.waiting.push(answer);
        }
        utterance.heldBack?.();
      };
      let id: UtteranceId;
      let named = false;
      try {
        id = handOn(
          {
            ...utterance,
            render: (): string => {
              if (answer.rendered) line.sentAs = repeatRendered();
              else {
                answer.rendered = true;
                line.sentAs = answer.id;
                leftThrough(answer);
              }
              // Asked before the line is worded, which is what makes a later wording a later one.
              const over = isOver(line);
              const own = render();
              const said: InPlace =
                over && isWords(own) ? inItsPlace() : { words: own, states: utterance.states };
              if (noteRendering(line, said.words)) tell(utterance, said.words, said.states);
              return said.words;
            },
            ...(byItself ? { heldBack } : {}),
          },
          options,
        );
        named = isId(id);
      } finally {
        if (!named && noting !== null) noting.lost += 1;
      }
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

    const { sayAside, aheadOfReading } = session.speech;
    const speech: FlowSpeechQueue = Object.freeze({
      say(utterance: Utterance, options?: FlowSayOptions): UtteranceId {
        // Anything but a line with a priority and a render function goes on as it is, to be refused.
        const shaped = typeof utterance === 'object' && utterance !== null;
        const priority: unknown = shaped ? utterance.priority : undefined;
        if (afterEnd(priority)) return drop(priority as SpeechPriority);
        const render: unknown = shaped ? utterance.render : undefined;
        if (shaped && utterance.priority === 'answer' && typeof render === 'function') {
          return sayAnswer(utterance, render as () => string, options);
        }
        try {
          return rankOf(priority) !== -1 && typeof render === 'function'
            ? sayOther(utterance, render as () => string, options)
            : handOn(utterance, options);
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
        // The answer said again is an answer: once the end is asked, it would follow its words, so
        // nothing is repeated. The queue releases the outcomes it kept as it ends the call.
        if (afterEnd('answer')) return null;
        const id = session.speech.repeat();
        if (isId(id)) {
          track.waiting.push({
            id,
            key: undefined,
            line: null,
            byItself: false,
            rendered: false,
          });
          if (noting !== null) noting.repeated.push(id);
        }
        return id;
      },
      cancel(id: UtteranceId): boolean {
        if (track.dropped.has(id)) return false;
        const cancelled = session.speech.cancel(id);
        track.waiting = track.waiting.filter((answer) => answer.id !== id);
        return cancelled;
      },
      waiting: (): number => session.speech.waiting(),
      cutUnheard: (id: UtteranceId): boolean => session.speech.cutUnheard?.(id) === true,
      askedBackLast: (): boolean => session.speech.askedBackLast?.() === true,
      ...(sayAside === undefined ? {} : { sayAside }),
      ...(aheadOfReading === undefined ? {} : { aheadOfReading }),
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
        askEnd(track, ANSWER_RANK);
      },
    });
    const viewed: Viewed = { view, track };
    known.set(session, viewed);
    known.set(view, viewed);
    return view;
  };

  const watch = <T>(work: () => T): Watched<T> => {
    const outer = noting;
    const own: Noting = { said: [], keyed: [], repeated: [], lost: 0 };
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

  const markWatchLines = (view: FlowSession, ids: readonly UtteranceId[]): void => {
    for (const line of linesOf(view, ids)) line.aboutWatch = true;
  };

  const lastSentIsMenuLine = (view: FlowSession): boolean =>
    known.get(view)?.track.last?.menuLine === true;

  const lastSentOutsideMenu = (view: FlowSession): AnswerAgain | null =>
    known.get(view)?.track.outside ?? null;

  const lastAnswer = (view: FlowSession): SentAnswer | null => {
    const last = known.get(view)?.track.last ?? null;
    if (last === null || last.menuLine || last.inMenu || last.sentAs === null) return null;
    const { render, states, stillTrue, sentAs: id, aboutWatch } = last;
    return { render, states, stillTrue, id, aboutWatch };
  };

  const lastSaid = (view: FlowSession): (() => string) | null =>
    known.get(view)?.track.said ?? null;

  const saidCount = (view: FlowSession): number => known.get(view)?.track.saidCount ?? 0;

  const requestSent = (view: FlowSession): void => {
    const track = known.get(view)?.track;
    if (track !== undefined) track.requestsSent += 1;
  };

  /** The answer that a repeat would say outside the keypad menu; null when there is none. */
  const toRepeat = ({ last, outside }: Track): Line | null =>
    last?.menuLine === true ? outside : last;

  const sentSinceNothingSent = (view: FlowSession): boolean => {
    const track = known.get(view)?.track;
    if (track === undefined) return false;
    const line = toRepeat(track);
    if (line === null || !line.nothingSent) return false;
    return line.firstSaidAfter !== null && line.firstSaidAfter < track.requestsSent;
  };

  const noLongerTrue = (view: FlowSession): boolean => {
    const track = known.get(view)?.track;
    const line = track === undefined ? null : toRepeat(track);
    return line !== null && isOver(line);
  };

  const endAfter = (view: FlowSession, closing: readonly SpeechPriority[]): void => {
    const track = known.get(view)?.track;
    if (track === undefined) {
      view.end();
      return;
    }
    askEnd(track, endFromOf(closing));
  };

  return Object.freeze({
    viewOf,
    watch,
    answerWaiting,
    markMenuLines,
    markClosingLines,
    markWatchLines,
    lastSentIsMenuLine,
    lastSentOutsideMenu,
    lastAnswer,
    lastSaid,
    saidCount,
    requestSent,
    sentSinceNothingSent,
    noLongerTrue,
    endAfter,
  });
}
