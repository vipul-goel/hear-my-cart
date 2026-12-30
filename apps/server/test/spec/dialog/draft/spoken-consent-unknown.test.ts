import { describe, expect, it } from 'vitest';

import {
  CANNOT_CONFIRM,
  NAMES_A_KEY,
  QuestionCall,
  REFUSED,
  SAY_AGAIN,
  STILL_CANNOT_TELL,
  TIME_IS_UP,
  TOO_EARLY,
  TOTAL_QUESTION,
  answerWith,
  asking,
  type Kind,
} from './spoken-consent-support.js';

/*
 * The default playback tracker, which never knows whether a line has finished (docs/FEATURES.md,
 * section 6.5; docs/TEST_PLAN.md, T06). On such a call no yes and no 1 can count. The call must say
 * so in plain words, after at most two readings of its own. Until then the question has its keys for
 * the same reasons as on any other call: from the second failed answer in a row on, or when they were
 * asked for. An open request that could be withdrawn cannot be sent on such a call, so the offer to
 * withdraw is met here with a request that is already on the screen.
 *
 * The last part is about a sound that ends a question and brings no words.
 */

/** A call that never knows, whose question was sent just now. */
const unknown = (kind: Kind): Promise<QuestionCall> =>
  asking({ kind, mode: 'staffed', tracker: 'fail-closed' });

const KINDS: readonly Kind[] = ['draft', 'withdrawal'];

describe.each(KINDS)('[T06] a call that cannot tell what was heard: a %s', (kind) => {
  it('[T06] a yes, however late, sends and withdraws nothing: two more readings, the second with the keys, then the plain words once for each yes', async () => {
    const call = await unknown(kind);
    for (const question of [call.question, call.withKeys]) {
      await call.hearOut();
      await call.pass(2_000);
      await call.speak('Yes.');
      expect(call.heard()).toEqual([CANNOT_CONFIRM[kind], question]);
    }
    for (let more = 0; more < 2; more += 1) {
      await call.hearOut();
      await call.pass(1_000);
      await call.speak('Yes.');
      expect(call.heard(), 'no further reading').toEqual([STILL_CANNOT_TELL[kind]]);
    }
    call.expectNothing();
  });

  it('[T06] the plain words name no key', () => {
    expect(STILL_CANNOT_TELL[kind]).not.toMatch(NAMES_A_KEY);
  });

  it('[T06] in silence it reads the question again by itself, twice at most within the 45 seconds, says that the time is up, and stops', async () => {
    const call = await unknown(kind);
    await call.silence(50_000);
    const own = [CANNOT_CONFIRM[kind], call.question];
    // By the call's estimate of how long its lines take, the 45 seconds are up here before the second
    // reading of a request was followed by its silence. An offer to withdraw comes after the line on
    // how the request stands, so there they are up before a second reading. Never more than two
    // readings, and never silence without an end.
    const readings = kind === 'draft' ? [...own, ...own] : own;
    expect(call.heard()).toEqual([...readings, TIME_IS_UP[kind]]);
    expect(call.gate(), 'nothing waits any more').toBe('none');
    call.expectNothing();
    await call.silence(60_000);
    expect(call.heard(), 'after the end').toEqual([]);
    call.expectNothing();
  });

  it('[T06] a 1 sends and withdraws nothing, whenever it comes', async () => {
    const call = await unknown(kind);
    for (let turn = 0; turn < 5; turn += 1) {
      await call.press('1');
      await call.hearOut();
      await call.pass(3_000);
    }
    call.expectNothing();
  });

  it('[T06] yes, 1, mixes and silence in turn never send or withdraw', async () => {
    const call = await unknown(kind);
    for (const said of ['Yes.', 'Yes, but wait.', 'Okay.', 'Go ahead.', 'Yes. Yes.', 'Send it.']) {
      await call.hearOut();
      await call.pass(4_000);
      await call.speak(said);
      await call.press('1');
      call.expectNothing(said);
    }
  });

  it('[T06] a no ends it with the line that a 2 gets', async () => {
    const call = await unknown(kind);
    await call.words('No.');
    expect(call.gate()).toBe('none');
    expect(call.heard()).toEqual([REFUSED[kind]]);
    call.expectNothing();
  });

  it('[T06] a yes over each reading: after two readings more, the second with the keys, the plain words come in place of a third', async () => {
    const call = await unknown(kind);
    const sayOver = async (): Promise<string[]> => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      await call.pass(0);
      return call.heard();
    };
    for (const question of [call.question, call.withKeys]) {
      expect(await sayOver()).toEqual([TOO_EARLY[kind], question]);
    }
    expect(await sayOver(), 'no third reading').toEqual([STILL_CANNOT_TELL[kind]]);
    call.expectNothing();
    await call.silence(60_000);
    // Neither with how to answer it nor with its keys.
    expect(call.heard().join(' ')).not.toContain(call.asks);
    call.expectNothing('all the silence after it');
  });

  it('[T06] the second failure in a row and every one after it brings the question with its keys, and "Which keys?" does, for every reading after it', async () => {
    const call = await unknown(kind);
    for (const [words, question] of [
      ['Okay.', call.question],
      ['Yes.', call.withKeys],
      ['Okay.', call.withKeys],
    ] as const) {
      await call.hearOut();
      await call.pass(1_000);
      await call.speak(words);
      await call.pass(0);
      const said = call.heard();
      expect(said, words).toHaveLength(2);
      expect(said[1], words).toBe(question);
      expect(said[0], words).not.toMatch(NAMES_A_KEY);
    }
    for (const words of ['Which keys?', 'Repeat that.']) {
      await call.hearOut();
      await call.pass(1_000);
      await call.speak(words);
      expect(call.heard(), words).toEqual([call.withKeys]);
    }
    call.expectNothing();
  });

  it('[T06] after the plain words a question about the bill is answered as ever', async () => {
    const call = await unknown(kind);
    for (let yes = 0; yes < 3; yes += 1) {
      await call.hearOut();
      await call.pass(1_000);
      await call.speak('Yes.');
    }
    expect(call.heard().at(-1)).toBe(STILL_CANNOT_TELL[kind]);
    await call.hearOut();
    await call.pass(1_000);
    await call.speak(TOTAL_QUESTION);
    await call.pass(100);
    expect(call.heard().at(-1)).toMatch(/^Your current total is/);
    call.expectNothing();
  });
});

describe.each(KINDS)('[T06] a call that can tell what was heard: a %s', (kind) => {
  it('[T06] a yes over each reading, again and again, gets the question every time and never the plain words of a call that cannot tell', async () => {
    const call = await asking({ kind, mode: 'staffed', tracker: 'event' });
    for (let reading = 0; reading < 6; reading += 1) {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      await call.pass(0);
      const question = reading === 0 ? call.question : call.withKeys;
      expect(call.heard()).toEqual([TOO_EARLY[kind], question]);
    }
    call.expectNothing();
    await call.untilArmed();
    await call.answer('Yes.');
    call.expectOnce();
  });
});

describe('[T06] a sound with no words after it', () => {
  it('[T06] that ends a question with the model: the call asks once to say it again, and sends nothing', async () => {
    const call = new QuestionCall({ kind: 'draft', mode: 'staffed', tracker: 'event' });
    await call.linked();
    call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_500));
    await call.speak(TOTAL_QUESTION);
    await call.pass(300);
    call.heard();
    await call.frame('callerSpeaking', { state: 'on' });
    await call.frame('interrupt', { spokenSoFar: '' });
    await call.pass(3_000);
    expect(call.heard(), 'the words can still come').toEqual([]);
    await call.silence(4_000);
    expect(call.heard()).toEqual([SAY_AGAIN]);
    await call.silence(30_000);
    expect(call.heard(), 'once').toEqual([]);
    expect([call.sent(), call.withdrawn()]).toEqual([0, 0]);
  });

  it('[T06] whose words do come in time: they are answered, and nothing is said about the sound', async () => {
    const call = new QuestionCall({ kind: 'draft', mode: 'staffed', tracker: 'event' });
    await call.linked();
    call.reply('The other one.', answerWith({ kind: 'query', field: 'total' }));
    call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_500));
    await call.speak(TOTAL_QUESTION);
    await call.pass(300);
    call.heard();
    await call.frame('callerSpeaking', { state: 'on' });
    await call.frame('interrupt', { spokenSoFar: '' });
    await call.pass(1_500);
    await call.words('The other one.');
    await call.silence(12_000);
    const said = call.heard();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Your current total is/);
  });
});
