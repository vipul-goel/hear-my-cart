import type { ObservedShape, RelayCallMessage, RelayInfo } from '../../twilio/types.js';
import { logViewOf, speechEventOf } from '../../twilio/messages/index.js';
import type {
  CreateEventPlaybackTracker,
  EventPlaybackTracker,
  PlaybackAnswer,
  SentUtterance,
  UtteranceId,
} from '../types.js';
import { createCallerSpeech } from './caller-speech.js';
import { PLAYED_TEXTS, comparePlayed, putTogether, type PlayedTexts } from './played-text.js';
import { createChangeListeners, createShapeRecorder } from './shapes.js';

/*
 * The tracker that judges playback from the platform's events about speech.
 *
 * Live calls have shown the order of those events (docs/TRD.md, section 20). What the call says is
 * played in stretches. A stretch opens with `agentSpeaking` on, `tokensPlayed` comes as each piece
 * has been played, and `agentSpeaking` off closes it. Lines sent close together, or while another
 * one plays, are played in one stretch.
 * - A stretch that ends by itself closes directly after its last `tokensPlayed`.
 * - A stretch that is cut off, by a key or by the caller's voice, closes first; then come one more
 *   `tokensPlayed` and an `interrupt`.
 * - Lines that the caller's voice cuts off before any of them was heard never open: only the
 *   `interrupt` comes, while the caller is speaking.
 * There were nine live calls. On the six whose logs tell the values, the speaking events always said
 * `on` or `off`. `tokensPlayed` held the text just played, and came mostly once for each sentence, as
 * that sentence ended; two short sentences could share one. On the two calls of 31 December 2026 the
 * times of six answers show that the question was reported by itself when another sentence followed
 * it; no log line says so, and the platform's message reference describes none of it. An answer that
 * would rest on any other value is `unknown`, as with the fail-closed tracker.
 *
 * The answers, the same for every line of a stretch:
 * - `finished`: the stretch opened, reported pieces, and closed by itself, with no key, `interrupt`,
 *   platform error or unknown event in it, and the pieces together are exactly the lines sent for it
 *   (`comparePlayed`);
 * - `interrupted`: the stretch was cut off, and the pieces together are a beginning of the lines sent
 *   for it; or the lines were cut off before they opened. It says that the stretch as a whole was not
 *   heard to its end, not where in it the cut came;
 * - `unknown`: everything else, and as long as it plays.
 *
 * Anything missing, repeated or out of its order makes the lines of that stretch `unknown` for good.
 * Lines sent later are judged by their own stretch. The texts of the lines that became `unknown` and
 * may still be played are kept until then, so that hearing one of them is never taken for a later
 * line with the same words.
 *
 * A key divides what was sent before it from what is sent after it. Lines sent after a key that came
 * in a stretch wait for the next one, and the stretch with the key in it is never `finished`, also
 * when the key came between the last `tokensPlayed` and the closing event. So a key that comes
 * before the closing event has always found the answer `unknown`, and one that comes right after it
 * finds the consent gate's guard window running.
 *
 * What follows a stretch that closed by itself can show that this may not have been its end. Until the
 * next stretch opens with something to play, its lines are therefore `unknown` again, for good, after
 * - `agentSpeaking` off or `tokensPlayed` while nothing plays, or `agentSpeaking` on with nothing to
 *   play;
 * - one of these two events in a form that cannot be read;
 * - an event or a message that the tracker does not know or cannot read, or a platform error;
 * - an `interrupt`, unless it cut off lines sent since that had not opened.
 * The listeners are told of that as of the answer before. The consent gate, once armed, does not act
 * on it at once: it asks for the answer again at a key, and then sends nothing. The opening of lines
 * sent since takes nothing back, and nor does anything the caller does: a key, a prompt or
 * `clientSpeaking`. The answer `interrupted` is never taken back.
 *
 * Of a line that is `finished` it can also be asked when a beginning of its text had been played
 * (`playedUpTo`), such as the question that a message begins with. That is known only when some of the
 * first pieces of the stretch, put together, are exactly the lines before it in that stretch and this
 * beginning: then it is the time at which the last of these pieces was reported. That the platform
 * reports a piece no sooner than its sound is over is assumed. The time is never worked out from how
 * long speech takes. It is not known when pieces end elsewhere, when one piece holds the beginning and
 * more, and when an earlier line may have been played in the stretch, since then the pieces can be put
 * to the lines in more than one way. It goes with the answer: once `finished` is taken back, nothing
 * is known of any part of the line.
 *
 * Of a line that has no answer it can be asked whether it is certainly still to be heard, or being
 * heard now (`stillToBeHeard`). That is so in two cases:
 * - it belongs to the stretch that plays, which opened in its order and in which nothing has been out
 *   of place: no key, also none while its lines waited, no closing event, and only pieces that fit the
 *   lines sent for it;
 * - it waits while nothing plays, and nothing that came while it waited leaves it open whether it was
 *   played or cut off (`lostSight`). A closing event, an event that cannot be read or is not known,
 *   and a key leave that open. So does the end of the stretch before it, when that was not seen in its
 *   order, or when a key came in it and the lines sent after the key may have been played in it.
 * What was left open for a line while it waited stays so once its stretch has opened, but not for the
 * lines that are sent into that stretch later. Texts of earlier lines that may still be played leave
 * nothing open: they are played before the line, and it is still to come. A line that is given its
 * answer, `unknown` for good among them, is no longer one of these. No answer and no log line goes by
 * any of this.
 *
 * Every event message with a new shape gives one log line with names only, and every group of lines
 * that is judged together gives one with the answer and a fixed word for the reason
 * (`PLAYBACK_REASONS`). An answer taken back gives one more, with the reason for that. No line holds a
 * text, a value or a key.
 */

export const PLAYBACK_REASONS = [
  ...PLAYED_TEXTS,
  'cutOff',
  'cutBeforeAudio',
  'key',
  'interrupt',
  'platformError',
  'order',
  'value',
  'fields',
  'otherEvent',
] as const;
/**
 * Why the tracker gave an answer, or took one back.
 * - `finished` has the one reason `played`;
 * - `interrupted` has `cutOff`, or `cutBeforeAudio` for lines that never opened;
 * - `unknown` has one of the others: the texts did not match (`PlayedTexts`); a `key`, an `interrupt`,
 *   a `platformError` or an unknown event (`otherEvent`) came where it leaves doubt; an event was
 *   missing, repeated or out of its `order`; or an event had another `value` than expected, or other
 *   `fields`. So has an answer taken back, but never for the texts or a key.
 */
export type PlaybackReason = (typeof PLAYBACK_REASONS)[number];

/** A text reported as played while a stretch was open. */
interface Piece {
  readonly text: string;
  /** When that was reported, by the server's clock. */
  readonly at: number;
}

/** What is played in one go, from the event that opens it to the one that closes it. */
interface Stretch {
  /** The lines that waited when it opened, oldest first. */
  readonly opened: readonly SentUtterance[];
  /** The lines sent while it played, before any key in it: they are played in it as well. */
  readonly joined: SentUtterance[];
  /** Texts of earlier lines, already `unknown`, that may be played in it first. */
  readonly earlier: readonly string[];
  /** What was reported as played in it, in order. */
  readonly played: Piece[];
  /** Whether a key came while the lines it opened with waited for their first audio. */
  readonly keyBefore: boolean;
  /** Whether a key came while it played. */
  key: boolean;
  /** The first thing that was out of place in it. */
  doubt: PlaybackReason | null;
  /** Whether the message directly before was a `tokensPlayed` of it. */
  justPlayed: boolean;
  /**
   * Null while it plays. Once it has closed in a way that may be a cut-off: the texts reported as
   * played since.
   */
  playedSinceClose: string[] | null;
  /**
   * Whether a piece came in it that does not fit the lines sent by then (`fitsSoFar`). It is kept for
   * `stillToBeHeard` alone: the answer goes by all the pieces, once the stretch is over.
   */
  misfit: boolean;
}

/** What the texts of a stretch that was cut off can show: that a part of it was played, or all. */
const CUT_SHORT: readonly PlayedTexts[] = ['textShorter', 'sameWords', 'played'];

const textsOf = (parts: readonly { readonly text: string }[]): string[] =>
  parts.map(({ text }) => text);

const linesOf = (stretch: Stretch): readonly SentUtterance[] => [
  ...stretch.opened,
  ...stretch.joined,
];

/** What the texts reported in a stretch so far show about the lines sent for it. */
const heardIn = (stretch: Stretch): PlayedTexts =>
  comparePlayed(
    [...textsOf(stretch.played), ...(stretch.playedSinceClose ?? [])],
    textsOf(linesOf(stretch)),
    stretch.earlier,
  );

/**
 * The texts that may still be played once a stretch has closed. Whatever was sent before it opened
 * has had its turn. A line sent while it played may have been on its way as it closed, unless
 * everything was played.
 */
const toComeAfter = (stretch: Stretch): readonly string[] =>
  heardIn(stretch) === 'played' ? [] : textsOf(stretch.joined);

/**
 * Of texts that were to be played in a stretch, those that may still come when it was left without
 * being seen to close: all of them, or all but the first when what was heard fits its beginning.
 */
const toComeWithin = (stretch: Stretch, texts: readonly string[]): readonly string[] => {
  const heard = putTogether(textsOf(stretch.played));
  const first = putTogether(texts.slice(0, 1));
  const begun = heard !== '' && (first.startsWith(heard) || heard.startsWith(first));
  return begun ? texts.slice(1) : texts;
};

/**
 * Whether what was reported as played in a stretch so far can be the beginning of what is to be played
 * in it: of the lines sent for it, after any of the texts of earlier lines that may come first.
 */
const fitsSoFar = (stretch: Stretch): boolean => {
  const heard = putTogether(textsOf(stretch.played));
  /** What earlier lines that were played to their end can account for. */
  const beginnings = new Set(['']);
  for (const line of stretch.earlier) {
    for (const beginning of [...beginnings]) {
      const longer = putTogether([beginning, line]);
      if (longer.startsWith(heard)) return true;
      if (heard.startsWith(longer)) beginnings.add(longer);
    }
  }
  const lines = textsOf(linesOf(stretch));
  return [...beginnings].some((beginning) => putTogether([beginning, ...lines]).startsWith(heard));
};

/** Whether a stretch plays, with nothing in it that leaves a doubt about any of its lines so far. */
const playsUndisturbed = (stretch: Stretch): boolean =>
  stretch.playedSinceClose === null &&
  stretch.doubt === null &&
  !stretch.key &&
  !stretch.keyBefore &&
  !stretch.misfit;

/**
 * When this beginning of a line had been played in a stretch that was played to its end, or null when
 * that is not known. When several numbers of first pieces give the same text, as with an empty piece,
 * the last of them counts.
 */
const playedIn = (stretch: Stretch, id: UtteranceId, beginning: string): number | null => {
  if (stretch.earlier.length > 0 || putTogether([beginning]) === '') return null;
  const lines = linesOf(stretch);
  const place = lines.findIndex((line) => line.id === id);
  if (lines[place]?.text.startsWith(beginning) !== true) return null;
  const upToIt = putTogether([...textsOf(lines.slice(0, place)), beginning]);
  const count = stretch.played.findLastIndex(
    (_, last) => putTogether(textsOf(stretch.played.slice(0, last + 1))) === upToIt,
  );
  return stretch.played[count]?.at ?? null;
};

export const createEventPlaybackTracker: CreateEventPlaybackTracker = (
  deps,
): EventPlaybackTracker => {
  const shapes = createShapeRecorder();
  const listeners = createChangeListeners();
  const callerSpeech = createCallerSpeech(deps.clock);
  const reported = new Set<UtteranceId>();
  const settled = new Map<UtteranceId, Exclude<PlaybackAnswer, 'unknown' | 'not-finished'>>();
  /** For each line whose answer is `finished` now, the stretch it was played in. */
  const playedToEnd = new Map<UtteranceId, Stretch>();

  /** Lines sent that no stretch has opened with yet, oldest first. */
  let waiting: SentUtterance[] = [];
  /** Whether a key came while any of them waited. */
  let keyWhileWaiting = false;
  let stretch: Stretch | null = null;
  /** The lines judged `finished` last, while that can still be taken back. Empty while one plays. */
  let ended: readonly SentUtterance[] = [];
  /** Texts of lines that became `unknown` and may still be played, oldest first. */
  let earlier: readonly string[] = [];
  /**
   * Lines of which something that came while they waited has left it open whether they were played or
   * cut off. It is kept for `stillToBeHeard` alone: nothing that gives an answer or a log line reads it.
   */
  const lostSight = new Set<UtteranceId>();
  const loseSightOfWaiting = (): void => {
    for (const { id } of waiting) lostSight.add(id);
  };

  const log = (level: 'info' | 'warn', fields: object, message: string): void => {
    try {
      deps.logger[level](fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  /**
   * Tells the listeners that the answer for these lines has changed. The tracker's own state is up to
   * date before this is called, since a listener may ask at once.
   */
  const tell = (lines: readonly SentUtterance[]): void => {
    for (const { id } of lines) {
      try {
        listeners.notify(id);
      } catch {
        log('warn', { event: 'playbackListenerFailed' }, 'a playback listener failed');
      }
    }
  };

  /**
   * Gives lines that were played, cut off or spoiled together their answer. No line is ever judged a
   * second time.
   */
  const judge = (
    lines: readonly SentUtterance[],
    answer: Exclude<PlaybackAnswer, 'not-finished'>,
    reason: PlaybackReason,
  ): void => {
    const last = lines.at(-1);
    if (last === undefined) return;
    if (answer !== 'unknown') for (const { id } of lines) settled.set(id, answer);
    // One line for all of them, with the ID of the one sent last.
    log(
      'info',
      { event: 'playbackJudged', sentId: last.id, answer, reason },
      'the playback of sent speech was judged',
    );
    if (answer !== 'unknown') tell(lines);
  };

  /** The end of the stretch judged `finished` last is in doubt: its lines are `unknown` again. */
  const takeBack = (reason: PlaybackReason): void => {
    const lines = ended;
    const last = lines.at(-1);
    if (last === undefined) return;
    ended = [];
    for (const { id } of lines) {
      settled.delete(id);
      playedToEnd.delete(id);
    }
    log(
      'info',
      { event: 'playbackTakenBack', sentId: last.id, answer: 'unknown', reason },
      'the end of sent speech is in doubt again',
    );
    tell(lines);
  };

  /** Something is out of place: in the stretch that plays or, when none does, after the last one. */
  const doubt = (reason: PlaybackReason): void => {
    if (stretch !== null) {
      stretch.doubt ??= reason;
      return;
    }
    // First, since a listener that is told of the lines taken back may ask about those that wait.
    loseSightOfWaiting();
    takeBack(reason);
  };

  const takeWaiting = (): readonly SentUtterance[] => {
    const lines = waiting;
    waiting = [];
    keyWhileWaiting = false;
    return lines;
  };

  /**
   * A stretch begins, with the lines waiting. One with nothing to play is out of place itself. Only one
   * in its place leaves the end of the stretch before it beyond doubt.
   */
  const open = (reason: PlaybackReason | null): Stretch => {
    const keyBefore = keyWhileWaiting;
    const opened = takeWaiting();
    const nothing = opened.length === 0 && earlier.length === 0;
    const opening: Stretch = {
      opened,
      joined: [],
      earlier,
      played: [],
      keyBefore,
      key: false,
      doubt: reason ?? (nothing ? 'order' : null),
      justPlayed: false,
      playedSinceClose: null,
      misfit: false,
    };
    earlier = [];
    stretch = opening;
    if (opening.doubt === null) ended = [];
    else takeBack(opening.doubt);
    return opening;
  };

  /**
   * The stretch is over. `mayCome` are the texts that may still be played, to be kept ahead of those
   * that became `unknown` while it played.
   */
  const leave = (mayCome: readonly string[]): void => {
    stretch = null;
    earlier = [...mayCome, ...earlier];
  };

  /** `agentSpeaking` on. */
  const speechBegan = (): void => {
    const last = stretch;
    if (last === null) {
      open(null);
      return;
    }
    if (last.playedSinceClose !== null) {
      // It closed, neither by itself nor with everything that follows a cut-off. With no key in it, the
      // lines that wait were sent after its closing event, so they were not played in it.
      if (last.key || last.doubt !== null) loseSightOfWaiting();
      leave(toComeAfter(last));
      open(null);
      judge(linesOf(last), 'unknown', last.doubt ?? (last.key ? 'key' : 'order'));
      return;
    }
    // Its closing was never seen, or its opening came twice. Lines sent while it played, before any
    // key in it, may be the ones that begin now.
    const moving = last.key ? [] : last.joined;
    const staying = last.key ? linesOf(last) : last.opened;
    leave(toComeWithin(last, [...last.earlier, ...textsOf(staying)]));
    waiting = [...moving, ...waiting];
    // Or they were played before, in the stretch whose closing was not seen.
    loseSightOfWaiting();
    open(null);
    judge(staying, 'unknown', last.doubt ?? 'order');
  };

  /** `agentSpeaking` off. `directly`: the message before it was a `tokensPlayed`. */
  const speechStopped = (directly: boolean): void => {
    const last = stretch;
    if (last === null || last.playedSinceClose !== null) {
      // While nothing plays it says nothing about lines that have not begun.
      doubt('order');
      return;
    }
    if (!directly || last.key) {
      // It may have been cut off: then one more `tokensPlayed` and an `interrupt` follow.
      last.playedSinceClose = [];
      return;
    }
    const lines = linesOf(last);
    const reason = last.doubt ?? heardIn(last);
    leave(toComeAfter(last));
    if (reason === 'played') {
      ended = lines;
      for (const { id } of lines) playedToEnd.set(id, last);
    }
    judge(lines, reason === 'played' ? 'finished' : 'unknown', reason);
  };

  /** An `agentSpeaking` that cannot be read: speech has begun or stopped, and which is not known. */
  const speechChanged = (reason: PlaybackReason): void => {
    const last = stretch;
    if (last === null) {
      const lines = takeWaiting();
      earlier = [...earlier, ...textsOf(lines)];
      doubt(reason);
      judge(lines, 'unknown', reason);
      return;
    }
    loseSightOfWaiting();
    leave(
      last.playedSinceClose === null
        ? [
            ...toComeWithin(last, [...last.earlier, ...textsOf(last.opened)]),
            ...textsOf(last.joined),
          ]
        : toComeAfter(last),
    );
    judge(linesOf(last), 'unknown', reason);
  };

  /** `tokensPlayed`, with its text, or with the reason why it cannot be read. */
  const piecePlayed = (
    piece: { readonly text: string } | { readonly why: PlaybackReason },
  ): void => {
    // Without a stretch, speech is heard whose opening was not seen.
    const current = stretch ?? open('why' in piece ? piece.why : 'order');
    if ('why' in piece) current.doubt ??= piece.why;
    if (current.playedSinceClose !== null) {
      current.playedSinceClose.push('text' in piece ? piece.text : '');
      if (current.playedSinceClose.length > 1) current.doubt ??= 'order';
      return;
    }
    if ('text' in piece) current.played.push({ text: piece.text, at: deps.clock.now() });
    current.misfit ||= !fitsSoFar(current);
    current.justPlayed = true;
  };

  const interrupted = (): void => {
    const last = stretch;
    if (last === null) {
      // It cut off the lines that wait, if the caller is speaking and it can be no key's doing. When
      // that is not known, it may as well be about the stretch before them.
      const cut = waiting.length > 0 && callerSpeech.speaking() && !keyWhileWaiting;
      const lines = takeWaiting();
      earlier = cut ? [] : [...earlier, ...textsOf(lines)];
      if (!cut) doubt('interrupt');
      judge(lines, cut ? 'interrupted' : 'unknown', cut ? 'cutBeforeAudio' : 'interrupt');
      return;
    }
    if (last.playedSinceClose === null) {
      doubt('interrupt');
      return;
    }
    const lines = linesOf(last);
    const heard = heardIn(last);
    const amiss: PlaybackReason | null =
      last.doubt ??
      (last.playedSinceClose.length === 0 ? 'order' : CUT_SHORT.includes(heard) ? null : heard);
    // Lines sent since the key or the closing event wait. They are certainly untouched only when a key
    // cut the stretch off before it came to the end of its own lines: otherwise they may have begun in
    // it, or it may be the caller's voice that cut it off, and them as well.
    const byKey = last.key && !callerSpeech.speaking();
    if (amiss !== null || !byKey || heard !== 'textShorter') loseSightOfWaiting();
    if (amiss !== null) {
      leave(toComeAfter(last));
      judge(lines, 'unknown', amiss);
      return;
    }
    if (last.keyBefore && last.played.length === 0) {
      // Cut off as it opened, with a key among its lines while they waited: if the key did it, the
      // lines sent after the key are still to come.
      loseSightOfWaiting();
      leave(textsOf(lines));
      judge(lines, 'unknown', 'key');
      return;
    }
    leave([]);
    judge(lines, 'interrupted', 'cutOff');
  };

  const keyPressed = (): void => {
    if (stretch?.playedSinceClose === null) stretch.key = true;
    if (waiting.length > 0) keyWhileWaiting = true;
  };

  /** The platform refused something. Which line it was is not said. */
  const errorReported = (): void => {
    const lines = takeWaiting();
    earlier = [...earlier, ...textsOf(lines)];
    doubt('platformError');
    judge(lines, 'unknown', 'platformError');
  };

  const eventReported = (message: RelayInfo, directly: boolean): void => {
    const event = speechEventOf(message);
    if (event === null) {
      doubt('otherEvent');
    } else if (event.name === 'clientSpeaking') {
      // The caller's speech may be what cuts a stretch off. One that has ended it does not touch, but
      // the lines that wait may be what it cuts off.
      if (event.kind === 'unreadable') {
        if (stretch === null) loseSightOfWaiting();
        else doubt(event.why);
      }
    } else if (event.name === 'tokensPlayed') {
      piecePlayed(event);
    } else if (event.kind === 'unreadable') {
      speechChanged(event.why);
    } else if (event.state === 'on') {
      speechBegan();
    } else {
      speechStopped(directly);
    }
  };

  const hear = (message: RelayCallMessage): void => {
    const directly = stretch?.justPlayed === true;
    if (stretch !== null) stretch.justPlayed = false;
    callerSpeech.observe(message);
    switch (message.type) {
      case 'info':
        eventReported(message, directly);
        return;
      case 'dtmf':
        keyPressed();
        return;
      case 'interrupt':
        interrupted();
        return;
      case 'error':
        errorReported();
        return;
      case 'prompt':
        // The caller's words, over speech that goes on: that alone leaves no doubt about it.
        return;
      default:
        doubt('otherEvent');
    }
  };

  return Object.freeze({
    variant: 'event',
    utteranceSent(utterance: SentUtterance): void {
      if (reported.has(utterance.id)) return;
      reported.add(utterance.id);
      const current = stretch;
      if (current?.playedSinceClose === null && !current.key) current.joined.push(utterance);
      else waiting.push(utterance);
    },
    observe(message: RelayCallMessage): void {
      try {
        if (shapes.record(message)) {
          log(
            'info',
            { event: 'playbackEventShape', ...logViewOf(message) },
            'a new playback event shape was seen',
          );
        }
        hear(message);
      } catch {
        log('warn', { event: 'playbackEventUnread' }, 'a playback event could not be read');
        doubt('otherEvent');
      }
    },
    answer: (id: UtteranceId): PlaybackAnswer => settled.get(id) ?? 'unknown',
    playedUpTo(id: UtteranceId, beginning: string): number | null {
      const last = playedToEnd.get(id);
      return last === undefined ? null : playedIn(last, id, beginning);
    },
    stillToBeHeard(id: UtteranceId): boolean {
      // A line that was given its answer neither waits nor belongs to the stretch that plays.
      const among = (lines: readonly SentUtterance[]): boolean =>
        lines.some((line) => line.id === id);
      if (lostSight.has(id)) return false;
      if (stretch === null) return !keyWhileWaiting && among(waiting);
      return playsUndisturbed(stretch) && among(linesOf(stretch));
    },
    onChange: (listener: (id: UtteranceId) => void): (() => void) => listeners.add(listener),
    observedShapes: (): readonly ObservedShape[] => shapes.list(),
    callerSpeechStartedAt: (): number | null => callerSpeech.startedAt(),
  });
};
