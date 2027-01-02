import { relayFrame } from './frames.js';

/*
 * What the platform reports about speech, played by the mock caller for whatever the server really
 * said. The events, their values, their order and about how far apart they come are those of live
 * calls, as in `fixtures/relay/speech/`. On every call whose log tells the values they were `on` and
 * `off`. `tokensPlayed` came mostly once for each sentence, as it ended, with the text just played; two
 * short sentences could share one, which is not played here. That one comes after a question mark that
 * another sentence follows shows only in the times of six answers, and in no log line. So the player
 * reports such a question by itself, or as one with the rest of its line when a test asks for that.
 */

/** How far apart the messages come, in milliseconds: for each, a time that is ordinary on live calls. */
export const SPEECH_SPACING_MS = Object.freeze({
  /** From the last line sent in silence to the event that speech begins. */
  opening: 270,
  /** From one sentence reported as played to the next. */
  sentence: 1_400,
  /** From a key to the event that speech stops. */
  keyToStop: 2,
  /** Between messages that come together: those of a cut-off, and those at the end of a prompt. */
  together: 1,
  /** How long the caller speaks. */
  callerSpeech: 800,
});

/** More sentences than any call says in one go: some 23 minutes of them. */
const MOST_SENTENCES = 1_000;

/** A run of letters: one word that a caller says. */
const WRITTEN_WORD = /\p{L}[\p{L}\p{M}'’]*/gu;
const DIGIT = /\p{N}/gu;

/**
 * How long after a moment of the call the words of an answer have to come at the earliest, so that
 * the call can tell that they were begun after it: 2,520 ms, and 600 ms more for each spoken word. A
 * digit counts as two words, because a number is written shorter than it is said: "121" is "one
 * hundred and twenty one". A yes needs no more than that. The first words after the link also need a
 * report, in time, that the caller began to speak.
 */
export function lateEnoughMs(text: string): number {
  const words = text.match(WRITTEN_WORD)?.length ?? 0;
  const digits = text.match(DIGIT)?.length ?? 0;
  return 2_520 + 600 * (words + 2 * digits);
}

/**
 * How long a caller waits after the moment before speaking, so that the words come late enough and
 * the report does not come within 2,520 ms of the caller's words before it. `speakingMs` is how long
 * the caller then speaks: at least as long as `SpeechPlayer.speak` takes, when nothing is given.
 */
export function waitToSpeakMs(
  text: string,
  speakingMs: number = SPEECH_SPACING_MS.callerSpeech,
): number {
  return Math.max(2_520, lateEnoughMs(text) - speakingMs);
}

export interface PlayOptions {
  /**
   * Lets this much time pass on the server's clock, and the server send what is due. With it the
   * messages come as far apart as SPEECH_SPACING_MS says. Without it they come one right after
   * another, and a server on a fake clock answers none of them meanwhile.
   */
  readonly pass?: (ms: number) => Promise<void> | void;
}

export interface PlayOutOptions extends PlayOptions {
  /**
   * True when the platform reports a question and the sentence after it in the same line as one piece,
   * when that sentence ends. It holds for speech that begins now. Default: false, each by itself.
   */
  readonly questionsWithNext?: boolean;
}

export interface CutWithKeyOptions extends PlayOptions {
  /**
   * When the server is let to answer the key, for a server on a fake clock: before the event that
   * the speech stopped, between that event and the interrupt, or after the interrupt. Live calls
   * have shown all three. The clock stands still until then. Default: `after-stop`.
   */
  readonly answered?: 'before-stop' | 'after-stop' | 'after-interrupt';
}

export interface CallerSpeechOptions extends PlayOptions {
  /**
   * True when the platform reports that the caller began to speak only as the speech has ended,
   * together with its words. Live calls have shown both. Default: false.
   */
  readonly reportedLate?: boolean;
}

/**
 * The platform's side of speech on one call. It keeps which lines the caller has heard. Lines sent
 * while others play are played with them, as on live calls. Every method resolves once the server
 * has handled what it sent, and rejects on a call that is closed.
 */
export interface SpeechPlayer {
  /** The lines the server has said that were neither played to their end here nor cut off. */
  unheard(): readonly string[];
  /**
   * Begins to play the unheard lines, and reports so many of their sentences as played. The speech
   * then goes on: end it with one of the calls below. The last sentence is only reported by `playOut`.
   */
  startPlaying(options?: PlayOutOptions & { readonly sentences?: number }): Promise<void>;
  /** Plays every unheard line to its end, lines that come meanwhile included. */
  playOut(options?: PlayOutOptions): Promise<void>;
  /** The caller presses one key while speech plays, which cuts it off. Begins to play it if need be. */
  cutWithKey(key: string, options?: CutWithKeyOptions): Promise<void>;
  /**
   * The caller speaks over the unheard lines and cuts them off. When they have not begun to play,
   * the platform reports no speech that stopped, only the interrupt.
   */
  cutByVoice(text: string, options?: PlayOptions): Promise<void>;
  /** As `cutByVoice` for a sound, such as a cough: it cuts the lines off, and no words come of it. */
  cutBySound(options?: PlayOptions): Promise<void>;
  /** The caller speaks, and nothing is cut off. */
  speak(text: string, options?: CallerSpeechOptions): Promise<void>;
}

export interface SpeechPlayerDeps {
  /** Every line the server has said, in order. */
  readonly lines: () => readonly string[];
  /** Sends one frame. Throws on a call that is closed. */
  readonly send: (frame: Readonly<Record<string, unknown>>) => void;
  /** Resolves once the server has handled what was sent, and what it said before that has come. */
  readonly sync: () => Promise<void>;
}

/** The sentences of a line. The platform reports each as played when it ends. */
export function sentencesOf(line: string): string[] {
  return line.split(/(?<=[.?!])\s+/u);
}

/** The same, with a question and the sentence after it as one piece. */
const withQuestionsJoined = (line: string): string[] => line.split(/(?<=[.!])\s+/u);

const callSpeaking = (state: 'on' | 'off') => relayFrame('callSpeaking', { state });
const callerSpeaking = (state: 'on' | 'off') => relayFrame('callerSpeaking', { state });
const speechPlayed = (text: string) => relayFrame('speechPlayed', { text });

export function createSpeechPlayer({ lines, send, sync }: SpeechPlayerDeps): SpeechPlayer {
  /** How many lines were played to their end or cut off. */
  let done = 0;
  /** The sentences reported as played since speech began; null in silence. */
  let played: string[] | null = null;
  /** How the lines of the speech that plays are reported in pieces. */
  let piecesOf = sentencesOf;

  const unheard = (): readonly string[] => lines().slice(done);
  /** The sentences still to be reported. */
  const waiting = (): string[] =>
    unheard()
      .flatMap(piecesOf)
      .slice(played?.length ?? 0);

  const wait = async (ms: number, { pass }: PlayOptions): Promise<void> => {
    if (pass === undefined) return;
    await sync();
    await pass(ms);
    await sync();
  };

  /** Speech begins, unless it has. What the server has said so far has come by then. */
  const begin = async (options: PlayOutOptions): Promise<void> => {
    await sync();
    if (played !== null) return;
    if (unheard().length === 0) throw new Error('There is no speech to play.');
    piecesOf = options.questionsWithNext === true ? withQuestionsJoined : sentencesOf;
    await wait(SPEECH_SPACING_MS.opening, options);
    send(callSpeaking('on'));
    played = [];
  };

  /** The next sentence is reported as played. */
  const report = async (options: PlayOptions): Promise<void> => {
    await wait(SPEECH_SPACING_MS.sentence, options);
    const [sentence = ''] = waiting();
    send(speechPlayed(sentence));
    played?.push(sentence);
  };

  /** Everything said so far is cut off now. Gives what is reported of it. */
  const cut = (): { readonly part: string; readonly spokenSoFar: string } => {
    const [sentence = ''] = waiting();
    const part = sentence.slice(0, Math.ceil(sentence.length / 2)).trimEnd();
    const spokenSoFar = played === null ? '' : [...played, part].join(' ');
    done = lines().length;
    played = null;
    return { part, spokenSoFar };
  };

  /** The caller is heard over the unheard lines, which are cut off, and falls silent again. */
  const cutByCaller = async (options: PlayOptions): Promise<void> => {
    await sync();
    if (unheard().length === 0) throw new Error('There is no speech to cut off.');
    const playing = played !== null;
    const { part, spokenSoFar } = cut();
    send(callerSpeaking('on'));
    await wait(SPEECH_SPACING_MS.together, options);
    if (playing) {
      send(callSpeaking('off'));
      send(speechPlayed(part));
    }
    send(relayFrame('interrupt', { spokenSoFar }));
    await wait(SPEECH_SPACING_MS.callerSpeech, options);
    send(callerSpeaking('off'));
  };

  return {
    unheard,
    async startPlaying({ sentences = 0, ...options } = {}) {
      await begin(options);
      for (let reported = 0; reported < sentences; reported += 1) {
        if (waiting().length < 2) throw new Error('The last sentence is reported by playOut only.');
        await report(options);
      }
      await sync();
    },
    async playOut(options = {}) {
      await begin(options);
      // A call that answers its own lines without end would otherwise hang the test on a fake clock.
      for (let sentence = 0; waiting().length > 0; sentence += 1) {
        if (sentence === MOST_SENTENCES) {
          throw new Error(
            `Still speaking after so many sentences. Said last: ${lines().at(-1) ?? ''}`,
          );
        }
        await report(options);
      }
      done = lines().length;
      played = null;
      send(callSpeaking('off'));
      await sync();
    },
    async cutWithKey(key, { answered = 'after-stop', ...options } = {}) {
      await begin(options);
      const { part, spokenSoFar } = cut();
      const still = answered === 'after-interrupt';
      send(relayFrame('dtmf', { digit: key }));
      if (answered === 'before-stop') await wait(SPEECH_SPACING_MS.keyToStop, options);
      send(callSpeaking('off'));
      if (!still) await wait(SPEECH_SPACING_MS.together, options);
      send(speechPlayed(part));
      if (!still) await wait(SPEECH_SPACING_MS.together, options);
      send(relayFrame('interrupt', { spokenSoFar }));
      await wait(SPEECH_SPACING_MS.together, options);
      await sync();
    },
    async cutByVoice(text, options = {}) {
      await cutByCaller(options);
      await wait(SPEECH_SPACING_MS.together, options);
      send(relayFrame('promptFinal', { text }));
      await sync();
    },
    async cutBySound(options = {}) {
      await cutByCaller(options);
      await sync();
    },
    async speak(text, { reportedLate = false, ...options } = {}) {
      send(callerSpeaking('on'));
      const { together, callerSpeech } = SPEECH_SPACING_MS;
      await wait(reportedLate ? together : callerSpeech, options);
      send(callerSpeaking('off'));
      await wait(together, options);
      send(relayFrame('promptFinal', { text }));
      await sync();
    },
  };
}
