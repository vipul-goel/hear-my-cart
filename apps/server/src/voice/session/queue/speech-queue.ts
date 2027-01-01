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
 *   after a platform error, stands where that question stood (`platformError`);
 * - its coalescing window, when it has a coalescing key;
 * - for an alert: caller speech, the quiet window after it, pause mode, and an interrupted
 *   outcome still waiting to be said again;
 * - for a line of the reading of the bill (`reading`): the same but for pause mode, and a
 *   confirmation that is pending, or a consent gate that cannot say whether one is
 *   (`SpeechQueueDeps.confirmationWaits`). An alert that pause mode holds does not keep it back;
 * - the call not having started yet.
 *
 * The hold for a confirmation is what keeps the reading out of the time between a question and its
 * yes, so it rests on nothing that the flow does. The gate is asked as the line is about to be
 * worded, and once more when it has its words: no code of the flow runs between that and the socket.
 * A confirmation is pending from the moment its readback is queued, before that is sent, so a line
 * of the reading can go right before a question and never after it. A line held stays in the queue,
 * and goes, worded anew, once the session says that the confirmation is over (`confirmationOver`).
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

const RANK: Readonly<Record<SpeechPriority, number>> = Object.freeze({
  safety: 0,
  outcome: 1,
  answer: 2,
  alert: 3,
  reading: 4,
});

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
   * Whether the consent gate has a confirmation pending now: no line of the reading is sent while it
   * has. Asked each time such a line could go, and one that throws counts as yes. Left out, as on a
   * queue without a gate, nothing is pending.
   */
  readonly confirmationWaits?: () => boolean;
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
  /** Whether it is a question that the call itself has asked back (`Utterance.asksBack`). */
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
   * The pending confirmation was consented to or has ended: a line of the reading that waited for it
   * may go now. It is sent no sooner than everything that the flow queues in answer to that. Asked
   * without need it changes nothing, since the gate is asked again before such a line goes.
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
   * the flow words it anew.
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
   * cut short, then the platform's `end` message. Nothing is sent after that. Idempotent.
   */
  finish(): void;
  /** The call is over: everything waiting is dropped, every timer stops, nothing is sent. */
  close(): void;
}

interface Entry {
  readonly id: UtteranceId;
  readonly seq: number;
  readonly priority: SpeechPriority;
  readonly render: () => string;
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
  /** True for a question the call itself asks back (`Utterance.asksBack`), and for a copy of one. */
  readonly asksBack: boolean;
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
  readonly replaceKey: string | undefined;
  readonly gate: boolean;
  readonly copy: boolean;
  readonly aside: boolean;
  readonly asksBack: boolean;
  readonly replays: number;
  requeued: boolean;
  kept: boolean;
}

interface KeptOutcome {
  readonly render: () => string;
  readonly replays: number;
}

function isPriority(value: unknown): value is SpeechPriority {
  return (
    typeof value === 'string' &&
    (value === 'reading' || (SPEECH_PRIORITIES as readonly string[]).includes(value))
  );
}

/** What nobody has to hear before a call ends: it is dropped as the call is being ended. */
const isOptional = (entry: Entry): boolean =>
  entry.priority === 'alert' || entry.priority === 'reading';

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

  /** Waiting entries, sorted by priority and then by the order they were queued. */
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
  let lastCallerSpeechAt: number | null = null;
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

  const insert = (entry: Entry): void => {
    let index = entries.length;
    while (index > 0) {
      const before = entries[index - 1];
      if (before === undefined || RANK[before.priority] <= RANK[entry.priority]) break;
      index -= 1;
    }
    entries.splice(index, 0, entry);
  };

  /**
   * Puts an entry where the line it copies stood: ahead of every waiting one of its own priority,
   * and behind those of a higher one. A line is sent before every line of its priority that is
   * queued after it, so each of those was queued after the line that is copied.
   */
  const insertAhead = (entry: Entry): void => {
    const index = entries.findIndex((waiting) => RANK[waiting.priority] >= RANK[entry.priority]);
    entries.splice(index === -1 ? entries.length : index, 0, entry);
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
      readonly asksBack?: boolean;
      readonly replays?: number;
      readonly verifiedAt?: number;
      /** Queued ahead of what waits at its priority (`insertAhead`), and not behind it. */
      readonly ahead?: boolean;
    } = {},
  ): Entry => {
    const now = clock.now();
    const aside = extra.aside === true;
    const answers = !aside && (priority === 'answer' || priority === 'outcome');
    const entry: Entry = {
      id: nextId() as UtteranceId,
      seq: nextSeq,
      priority,
      render,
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
    for (const outcome of waiting) {
      enqueue('outcome', outcome.render, { replays: outcome.replays });
    }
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
    kept.push({ render: record.render, replays: record.replays + 1 });
  };

  const remember = (record: SentRecord): void => {
    history.push(record);
    if (history.length > SENT_HISTORY) history.shift();
  };

  const findSent = (id: UtteranceId): SentRecord | undefined =>
    history.find((record) => record.id === id);

  /** Whether a confirmation is pending, or cannot be told not to be: then nothing is read out. */
  const confirmationWaits = (): boolean => {
    try {
      return deps.confirmationWaits?.() ?? false;
    } catch {
      return true;
    }
  };

  /** True for a line of the reading while a confirmation is pending. */
  const heldByGate = (entry: Entry): boolean => entry.priority === 'reading' && confirmationWaits();

  /** Holds that only time can lift, as the clock time they lift at; null when time cannot. */
  const eligibleAt = (entry: Entry): number | null => {
    if (finishing) return Number.NEGATIVE_INFINITY;
    if (!isOptional(entry)) return entry.readyAt;
    if (kept.length > 0 || heldByGate(entry)) return null;
    return Math.max(entry.readyAt, quietFrom());
  };

  /**
   * The entry to send next, which everything behind it waits for: the first one that pause mode does
   * not hold. It holds alerts alone, and only a line of the reading can stand behind those.
   */
  const nextUp = (): Entry | undefined =>
    entries.find((entry) => finishing || !paused || entry.priority !== 'alert');

  type Transmitted = 'sent' | 'dropped' | 'refused' | 'held';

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
      // A line of the reading gives no words once nothing is left to tell: that is no fault.
      if (text !== '' || entry.priority !== 'reading') {
        log(
          'warn',
          { event: 'speechRenderEmpty', priority: entry.priority },
          'speech rendered empty',
        );
      }
      return 'dropped';
    }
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
      lastLine = Object.freeze({ id: entry.id, sentAt, asksBack: entry.asksBack });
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
      replaceKey: entry.replaceKey,
      gate: entry.gate,
      copy: entry.copy,
      aside: entry.aside,
      asksBack: entry.asksBack,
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

  /** The earliest clock time at which a flush could send something more, or null. */
  const nextWake = (now: number): number | null => {
    let wake: number | null = null;
    const consider = (at: number | null): void => {
      if (at === null || at <= now) return;
      wake = wake === null ? at : Math.min(wake, at);
    };
    if (kept.length > 0) consider(quietFrom());
    const head = nextUp();
    if (head !== undefined) consider(eligibleAt(head));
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
    if (kept.length > 0 && (finishing || now >= quietFrom())) releaseKept();
    if (finishing) entries = entries.filter((entry) => !isOptional(entry));

    for (let head = nextUp(); head !== undefined; head = nextUp()) {
      const at = eligibleAt(head);
      if (at === null || at > now) break;
      const place = entries.indexOf(head);
      entries.splice(place, 1);
      const transmitted = transmit(head);
      if (transmitted === 'refused') {
        // The socket is not open: nothing more can be sent, so nothing is retried.
        entries.splice(place, 0, head);
        return;
      }
      if (transmitted === 'held') {
        // It is worded anew once the confirmation is over. Everything else goes before it.
        insertAhead(head);
        break;
      }
      if (!canSend()) return;
    }

    if (finishing && entries.length === 0 && kept.length === 0) {
      sendEnd();
      return;
    }
    const wake = nextWake(now);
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
      const entry = enqueue(priority, utterance.render, {
        coalesceKey,
        replaceKey,
        gate: options.gate === true,
        aside,
        asksFor: options.asksFor,
        asksBack: utterance.asksBack === true,
        verifiedAt: utterance.verifiedAt,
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
      if (final) outcomesThisTurn = new Set();
      requestFlush(now + deps.quietMs);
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
        replaceKey: record.replaceKey,
        copy: true,
        asksBack: record.asksBack,
        replays: record.replays,
        ahead: record.asksBack,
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
