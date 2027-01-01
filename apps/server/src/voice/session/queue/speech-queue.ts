import type { Clock, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../../logging/index.js';
import type { LatencyMeasure, MetricsRecorder } from '../../../metrics/types.js';
import type {
  OutboundBuilders,
  OutboundRelayMessage,
  RelaySocketPort,
} from '../../twilio/types.js';
import { createIdSequence } from '../ids.js';
import {
  SPEAKING_AT_MOST_MS,
  SPEECH_PRIORITIES,
  type PlaybackAnswer,
  type PlaybackTracker,
  type SentUtterance,
  type SpeechPriority,
  type SpeechQueue,
  type Utterance,
  type UtteranceId,
} from '../types.js';

/*
 * The speech queue of one call. It decides what is sent and in which order; it never waits for
 * an utterance to finish playing, because nothing on the server can know that for certain.
 *
 * What holds an utterance back:
 * - a higher-priority utterance ahead of it, or an older one of the same priority. One utterance
 *   takes the place of an older one: the copy of a question that the call asked back, queued again
 *   after a platform error, stands where that question stood (`platformError`). And one stands
 *   behind younger ones: the correction of a value already said (`Utterance.corrects`), when it is
 *   queued as an answer, goes after every other answer that waits. So does an answer or an outcome
 *   that the call says by itself (`Utterance.byItself`), once it had to wait for a confirmation;
 * - its coalescing window, when it has a coalescing key;
 * - for an alert: caller speech, the quiet window after it, pause mode, and an interrupted
 *   outcome still waiting to be said again;
 * - for a line of the reading of the bill (`reading`): the same but for pause mode. An alert that
 *   pause mode holds does not keep it back;
 * - for an alert, a line of the reading, a correction, also one queued as an answer, and an answer or an
 *   outcome that the call says by itself: a confirmation that is pending, and after a consent, for a
 *   few seconds at most, what it led to while that is still to come
 *   (`SpeechQueueDeps.confirmationWaits`);
 * - the call not having started yet.
 *
 * An outcome that was cut off is kept, and is queued again at the next pause in the conversation. While
 * the platform reports that the caller speaks there is none (`SpeechQueueDeps.callerSpeaks`): it waits
 * until they have stopped and for the quiet window after that, and no longer than `SPEAKING_AT_MOST_MS`
 * after the last sign of them, since the report that they have stopped can be lost. An alert waits for
 * the same pause, a correction at the priority of an alert included.
 *
 * Nothing else waits for that report here. So these still go while the caller is reported to speak: a
 * safety line, an outcome that is said for the first time, every answer, a correction queued as an
 * answer, and a line that the call says by itself. A line of the reading goes by the quiet window after
 * words or an interruption: the reading itself waits for the caller before it queues one.
 *
 * The hold for a confirmation is what keeps those lines out of the time between a question and its
 * yes, so it rests on nothing that the flow does but the mark on the line. The gate is asked as the
 * line is about to be worded, and once more when it has its words: no code of the flow runs between
 * that and the socket. A confirmation is pending from the moment its readback is queued, before that is
 * sent, so such a line can go right before a question and never after it.
 * - A line held stays in the queue, and holds up nothing: everything else goes past it, above all the
 *   lines of the gate itself. Safety lines are never held, nor are the outcomes and answers that bear
 *   neither mark.
 * - Once the session says that the confirmation is over (`confirmationOver`), it goes as it would have
 *   gone without one: after what the flow says to that, and after the quiet window for a line that
 *   waits for it. It is worded anew then. With another confirmation pending by then it goes on
 *   waiting. A line that the call says by itself would go before those words at its own priority, or as
 *   the older answer. So it gives up its place, and goes behind every answer, as it is passed over, and
 *   at once when it is queued while a confirmation is pending (`Entry.behind`).
 * - Whoever queued it is told each time it is passed over (`Utterance.heldBack`), and can so leave out
 *   what was told meanwhile. A line with nothing left to tell is dropped, and that is no fault, nor is
 *   it one for a line queued in its place (`Utterance.heldBefore`).
 * - When the gate cannot say whether a confirmation is pending, no yes can count either. A
 *   correction is said then, since a false amount is worse than a question that is read again, and so
 *   is a line that the call says by itself as an answer or an outcome. An alert and a line of the
 *   reading wait, and the gate is asked again a little later.
 *
 * Utterances with one coalescing key make one announcement. A newer one replaces the one still
 * waiting when its priority is the same or higher; when the waiting one has the higher priority,
 * the waiting one stays as it is and the newer one is never sent.
 *
 * Every utterance is sent as one text message holding the whole rendered text, marked as the
 * last token. Rendering happens at send time, so amounts come from the latest state. Each
 * utterance the socket accepts gives one `speechSent` line with its id, its priority and whether
 * it is the gate's, and never its text.
 *
 * The queue takes the two latencies of docs/TRD.md, section 16, as the socket takes a text: `reply`
 * for the first one queued in answer to a final prompt (`inAnswerTo`), and `correction` for a line
 * that says when its change was verified (`Utterance.verifiedAt`). The recorder is given the measure
 * and the time alone. A line said again, for an interruption, an error or a repeat, is not measured
 * from its first saying.
 */

/** How many times one outcome is said again after interruptions before it is let go. */
export const MAX_OUTCOME_REPLAYS = 3;

/** How many sent utterances are remembered for replays and for errors. */
const SENT_HISTORY = 32;

/** How soon a consent gate that could not be read is asked again, in milliseconds. */
const GATE_UNREAD_MS = 1_000;

const RANK: Readonly<Record<SpeechPriority, number>> = Object.freeze({
  safety: 0,
  outcome: 1,
  answer: 2,
  alert: 3,
  reading: 4,
});

/**
 * Behind every answer, before any alert: where a correction stands that was queued as an answer, and a
 * line that the call says by itself once a confirmation kept it back.
 */
const BEHIND_ANSWERS = 2.5;

export interface SpeechQueueDeps {
  readonly port: RelaySocketPort;
  readonly outbound: Pick<OutboundBuilders, 'text' | 'end'>;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly tracker: PlaybackTracker;
  /** Lines carry fixed words only: never spoken text. */
  readonly logger: AppLogger;
  /** The coalescing window, in milliseconds. */
  readonly coalesceMs: number;
  /** The quiet window after caller speech, in milliseconds. */
  readonly quietMs: number;
  /**
   * Whether the consent gate has a confirmation pending now, or the call has yet to hear what the last
   * consent led to: no alert, no line of the reading, no correction of a value already said and no line
   * that the call says by itself (`Utterance.byItself`) is sent while that is so. Asked each time such a
   * line could go, and as a line of the last kind is queued, for its place. One that throws cannot say:
   * a correction and a line of the last kind are sent then, and the others wait. Left out, as on a
   * queue without a gate, nothing is pending.
   */
  readonly confirmationWaits?: () => boolean;
  /**
   * Whether the caller is speaking now, as far as the platform reports it, so that this is no pause in
   * which an alert goes or an outcome that was cut off is said again. Nothing else waits for it. One that
   * throws, or is left out, reports nothing.
   */
  readonly callerSpeaks?: () => boolean;
  /**
   * Told of the utterance that the platform refused, as far as that is known: the one that was sent
   * last, asides and the gate's own lines left out, unless the tracker knows that it finished or was
   * cut off. It is told whether or not the queue says the utterance again (`platformError`). A report
   * only: one that throws is passed by.
   */
  readonly refused?: (id: UtteranceId) => void;
  /** Takes the latencies; one that throws is passed by. Left out, none is recorded. */
  readonly metrics?: MetricsRecorder;
}

/** A final caller prompt, as the call answers it (`CallSpeechQueue.inAnswerTo`). */
export interface FinalPrompt {
  /** The clock time at which it reached the session. */
  readonly at: number;
  /** Set by the queue once the socket has taken the first text in answer to it. */
  answered: boolean;
}

export interface SayOptions {
  /**
   * Speech of the consent gate: readbacks and the gate's own lines. `repeat` never says it
   * again and the queue never queues it again after a platform error: `platformError` names it
   * instead, and the gate, which does its own replays, decides whether it is said again.
   */
  readonly gate?: boolean;
  /**
   * A waiting utterance with the same replace key, a copy queued again after a platform error
   * included, is dropped in favour of this one, so one notice is never said twice in a row.
   * Unlike a coalescing key it adds no wait. An utterance that is never sent because a waiting
   * one with its coalescing key outranks it drops nothing.
   */
  readonly replaceKey?: string;
  /**
   * A line said beside the conversation, such as "One moment.", and no part of it. It never becomes
   * the last answer that `repeat` says again, never counts as said in answer to a final prompt, and
   * is never queued again after a platform error: the line before it is, as if this one had not been
   * said. Asked for while speech is paused, or once the end
   * of the call was asked, it is not queued at all: its id names nothing that will be sent.
   */
  readonly aside?: boolean;
  /**
   * The line asks for a yes or a no to this utterance, a readback. If that is still the last line as
   * this one is sent, it stays so (`LastLine.id`), since an answer after this line is an answer to
   * that readback too. For the consent gate alone.
   */
  readonly asksFor?: UtteranceId;
}

/** The last line the call has sent, as far as what the caller says next can be an answer to it. */
export interface LastLine {
  /**
   * The line itself; or the readback that the last line asks for an answer to, if nothing else was
   * sent since that readback (`SayOptions.asksFor`).
   */
  readonly id: UtteranceId;
  /** When it was sent, by the clock of the call. */
  readonly sentAt: number;
  /** Whether it is a question that the call itself has asked back (`Utterance.asksBack`), as it was worded. */
  readonly asksBack: boolean;
}

/** The queue plus what the call session needs to drive it. */
export interface CallSpeechQueue extends SpeechQueue {
  say(utterance: Utterance, options?: SayOptions): UtteranceId;
  /** Lets speech go out. Until then everything waits. */
  start(): void;
  /**
   * Caller speech was heard now: a prompt while speech interpretation is not paused. A final
   * prompt also ends the caller's turn, so outcomes sent before it are no longer taken as
   * interrupted by a later interruption.
   */
  callerSpoke(final: boolean): void;
  /**
   * The platform reported that the caller began or stopped to speak. It is a sign of the caller for an
   * alert and for an outcome that waits to be said again, and for nothing else: a line of the reading
   * waits here after the caller's words and interruptions alone.
   */
  callerSounded(): void;
  /**
   * Runs `work`, the handling of a final prompt by the flow or the gate, and gives what it gives. An
   * answer or an outcome queued meanwhile, the gate's included, counts as said in answer to the
   * prompt; an alert or a safety notice does not. It changes nothing about what is said: the `reply`
   * latency is taken from it, and the call knows by it that the caller no longer waits for an answer
   * (`FinalPrompt.answered`).
   */
  inAnswerTo<Given>(prompt: FinalPrompt | null, work: () => Given): Given;
  /**
   * The platform reported that the caller interrupted agent speech. Every outcome sent since the
   * caller's last final prompt that is not known to have finished is kept and said again at the
   * next pause in the conversation. `cutOff` tells which utterances the report is about, when it is
   * not about all of them: an outcome that it does not name is left as it was, and a later
   * interruption can still be about it.
   */
  callerInterrupted(cutOff?: (id: UtteranceId) => boolean): void;
  /** Pause mode: alerts wait while it is on. The reading does not. */
  setPaused(paused: boolean): void;
  /** What waits to be said before a line of the reading (`FlowSpeechQueue.aheadOfReading`). */
  aheadOfReading(): boolean;
  /**
   * The pending confirmation was consented to or has ended: an alert, a correction, a line of the
   * reading or one that the call says by itself may go now, if it waited for that. It is sent no sooner
   * than everything that the flow queues in answer to that. Asked without need it changes nothing,
   * since the gate is asked again before such a line goes.
   */
  confirmationOver(): void;
  /**
   * The platform refused something. The utterance sent most recently, asides left out, is queued
   * again, once, unless it is the gate's, a line of the reading, or the tracker knows it finished or
   * was cut off. When it is the gate's, nothing is queued and its ID is returned, whatever the tracker
   * says of it and however often this is asked, so that the gate can be told
   * (`CallConsentGate.refused`). Null in every other case: nothing was sent yet, the speech is not the
   * gate's, or the end of the call was sent or the call is over.
   *
   * A line of the reading is not queued again, since it may say too much or too little by then:
   * `SpeechQueueDeps.refused` is told of it, as of every other utterance that is not the gate's, and
   * the flow words it anew. The copy of an alert, a correction or a line that the call says by itself
   * waits for a confirmation as the line itself does.
   *
   * The copy waits behind everything of its priority that waits already, with one exception: a
   * question that the call asked back (`Utterance.asksBack`) is queued again in its old place, ahead
   * of every waiting utterance of its priority, each of which was queued after it. When the caller
   * has pressed or said something since, the gate's new reading, or the answer to a key, is then
   * still the last thing said, after the question and not before it. A 1 after a question back that
   * was said last could be meant for that question, and would send or withdraw what waits. The
   * priorities above it still go first, and nothing is dropped.
   */
  platformError(): UtteranceId | null;
  /**
   * The last line the call has sent, or null before the first. Every line counts, whoever queued it
   * and at whatever priority, an aside and a copy included, from the moment it is handed to the
   * socket. One that waits does not, and neither does one the socket did not take. When a line fails
   * as it is sent it is not known whether it went out: then this is null until the next one.
   */
  lastLine(): LastLine | null;
  /** Sends a control message at once, ahead of speech still waiting. False when nothing was sent. */
  sendControl(message: OutboundRelayMessage): boolean;
  /**
   * Sends the speech still waiting, alerts and lines of the reading excepted and coalescing windows
   * cut short, then the platform's `end` message. What stands behind the answers, a correction that waits
   * as one and a line that the call says by itself, goes ahead of the answers queued after it, so that
   * nothing follows the words that end the call. No confirmation holds anything back any more: it is for
   * whoever queued such a line to give it no words if it is no longer to be said. Nothing is sent after
   * the `end` message. Idempotent.
   */
  finish(): void;
  /** The call is over: everything waiting is dropped, every timer stops, nothing is sent. */
  close(): void;
}

/** The mark of a question of the call's own, or what gives it for the words last rendered. */
type AsksBack = NonNullable<Utterance['asksBack']>;

interface Entry {
  readonly id: UtteranceId;
  /** Counts up with each utterance queued. */
  readonly seq: number;
  readonly priority: SpeechPriority;
  readonly render: () => string;
  /** True for the correction of a value already said (`Utterance.corrects`), and for a copy of one. */
  readonly corrects: boolean;
  /** True for an answer or an outcome that the call says by itself (`Utterance.byItself`), and a copy. */
  readonly byItself: boolean;
  /**
   * True once such a line had to wait for a confirmation, or was queued while one was pending: it then
   * stands behind every answer, whatever its priority.
   */
  behind: boolean;
  /** Told each time the line is passed over for a confirmation (`Utterance.heldBack`). */
  readonly heldBack: (() => void) | undefined;
  /**
   * True once it, or the line it stands for (`Utterance.heldBefore`, a copy), was passed over for a
   * confirmation: there may be nothing left to tell by then.
   */
  held: boolean;
  readonly coalesceKey: string | undefined;
  readonly replaceKey: string | undefined;
  readonly readyAt: number;
  readonly gate: boolean;
  /** True for a copy queued again after a platform error: it is never queued again itself. */
  readonly copy: boolean;
  /** True for a line said beside the conversation (`SayOptions.aside`). */
  readonly aside: boolean;
  /** The readback the line asks for an answer to (`SayOptions.asksFor`). */
  readonly asksFor: UtteranceId | undefined;
  /** Whether it is a question the call itself asks back (`Utterance.asksBack`); so for a copy of one. */
  readonly asksBack: AsksBack;
  /** For an outcome: how many times it has already been said again after interruptions. */
  readonly replays: number;
  /** The final prompt it was queued in answer to, if any. */
  readonly prompt: FinalPrompt | null;
  /** `Utterance.verifiedAt`, for the first saying of the line. */
  readonly verifiedAt: number | undefined;
}

interface SentRecord {
  readonly id: UtteranceId;
  readonly priority: SpeechPriority;
  readonly render: () => string;
  readonly corrects: boolean;
  readonly byItself: boolean;
  readonly heldBack: (() => void) | undefined;
  readonly held: boolean;
  readonly replaceKey: string | undefined;
  readonly gate: boolean;
  readonly copy: boolean;
  readonly aside: boolean;
  /** The mark it was queued with, for a copy of it. */
  readonly asksBack: AsksBack;
  /** Whether it asked something back with the words that were sent. */
  readonly askedBack: boolean;
  readonly replays: number;
  requeued: boolean;
  kept: boolean;
}

/** An interrupted outcome that waits for the next quiet: as it was queued, so that it is held as before. */
type KeptOutcome = Pick<SentRecord, 'render' | 'byItself' | 'heldBack' | 'held' | 'replays'>;

function isPriority(value: unknown): value is SpeechPriority {
  return (
    typeof value === 'string' &&
    (value === 'reading' || (SPEECH_PRIORITIES as readonly string[]).includes(value))
  );
}

/** What nobody has to hear before a call ends: it is dropped as the call is being ended. */
const isOptional = (entry: Entry): boolean =>
  entry.priority === 'alert' || entry.priority === 'reading';

/**
 * What a confirmation that is pending holds back: never a safety line, and no outcome or answer but one
 * marked as a correction or as a line that the call says by itself.
 */
const waitsForGate = (entry: Entry): boolean =>
  isOptional(entry) || entry.corrects || entry.byItself;

/** The place of a line among those that wait: the lowest goes first. */
const rankOf = ({ priority, corrects, behind }: Entry): number =>
  behind || (corrects && priority === 'answer') ? BEHIND_ANSWERS : RANK[priority];

/** Throws a TypeError for anything that is not an utterance. Names no value. */
function checkUtterance(utterance: Utterance): void {
  if (typeof utterance !== 'object' || utterance === null) {
    throw new TypeError('An utterance must be an object.');
  }
  if (!isPriority(utterance.priority)) {
    throw new TypeError('An utterance must have one of the speech priorities.');
  }
  if (typeof utterance.render !== 'function') {
    throw new TypeError('An utterance must have a render function.');
  }
  if (utterance.coalesceKey !== undefined && typeof utterance.coalesceKey !== 'string') {
    throw new TypeError('A coalescing key must be a string.');
  }
}

export function createSpeechQueue(deps: SpeechQueueDeps): CallSpeechQueue {
  const { clock, scheduler, tracker, port } = deps;
  const nextId = createIdSequence('u');
  let nextSeq = 0;

  /** Waiting entries, sorted by their place (`rankOf`) and then by the order they were queued. */
  let entries: Entry[] = [];
  let kept: KeptOutcome[] = [];
  const history: SentRecord[] = [];
  /** Outcomes sent since the caller's last final prompt. */
  let outcomesThisTurn = new Set<UtteranceId>();
  let lastAnswer: Pick<Entry, 'render' | 'asksBack'> | null = null;
  let lastLine: LastLine | null = null;

  let started = false;
  let paused = false;
  let finishing = false;
  let endSent = false;
  let closed = false;
  /** The last words or interruption of the caller. */
  let lastCallerSpeechAt: number | null = null;
  /**
   * The last sign of the caller: one of those, the platform's report that they began or stopped, or that
   * they were speaking as speech was resumed.
   */
  let lastSignAt: number | null = null;
  /** The final prompt being answered now (`inAnswerTo`). */
  let answering: FinalPrompt | null = null;

  let flushTimer: TimerHandle | null = null;
  let flushAt = Number.POSITIVE_INFINITY;

  const log = (level: 'info' | 'warn' | 'error', fields: object, message: string): void => {
    try {
      deps.logger[level](fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const answerOf = (id: UtteranceId): PlaybackAnswer => {
    try {
      return tracker.answer(id);
    } catch {
      log('warn', { event: 'playbackTrackerFailed' }, 'the playback tracker failed to answer');
      return 'unknown';
    }
  };

  const measure = (what: LatencyMeasure, elapsedMs: number): void => {
    try {
      deps.metrics?.latency(what, elapsedMs);
    } catch {
      // A failing measurement never stops the call.
    }
  };

  const canSend = (): boolean => started && !closed && !endSent;

  const quietFrom = (): number =>
    lastCallerSpeechAt === null ? Number.NEGATIVE_INFINITY : lastCallerSpeechAt + deps.quietMs;

  const callerSpeaks = (): boolean => {
    try {
      return deps.callerSpeaks?.() ?? false;
    } catch {
      return false;
    }
  };

  /**
   * The next pause in the conversation, for an outcome that was cut off and for an alert: the quiet window
   * after the last sign of the caller is over, or a caller who is reported to speak is taken to have
   * stopped. A quiet window that is set longer than that limit counts in full.
   */
  const pauseFrom = (): number => {
    if (lastSignAt === null) return Number.NEGATIVE_INFINITY;
    return lastSignAt + Math.max(deps.quietMs, callerSpeaks() ? SPEAKING_AT_MOST_MS : 0);
  };

  const insert = (entry: Entry): void => {
    let index = entries.length;
    while (index > 0) {
      const before = entries[index - 1];
      if (before === undefined || rankOf(before) <= rankOf(entry)) break;
      index -= 1;
    }
    entries.splice(index, 0, entry);
  };

  /** Puts an entry ahead of the first waiting one that `follows` names, or behind all of them. */
  const insertBefore = (entry: Entry, follows: (waiting: Entry) => boolean): void => {
    const index = entries.findIndex(follows);
    entries.splice(index === -1 ? entries.length : index, 0, entry);
  };

  /**
   * Puts an entry where the line it copies stood: ahead of every waiting one of its own priority,
   * and behind those of a higher one. A line is sent before every line of its priority that is
   * queued after it, so each of those was queued after the line that is copied.
   */
  const insertAhead = (entry: Entry): void => {
    insertBefore(entry, (waiting) => rankOf(waiting) >= rankOf(entry));
  };

  /** Puts a line that was not sent back where its place and its age say, whatever was queued meanwhile. */
  const putBack = (entry: Entry): void => {
    insertBefore(
      entry,
      (waiting) =>
        rankOf(waiting) > rankOf(entry) ||
        (rankOf(waiting) === rankOf(entry) && waiting.seq > entry.seq),
    );
  };

  /** Whether a confirmation is known to be pending as a line is queued; only its place goes by it. */
  const pendingNow = (): boolean => {
    try {
      return deps.confirmationWaits?.() ?? false;
    } catch {
      return false;
    }
  };

  const enqueue = (
    priority: SpeechPriority,
    render: () => string,
    extra: {
      readonly coalesceKey?: string;
      readonly replaceKey?: string;
      readonly gate?: boolean;
      readonly copy?: boolean;
      readonly aside?: boolean;
      readonly asksFor?: UtteranceId;
      readonly asksBack?: AsksBack;
      readonly replays?: number;
      readonly verifiedAt?: number;
      readonly corrects?: boolean;
      readonly byItself?: boolean;
      readonly heldBack?: () => void;
      readonly held?: boolean;
      /** Queued ahead of what waits at its priority (`insertAhead`), and not behind it. */
      readonly ahead?: boolean;
    } = {},
  ): Entry => {
    const now = clock.now();
    const aside = extra.aside === true;
    const answers = !aside && (priority === 'answer' || priority === 'outcome');
    const byItself = extra.byItself === true;
    const entry: Entry = {
      id: nextId() as UtteranceId,
      seq: nextSeq,
      priority,
      render,
      corrects: extra.corrects === true,
      byItself,
      behind: byItself && pendingNow(),
      heldBack: extra.heldBack,
      held: extra.held === true,
      coalesceKey: extra.coalesceKey,
      replaceKey: extra.replaceKey,
      readyAt: extra.coalesceKey === undefined ? now : now + deps.coalesceMs,
      gate: extra.gate === true,
      copy: extra.copy === true,
      aside,
      asksFor: extra.asksFor,
      asksBack: extra.asksBack ?? false,
      replays: extra.replays ?? 0,
      prompt: answers ? answering : null,
      verifiedAt: extra.verifiedAt,
    };
    nextSeq += 1;
    if (extra.ahead === true) insertAhead(entry);
    else insert(entry);
    return entry;
  };

  const releaseKept = (): void => {
    const waiting = kept;
    kept = [];
    for (const { render, ...extra } of waiting) enqueue('outcome', render, extra);
  };

  const keep = (record: SentRecord): void => {
    if (record.kept) return;
    record.kept = true;
    outcomesThisTurn.delete(record.id);
    if (record.replays >= MAX_OUTCOME_REPLAYS) {
      log(
        'info',
        { event: 'outcomeReplayLimit' },
        'an interrupted outcome reached its replay limit',
      );
      return;
    }
    const { render, byItself, heldBack, held, replays } = record;
    kept.push({ render, byItself, heldBack, held, replays: replays + 1 });
  };

  const remember = (record: SentRecord): void => {
    history.push(record);
    if (history.length > SENT_HISTORY) history.shift();
  };

  const findSent = (id: UtteranceId): SentRecord | undefined =>
    history.find((record) => record.id === id);

  /** True when the gate, as it was last asked, could not say whether a confirmation is pending. */
  let gateUnread = false;

  /**
   * Asks the gate whether this line is held for a confirmation now. When it cannot say, a correction
   * and a line that the call says by itself are not, and everything else that waits for the gate is (see
   * the header). Once the call is being ended nothing is: no confirmation is opened any more.
   */
  const heldByGate = (entry: Entry): boolean => {
    if (finishing || !waitsForGate(entry)) return false;
    try {
      const waits = deps.confirmationWaits?.() ?? false;
      gateUnread = false;
      return waits;
    } catch {
      gateUnread = true;
      return !(entry.corrects || entry.byItself);
    }
  };

  /**
   * A line is passed over for a confirmation: it stays, one that the call says by itself behind the
   * answers, and whoever queued it is told.
   */
  const passOver = (entry: Entry): void => {
    entry.held = true;
    if (entry.byItself && !entry.behind) {
      entry.behind = true;
      entries = entries.filter((waiting) => waiting !== entry);
    }
    if (!entries.includes(entry)) putBack(entry);
    try {
      entry.heldBack?.();
    } catch {
      // A failing report never stops the call.
    }
  };

  /**
   * Holds that only time can lift, as the clock time they lift at; null when time cannot. The hold
   * for a confirmation is none of them (`heldByGate`).
   */
  const eligibleAt = (entry: Entry): number | null => {
    if (finishing) return Number.NEGATIVE_INFINITY;
    if (!isOptional(entry)) return entry.readyAt;
    if (kept.length > 0) return null;
    const quiet = Math.max(entry.readyAt, quietFrom());
    return entry.priority === 'alert' ? Math.max(quiet, pauseFrom()) : quiet;
  };

  /**
   * The entry to send next, which everything behind it waits for: the first one that neither pause
   * mode holds nor the gate (`passed`). Pause mode holds alerts alone.
   */
  const nextUp = (passed: ReadonlySet<Entry>): Entry | undefined =>
    entries.find(
      (entry) => !passed.has(entry) && (finishing || !paused || entry.priority !== 'alert'),
    );

  type Transmitted = 'sent' | 'dropped' | 'refused' | 'held';

  /** Whether the words just rendered ask something back. In any doubt they do not. */
  const asksNow = ({ asksBack }: Entry): boolean => {
    if (typeof asksBack === 'boolean') return asksBack;
    try {
      return asksBack() === true;
    } catch {
      return false;
    }
  };

  const transmit = (entry: Entry): Transmitted => {
    let text: unknown;
    try {
      text = entry.render();
    } catch {
      log(
        'warn',
        { event: 'speechRenderFailed', priority: entry.priority },
        'speech was not rendered',
      );
      return 'dropped';
    }
    if (typeof text !== 'string' || text.length === 0) {
      // A line of the reading gives no words once nothing is left to tell, and so do a correction, a
      // line that the call says by itself and one that a confirmation held back: that is no fault.
      const mayBeTold =
        entry.priority === 'reading' || entry.corrects || entry.byItself || entry.held;
      if (text !== '' || !mayBeTold) {
        log(
          'warn',
          { event: 'speechRenderEmpty', priority: entry.priority },
          'speech rendered empty',
        );
      }
      return 'dropped';
    }
    const askedBack = asksNow(entry);
    // Asked once more, since wording the line has run code of the flow.
    if (heldByGate(entry)) return 'held';
    let accepted: boolean;
    try {
      accepted = port.send(deps.outbound.text({ token: text, last: true }));
    } catch {
      // It may have gone out all the same, so nothing said before it is certain to be the last.
      lastLine = null;
      log('warn', { event: 'speechSendFailed', priority: entry.priority }, 'speech was not sent');
      return 'dropped';
    }
    if (!accepted) return 'refused';
    const sentAt = clock.now();
    if (entry.asksFor === undefined || entry.asksFor !== lastLine?.id) {
      lastLine = Object.freeze({ id: entry.id, sentAt, asksBack: askedBack });
    }
    // One line per utterance the socket accepted: which one, how urgent, whether it is the
    // gate's. Never its text or its length.
    log(
      'info',
      { event: 'speechSent', sentId: entry.id, priority: entry.priority, gate: entry.gate },
      'speech was sent',
    );

    remember({
      id: entry.id,
      priority: entry.priority,
      render: entry.render,
      corrects: entry.corrects,
      byItself: entry.byItself,
      heldBack: entry.heldBack,
      held: entry.held,
      replaceKey: entry.replaceKey,
      gate: entry.gate,
      copy: entry.copy,
      aside: entry.aside,
      asksBack: entry.asksBack,
      askedBack,
      replays: entry.replays,
      requeued: false,
      kept: false,
    });
    if (entry.priority === 'outcome') outcomesThisTurn.add(entry.id);
    if (entry.priority === 'answer' && !entry.gate && !entry.aside) {
      lastAnswer = { render: entry.render, asksBack: entry.asksBack };
    }
    const sent: SentUtterance = Object.freeze({
      id: entry.id,
      priority: entry.priority,
      text,
      sentAt,
    });
    try {
      tracker.utteranceSent(sent);
    } catch {
      log('warn', { event: 'playbackTrackerFailed' }, 'the playback tracker failed to take a send');
    }
    const { prompt, verifiedAt } = entry;
    if (prompt !== null && !prompt.answered) {
      prompt.answered = true;
      measure('reply', sentAt - prompt.at);
    }
    if (verifiedAt !== undefined) measure('correction', sentAt - verifiedAt);
    return 'sent';
  };

  const sendEnd = (): void => {
    endSent = true;
    try {
      port.send(deps.outbound.end());
      log('info', { event: 'callEndSent' }, 'the call end was sent');
    } catch {
      log('warn', { event: 'callEndFailed' }, 'the call end was not sent');
    }
  };

  /**
   * The earliest clock time at which a flush could send something more, or null. What waits for a
   * confirmation (`passed`) needs none: the session says when that is over. A gate that could not be
   * read says nothing of the kind, so it is asked again.
   */
  const nextWake = (now: number, passed: ReadonlySet<Entry>): number | null => {
    let wake: number | null = null;
    const consider = (at: number | null): void => {
      if (at === null || at <= now) return;
      wake = wake === null ? at : Math.min(wake, at);
    };
    if (kept.length > 0) consider(pauseFrom());
    const head = nextUp(passed);
    if (head !== undefined) consider(eligibleAt(head));
    if (passed.size > 0 && gateUnread) consider(now + GATE_UNREAD_MS);
    return wake;
  };

  function requestFlush(at: number): void {
    if (!canSend()) return;
    if (entries.length === 0 && kept.length === 0 && !finishing) return;
    if (flushTimer !== null && flushAt <= at) return;
    flushTimer?.cancel();
    flushAt = at;
    flushTimer = scheduler.schedule(Math.max(0, at - clock.now()), () => {
      flushTimer = null;
      flushAt = Number.POSITIVE_INFINITY;
      try {
        flush();
      } catch {
        log('error', { event: 'speechFlushFailed' }, 'the speech queue failed to send');
      }
    });
  }

  function flush(): void {
    if (!canSend()) return;
    const now = clock.now();
    if (kept.length > 0 && (finishing || now >= pauseFrom())) releaseKept();
    if (finishing) entries = entries.filter((entry) => !isOptional(entry));

    /** What a confirmation holds back: it stays in the queue, and everything else goes past it. */
    const passed = new Set<Entry>();
    for (let head = nextUp(passed); head !== undefined; head = nextUp(passed)) {
      const at = eligibleAt(head);
      if (at === null || at > now) break;
      if (heldByGate(head)) {
        passed.add(head);
        passOver(head);
        continue;
      }
      const place = entries.indexOf(head);
      entries.splice(place, 1);
      const transmitted = transmit(head);
      if (transmitted === 'refused') {
        // The socket is not open: nothing more can be sent, so nothing is retried.
        entries.splice(place, 0, head);
        return;
      }
      if (!canSend()) return;
      if (transmitted === 'held') {
        // It is worded anew once the confirmation is over.
        passed.add(head);
        passOver(head);
      }
    }

    if (finishing && entries.length === 0 && kept.length === 0) {
      sendEnd();
      return;
    }
    const wake = nextWake(now, passed);
    if (wake !== null) requestFlush(wake);
  }

  let unsubscribe: () => void = () => undefined;
  try {
    unsubscribe = tracker.onChange((id) => {
      if (closed) return;
      const record = findSent(id);
      if (record?.priority !== 'outcome' || record.kept) return;
      if (answerOf(id) !== 'interrupted') return;
      keep(record);
      requestFlush(clock.now());
    });
  } catch {
    log('warn', { event: 'playbackTrackerFailed' }, 'the playback tracker took no listener');
  }

  const queue: CallSpeechQueue = {
    say(utterance: Utterance, options: SayOptions = {}): UtteranceId {
      checkUtterance(utterance);
      if (closed || endSent) return nextId() as UtteranceId;
      const aside = options.aside === true;
      if (aside && (paused || finishing)) return nextId() as UtteranceId;
      const { coalesceKey, priority } = utterance;
      if (coalesceKey !== undefined) {
        // One logical change, one announcement. A waiting utterance with the same key and a
        // higher priority stays exactly as it is, words, place and window included, and this one
        // is never sent: an alert never replaces an outcome's words. Its id is new and names
        // nothing that will be sent. Otherwise this one replaces every waiting utterance with the
        // key, at its own priority.
        const outranked = entries.some(
          (entry) => entry.coalesceKey === coalesceKey && RANK[entry.priority] < RANK[priority],
        );
        if (outranked) return nextId() as UtteranceId;
        entries = entries.filter((entry) => entry.coalesceKey !== coalesceKey);
      }
      const { replaceKey } = options;
      if (replaceKey !== undefined) {
        entries = entries.filter((entry) => entry.replaceKey !== replaceKey);
      }
      const gate = options.gate === true;
      const entry = enqueue(priority, utterance.render, {
        coalesceKey,
        replaceKey,
        gate,
        aside,
        asksFor: options.asksFor,
        // Anything but true and a function marks nothing.
        asksBack:
          typeof utterance.asksBack === 'function'
            ? utterance.asksBack
            : utterance.asksBack === true,
        verifiedAt: utterance.verifiedAt,
        // Nothing makes a line of the gate or a safety line one that can be held.
        corrects:
          utterance.corrects === true && !gate && (priority === 'alert' || priority === 'answer'),
        byItself:
          utterance.byItself === true && !gate && (priority === 'answer' || priority === 'outcome'),
        heldBack: utterance.heldBack,
        held: utterance.heldBefore,
      });
      requestFlush(entry.readyAt);
      return entry.id;
    },

    repeat(): UtteranceId | null {
      if (closed || endSent) return null;
      if (kept.length > 0) releaseKept();
      const last = lastAnswer;
      // A question asked back that is said again is asked back again.
      const entry =
        last === null ? null : enqueue('answer', last.render, { asksBack: last.asksBack });
      requestFlush(clock.now());
      return entry?.id ?? null;
    },

    cancel(id: UtteranceId): boolean {
      const index = entries.findIndex((entry) => entry.id === id);
      if (index === -1) return false;
      entries.splice(index, 1);
      requestFlush(clock.now());
      return true;
    },

    waiting: (): number => entries.length + kept.length,

    aheadOfReading: (): boolean =>
      kept.length > 0 ||
      entries.some(({ priority }) => priority !== 'reading' && !(paused && priority === 'alert')),

    start(): void {
      if (started || closed) return;
      started = true;
      requestFlush(clock.now());
    },

    callerSpoke(final: boolean): void {
      if (closed) return;
      const now = clock.now();
      lastCallerSpeechAt = now;
      lastSignAt = now;
      if (final) outcomesThisTurn = new Set();
      requestFlush(now + deps.quietMs);
    },

    callerSounded(): void {
      if (closed) return;
      lastSignAt = clock.now();
      requestFlush(pauseFrom());
    },

    inAnswerTo<Given>(prompt: FinalPrompt | null, work: () => Given): Given {
      const before = answering;
      answering = prompt;
      try {
        return work();
      } finally {
        answering = before;
      }
    },

    callerInterrupted(cutOff: (id: UtteranceId) => boolean = () => true): void {
      if (closed) return;
      const now = clock.now();
      lastCallerSpeechAt = now;
      lastSignAt = now;
      const untouched = new Set<UtteranceId>();
      for (const id of [...outcomesThisTurn]) {
        if (!cutOff(id)) {
          untouched.add(id);
          continue;
        }
        const record = findSent(id);
        if (record === undefined || record.kept) continue;
        if (answerOf(id) === 'finished') continue;
        keep(record);
      }
      outcomesThisTurn = untouched;
      requestFlush(now + deps.quietMs);
    },

    setPaused(next: boolean): void {
      if (paused === next) return;
      paused = next;
      // Nothing was told of their voice meanwhile. That they speak as speech is resumed is a sign.
      if (!next && callerSpeaks()) lastSignAt = clock.now();
      requestFlush(clock.now());
    },

    confirmationOver(): void {
      if (closed) return;
      requestFlush(clock.now());
    },

    platformError(): UtteranceId | null {
      if (closed || endSent) return null;
      const record = history.findLast((sent) => !sent.aside);
      if (record === undefined) return null;
      if (record.gate) return record.id;
      const answer = answerOf(record.id);
      if (answer === 'finished' || answer === 'interrupted') return null;
      try {
        deps.refused?.(record.id);
      } catch {
        // A failing report never stops the call.
      }
      if (record.copy || record.requeued || record.priority === 'reading') return null;
      record.requeued = true;
      // What was queued after a question that the call asked back, a reading of the gate or an
      // answer to a key, must stay the last thing said, and not that question. So the copy of a
      // question back goes where the question stood, and every other copy behind what waits.
      const entry = enqueue(record.priority, record.render, {
        corrects: record.corrects,
        byItself: record.byItself,
        heldBack: record.heldBack,
        held: record.held,
        replaceKey: record.replaceKey,
        copy: true,
        asksBack: record.asksBack,
        replays: record.replays,
        ahead: record.askedBack,
      });
      log(
        'info',
        { event: 'speechQueuedAgain', priority: record.priority },
        'speech was queued again after a platform error',
      );
      requestFlush(entry.readyAt);
      return null;
    },

    lastLine: (): LastLine | null => lastLine,

    sendControl(message: OutboundRelayMessage): boolean {
      if (!canSend()) return false;
      try {
        return port.send(message);
      } catch {
        log('warn', { event: 'controlSendFailed' }, 'a control message was not sent');
        return false;
      }
    },

    finish(): void {
      if (finishing || closed) return;
      finishing = true;
      // Nothing is to follow the words that end the call, which are queued by now. So what stands behind
      // the answers goes ahead of those that were queued after it.
      for (const entry of entries.filter((one) => rankOf(one) === BEHIND_ANSWERS)) {
        entries.splice(entries.indexOf(entry), 1);
        insertBefore(
          entry,
          (waiting) => RANK[waiting.priority] >= RANK.answer && waiting.seq > entry.seq,
        );
      }
      requestFlush(clock.now());
    },

    close(): void {
      if (closed) return;
      closed = true;
      flushTimer?.cancel();
      flushTimer = null;
      entries = [];
      kept = [];
      outcomesThisTurn = new Set();
      try {
        unsubscribe();
      } catch {
        // The tracker is going away with the call.
      }
    },
  };
  return Object.freeze(queue);
}
