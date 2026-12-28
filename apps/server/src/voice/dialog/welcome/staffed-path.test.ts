import { CallHandleSchema, type IntentProposal } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import type { IntentProvider } from '../../../ai/index.js';
import { loadConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type { VoiceFacades } from '../../../services/facade.js';
import type { FlowSession, Utterance, UtteranceId } from '../../session/types.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type { WelcomeChoice } from '../spoken/index.js';
import type { DialogDeps } from '../types.js';
import {
  WELCOME_GOODBYE,
  createWelcomeMenu,
  estimatedSpeakingMs,
  type WelcomeMenu,
} from './index.js';

/*
 * The welcome menu as the call enters the staffed path, over the fake scheduler. The stand-in
 * sessions are shaped as in welcome.test.ts, with one difference: their speech queue keeps each
 * line waiting until the test sends it, and withdraws a line still waiting when asked, as the
 * call's speech queue does. Every other use of a session, the facades or the model is recorded as
 * misuse and throws. After each test, every log line is searched for a keypad character.
 *
 * Time on the fake scheduler moves by exactly the estimated speaking time of each line: the menu's
 * silence starts at the estimated end of the latest line it queued.
 */

const SILENCE_MS = 8_000;
const WELCOME_MS = estimatedSpeakingMs(welcome());
const CHOICES_MS = estimatedSpeakingMs(welcomeChoices());
/** The choices as the last repeat before the goodbye says them, naming 1 and 2 too. */
const LAST_CHOICES = welcomeChoices(true);
const LAST_CHOICES_MS = estimatedSpeakingMs(LAST_CHOICES);
/** From the welcome being queued to the goodbye, with no input at all. */
const ALL_REPEATS_MS = WELCOME_MS + CHOICES_MS + LAST_CHOICES_MS + 3 * SILENCE_MS;

/** A line the controller hands the menu when the staffed path leads back to the welcome. */
const REASON = 'Pairing is not available on this call.';
const REASON_MS = estimatedSpeakingMs(REASON);
/** The controller's prompt for a key with no action at the welcome. */
const PROMPT = 'That key does nothing here. Press 0 to hear the choices again.';
/** The welcome without its choices. */
const DISCLOSURE = welcome(false);

const captures: LineCapture[] = [];

afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

/** One line as the stand-in speech queues hold it. */
interface HeldLine {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  /** The session it was queued on. */
  readonly on: FlowSession;
  /** `waiting` until the test sends it; `withdrawn` once cancelled while waiting. */
  state: 'waiting' | 'sent' | 'withdrawn';
}

/** One stand-in session of the call, and what was done with it. */
interface StandIn {
  readonly session: FlowSession;
  /** Every id this session was asked to withdraw, in order, whether or not it could. */
  readonly cancels: UtteranceId[];
  /** Whether the call is over, as this session reports it, and whether its `cancel` throws. */
  readonly state: { over: boolean; cancelThrows: boolean };
}

interface Harness {
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly menu: WelcomeMenu;
  /** Every use of a session, the facades or the model that the welcome must not make. */
  readonly misuse: string[];
  /** Every line queued on any stand-in session, in order. */
  readonly lines: HeldLine[];
  /** The session most tests use. */
  readonly main: StandIn;
  /** Another stand-in session, sharing the queue's order with the others. */
  standIn(): StandIn;
  /** How many times the call was asked to end, on any session. */
  ends(): number;
  /** Advances the fake time. */
  advance(ms: number): void;
  /** Sends every line still waiting, in the order queued: the words said, rendered now. */
  send(): string[];
}

function harness(): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  captures.push(capture);
  const call = CallHandleSchema.parse('welcomecall');
  const logger = createLogger({ destination: capture.destination }).child({ call });
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The configuration was refused.');
  const misuse: string[] = [];
  const lines: HeldLine[] = [];
  let ends = 0;

  const forbidden = (name: string) => (): never => {
    misuse.push(name);
    throw new Error(`The welcome used ${name}.`);
  };
  const facades = new Proxy({} as VoiceFacades, {
    get(_target, property): never {
      misuse.push(`facades.${String(property)}`);
      throw new Error('The welcome used the facades.');
    },
  });
  const intents: IntentProvider = {
    provider: 'fake',
    propose: (): Promise<IntentProposal> => {
      misuse.push('intents.propose');
      return new Promise<IntentProposal>(() => undefined);
    },
  };
  const deps: DialogDeps = {
    call,
    config: loaded.config,
    logger,
    clock: scheduler,
    scheduler,
    intents,
    facades,
  };

  const standIn = (): StandIn => {
    const cancels: UtteranceId[] = [];
    const state = { over: false, cancelThrows: false };
    const session: FlowSession = Object.freeze({
      handle: call,
      turns: {
        current: forbidden('turns.current'),
        begin: forbidden('turns.begin'),
        invalidate: forbidden('turns.invalidate'),
      },
      input: {
        mode: forbidden('input.mode'),
        setMode: forbidden('input.setMode'),
        collect: forbidden('input.collect'),
      },
      speech: {
        say(utterance: Utterance): UtteranceId {
          const id = `said${'x'.repeat(lines.length + 1)}` as UtteranceId;
          lines.push({ id, utterance, on: session, state: 'waiting' });
          return id;
        },
        repeat: forbidden('speech.repeat'),
        cancel(id: UtteranceId): boolean {
          cancels.push(id);
          if (state.cancelThrows) throw new Error('The speech queue failed.');
          const line = lines.find((held) => held.id === id && held.on === session);
          if (line?.state !== 'waiting') return false;
          line.state = 'withdrawn';
          return true;
        },
        waiting: forbidden('speech.waiting'),
      },
      playback: { observedShapes: forbidden('playback.observedShapes') },
      gate: {
        begin: forbidden('gate.begin'),
        pending: forbidden('gate.pending'),
        end: forbidden('gate.end'),
        interrupted: forbidden('gate.interrupted'),
        understood: forbidden('gate.understood'),
      },
      get ended(): boolean {
        return state.over;
      },
      paused: forbidden('paused'),
      setPaused: forbidden('setPaused'),
      end(): void {
        ends += 1;
      },
    });
    return { session, cancels, state };
  };

  return {
    scheduler,
    capture,
    menu: createWelcomeMenu(deps),
    misuse,
    lines,
    main: standIn(),
    standIn,
    ends: () => ends,
    advance(ms) {
      scheduler.advanceBy(ms);
    },
    send() {
      const words: string[] = [];
      for (const line of lines) {
        if (line.state !== 'waiting') continue;
        line.state = 'sent';
        words.push(line.utterance.render());
      }
      return words;
    },
  };
}

const REPEAT: Parameters<WelcomeMenu['act']>[0] = { kind: 'repeatChoices' };
const SOLO: Parameters<WelcomeMenu['act']>[0] = { kind: 'chooseMode', mode: 'solo' };
const STAFFED: Parameters<WelcomeMenu['act']>[0] = { kind: 'chooseMode', mode: 'staffed' };
const STAFFED_CHOSEN = { kind: 'chosen', mode: 'staffed' } as const;
/** What the closed lists give for words that choose nothing, for "demo" and for "code". */
const NOT_UNDERSTOOD: WelcomeChoice = { kind: 'unclear' };
const SAID_DEMO: WelcomeChoice = { kind: 'solo' };
const SAID_CODE: WelcomeChoice = { kind: 'staffed' };

/** The line queued at `index`, counting every session; throws when there is none. */
function lineAt(h: Harness, index: number): HeldLine {
  const line = h.lines.at(index);
  if (line === undefined) throw new Error(`No line was queued at ${String(index)}.`);
  return line;
}

/** Nothing is said up to 1 ms before `ms` from now, and `words` exactly then. */
function saysAt(h: Harness, ms: number, words: readonly string[]): void {
  h.advance(ms - 1);
  expect(h.send()).toEqual([]);
  h.advance(1);
  expect(h.send()).toEqual(words);
}

/** The sentences of a line, in order. */
function sentences(text: string): string[] {
  return text.split(/(?<=[.?!])\s+/u);
}

describe('[F01] the welcome menu as the call enters the staffed path', () => {
  it('[F01] the choices and the line for speech still waiting are withdrawn, each on the session it was queued on, and a welcome still waiting is said as its first three sentences alone', () => {
    const h = harness();
    const other = h.standIn();
    h.menu.start(h.main.session);
    const welcomeLine = lineAt(h, 0);
    expect(h.menu.act(REPEAT, h.main.session)).toEqual({ kind: 'waiting' });
    const choicesLine = lineAt(h, 1);
    h.menu.choose(NOT_UNDERSTOOD, other.session);
    const speechLine = lineAt(h, 2);
    expect(h.menu.act(STAFFED, h.main.session)).toEqual(STAFFED_CHOSEN);
    // Nothing has been sent yet: every line is still waiting.
    h.menu.staffedPathEntered();
    expect(h.main.cancels).toEqual([choicesLine.id]);
    expect(other.cancels).toEqual([speechLine.id]);
    expect([welcomeLine.state, choicesLine.state, speechLine.state]).toEqual([
      'waiting',
      'withdrawn',
      'withdrawn',
    ]);
    expect(h.send()).toEqual([DISCLOSURE]);
    // The welcome's first three sentences, word for word: the disclosure, naming no key.
    expect(sentences(welcome()).slice(0, 3).join(' ')).toBe(DISCLOSURE);
    expect(sentences(DISCLOSURE)).toHaveLength(3);
    expect(DISCLOSURE).not.toMatch(KEYPAD_CHARACTER);
    // Entering the path writes no log line of its own.
    expect(h.capture.records().map((record) => record.event)).toEqual(['welcomeChosen']);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] a line that cannot be withdrawn is logged with fixed words and the others are still withdrawn; a session whose call is over is not asked', () => {
    const h = harness();
    const failing = h.standIn();
    const over = h.standIn();
    h.menu.start(h.main.session);
    h.menu.act(REPEAT, failing.session);
    const onFailing = lineAt(h, 1);
    h.menu.choose(NOT_UNDERSTOOD, over.session);
    h.menu.act(REPEAT, h.main.session);
    const onMain = lineAt(h, 3);
    failing.state.cancelThrows = true;
    over.state.over = true;
    h.menu.act(STAFFED, h.main.session);
    expect(() => {
      h.menu.staffedPathEntered();
    }).not.toThrow();
    expect(failing.cancels).toEqual([onFailing.id]);
    expect(over.cancels).toEqual([]);
    expect(h.main.cancels).toEqual([onMain.id]);
    expect(onMain.state).toBe('withdrawn');
    const failures = h.capture.records().filter((record) => record.event === 'welcomeFailed');
    expect(failures).toEqual([
      expect.objectContaining({
        call: 'welcomecall',
        event: 'welcomeFailed',
        step: 'cancel',
        msg: 'the welcome menu failed at a step',
      }),
    ]);
    expect(h.misuse).toEqual([]);
  });

  it.each([
    {
      how: 'after 2 chose the staffed mode',
      enter: (h: Harness): void => {
        h.menu.act(STAFFED, h.main.session);
        h.menu.staffedPathEntered();
      },
    },
    {
      how: 'while the menu still waited for a choice',
      enter: (h: Harness): void => {
        h.menu.staffedPathEntered();
      },
    },
    {
      how: 'after the choices were said again once',
      enter: (h: Harness): void => {
        h.advance(SILENCE_MS + CHOICES_MS);
        expect(h.send()).toEqual([welcomeChoices()]);
        h.menu.act(STAFFED, h.main.session);
        h.menu.staffedPathEntered();
      },
    },
  ])(
    '[F01] on the path no repeat and no goodbye follow, however long it lasts: $how',
    ({ enter }) => {
      const h = harness();
      h.menu.start(h.main.session);
      expect(h.send()).toEqual([welcome()]);
      h.advance(WELCOME_MS + 2_000);
      enter(h);
      expect(h.scheduler.pendingCount()).toBe(0);
      expect(h.menu.act(REPEAT, h.main.session)).toEqual(STAFFED_CHOSEN);
      h.advance(ALL_REPEATS_MS * 3);
      expect(h.send()).toEqual([]);
      expect(h.ends()).toBe(0);
      expect(h.misuse).toEqual([]);
    },
  );

  it('[F01] when the path leads back, offerAgain says its reason, then the choices, and the menu waits again with its repeats and its goodbye as before', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.send();
    h.advance(WELCOME_MS + 1_000);
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    h.advance(60_000);
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual({ kind: 'waiting' });
    expect(h.lines.slice(-2).map((line) => line.utterance.priority)).toEqual(['answer', 'answer']);
    expect(h.send()).toEqual([REASON, welcomeChoices()]);
    saysAt(h, REASON_MS + CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    expect(h.ends()).toBe(0);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] when the path leads back while the welcome is still estimated to be playing, the reason and the choices count after it', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.send();
    h.advance(3_000);
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    h.advance(1_000);
    h.menu.offerAgain(REASON, h.main.session);
    expect(h.send()).toEqual([REASON, welcomeChoices()]);
    saysAt(h, WELCOME_MS + REASON_MS + CHOICES_MS + SILENCE_MS - 4_000, [welcomeChoices()]);
  });

  it('[F01] once the path has led back, 1 and 2 choose again, and entering the path again withdraws the choices offerAgain queued but not its reason', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.send();
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    h.menu.offerAgain(REASON, h.main.session);
    const choicesLine = lineAt(h, h.lines.length - 1);
    expect(h.menu.act(STAFFED, h.main.session)).toEqual(STAFFED_CHOSEN);
    h.menu.staffedPathEntered();
    expect(h.main.cancels).toEqual([choicesLine.id]);
    expect(h.send()).toEqual([REASON]);
    expect(h.scheduler.pendingCount()).toBe(0);
    // Led back once more, the menu takes 1 as well.
    h.menu.offerAgain(REASON, h.main.session);
    expect(h.menu.act(SOLO, h.main.session)).toEqual({ kind: 'chosen', mode: 'solo' });
    expect(h.misuse).toEqual([]);
  });

  it('[F01] on the path the menu’s steps for its own inputs do nothing: a key action, a key with no action, speech and a second start say nothing, start no wait and choose nothing', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.send();
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    for (const action of [REPEAT, SOLO, STAFFED]) {
      expect(h.menu.act(action, h.main.session)).toEqual(STAFFED_CHOSEN);
    }
    expect(h.menu.otherKey(PROMPT, h.main.session)).toEqual(STAFFED_CHOSEN);
    expect(h.menu.otherKey(null, h.main.session)).toEqual(STAFFED_CHOSEN);
    for (const choice of [NOT_UNDERSTOOD, SAID_DEMO, SAID_CODE]) {
      expect(h.menu.choose(choice, h.main.session)).toEqual({ kind: 'waiting' });
    }
    h.menu.start(h.main.session);
    expect(h.lines).toHaveLength(1);
    expect(h.scheduler.pendingCount()).toBe(0);
    h.advance(ALL_REPEATS_MS * 3);
    expect(h.send()).toEqual([]);
    expect(h.ends()).toBe(0);
    // The path can still lead back to the welcome.
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual({ kind: 'waiting' });
    expect(h.send()).toEqual([REASON, welcomeChoices()]);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] told again while the call is on the path, it changes nothing more: nothing more is withdrawn or said, and offerAgain works as after one', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.menu.act(REPEAT, h.main.session);
    const choicesLine = lineAt(h, 1);
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    h.menu.staffedPathEntered();
    h.menu.staffedPathEntered();
    expect(h.main.cancels).toEqual([choicesLine.id]);
    expect(h.send()).toEqual([DISCLOSURE]);
    expect(h.scheduler.pendingCount()).toBe(0);
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual({ kind: 'waiting' });
    expect(h.send()).toEqual([REASON, welcomeChoices()]);
    expect(h.scheduler.pendingCount()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] stop works on the path as it does today: the menu stops for good, a welcome still waiting stays without its choices, and the choices offerAgain queued are withdrawn', () => {
    // Stopped on the path, with the welcome still waiting.
    const h = harness();
    h.menu.start(h.main.session);
    h.menu.act(STAFFED, h.main.session);
    h.menu.staffedPathEntered();
    h.menu.stop();
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual(STAFFED_CHOSEN);
    expect(h.menu.act(REPEAT, h.main.session)).toEqual(STAFFED_CHOSEN);
    h.menu.staffedPathEntered();
    expect(h.send()).toEqual([DISCLOSURE]);
    h.advance(ALL_REPEATS_MS * 3);
    expect(h.send()).toEqual([]);
    expect(h.ends()).toBe(0);

    // Stopped after the path led back, with the reason and the choices still waiting.
    const back = harness();
    back.menu.start(back.main.session);
    back.send();
    back.menu.act(STAFFED, back.main.session);
    back.menu.staffedPathEntered();
    back.menu.offerAgain(REASON, back.main.session);
    const choicesLine = lineAt(back, back.lines.length - 1);
    back.menu.stop();
    expect(back.main.cancels).toEqual([choicesLine.id]);
    expect(back.send()).toEqual([REASON]);
    expect(back.scheduler.pendingCount()).toBe(0);
    back.advance(ALL_REPEATS_MS * 3);
    expect(back.send()).toEqual([]);
    expect(back.ends()).toBe(0);
    expect([...h.misuse, ...back.misuse]).toEqual([]);
  });

  it('[F01] after the goodbye, entering the path changes nothing: nothing is withdrawn, the lines queued are said as queued, and offerAgain stays refused', () => {
    const h = harness();
    h.menu.start(h.main.session);
    expect(h.send()).toEqual([welcome()]);
    h.advance(ALL_REPEATS_MS);
    expect(h.ends()).toBe(1);
    h.menu.staffedPathEntered();
    expect(h.main.cancels).toEqual([]);
    expect(h.send()).toEqual([welcomeChoices(), LAST_CHOICES, WELCOME_GOODBYE]);
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual({ kind: 'ended' });
    expect(h.menu.act(STAFFED, h.main.session)).toEqual({ kind: 'ended' });
    h.advance(ALL_REPEATS_MS * 2);
    expect(h.send()).toEqual([]);
    expect(h.ends()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] once the menu was stopped, entering the path changes nothing: nothing more is withdrawn, offerAgain stays refused, and a mode chosen before is kept', () => {
    const h = harness();
    h.menu.start(h.main.session);
    h.menu.act(REPEAT, h.main.session);
    const choicesLine = lineAt(h, 1);
    h.menu.stop();
    expect(h.main.cancels).toEqual([choicesLine.id]);
    h.menu.staffedPathEntered();
    expect(h.main.cancels).toEqual([choicesLine.id]);
    expect(h.menu.offerAgain(REASON, h.main.session)).toEqual({ kind: 'ended' });
    expect(h.send()).toEqual([DISCLOSURE]);
    expect(h.scheduler.pendingCount()).toBe(0);

    const chosen = harness();
    chosen.menu.start(chosen.main.session);
    chosen.menu.act(SOLO, chosen.main.session);
    chosen.menu.stop();
    chosen.menu.staffedPathEntered();
    expect(chosen.menu.offerAgain(REASON, chosen.main.session)).toEqual({
      kind: 'chosen',
      mode: 'solo',
    });
    expect(chosen.send()).toEqual([DISCLOSURE]);
    expect([...h.misuse, ...chosen.misuse]).toEqual([]);
  });

  it('[F01] before the welcome was started, entering the path changes nothing: the menu still starts with the whole welcome and waits for a choice', () => {
    const h = harness();
    h.menu.staffedPathEntered();
    expect(h.lines).toEqual([]);
    expect(h.scheduler.pendingCount()).toBe(0);
    h.menu.start(h.main.session);
    expect(h.send()).toEqual([welcome()]);
    saysAt(h, WELCOME_MS + SILENCE_MS, [welcomeChoices()]);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] a copy of the welcome sent again while the call is on the path is worded without its choices; once the path has led back and the menu waits for a choice, a copy carries them again', () => {
    const h = harness();
    h.menu.start(h.main.session);
    const welcomeLine = lineAt(h, 0);
    expect(h.send()).toEqual([welcome()]);
    h.menu.act(STAFFED, h.main.session);
    // A choice alone leaves the welcome whole: the mode is not taken up yet.
    expect(welcomeLine.utterance.render()).toBe(welcome());
    h.menu.staffedPathEntered();
    expect(welcomeLine.utterance.render()).toBe(DISCLOSURE);
    h.menu.offerAgain(REASON, h.main.session);
    expect(welcomeLine.utterance.render()).toBe(welcome());
    h.menu.stop();
    expect(welcomeLine.utterance.render()).toBe(DISCLOSURE);
    expect(h.misuse).toEqual([]);
  });
});
