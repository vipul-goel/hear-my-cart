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
import type { DialogDeps } from '../types.js';
import {
  CHOOSE_WITH_KEYPAD,
  ESTIMATED_MS_PER_WORD,
  ESTIMATED_START_MS,
  UNANSWERED_REPEATS,
  WELCOME_GOODBYE,
  createWelcomeDialog,
  createWelcomeMenu,
  estimatedSpeakingMs,
  speechAtWelcome,
  type WelcomeMenu,
} from './index.js';

/*
 * The welcome menu alone, over the fake scheduler, with a stand-in session that records what is
 * said and whether the call was ended, and fails on any other use. The facades and the model fail
 * on any use as well: the welcome needs neither. After each test, every log line is searched for a
 * keypad character.
 *
 * Time on the fake scheduler moves by exactly the estimated speaking time of each line: the menu's
 * silence starts at the estimated end of the latest line it queued.
 */

const SILENCE_MS = 8_000;
const WELCOME_MS = estimatedSpeakingMs(welcome());
const CHOICES_MS = estimatedSpeakingMs(welcomeChoices());
/** From the welcome being queued to the goodbye, with no input at all. */
const ALL_REPEATS_MS = WELCOME_MS + SILENCE_MS + UNANSWERED_REPEATS * (CHOICES_MS + SILENCE_MS);

/** The controller's prompt for a key with no action at the welcome. */
const PROMPT = 'That key does nothing here. Press 0 to hear the choices again.';
const PROMPT_MS = estimatedSpeakingMs(PROMPT);
/** A line the controller says when a mode chosen cannot be taken up. */
const REASON = 'That choice cannot be taken up on this call.';
const REASON_MS = estimatedSpeakingMs(REASON);

const captures: LineCapture[] = [];

afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

interface Harness {
  readonly scheduler: FakeScheduler;
  readonly menu: WelcomeMenu;
  readonly session: FlowSession;
  /** Every utterance said, in order. */
  readonly said: Utterance[];
  /** Every other use of the session, the facades or the model. */
  readonly misuse: string[];
  /** How many times the call was asked to end. */
  ends(): number;
  /** The words said since the last call, rendered now. */
  heard(): string[];
  /** Whether the call is over, as the session reports it. */
  over: boolean;
  /** Advances the fake time. */
  advance(ms: number): void;
}

function harness(
  options: { readonly env?: Record<string, string>; readonly sayThrows?: boolean } = {},
): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  captures.push(capture);
  const call = CallHandleSchema.parse('welcomecall');
  const logger = createLogger({ destination: capture.destination }).child({ call });
  const loaded = loadConfig(options.env ?? {}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The configuration was refused.');
  const said: Utterance[] = [];
  const misuse: string[] = [];
  let ends = 0;
  let heardUpTo = 0;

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
        if (options.sayThrows === true) throw new Error('The speech queue failed.');
        said.push(utterance);
        return `said${'x'.repeat(said.length)}` as UtteranceId;
      },
      repeat: forbidden('speech.repeat'),
      cancel: forbidden('speech.cancel'),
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
      return h.over;
    },
    paused: forbidden('paused'),
    setPaused: forbidden('setPaused'),
    end(): void {
      ends += 1;
    },
  });

  const h: Harness = {
    scheduler,
    menu: createWelcomeMenu(deps),
    session,
    said,
    misuse,
    ends: () => ends,
    heard() {
      const words = said.slice(heardUpTo).map((utterance) => utterance.render());
      heardUpTo = said.length;
      return words;
    },
    over: false,
    advance(ms) {
      scheduler.advanceBy(ms);
    },
  };
  return h;
}

const REPEAT: Parameters<WelcomeMenu['act']>[0] = { kind: 'repeatChoices' };
const SOLO: Parameters<WelcomeMenu['act']>[0] = { kind: 'chooseMode', mode: 'solo' };
const STAFFED: Parameters<WelcomeMenu['act']>[0] = { kind: 'chooseMode', mode: 'staffed' };

/** Nothing is said up to 1 ms before `ms` from now, and `words` exactly then. */
function saysAt(h: Harness, ms: number, words: readonly string[]): void {
  h.advance(ms - 1);
  expect(h.heard()).toEqual([]);
  h.advance(1);
  expect(h.heard()).toEqual(words);
}

describe('[F01] the estimated speaking time of a line', () => {
  it('[F01] is the time for every word plus the time for the line to start, and nothing for no words', () => {
    expect(ESTIMATED_MS_PER_WORD).toBe(450);
    expect(ESTIMATED_START_MS).toBe(1_000);
    expect(estimatedSpeakingMs('Goodbye.')).toBe(1_000 + 450);
    expect(estimatedSpeakingMs('Press 1 for a solo demo.')).toBe(1_000 + 6 * 450);
    expect(estimatedSpeakingMs('  Press   0,  then  1 .  ')).toBe(1_000 + 4 * 450);
    expect(estimatedSpeakingMs('')).toBe(0);
    expect(estimatedSpeakingMs('   ')).toBe(0);
    expect(estimatedSpeakingMs('. , —')).toBe(0);
    // The welcome is 47 words.
    expect(WELCOME_MS).toBe(1_000 + 47 * 450);
  });

  it('[F01] errs long: slower than 150 words a minute, and the same for the same text', () => {
    for (const line of [welcome(), welcomeChoices(), speechAtWelcome(), WELCOME_GOODBYE, PROMPT]) {
      const words = line.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
      // 150 words a minute is 400 milliseconds a word.
      expect(estimatedSpeakingMs(line)).toBeGreaterThan(words * 400);
      expect(estimatedSpeakingMs(line)).toBe(estimatedSpeakingMs(line));
    }
    expect(estimatedSpeakingMs(welcome())).toBeGreaterThan(estimatedSpeakingMs(welcomeChoices()));
  });
});

describe('[F01] the welcome menu', () => {
  it('[F01] says the welcome once, at the answer priority, and waits for a choice', () => {
    const h = harness();
    h.menu.start(h.session);
    h.menu.start(h.session);
    expect(h.heard()).toEqual([welcome()]);
    expect(h.said.map((utterance) => utterance.priority)).toEqual(['answer']);
    expect(h.said[0]?.coalesceKey).toBeUndefined();
    expect(h.misuse).toEqual([]);
  });

  it('[F01] the welcome names the assistant, the simulation, the privacy request and the choices', () => {
    expect(welcome()).toContain('automated AI assistant');
    expect(welcome()).toContain('simulation');
    expect(welcome()).toContain('personal or payment details');
    expect(welcome().endsWith(welcomeChoices())).toBe(true);
  });

  it('[T01][F01] with no choice, the choices are said again 8 seconds after the estimated end of the welcome, then of each repeat, twice; then goodbye and the call ends', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    saysAt(h, WELCOME_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    expect(h.ends()).toBe(0);
    h.advance(CHOICES_MS + SILENCE_MS - 1);
    expect(h.heard()).toEqual([]);
    expect(h.ends()).toBe(0);
    h.advance(1);
    expect(h.heard()).toEqual([WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
    expect(UNANSWERED_REPEATS).toBe(2);
    // Nothing more, however long the call stays open.
    h.advance(ALL_REPEATS_MS * 3);
    expect(h.heard()).toEqual([]);
    expect(h.ends()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] the silence is the configured one', () => {
    const h = harness({ env: { WELCOME_REPEAT_MS: '3000' } });
    h.menu.start(h.session);
    h.heard();
    saysAt(h, WELCOME_MS + 3_000, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + 3_000, [welcomeChoices()]);
  });

  it('[F01] 0 says the choices again, and the wait and the count of repeats start over from the estimated end of the choices', () => {
    const h = harness();
    h.menu.start(h.session);
    h.advance(WELCOME_MS + SILENCE_MS);
    h.heard();
    // One repeat is unanswered; 0, once that repeat has been said, shows the caller is there.
    h.advance(CHOICES_MS + 1_000);
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    expect(h.ends()).toBe(0);
    saysAt(h, CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
  });

  it('[T01][F01] a line queued while the welcome is still estimated to be playing counts after the welcome', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(6_000);
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([welcomeChoices()]);
    saysAt(h, WELCOME_MS + CHOICES_MS + SILENCE_MS - 6_000, [welcomeChoices()]);
  });

  it('[F01] 1 and 2 choose a mode and stop the wait', () => {
    for (const [action, mode] of [
      [SOLO, 'solo'],
      [STAFFED, 'staffed'],
    ] as const) {
      const h = harness();
      h.menu.start(h.session);
      h.heard();
      h.advance(4_000);
      expect(h.menu.act(action, h.session)).toEqual({ kind: 'chosen', mode });
      h.advance(ALL_REPEATS_MS * 2);
      expect(h.heard()).toEqual([]);
      expect(h.ends()).toBe(0);
    }
  });

  it('[F01] after a choice the call could not carry out, 0 says the choices and the menu waits again', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    expect(h.menu.act(STAFFED, h.session)).toEqual({ kind: 'chosen', mode: 'staffed' });
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([welcomeChoices()]);
    // The welcome is still estimated to be playing: the choices count after it.
    saysAt(h, WELCOME_MS + CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    expect(h.menu.act(SOLO, h.session)).toEqual({ kind: 'chosen', mode: 'solo' });
  });

  it('[T01][F01] a mode that could not be taken up: the reason, then the choices, and the wait from the estimated end of both', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(WELCOME_MS + 1_000);
    expect(h.menu.act(STAFFED, h.session)).toEqual({ kind: 'chosen', mode: 'staffed' });
    expect(h.menu.offerAgain(REASON, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([REASON, welcomeChoices()]);
    expect(h.said.map((utterance) => utterance.priority)).toEqual(['answer', 'answer', 'answer']);
    saysAt(h, REASON_MS + CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    // The count of repeats started over: one more repeat, then the goodbye.
    saysAt(h, CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[T01][F01] a key with no action: its prompt is said by the menu, and the wait starts again from the estimated end of the prompt', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(WELCOME_MS + 2_000);
    expect(h.menu.otherKey(PROMPT, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([PROMPT]);
    expect(h.said.at(-1)?.priority).toBe('answer');
    saysAt(h, PROMPT_MS + SILENCE_MS, [welcomeChoices()]);
  });

  it('[T01][F01] a key with no action while the welcome is still estimated to be playing: its prompt counts after the welcome', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(6_000);
    expect(h.menu.otherKey(PROMPT, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([PROMPT]);
    saysAt(h, WELCOME_MS + PROMPT_MS + SILENCE_MS - 6_000, [welcomeChoices()]);
  });

  it('[T01][F01] a key with no action whose prompt is not said this time starts the wait again from the key, and the count of repeats too', () => {
    const h = harness();
    h.menu.start(h.session);
    h.advance(WELCOME_MS + SILENCE_MS);
    h.heard();
    // One repeat is unanswered; a key once that repeat has been said shows the caller is there.
    h.advance(CHOICES_MS + 1_000);
    expect(h.menu.otherKey(null, h.session)).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([]);
    saysAt(h, SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
  });

  it('[T01] speech at the welcome gets the fixed prompt and the choices, never the model, and the wait starts again from its estimated end', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(WELCOME_MS + 1_000);
    h.menu.speech(h.session);
    expect(h.heard()).toEqual([speechAtWelcome()]);
    expect(speechAtWelcome()).toBe(`${CHOOSE_WITH_KEYPAD} ${welcomeChoices()}`);
    expect(CHOOSE_WITH_KEYPAD).toBe('Please choose with the keypad.');
    saysAt(h, estimatedSpeakingMs(speechAtWelcome()) + SILENCE_MS, [welcomeChoices()]);
    expect(h.misuse).toEqual([]);
  });

  it('[F01] after the goodbye, nothing more is said and no choice is taken', () => {
    const h = harness();
    h.menu.start(h.session);
    h.advance(ALL_REPEATS_MS);
    expect(h.heard().at(-1)).toBe(WELCOME_GOODBYE);
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'ended' });
    expect(h.menu.act(SOLO, h.session)).toEqual({ kind: 'ended' });
    expect(h.menu.otherKey(PROMPT, h.session)).toEqual({ kind: 'ended' });
    expect(h.menu.offerAgain(REASON, h.session)).toEqual({ kind: 'ended' });
    h.menu.speech(h.session);
    h.advance(ALL_REPEATS_MS * 2);
    expect(h.heard()).toEqual([]);
    expect(h.ends()).toBe(1);
  });

  it('[F01] once stopped, nothing more is said; a mode chosen before is kept', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.menu.stop();
    h.advance(ALL_REPEATS_MS * 2);
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'ended' });
    expect(h.menu.offerAgain(REASON, h.session)).toEqual({ kind: 'ended' });
    h.menu.speech(h.session);
    expect(h.heard()).toEqual([]);

    const chosen = harness();
    chosen.menu.start(chosen.session);
    chosen.heard();
    chosen.menu.act(SOLO, chosen.session);
    chosen.menu.stop();
    expect(chosen.menu.act(REPEAT, chosen.session)).toEqual({ kind: 'chosen', mode: 'solo' });
    expect(chosen.menu.otherKey(PROMPT, chosen.session)).toEqual({ kind: 'chosen', mode: 'solo' });
    expect(chosen.menu.offerAgain(REASON, chosen.session)).toEqual({
      kind: 'chosen',
      mode: 'solo',
    });
    chosen.advance(ALL_REPEATS_MS * 2);
    expect(chosen.heard()).toEqual([]);
  });

  it('[F01] a call that is already over hears no repeat and is not ended again', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.over = true;
    h.advance(ALL_REPEATS_MS * 2);
    expect(h.heard()).toEqual([]);
    expect(h.ends()).toBe(0);
  });

  it('[F01] a speech queue that fails stops nothing: the menu still waits, repeats and ends the call', () => {
    const h = harness({ sayThrows: true });
    expect(() => {
      h.menu.start(h.session);
    }).not.toThrow();
    expect(h.menu.act(REPEAT, h.session)).toEqual({ kind: 'waiting' });
    // A line that was not queued adds no speaking time: the silence alone.
    h.advance(SILENCE_MS * 3 - 1);
    expect(h.ends()).toBe(0);
    h.advance(1);
    expect(h.ends()).toBe(1);
  });

  it('[F01] the welcome dialog of the contract is the welcome menu', () => {
    expect(createWelcomeDialog).toBe(createWelcomeMenu);
  });

  it('[F01] the goodbye is fixed words that state no fact about a bill', () => {
    expect(WELCOME_GOODBYE).toBe('No choice was made, so this call will end now. Goodbye.');
  });
});
