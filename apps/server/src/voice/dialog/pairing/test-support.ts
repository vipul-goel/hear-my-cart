import { CallHandleSchema, LaneLabelSchema, type IntentProposal } from '@hear-my-cart/contracts';
import { err, ok, type Clock, type Result, type Scheduler } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, expect } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { IntentProvider } from '../../../ai/index.js';
import { loadConfig } from '../../../config/index.js';
import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import type {
  CallStanding,
  LaneReadback,
  PairingStepRefusal,
  SessionFacade,
  VoiceFacades,
} from '../../../services/facade.js';
import type { FlowSession, Utterance, UtteranceId } from '../../session/types.js';
import { codeReply, laneReply } from '../spoken/index.js';
import type { DialogDeps } from '../types.js';
import {
  createPairingDialog,
  type PairingAnnouncement,
  type PairingDialog,
  type PairingKeyAction,
  type PairingStep,
} from './index.js';

/*
 * The pairing dialog alone, for its unit tests. The session facade the dialog is given records every
 * call into it and answers as the fake facades of a call that has not paired do, with a code that
 * matches and the lane it reserves, until a test replaces one of its answers (`script`). The
 * session the dialog is handed records every line queued and fails on any other use, but for the
 * question whether a line was cut off unheard; so do the other three facades, the model and the
 * clock, which the dialog has no use for. Its timers run on the fake scheduler, and the steps they
 * lead to are kept (`timed`). Speech reaches the dialog as the conversation hands it over, read by
 * the closed lists (`says`, `answers`).
 *
 * After each test, every log line written by a rig is checked: no keypad character, no item word,
 * and no word of a store or a lane. Nothing here is used by production code.
 */

/** The code the fake facades accept, and the lane it reserves. The lane label holds a digit. */
export const CODE = '507381';
/** The same code as a caller says it. */
export const SPOKEN_CODE = 'Five zero seven, three eight one.';
export const LANE = 'Lane 7Q';
/** The store of the bundled demo catalog. */
export const STORE = 'Hear My Cart Demo Store';

/* The lines of the code entry and the readback, as the caller hears them. */

export const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
export const CODE_PROMPT_OR_TYPE =
  'Please say the six-digit code from the cashier, or type it on the keypad.';
export const ALL_SIX = 'Please say all six digits of the code.';
export const ALL_SIX_OR_TYPE = 'Please say all six digits of the code, or type them on the keypad.';
export const CODE_NOT_ACCEPTED = `That code was not accepted. ${CODE_PROMPT}`;
export const CODE_NOT_ACCEPTED_OR_TYPE = `That code was not accepted. ${CODE_PROMPT_OR_TYPE}`;
/** The store and the lane alone, with the question, and with the keys that answer it. */
export const LANE_ALONE = 'That is Lane 7Q at Hear My Cart Demo Store.';
export const QUESTION = `${LANE_ALONE} Shall I connect you?`;
export const QUESTION_WITH_KEYS = `${QUESTION} Say yes or no, or press 1 for yes, 2 for no.`;

export const CONNECT: PairingKeyAction = Object.freeze({ kind: 'connect' });
export const REJECT: PairingKeyAction = Object.freeze({ kind: 'reject' });
export const ACCEPTED: PairingAnnouncement = Object.freeze({ kind: 'pairingLinked' });
export const NOT_COMPLETED: PairingAnnouncement = Object.freeze({ kind: 'pairingNotCompleted' });

export const STAY: PairingStep = Object.freeze({ kind: 'stay' });
export const CODE_STEP: PairingStep = Object.freeze({ kind: 'code' });
export const READBACK_STEP: PairingStep = Object.freeze({ kind: 'readback' });
export const WAIT_STEP: PairingStep = Object.freeze({ kind: 'wait' });
export const LINKED_STEP: PairingStep = Object.freeze({ kind: 'linked' });

/** A step back to the welcome menu with its reason. */
export function welcomeStep(reason: string): PairingStep {
  return { kind: 'welcome', reason };
}

/** The lane and the store the fake facades read back. */
export const READBACK: LaneReadback = Object.freeze({
  store: STORE,
  lane: LaneLabelSchema.parse(LANE),
});

/** A refusal of the session facade. */
export function refused(refusal: PairingStepRefusal): Result<never, PairingStepRefusal> {
  return err(refusal);
}

/** The answer of a pairing step that went through. */
export const DONE: Result<null, PairingStepRefusal> = ok(null);

/** Words of the demo catalog that must never appear in a log line. */
const ITEM_WORDS =
  /\b(?:coffee|instant|filter|bread|rice|tea|packets?|loaf|loaves|bags?|box(?:es)?)\b/i;

/** Words of a store or a lane, which a log line must never hold. */
const PLACE_WORDS = /\b(?:lane|store|demo)\b/i;

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    const logged = capture.textWithoutLoggerNumbers();
    expect(logged, 'a log line holds a keypad character').not.toMatch(KEYPAD_CHARACTER);
    expect(logged, 'a log line holds an item word').not.toMatch(ITEM_WORDS);
    expect(logged, 'a log line names a store or a lane').not.toMatch(PLACE_WORDS);
  }
});

/** What the session facade answers. Each may be replaced by a test. */
export interface SessionScript {
  standing: () => CallStanding;
  enterCode: (code: string) => Result<LaneReadback, PairingStepRefusal>;
  confirmLane: () => Result<null, PairingStepRefusal>;
  rejectLane: () => Result<null, PairingStepRefusal>;
}

export interface PairingRigOptions {
  /** How the fake facades start. Default: unpaired. */
  readonly start?: 'unpaired' | 'linked' | 'solo';
  /** Changes the dependencies the dialog is built with, for example to give it a broken logger. */
  readonly deps?: (deps: DialogDeps) => DialogDeps;
}

export interface PairingRig {
  readonly dialog: PairingDialog;
  /** The session every method is handed. */
  readonly session: FlowSession;
  /** The fake facades behind the session facade's default answers. */
  readonly fakes: FakeFacades;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  /** What the session facade answers now. */
  readonly script: SessionScript;
  /** Every code handed to `enterCode`, oldest first. */
  readonly codes: readonly string[];
  /** Every use of something the dialog must not use, oldest first. */
  readonly misuse: readonly string[];
  /** The steps that a timer of the dialog led to since `start`, oldest first. */
  readonly timed: readonly PairingStep[];
  /** The staffed path chosen at the welcome, with the code when the caller said it at once. */
  begin(code?: string): PairingStep;
  /** Speech in the code entry, as the conversation hands it over. */
  says(transcript: string): PairingStep;
  /** Speech at the store and lane readback, as the conversation hands it over. */
  answers(transcript: string): PairingStep;
  /** While true, the session's speech queue throws, and queues nothing. */
  sayThrows: boolean;
  /** While true, a line is rendered, and its send then fails: the dialog hears of no line sent. */
  sendFails: boolean;
  /** While true, the session is certain that the line queued last was cut off unheard. */
  cutUnheard: boolean;
  /**
   * While true, a line queued stays in the queue until the test looks (`heard`), and is rendered
   * only then, as one not sent yet. While false, as at the start, each line is sent, and so
   * rendered, as soon as the step that queued it has queued it.
   */
  queueHolds: boolean;
  /** The session facade's methods called since the last look, by name, oldest first. */
  calls(): string[];
  /**
   * The lines queued since the last look, in the words they were sent with; a line still held is
   * sent now. Each must be queued as an answer, with a render function and nothing else.
   */
  heard(): string[];
}

/** A pairing dialog over a recording session facade, as the module's unit tests use it. */
export function pairingRig(options: PairingRigOptions = {}): PairingRig {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const call = CallHandleSchema.parse('pairingcall');
  const logger = createLogger({ destination: capture.destination }).child({ call });
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('The configuration was refused.');

  const fakes = createFakeFacades({
    clock: scheduler,
    call,
    start: options.start ?? 'unpaired',
    pairing: { code: CODE, lane: LANE },
  });
  const misuse: string[] = [];
  const facadeCalls: string[] = [];
  const codes: string[] = [];
  /** Every line queued, with the words it was sent with; null while it is held. */
  const said: { readonly utterance: Utterance; readonly words: string | null }[] = [];
  let heardUpTo = 0;

  const forbidden = (name: string) => (): never => {
    misuse.push(name);
    throw new Error(`The pairing dialog used ${name}.`);
  };
  const forbiddenFacade = <T extends object>(name: string): T =>
    new Proxy({} as T, {
      get(_target, property): never {
        misuse.push(`${name}.${String(property)}`);
        throw new Error(`The pairing dialog used the ${name} facade.`);
      },
    });

  const script: SessionScript = {
    standing: () => fakes.session.standing(),
    enterCode: (code) => fakes.session.enterCode(code),
    confirmLane: () => fakes.session.confirmLane(),
    rejectLane: () => fakes.session.rejectLane(),
  };
  const session: SessionFacade = Object.freeze({
    standing(): CallStanding {
      facadeCalls.push('standing');
      return script.standing();
    },
    enterCode(code: string): Result<LaneReadback, PairingStepRefusal> {
      facadeCalls.push('enterCode');
      codes.push(code);
      return script.enterCode(code);
    },
    confirmLane(): Result<null, PairingStepRefusal> {
      facadeCalls.push('confirmLane');
      return script.confirmLane();
    },
    rejectLane(): Result<null, PairingStepRefusal> {
      facadeCalls.push('rejectLane');
      return script.rejectLane();
    },
    startSolo: forbidden('session.startSolo'),
    soloSignal: forbidden('session.soloSignal'),
    onMessage: forbidden('session.onMessage'),
  });
  const facades: VoiceFacades = {
    session,
    query: forbiddenFacade('query'),
    draft: forbiddenFacade('draft'),
    request: forbiddenFacade('request'),
  };
  const intents: IntentProvider = {
    provider: 'fake',
    propose: (): Promise<IntentProposal> => {
      misuse.push('intents.propose');
      return new Promise<IntentProposal>(() => undefined);
    },
  };
  const clock: Clock = {
    now: (): number => {
      misuse.push('clock.now');
      return scheduler.now();
    },
  };
  const timers: Scheduler = {
    schedule: (delayMs, callback) => scheduler.schedule(delayMs, callback),
  };
  const deps: DialogDeps = {
    call,
    config: loaded.config,
    logger,
    clock,
    scheduler: timers,
    intents,
    facades,
  };
  const timed: PairingStep[] = [];

  /** Renders a line as the queue sends it, and tells the dialog that the platform took it. */
  const send = (utterance: Utterance): string => {
    const words = utterance.render();
    if (!rig.sendFails) rig.dialog.lineSent(words);
    return words;
  };

  const flowSession: FlowSession = Object.freeze({
    handle: call,
    turns: Object.freeze({
      current: forbidden('turns.current'),
      begin: forbidden('turns.begin'),
      invalidate: forbidden('turns.invalidate'),
    }),
    input: Object.freeze({
      mode: forbidden('input.mode'),
      setMode: forbidden('input.setMode'),
      collect: forbidden('input.collect'),
    }),
    speech: Object.freeze({
      say(utterance: Utterance): UtteranceId {
        if (rig.sayThrows) throw new Error('The speech queue failed.');
        said.push({ utterance, words: rig.queueHolds ? null : send(utterance) });
        return `line${'x'.repeat(said.length)}` as UtteranceId;
      },
      cutUnheard: (id: UtteranceId): boolean =>
        rig.cutUnheard && id === `line${'x'.repeat(said.length)}`,
      repeat: forbidden('speech.repeat'),
      cancel: forbidden('speech.cancel'),
      waiting: forbidden('speech.waiting'),
    }),
    playback: Object.freeze({ observedShapes: forbidden('playback.observedShapes') }),
    gate: Object.freeze({
      begin: forbidden('gate.begin'),
      pending: forbidden('gate.pending'),
      end: forbidden('gate.end'),
      interrupted: forbidden('gate.interrupted'),
      understood: forbidden('gate.understood'),
    }),
    get ended(): boolean {
      misuse.push('ended');
      return false;
    },
    paused: forbidden('paused'),
    setPaused: forbidden('setPaused'),
    end: forbidden('end'),
  });

  const rig: PairingRig = {
    dialog: createPairingDialog(options.deps === undefined ? deps : options.deps(deps)),
    session: flowSession,
    fakes,
    scheduler,
    capture,
    script,
    codes,
    misuse,
    timed,
    begin(code) {
      const byTimer = (work: () => PairingStep): void => {
        timed.push(work());
      };
      return rig.dialog.start(flowSession, code === undefined ? { byTimer } : { byTimer, code });
    },
    says: (transcript) => rig.dialog.spokenCode(codeReply(transcript), flowSession),
    answers: (transcript) => rig.dialog.spokenAnswer(laneReply(transcript), flowSession),
    sayThrows: false,
    sendFails: false,
    cutUnheard: false,
    queueHolds: false,
    calls: () => facadeCalls.splice(0),
    heard() {
      const fresh = said.slice(heardUpTo);
      heardUpTo = said.length;
      return fresh.map(({ utterance, words }) => {
        expect(Object.keys(utterance), 'what a line is queued with').toEqual([
          'priority',
          'render',
        ]);
        expect(utterance.priority, 'the priority of a line').toBe('answer');
        return words ?? send(utterance);
      });
    },
  };
  return rig;
}

/** Forgets what the rig heard and the calls it saw: the next look starts from now. */
function forget(rig: PairingRig): PairingRig {
  rig.heard();
  rig.calls();
  return rig;
}

/** A rig whose dialog is in the code entry: 2 at the welcome, on a call with attempts left. */
export function atCodeEntry(options: PairingRigOptions = {}): PairingRig {
  const rig = pairingRig(options);
  expect(rig.begin(), '2 at the welcome').toEqual(CODE_STEP);
  return forget(rig);
}

/** A rig whose dialog is at the readback: the code entry, then the code that matches. */
export function atReadback(options: PairingRigOptions = {}): PairingRig {
  const rig = atCodeEntry(options);
  expect(rig.dialog.code(CODE, rig.session), 'the code that matches').toEqual(READBACK_STEP);
  return forget(rig);
}

/** A rig whose dialog waits for the cashier: the readback, then 1. */
export function inWait(options: PairingRigOptions = {}): PairingRig {
  const rig = atReadback(options);
  expect(rig.dialog.act(CONNECT, rig.session), '1 at the readback').toEqual(WAIT_STEP);
  return forget(rig);
}

/** A rig whose dialog led the call to the linked call: the wait, then the cashier's accept. */
export function linkedRig(options: PairingRigOptions = {}): PairingRig {
  const rig = inWait(options);
  rig.fakes.pairing.accept();
  expect(rig.dialog.heard(ACCEPTED, rig.session), 'the cashier accepts').toEqual(LINKED_STEP);
  return forget(rig);
}

/** A rig whose dialog led the call back to the welcome: 2 at the readback. */
export function backAtWelcome(options: PairingRigOptions = {}): PairingRig {
  const rig = atReadback(options);
  expect(rig.dialog.act(REJECT, rig.session).kind, '2 at the readback').toBe('welcome');
  return forget(rig);
}
