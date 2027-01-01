import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  sentencesOf,
} from '../playback/test-support.js';
import { estimatedSpeakingMs } from '../speaking-time.js';
import {
  MAX_UNCERTAIN_READINGS,
  REPLAY_HOLD_LIMIT_MS,
  type FlowSession,
  type SpeechTurn,
  type UtteranceId,
} from '../types.js';
import {
  ANSWER_AWAITED_MS,
  SILENCE_MS,
  createSilence,
  type CallerSign,
  type CallerThen,
} from './silence.js';
import {
  GUARD_MS,
  LAST_PIECE,
  NOT_COUNTED,
  QUIET_MS,
  READBACK,
  UNCERTAIN,
  WELL_AFTER_MS,
  YES_OR_NO,
  eventTracker,
  harness,
  pending,
  spokenForMs,
  type CallHarness,
} from './test-support.js';

/*
 * When a call has been silent for a while with a question waiting for a yes or a no
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06): the times alone, and then what a caller
 * hears on a call.
 */

const NOW = 1_000_000;
const LINE = 'Ask the cashier to change two packets to one?';
const id = (name: string): UtteranceId => name as UtteranceId;

function timing() {
  const clock = createFakeScheduler(NOW);
  const heard: { readonly at: number; readonly caller: CallerThen }[] = [];
  const state = { waits: true, awaitedSince: null as number | null };
  const silence = createSilence({
    clock,
    scheduler: clock,
    questionWaits: () => state.waits,
    answerAwaitedSince: () => state.awaitedSince,
    silent: (caller) => heard.push({ at: clock.now() - NOW, caller }),
  });
  return { clock, silence, state, heard, times: () => heard.map(({ at }) => at) };
}

describe('[T06] when nobody has spoken for a while', () => {
  it('[T06] the time counts from the reported end of the last line, and is up once', () => {
    const { clock, silence, times } = timing();
    silence.said(id('a'), LINE);
    clock.advanceBy(3_000);
    silence.finished(id('a'));
    clock.advanceBy(SILENCE_MS - 1);
    expect(times()).toEqual([]);
    clock.advanceBy(1);
    expect(times()).toEqual([3_000 + SILENCE_MS]);
    clock.advanceBy(60_000);
    expect(times(), 'not again until something happens').toHaveLength(1);
  });

  it('[T06] with no report it counts from the time the line is estimated to take, one line after another', () => {
    const { clock, silence, times } = timing();
    silence.said(id('a'), LINE);
    clock.advanceBy(100);
    silence.said(id('b'), 'Please say yes or no.');
    const over = estimatedSpeakingMs(LINE) + estimatedSpeakingMs('Please say yes or no.');
    clock.advanceBy(60_000);
    expect(times()).toEqual([over + SILENCE_MS]);
  });

  it('[T06] only the end of the line sent last says that nothing plays any more', () => {
    const { clock, silence, times } = timing();
    silence.said(id('a'), LINE);
    silence.said(id('b'), LINE);
    clock.advanceBy(100);
    silence.finished(id('a'));
    clock.advanceBy(60_000);
    expect(times()).toEqual([2 * estimatedSpeakingMs(LINE) + SILENCE_MS]);
  });

  it('[T06] every sign of the caller starts it again; what kind the last one was, and when, is told', () => {
    const signs: readonly (readonly [CallerSign, boolean])[] = [
      ['sound', true],
      ['interruption', true],
      ['words', false],
      ['key', false],
    ];
    for (const [sign, wordless] of signs) {
      const { clock, silence, heard } = timing();
      silence.said(id('a'), LINE);
      clock.advanceBy(3_000);
      silence.finished(id('a'));
      clock.advanceBy(4_000);
      silence.caller(sign);
      clock.advanceBy(60_000);
      expect(heard).toEqual([
        { at: 7_000 + SILENCE_MS, caller: { callerAt: NOW + 7_000, wordless } },
      ]);
    }
  });

  it('[T06] an interruption, words and a key end what was being said; a sound alone leaves it the time it takes', () => {
    const at = (sign: CallerSign): number | undefined => {
      const { clock, silence, times } = timing();
      silence.said(id('a'), LINE);
      clock.advanceBy(500);
      silence.caller(sign);
      clock.advanceBy(60_000);
      return times()[0];
    };
    for (const sign of ['interruption', 'words', 'key'] as const) {
      expect(at(sign)).toBe(500 + SILENCE_MS);
    }
    expect(at('sound')).toBe(estimatedSpeakingMs(LINE) + SILENCE_MS);
  });

  describe('[T06] a line that the platform played on after a key', () => {
    const KEY_LINE = 'That key came before the message finished.';
    const KEY_AT = 1_000;
    /** The end of the silence that is counted from the key: too early, since the line played on. */
    const COUNTED = KEY_AT + estimatedSpeakingMs(KEY_LINE) + SILENCE_MS;

    /** A line plays, the caller presses a key, and another line is sent for that. */
    function keyWhilePlaying() {
      const t = timing();
      t.silence.said(id('a'), LINE);
      t.clock.advanceBy(KEY_AT);
      t.silence.caller('key');
      t.silence.said(id('b'), KEY_LINE);
      return t;
    }
    /** Moves the time on to so long after the start. */
    const until = ({ clock }: ReturnType<typeof timing>, at: number): void => {
      clock.advanceBy(NOW + at - clock.now());
    };

    it('[T06] its end reported once nothing is timed any more: the silence counts anew from the estimated end of what was sent after it', () => {
      const t = keyWhilePlaying();
      until(t, 20_000);
      expect(t.times()).toEqual([COUNTED]);
      t.silence.finished(id('a'));
      const anew = 20_000 + estimatedSpeakingMs(KEY_LINE) + SILENCE_MS;
      until(t, anew - 1);
      expect(t.times()).toEqual([COUNTED]);
      until(t, 90_000);
      expect(t.times(), 'and once only').toEqual([COUNTED, anew]);
    });

    it('[T06] everything that was sent after it is waited for, also what was sent before the key', () => {
      const t = timing();
      t.silence.said(id('a'), LINE);
      t.silence.said(id('b'), LINE);
      t.clock.advanceBy(KEY_AT);
      t.silence.caller('key');
      t.silence.said(id('c'), KEY_LINE);
      until(t, 20_000);
      t.silence.finished(id('a'));
      until(t, 90_000);
      const after = estimatedSpeakingMs(LINE) + estimatedSpeakingMs(KEY_LINE);
      expect(t.times()).toEqual([COUNTED, 20_000 + after + SILENCE_MS]);
    });

    it('[T06] its end reported while a silence is counted leaves that count as it is, and has it counted anew after it', () => {
      const t = keyWhilePlaying();
      until(t, COUNTED - 1);
      t.silence.finished(id('a'));
      until(t, COUNTED);
      expect(t.times(), 'neither put off nor brought forward').toEqual([COUNTED]);
      until(t, 90_000);
      const anew = COUNTED - 1 + estimatedSpeakingMs(KEY_LINE) + SILENCE_MS;
      expect(t.times()).toEqual([COUNTED, anew]);
    });

    it('[T06] the reported end of the last line still counts at once', () => {
      const t = keyWhilePlaying();
      until(t, 20_000);
      t.silence.finished(id('a'));
      until(t, 22_000);
      t.silence.finished(id('b'));
      until(t, 90_000);
      expect(t.times()).toEqual([COUNTED, 22_000 + SILENCE_MS]);
    });

    it('[T06] a line said or a sign of the caller meanwhile starts the silence as ever', () => {
      const said = keyWhilePlaying();
      until(said, 20_000);
      said.silence.finished(id('a'));
      until(said, 21_000);
      said.silence.said(id('c'), LINE);
      until(said, 90_000);
      const lines = estimatedSpeakingMs(KEY_LINE) + estimatedSpeakingMs(LINE);
      expect(said.times()).toEqual([COUNTED, 20_000 + lines + SILENCE_MS]);

      const pressed = keyWhilePlaying();
      until(pressed, 20_000);
      pressed.silence.finished(id('a'));
      until(pressed, 21_000);
      pressed.silence.caller('key');
      until(pressed, 90_000);
      expect(pressed.times()).toEqual([COUNTED, 21_000 + SILENCE_MS]);

      // The key ends what was sent before it, whatever had been reported by then.
      const before = keyWhilePlaying();
      until(before, 3_000);
      before.silence.finished(id('a'));
      until(before, 4_000);
      before.silence.caller('key');
      until(before, 90_000);
      expect(before.times()).toEqual([4_000 + SILENCE_MS]);
    });

    it('[T06] an unknown end, one reported again, or that of a line sent long before leaves a count as it is and starts none that ends sooner', () => {
      const unknown = keyWhilePlaying();
      unknown.silence.finished(id('never sent'));
      until(unknown, 20_000);
      unknown.silence.finished(id('never sent'));
      until(unknown, 90_000);
      expect(unknown.times()).toEqual([COUNTED]);

      const again = keyWhilePlaying();
      until(again, 20_000);
      again.silence.finished(id('a'));
      const anew = 20_000 + estimatedSpeakingMs(KEY_LINE) + SILENCE_MS;
      until(again, 21_000);
      again.silence.finished(id('a'));
      until(again, 60_000);
      again.silence.finished(id('a'));
      until(again, 90_000);
      expect(again.times()).toEqual([COUNTED, anew]);

      const old = timing();
      for (let line = 0; line < 40; line += 1) old.silence.said(id(`line ${String(line)}`), LINE);
      old.clock.advanceBy(100);
      old.silence.finished(id('line 0'));
      old.silence.finished(id('line 38'));
      old.clock.advanceBy(40 * estimatedSpeakingMs(LINE) + 90_000);
      expect(old.times()).toEqual([40 * estimatedSpeakingMs(LINE) + SILENCE_MS]);
    });

    it('[T06] with no question waiting it starts no count, and one that comes later is not counted too short', () => {
      const t = timing();
      t.state.waits = false;
      t.silence.said(id('a'), LINE);
      t.clock.advanceBy(KEY_AT);
      t.silence.caller('key');
      t.silence.said(id('b'), KEY_LINE);
      until(t, 20_000);
      t.silence.finished(id('a'));
      expect(t.clock.pendingCount()).toBe(0);
      t.state.waits = true;
      t.silence.said(id('c'), LINE);
      until(t, 90_000);
      const lines = estimatedSpeakingMs(KEY_LINE) + estimatedSpeakingMs(LINE);
      expect(t.times()).toEqual([20_000 + lines + SILENCE_MS]);
    });
  });

  it('[T06] with no question waiting nothing is timed, and one that is gone by then is not told of', () => {
    const none = timing();
    none.state.waits = false;
    none.silence.said(id('a'), LINE);
    none.silence.caller('words');
    expect(none.clock.pendingCount()).toBe(0);

    const gone = timing();
    gone.silence.said(id('a'), LINE);
    gone.state.waits = false;
    gone.clock.advanceBy(60_000);
    expect(gone.times()).toEqual([]);

    const stopped = timing();
    stopped.silence.said(id('a'), LINE);
    stopped.silence.stop();
    expect(stopped.clock.pendingCount()).toBe(0);
  });

  it('[T06] while the caller waits for an answer of the call it is no silence, but for so long only', () => {
    const { clock, silence, state, times } = timing();
    silence.said(id('a'), LINE);
    silence.caller('words');
    state.awaitedSince = clock.now();
    clock.advanceBy(ANSWER_AWAITED_MS - 1);
    expect(times()).toEqual([]);
    clock.advanceBy(1);
    expect(times()).toEqual([ANSWER_AWAITED_MS]);

    const answered = timing();
    answered.silence.caller('words');
    answered.state.awaitedSince = answered.clock.now();
    answered.clock.advanceBy(2_000);
    answered.state.awaitedSince = null;
    answered.silence.said(id('b'), LINE);
    answered.clock.advanceBy(60_000);
    expect(answered.times()).toEqual([2_000 + estimatedSpeakingMs(LINE) + SILENCE_MS]);
  });
});

/** The question is said and heard to its end; the time is the moment it ended. */
function heardToTheEnd(h: CallHarness): void {
  h.reading();
  h.hear(piece(LAST_PIECE), SPEECH_OFF);
}

describe('[T06] a silent call with a question waiting', () => {
  it('[T06] about five seconds after the question the caller is asked for a yes or a no, once; the confirmation stays as it is and then runs out', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    h.scheduler.advanceBy(SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([YES_OR_NO]);
    expect(pending(h)?.state).toBe('armed');
    h.scheduler.advanceBy(60_000);
    expect(h.fresh()).toEqual([]);
    expect(h.told).toEqual(['expired']);
  });

  it('[T06] a sign of the caller puts it off', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    h.scheduler.advanceBy(SILENCE_MS - 1);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([YES_OR_NO]);
  });

  it('[T06] with another line said since, the question is read again after five seconds of silence, once, and then the caller is asked once', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    h.scheduler.advanceBy(QUIET_MS);
    h.session.speech.say({ priority: 'safety', render: () => 'The bill cannot be read.' });
    h.send();
    expect(h.fresh()).toEqual(['The bill cannot be read.']);
    h.hear(SPEECH_ON, piece('The bill cannot be read.'), SPEECH_OFF);
    h.scheduler.advanceBy(SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh(), 'the question alone').toEqual([READBACK]);
    h.hear(SPEECH_ON, ...sentencesOf(READBACK).map(piece), SPEECH_OFF);
    h.scheduler.advanceBy(SILENCE_MS);
    expect(h.fresh()).toEqual([YES_OR_NO]);
    h.scheduler.advanceBy(60_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[T06] when it cannot be told whether the question was heard, that is said about five seconds after its estimated end and the question is read again, and never on and on', () => {
    const h = harness(() => createFailClosedPlaybackTracker());
    h.ask({ expiresAt: h.scheduler.now() + 600_000 });
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(estimatedSpeakingMs(READBACK) + SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([UNCERTAIN, READBACK]);
    h.scheduler.advanceBy(590_000 - estimatedSpeakingMs(READBACK));
    expect(h.fresh().filter((text) => text === READBACK)).toHaveLength(MAX_UNCERTAIN_READINGS - 1);
    expect(pending(h)).not.toBeNull();
    expect(h.told).toEqual([]);
  });

  it('[T06] a question that was cut off is read again once, also when the silence and the wait for it end in the same moment', () => {
    // An interruption starts both, and they are equally long.
    expect(REPLAY_HOLD_LIMIT_MS).toBe(SILENCE_MS);
    for (const track of [eventTracker, () => createFailClosedPlaybackTracker()]) {
      const h = harness(track);
      h.reading();
      h.hear(CALLER_ON, SPEECH_OFF, piece('Pre'), INTERRUPT);
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      h.send();
      expect(h.fresh()).toEqual([READBACK]);
    }
  });

  it('[T06] while the caller’s words are being worked out the call does not speak up; once they had no answer for long the question is read again, since no yes could count while they are open', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    h.scheduler.advanceBy(GUARD_MS + 1_000);
    h.hear(CALLER_ON, CALLER_OFF, prompt('how many packets are there'));
    h.scheduler.advanceBy(ANSWER_AWAITED_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh(), 'the question, with no line before it').toEqual([READBACK]);
    expect(pending(h)?.state, 'only the new reading can arm it').toBe('reading');
  });

  it('[T06] a sound with no words after the call has asked has the question read again', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    h.scheduler.advanceBy(SILENCE_MS);
    expect(h.fresh()).toEqual([YES_OR_NO]);
    h.hear(SPEECH_ON, piece(YES_OR_NO), SPEECH_OFF);
    h.scheduler.advanceBy(1_000);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(500);
    h.hear(CALLER_OFF);
    h.scheduler.advanceBy(SILENCE_MS);
    expect(h.fresh()).toEqual([READBACK]);
    expect(pending(h)?.state).toBe('reading');
  });

  it('[T06] nothing is said of its own accord while speech is paused, with nothing pending, or once the call is over', () => {
    const paused = harness(eventTracker);
    heardToTheEnd(paused);
    paused.session.setPaused(true);
    paused.scheduler.advanceBy(60_000);
    expect(paused.fresh()).toEqual([]);

    const none = harness(eventTracker);
    none.say('answer', 'Your total is ten rupees.');
    none.send();
    none.hear(keyPress('5'));
    none.scheduler.advanceBy(60_000);
    expect(none.fresh()).toEqual(['Your total is ten rupees.']);

    const over = harness(eventTracker);
    heardToTheEnd(over);
    over.session.onClosed('socket');
    over.scheduler.advanceBy(60_000);
    expect(over.fresh()).toEqual([]);
    expect(over.scheduler.pendingCount(), 'nothing is timed any more').toBe(0);
  });

  it('[T06] a request made by keys while speech is paused is not asked for a yes or a no, since none could be heard', () => {
    const h = harness(eventTracker);
    h.session.setPaused(true);
    heardToTheEnd(h);
    h.scheduler.advanceBy(30_000);
    expect(h.fresh()).toEqual([]);
    expect(pending(h)?.state).toBe('armed');
    h.hear(keyPress('1'));
    expect(h.told.at(-1)).toBe('key consented');
  });
});

describe('[T06] an early 1 in a long reading that the platform plays on', () => {
  const KEY_LINE = 'That key came before the message finished.';
  /** How long after that line is sent the silence counted from the key is over. */
  const COUNTED = estimatedSpeakingMs(KEY_LINE) + SILENCE_MS;

  /** The question is being read, a 1 comes, and the flow says that it came too early. */
  function earlyOne() {
    const tracker = createScriptedPlaybackTracker();
    const h = harness(() => tracker);
    h.ask();
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    h.scheduler.advanceBy(1_000);
    h.hear(keyPress('1'));
    expect(h.told).toEqual(['key discarded']);
    h.say('answer', KEY_LINE);
    h.send();
    expect(h.fresh()).toEqual([KEY_LINE]);
    /** The tracker reports that the reading in flight was heard to its end. */
    const heardToItsEnd = (): void => {
      const reading = h.session.gate.pending()?.utteranceId ?? null;
      if (reading === null) throw new Error('No reading is in flight.');
      tracker.finish(reading);
    };
    return { h, heardToItsEnd };
  }

  it.each([
    { when: 'once the silence counted from the key is over', at: COUNTED + 3_000 },
    // The guard window after the reading still runs as that silence ends.
    { when: 'just before the silence counted from the key is over', at: COUNTED - GUARD_MS / 2 },
  ])(
    '[T06] it ends $when: the caller hears the line about the key, five seconds of silence, and the question again; a 1 after that sends the request, once',
    ({ at }) => {
      const { h, heardToItsEnd } = earlyOne();
      h.scheduler.advanceBy(at);
      heardToItsEnd();
      h.scheduler.advanceBy(COUNTED - 1);
      expect(h.fresh()).toEqual([]);
      expect(pending(h)?.state, 'heard to its end').toBe('armed');
      h.scheduler.advanceBy(1);
      expect(h.fresh()).toEqual([READBACK]);
      expect(h.told, 'the early key was never kept').toEqual(['key discarded']);

      heardToItsEnd();
      h.scheduler.advanceBy(GUARD_MS);
      h.hear(keyPress('1'));
      expect(h.told).toEqual(['key discarded', 'consented', 'key consented']);
    },
  );

  it('[T06] without another sign of the caller there is that one reading, then a yes or a no is asked for once, and then the time is up', () => {
    const { h, heardToItsEnd } = earlyOne();
    h.scheduler.advanceBy(COUNTED);
    heardToItsEnd();
    h.scheduler.advanceBy(COUNTED);
    expect(h.fresh()).toEqual([READBACK]);
    heardToItsEnd();
    h.scheduler.advanceBy(SILENCE_MS);
    expect(h.fresh()).toEqual([YES_OR_NO]);
    h.scheduler.advanceBy(60_000);
    expect(h.fresh()).toEqual([]);
    expect(h.told).toEqual(['key discarded', 'expired']);
  });
});

describe('[T06] a silent call whose question is still held by words that nobody worked out', () => {
  /** A question of the caller's after the one that waits, with what the flow was handed for it. */
  function askedSomething(h: CallHarness): {
    readonly turn: SpeechTurn;
    readonly flow: FlowSession;
  } {
    const handed: { turn: SpeechTurn; flow: FlowSession }[] = [];
    h.onSpeech = (turn, flow) => handed.push({ turn, flow });
    h.scheduler.advanceBy(GUARD_MS + 1_000);
    h.hear(CALLER_ON, CALLER_OFF, prompt('how many packets are there'));
    const [given] = handed;
    if (given === undefined) throw new Error('The flow was handed no words.');
    return given;
  }

  /** The lines sent since the last ones are played to their end. */
  const played = (h: CallHarness, ...lines: readonly string[]): void => {
    h.hear(SPEECH_ON, ...lines.flatMap(sentencesOf).map(piece), SPEECH_OFF);
  };

  /** The caller says yes, late enough after what was played last for it to be new. */
  const saysYes = (h: CallHarness): void => {
    h.scheduler.advanceBy(GUARD_MS + WELL_AFTER_MS);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(spokenForMs('yes'));
    h.hear(CALLER_OFF, prompt('yes'));
  };

  it('[T06] a key ended the turn they were in: five seconds later the question is read again, with no line before it, and a yes after it sends the request', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    askedSomething(h);
    h.scheduler.advanceBy(800);
    h.hear(keyPress('5'));
    expect(h.told.at(-1)).toBe('key ignored');
    h.scheduler.advanceBy(SILENCE_MS - 1);
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.fresh()).toEqual([READBACK]);
    played(h, READBACK);
    saysYes(h);
    expect(h.told.slice(-2)).toEqual(['consented', 'answer consented']);
  });

  it('[T06] a yes before that reading sends nothing, and gets the question again at once', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    askedSomething(h);
    h.hear(keyPress('5'));
    saysYes(h);
    expect(h.told).not.toContain('consented');
    expect(h.told.at(-1)).toBe('answer held');
    h.send();
    expect(h.fresh()).toEqual([NOT_COUNTED, READBACK]);
  });

  it('[T06] without a sign of the caller after that: that one reading, then a yes or a no asked for once, and then it runs out, also when the call says the safety line after that', () => {
    for (const safetyLine of [false, true]) {
      const h = harness(eventTracker);
      heardToTheEnd(h);
      askedSomething(h);
      h.hear(keyPress('5'));
      h.scheduler.advanceBy(SILENCE_MS);
      expect(h.fresh()).toEqual([READBACK]);
      played(h, READBACK);
      h.scheduler.advanceBy(SILENCE_MS);
      expect(h.fresh()).toEqual([YES_OR_NO]);
      played(h, YES_OR_NO);
      if (safetyLine) {
        h.session.speech.say({ priority: 'safety', render: () => 'The bill cannot be read.' });
        h.send();
        played(h, 'The bill cannot be read.');
        expect(h.fresh()).toEqual(['The bill cannot be read.']);
      }
      h.scheduler.advanceBy(60_000);
      expect(h.fresh()).toEqual([]);
      expect(h.told.at(-1)).toBe('expired');
      expect(h.told).not.toContain('consented');
    }
  });

  it('[T06] an answer to them that comes late all the same is said, and has nothing read a second time; a yes after it may be about it and does not count', () => {
    const h = harness(eventTracker);
    heardToTheEnd(h);
    const { turn, flow } = askedSomething(h);
    h.scheduler.advanceBy(ANSWER_AWAITED_MS);
    expect(h.fresh()).toEqual([READBACK]);
    played(h, READBACK);
    h.scheduler.advanceBy(GUARD_MS + 1_000);

    expect(turn.turn.isCurrent(), 'nothing has ended the turn').toBe(true);
    flow.speech.say({ priority: 'answer', render: () => 'There are two packets.' });
    flow.gate.understood(turn.turn, 'unclear');
    h.send();
    expect(h.fresh(), 'the answer alone').toEqual(['There are two packets.']);
    played(h, 'There are two packets.');
    expect(pending(h)?.state, 'the reading that was heard still stands').toBe('armed');

    saysYes(h);
    expect(h.told.at(-1)).toBe('answer not-last-said');
    h.send();
    expect(h.fresh()).toEqual([NOT_COUNTED, READBACK]);
    played(h, NOT_COUNTED, READBACK);
    saysYes(h);
    expect(h.told.at(-1)).toBe('answer consented');
  });
});
