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
import { welcomeChoice } from '../spoken/index.js';
import type { DialogDeps } from '../types.js';
import {
  ESTIMATED_MS_PER_WORD,
  ESTIMATED_START_MS,
  KEYS_AT_WELCOME,
  LONGEST_WAIT_MS,
  UNANSWERED_REPEATS,
  WELCOME_GOODBYE,
  createWelcomeDialog,
  createWelcomeMenu,
  estimatedSpeakingMs,
  notUnderstoodAtWelcome,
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
/** The choices as the last repeat before the goodbye says them, naming 1 and 2 too. */
const LAST_CHOICES = welcomeChoices(true);
const LAST_CHOICES_MS = estimatedSpeakingMs(LAST_CHOICES);
/** From the welcome being queued to the goodbye, with no input at all. */
const ALL_REPEATS_MS = WELCOME_MS + CHOICES_MS + LAST_CHOICES_MS + 3 * SILENCE_MS;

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

/** The line for words that chose nothing, without 1 and 2 and with them. */
const NOT_UNDERSTOOD = notUnderstoodAtWelcome();
const NOT_UNDERSTOOD_WITH_KEYS = notUnderstoodAtWelcome(true);

/** Speech at the welcome, as the conversation hands it to the menu: read by the closed lists. */
function says(h: Harness, words: string): unknown {
  return h.menu.choose(welcomeChoice(words), h.session);
}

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
    // The welcome is 44 words.
    expect(WELCOME_MS).toBe(1_000 + 44 * 450);
  });

  it('[F01] errs long: slower than 150 words a minute, and the same for the same text', () => {
    for (const line of [
      welcome(),
      welcomeChoices(),
      LAST_CHOICES,
      notUnderstoodAtWelcome(),
      WELCOME_GOODBYE,
      PROMPT,
    ]) {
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

  it('[T01][F01] with no choice, the choices are said again 8 seconds after the estimated end of the welcome, then of each repeat, twice, the second time with 1 and 2 named; then goodbye and the call ends', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    saysAt(h, WELCOME_MS + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    expect(h.ends()).toBe(0);
    h.advance(LAST_CHOICES_MS + SILENCE_MS - 1);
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
    saysAt(h, CHOICES_MS + 3_000, [LAST_CHOICES]);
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
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    expect(h.ends()).toBe(0);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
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
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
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
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
  });

  it('[T01] speech at the welcome that chooses nothing gets a fixed line with the two words, never the model, and the wait starts again from its estimated end', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(WELCOME_MS + 1_000);
    expect(says(h, 'How much is the coffee?')).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([NOT_UNDERSTOOD]);
    expect(h.said.at(-1)?.priority).toBe('answer');
    saysAt(h, estimatedSpeakingMs(NOT_UNDERSTOOD) + SILENCE_MS, [welcomeChoices()]);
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
    for (const words of ['Demo.', 'Code.', 'Hello?']) {
      expect(says(h, words)).toEqual({ kind: 'ended' });
    }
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
    expect(says(h, 'Demo.'), 'no mode is chosen').toEqual({ kind: 'waiting' });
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

describe('[T01] a caller who is active while the menu waits', () => {
  /** The caller is active every `everyMs`, from now on, for as long as the test goes on. */
  function noise(h: Harness, everyMs: number): void {
    const again = (): void => {
      h.menu.callerActive();
      h.scheduler.schedule(everyMs, again);
    };
    h.scheduler.schedule(everyMs, again);
  }

  it('[T01][F01] just before a repeat: the silence starts again from that moment, and the repeat still counts as the first', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(WELCOME_MS + SILENCE_MS - 1);
    h.menu.callerActive();
    expect(h.heard(), 'said for the activity').toEqual([]);
    saysAt(h, SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
    expect(h.misuse).toEqual([]);
  });

  it('[T01][F01] just before the goodbye: the call does not end until the silence has run again, and then it does, with no third repeat', () => {
    const h = harness();
    h.menu.start(h.session);
    h.advance(ALL_REPEATS_MS - 1);
    h.heard();
    h.menu.callerActive();
    h.advance(SILENCE_MS - 1);
    expect(h.ends()).toBe(0);
    expect(h.heard()).toEqual([]);
    // The words that follow are taken as at any other time.
    const chosen = harness();
    chosen.menu.start(chosen.session);
    chosen.advance(ALL_REPEATS_MS - 1);
    chosen.menu.callerActive();
    chosen.advance(SILENCE_MS - 1);
    expect(says(chosen, 'I have a code.')).toEqual({ kind: 'chosen', mode: 'staffed' });

    h.advance(1);
    expect(h.heard()).toEqual([WELCOME_GOODBYE]);
    expect(h.ends()).toBe(1);
  });

  it('[T01][F01] without end: each wait is over 30 seconds after the menu’s speech was, as if nobody had spoken', () => {
    expect(LONGEST_WAIT_MS).toBe(30_000);
    for (const everyMs of [100, 1_700, SILENCE_MS - 1]) {
      const h = harness();
      h.menu.start(h.session);
      h.heard();
      noise(h, everyMs);
      saysAt(h, WELCOME_MS + LONGEST_WAIT_MS, [welcomeChoices()]);
      saysAt(h, CHOICES_MS + LONGEST_WAIT_MS, [LAST_CHOICES]);
      expect(h.ends()).toBe(0);
      saysAt(h, LAST_CHOICES_MS + LONGEST_WAIT_MS, [WELCOME_GOODBYE]);
      expect(h.ends()).toBe(1);
    }
  });

  it('[T01][F01] a configured silence longer than that is waited for once, and not cut short', () => {
    const silence = LONGEST_WAIT_MS + 10_000;
    const h = harness({ env: { WELCOME_REPEAT_MS: String(silence) } });
    h.menu.start(h.session);
    h.heard();
    noise(h, 5_000);
    saysAt(h, WELCOME_MS + silence, [welcomeChoices()]);
  });

  it('[T01][F01] while the menu’s own speech is estimated to be playing the wait is what it was, for the welcome, a repeat and the line for a key', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    h.advance(1_000);
    h.menu.callerActive();
    h.advance(WELCOME_MS - 2_000);
    h.menu.callerActive();
    h.advance(1_000);
    h.menu.callerActive();
    saysAt(h, SILENCE_MS, [welcomeChoices()]);
    h.advance(CHOICES_MS - 1);
    h.menu.callerActive();
    saysAt(h, 1 + SILENCE_MS, [LAST_CHOICES]);
    h.menu.otherKey(PROMPT, h.session);
    h.heard();
    h.menu.callerActive();
    saysAt(h, LAST_CHOICES_MS + PROMPT_MS + SILENCE_MS, [welcomeChoices()]);
  });

  it('[T01][F01] changes nothing before the start, once a mode was chosen, on the staffed path, after the goodbye and once stopped', () => {
    const states: readonly [string, (h: Harness) => void][] = [
      ['before the start', () => undefined],
      [
        'a mode chosen',
        (h) => {
          h.menu.start(h.session);
          h.menu.act(SOLO, h.session);
        },
      ],
      [
        'on the staffed path',
        (h) => {
          h.menu.start(h.session);
          h.menu.act(STAFFED, h.session);
          h.menu.staffedPathEntered();
        },
      ],
      [
        'after the goodbye',
        (h) => {
          h.menu.start(h.session);
          h.advance(ALL_REPEATS_MS);
        },
      ],
      [
        'once stopped',
        (h) => {
          h.menu.start(h.session);
          h.menu.stop();
        },
      ],
    ];
    for (const [name, reach] of states) {
      const h = harness();
      reach(h);
      h.heard();
      const ends = h.ends();
      h.menu.callerActive();
      expect(h.scheduler.pendingCount(), name).toBe(0);
      h.advance(ALL_REPEATS_MS);
      expect(h.heard(), name).toEqual([]);
      expect(h.ends(), name).toBe(ends);
    }
  });

  it('[T15] leaves no log line', () => {
    const h = harness();
    h.menu.start(h.session);
    noise(h, 1_000);
    h.advance(WELCOME_MS + LONGEST_WAIT_MS - 1);
    expect(captures.at(-1)?.records()).toEqual([]);
  });
});

describe('[T01] the choice said at the welcome', () => {
  it('[T01][F01] the demo chooses as 1 does, and a code from the cashier as 2 does; nothing is said, and the wait stops', () => {
    for (const [words, step] of [
      ['Demo.', { kind: 'chosen', mode: 'solo' }],
      ['I would like to try the demo, please.', { kind: 'chosen', mode: 'solo' }],
      ['Code.', { kind: 'chosen', mode: 'staffed' }],
      ['I have a code.', { kind: 'chosen', mode: 'staffed' }],
    ] as const) {
      const h = harness();
      h.menu.start(h.session);
      h.heard();
      expect(says(h, words), words).toEqual(step);
      expect(h.scheduler.pendingCount(), 'timers').toBe(0);
      h.advance(ALL_REPEATS_MS * 2);
      expect(h.heard()).toEqual([]);
      expect(h.ends()).toBe(0);
      expect(h.misuse).toEqual([]);
    }
  });

  it('[T01][F01] a code said at once goes along with the choice', () => {
    const h = harness();
    h.menu.start(h.session);
    expect(says(h, 'My code is five zero seven three eight one.')).toEqual({
      kind: 'chosen',
      mode: 'staffed',
      code: '507381',
    });
  });

  it('[T01][F01] asking to hear it again gets the choices, and asking for the keys gets 1, 2 and 0', () => {
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    expect(says(h, 'Say that again.')).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([welcomeChoices()]);
    expect(says(h, 'Which keys can I use?')).toEqual({ kind: 'waiting' });
    expect(h.heard()).toEqual([KEYS_AT_WELCOME]);
    expect(KEYS_AT_WELCOME).toBe(
      'Press 1 for the demo, 2 if you have a code from the cashier, or 0 to hear the choices again.',
    );
  });

  it('[T01][F01] words that choose nothing, a bare yes or no among them, get the two words; from the second time in a row on, 1 and 2 as well', () => {
    expect(NOT_UNDERSTOOD).toBe(
      'Please say demo to try the demo, or code if you have a code from the cashier.',
    );
    expect(NOT_UNDERSTOOD_WITH_KEYS).toBe(
      `${NOT_UNDERSTOOD} You can also press 1 for the demo, or 2 if you have a code.`,
    );
    const h = harness();
    h.menu.start(h.session);
    h.heard();
    for (const [words, line] of [
      ['Yes.', NOT_UNDERSTOOD],
      ['No.', NOT_UNDERSTOOD_WITH_KEYS],
      ['How much is the coffee?', NOT_UNDERSTOOD_WITH_KEYS],
    ] as const) {
      expect(says(h, words)).toEqual({ kind: 'waiting' });
      expect(h.heard(), words).toEqual([line]);
    }
    expect(says(h, 'Demo.')).toEqual({ kind: 'chosen', mode: 'solo' });
  });

  it('[T01][F01] a key, and words that were understood, start that count again', () => {
    const resets: readonly [string, (h: Harness) => unknown][] = [
      ['0', (h) => h.menu.act(REPEAT, h.session)],
      ['a key with no action', (h) => h.menu.otherKey(PROMPT, h.session)],
      ['a key with no action, its prompt not said', (h) => h.menu.otherKey(null, h.session)],
      ['say that again', (h) => says(h, 'Say that again.')],
      ['the keys', (h) => says(h, 'Which keys can I use?')],
      [
        'a choice that led back',
        (h) => {
          says(h, 'Code.');
          h.menu.staffedPathEntered();
          h.menu.offerAgain(REASON, h.session);
        },
      ],
    ];
    for (const [name, reset] of resets) {
      const h = harness();
      h.menu.start(h.session);
      says(h, 'Hello?');
      reset(h);
      h.heard();
      says(h, 'Hello?');
      expect(h.heard(), name).toEqual([NOT_UNDERSTOOD]);
      says(h, 'Hello?');
      expect(h.heard(), name).toEqual([NOT_UNDERSTOOD_WITH_KEYS]);
    }
  });

  it('[T01][F01] words show the caller is there: the count of silent repeats starts over', () => {
    const h = harness();
    h.menu.start(h.session);
    h.advance(WELCOME_MS + SILENCE_MS + CHOICES_MS + SILENCE_MS + LAST_CHOICES_MS);
    h.heard();
    says(h, 'Hello?');
    h.heard();
    saysAt(h, estimatedSpeakingMs(NOT_UNDERSTOOD) + SILENCE_MS, [welcomeChoices()]);
    saysAt(h, CHOICES_MS + SILENCE_MS, [LAST_CHOICES]);
    saysAt(h, LAST_CHOICES_MS + SILENCE_MS, [WELCOME_GOODBYE]);
  });

  it('[T15] nothing said at the welcome is logged, nor that a code was said: the lines are those of the keys', () => {
    const keyed = harness();
    keyed.menu.start(keyed.session);
    keyed.menu.act(STAFFED, keyed.session);
    const events = captures
      .at(-1)
      ?.records()
      .map(({ event, msg }) => ({ event, msg }));
    for (const words of ['Code.', 'My code is five zero seven three eight one.']) {
      const h = harness();
      h.menu.start(h.session);
      says(h, 'Hello?');
      says(h, words);
      const records = captures.at(-1)?.records() ?? [];
      expect(records.map(({ event, msg }) => ({ event, msg }))).toEqual(events);
    }
  });
});
