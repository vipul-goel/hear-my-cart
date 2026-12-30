import { sentencesOf } from '../../support/mock-relay-caller/index.js';
import type { Caller, World } from './helpers/index.js';
import { LAST_SENTENCE_MS, type Frame, type Reported } from './t06-yes-by-time-support.js';

/*
 * What the tests of an answer over a playing message share: the platform's side of the call's speech,
 * which goes on while the caller answers. What the call says to an answer joins the speech that plays,
 * in the same stretch, and the platform reports each piece as it ends. That lines sent while others
 * play share a stretch was seen on live calls; that such a stretch was then heard to its end, and that
 * final words came while it was still open, was not. Nothing here is evidence for a phone call.
 */

/** Where in the newest reading of the question the caller answers. */
export type Place = 'over the question' | 'over the sentence after it';

/** The time of an ordinary sentence, as the mock caller plays it. */
const SENTENCE_MS = 1_400;
/** How far into the question, or into the sentence after it, the caller answers. */
const INTO_MS = 700;

/** One call whose platform plays what the server says for as long as there is something to play. */
export class Playing {
  readonly #world: World;
  readonly #caller: Caller;
  readonly #joined: boolean;
  /** The pieces of the open stretch that were reported as played. */
  #pieces = 0;

  constructor(
    { world, caller }: { readonly world: World; readonly caller: Caller },
    reported: Reported = 'every sentence',
  ) {
    this.#world = world;
    this.#caller = caller;
    this.#joined = reported !== 'every sentence';
  }

  readonly #pass = (ms: number): Promise<void> => this.#world.pass(ms);

  /** Plays on until all but the last so many sentences of what was said were reported as played. */
  async #upToLast(sentences: number): Promise<void> {
    const { relay } = this.#caller;
    const said = relay.unheard().flatMap(sentencesOf).length;
    // Each question before the last sentences is one piece with the sentence after it when joined.
    const questions = relay.unheard().filter((line) => /\?\s/u.test(line)).length;
    const pieces = said - (this.#joined ? questions : 0);
    const last = this.#joined ? 1 : sentences;
    await relay.startPlaying({
      pass: this.#pass,
      questionsWithNext: this.#joined,
      sentences: Math.max(0, pieces - last - this.#pieces),
    });
    this.#pieces = Math.max(this.#pieces, pieces - last);
  }

  /** The newest reading has been played up to this place, and it still plays. */
  async upTo(place: Place): Promise<void> {
    const overQuestion = place === 'over the question';
    await this.#upToLast(overQuestion ? 2 : 1);
    await this.#world.pass(INTO_MS + (this.#joined && !overQuestion ? SENTENCE_MS : 0));
  }

  /** The question has just been reported as played by itself, and the sentence after it plays. */
  toTheEndOfTheQuestion(): Promise<void> {
    if (this.#joined) throw new Error('The end of the question is not reported by itself here.');
    return this.#upToLast(1);
  }

  /** Everything is played to its end. The sentence after the question, when it is last, takes its time. */
  async toTheEnd(): Promise<void> {
    await this.#upToLast(1);
    // The mock caller reports the last piece an ordinary sentence later.
    await this.#world.pass(LAST_SENTENCE_MS - (this.#joined ? 0 : SENTENCE_MS));
    await this.#caller.relay.playOut({ pass: this.#pass });
    this.#pieces = 0;
    await this.#world.settle();
  }

  /** The caller's voice cuts everything off, and the words come after the `interrupt`. */
  async cutByVoice(words: string): Promise<string[]> {
    await this.#caller.relay.cutByVoice(words, { pass: this.#pass });
    this.#pieces = 0;
    await this.#world.settle();
    return this.#caller.heard();
  }

  /** The caller is heard, and everything is cut off. No words come of it. */
  async cutBySound(): Promise<string[]> {
    await this.#caller.relay.cutBySound({ pass: this.#pass });
    this.#pieces = 0;
    await this.#world.settle();
    return this.#caller.heard();
  }

  /** The caller's frames, each so many milliseconds after the one before it. Gives what is said to them. */
  async caller(
    ...frames: readonly (readonly [afterMs: number, frame: Frame])[]
  ): Promise<string[]> {
    for (const [afterMs, frame] of frames) {
      await this.#world.pass(afterMs);
      this.#caller.relay.sendFrame(frame);
      await this.#world.settle();
    }
    return this.#caller.heard();
  }
}
