import type { Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

/*
 * How the terminal shows what the agent says. One line of the agent is one whole utterance. It is
 * shown sentence by sentence at reading pace: each sentence is printed at the end of the time it
 * takes, and every sentence but the last says that more is to come. So the last sentence is on the
 * screen exactly when the utterance is finished, and only then is the line reported as shown.
 * Lines are shown one after another, in the order they came.
 */

/** How long one word takes at reading pace, in milliseconds. */
export const READING_MS_PER_WORD = 160;
/** The least time a sentence takes, in milliseconds. */
export const MIN_SENTENCE_MS = 400;
/** The end of a printed sentence that is not the last of its line. */
export const MORE_MARK = ' (more)';

/** A sentence end, with the quote or bracket that closes it, followed by space. */
const SENTENCE_BREAK = /(?<=[.!?]["'”’)\]]?)\s+/u;

/** The sentences of a line, each on one line of text. There is always at least one. */
export function splitSentences(text: string): readonly string[] {
  return text
    .trim()
    .split(SENTENCE_BREAK)
    .map((sentence) => sentence.replace(/\s+/gu, ' '));
}

/** How long a sentence takes at reading pace, in milliseconds. */
export function readingTimeMs(sentence: string): number {
  const words = sentence.split(/\s+/u).filter((word) => word.length > 0).length;
  return Math.max(MIN_SENTENCE_MS, words * READING_MS_PER_WORD);
}

export interface LineShowerDeps {
  readonly scheduler: Scheduler;
  /** Prints one sentence. */
  readonly print: (sentence: string) => void;
  /** Told once for each line, right after its last sentence was printed. */
  readonly shown: (line: number) => void;
}

export interface LineShower {
  /** True while a line is not yet shown to its end. */
  readonly busy: boolean;
  /** Shows a line after every line that came before it. */
  show(line: number, text: string): void;
  /** Shows nothing more, reports nothing more and leaves no timer. */
  stop(): void;
}

interface WaitingSentence {
  readonly text: string;
  /** The number of the line this sentence ends, or null when more of the line follows. */
  readonly ends: number | null;
}

export function createLineShower(deps: LineShowerDeps): LineShower {
  const waiting: WaitingSentence[] = [];
  let timer: TimerHandle | null = null;
  let stopped = false;

  const next = (): void => {
    const sentence = waiting[0];
    if (stopped || timer !== null || sentence === undefined) return;
    timer = deps.scheduler.schedule(readingTimeMs(sentence.text), () => {
      timer = null;
      waiting.shift();
      deps.print(sentence.ends === null ? `${sentence.text}${MORE_MARK}` : sentence.text);
      if (sentence.ends !== null) deps.shown(sentence.ends);
      next();
    });
  };

  return Object.freeze({
    get busy(): boolean {
      return waiting.length > 0;
    },
    show(line: number, text: string): void {
      if (stopped) return;
      const sentences = splitSentences(text);
      for (const [index, sentence] of sentences.entries()) {
        waiting.push({ text: sentence, ends: index === sentences.length - 1 ? line : null });
      }
      next();
    },
    stop(): void {
      stopped = true;
      waiting.length = 0;
      timer?.cancel();
      timer = null;
    },
  });
}
