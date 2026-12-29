import {
  DraftIdSchema,
  VersionSchema,
  type IntentFailure,
  type IntentProposal,
} from '@hear-my-cart/contracts';

import basket from '../../../../../../fixtures/basket.json' with { type: 'json' };
import { buildIntentContext } from '../../../ai/index.js';
import type { AppLogger } from '../../../logging/index.js';
import type {
  CallFlow,
  CallFlowDeps,
  Confirmation,
  ConfirmationEndReason,
  ConsumedKeyResult,
  FlowSession,
  SessionPrompts,
  SpeechTurn,
  Turn,
  UtteranceId,
} from '../../session/types.js';
import {
  fullFlowUnavailable,
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeNotUnderstood,
  probePaused,
  probeResumed,
  probeUnderstood,
  sessionPrompts,
  type ProbeConsentResult,
} from '../../templates/index.js';
import { probeAskAgain, probeReadbackStopped } from '../../templates/probe.js';
import { startWaitingLine } from '../controller/waiting-line.js';
import { createWordlessSound } from '../controller/wordless-sound.js';
import { sampleCandidates, sampleTotalLine } from './sample.js';

/*
 * The two call flows of this build.
 *
 * The probe flow serves the first live-call checks: a greeting, one question through the
 * language service, the spoken total of the sample bill, and a keypad test on the real consent
 * gate. The keypad test opens a confirmation for a draft that exists nowhere: a consent ends the
 * call with a line that says nothing was sent. The flow sends nothing, creates no request or card
 * and calls no service.
 *
 * A key 2 at any time during the keypad test, before the gate armed too, ends it as cancelled:
 * the caller hears so, then goodbye, and the call ends. With the fail-closed tracker this is the
 * way to end the keypad test early. After three interrupted readings the consent gate stops reading
 * the message by itself, and the line for that names the two keys that act, 7 and 2, and no keypad
 * menu, since this call has none.
 *
 * The keypad test also shows how early the platform reports that a caller has begun to speak. Once
 * the gate is armed, a key other than 1, 2, 7 and star is ignored and gets no line, and words get
 * none either. So a tester can press such a key, speak right after it, and do so again and again: the
 * relay socket's log lines give the time of the key, of the first sign of speech and of the words,
 * with nothing said in between.
 *
 * The gate holds a pending confirmation from each final caller utterance until the flow says it
 * has worked out the words. This flow works out nothing in the keypad-test stage, so it says so
 * at once for every turn it does not send to the language service, and for its one question
 * when the answer comes back. A 1 after speaking is therefore never held on the test call.
 *
 * A question that takes longer than usual gets "One moment." once, as in the full conversation
 * (`controller/waiting-line.ts`). The question comes before the keypad test, so no confirmation is
 * pending then. An answer that the caller's voice cut off is not said again here: the readback of
 * the keypad test follows it at once, and the consent gate reads that again by itself.
 *
 * A sound of the caller, such as a cough, that the platform reports as an interruption ends a
 * question that is still being worked out, and its answer is dropped. When no words follow, the caller
 * is asked once to ask again, after the wait of `controller/wordless-sound.ts`, so that the call and
 * the caller do not wait for each other. Words, a key and the end of the call each end that wait, and
 * nothing is said for it while speech is paused. It belongs to the question alone: in the keypad test
 * no such wait runs and no such line is said.
 *
 * The star key pauses and resumes speech interpretation while the caller may ask the question or
 * try the keypad test, so that pause mode can be observed on a live call. Pausing ends a pending
 * keypad test as `paused`; the flow then opens a new one at once, with a fresh life, so that keys
 * can still be tried while speech is paused. The new one starts unarmed like any other, and only
 * the gate decides when it arms. Star never cancels the keypad test and never ends the call.
 *
 * The unavailable flow tells the caller that the full conversation is not available yet and ends
 * the call.
 *
 * Every spoken line is a template. Model text is never spoken: only the intent's kind or the
 * failure class picks a line. Log lines carry fixed words and names only: never a key, a
 * transcript, spoken text, a model reply, an amount or an identifier of the call.
 */

/**
 * How long the keypad test's confirmation stays open, in milliseconds: 120 seconds, from its opening
 * and again from its opening after star. That is longer than a draft or an offer to withdraw lives in
 * the full conversation, so that a tester has the time to press a key and speak, six times over.
 */
export const PROBE_DRAFT_LIFE_MS = 120_000;

/** The draft the keypad test's confirmation names. No such draft exists anywhere. */
export const PROBE_DRAFT_ID = DraftIdSchema.parse('probe-keypad-test');

/** The target version the keypad test's readback is bound to. It never changes. */
export const PROBE_TARGET_VERSION = VersionSchema.parse(1);

/**
 * What the session says in the keypad test: the session prompts, but for the line that stops the
 * replays, which names no keypad menu here, as the test call has none.
 */
const PROBE_PROMPTS: SessionPrompts = Object.freeze({
  ...sessionPrompts,
  readbackStopped: probeReadbackStopped,
});

/** One coalescing key for the lines about an ignored key, so a burst of keys gives one line. */
export const PROBE_KEY_RESULT_COALESCE_KEY = 'probeKeyResult';

/**
 * Where the probe call stands.
 * - `waiting`: not started yet;
 * - `question`: the caller may ask one question;
 * - `consent`: the total has been said and the keypad test is open;
 * - `done`: the call is ending or over.
 */
export type ProbeStage = 'waiting' | 'question' | 'consent' | 'done';

const UNAVAILABLE_FAILURE: IntentFailure = 'unavailable';

function safeLog(logger: AppLogger, fields: object, message: string): void {
  try {
    logger.info(fields, message);
  } catch {
    // A failing log line never stops the call.
  }
}

/** The flow of the first live-call checks. */
export function createProbeFlow(deps: CallFlowDeps): CallFlow {
  const { logger, clock, scheduler } = deps;
  let stage: ProbeStage = 'waiting';
  let wentOn = false;
  let finished = false;
  /** The question sent to the language service last, until the caller does something else. */
  let asked: Turn | null = null;
  /** The line that asks for the question again, as it was queued last. */
  let askAgain: UtteranceId | null = null;
  /** The call's session, once it has started. */
  let ofCall: FlowSession | null = null;

  /** Runs when a sound has ended the question and no words have come. */
  const wordlessSound = createWordlessSound(scheduler, () => {
    if (ofCall === null || stage !== 'question' || ofCall.paused()) return;
    askAgain = ofCall.speech.say({ priority: 'answer', render: probeAskAgain });
  });

  /**
   * Words or a key came, the call goes on to the keypad test, or it is over: no words are awaited
   * any more, and the line that asks for the question again is taken back if it was not sent yet.
   */
  const stopAwaitingWords = (session: FlowSession): void => {
    asked = null;
    wordlessSound.stop();
    if (askAgain !== null) session.speech.cancel(askAgain);
    askAgain = null;
  };

  const log = (fields: object, message: string): void => {
    safeLog(logger, fields, message);
  };

  const enter = (next: ProbeStage): void => {
    if (stage === next) return;
    stage = next;
    log({ event: 'probeStage', stage: next }, 'probe stage changed');
  };

  const say = (session: FlowSession, render: () => string, coalesceKey?: string): void => {
    session.speech.say(
      coalesceKey === undefined
        ? { priority: 'answer', render }
        : { priority: 'answer', render, coalesceKey },
    );
  };

  const sayResult = (session: FlowSession, result: ProbeConsentResult): void => {
    say(session, () => probeConsentResult(result));
  };

  /** Says goodbye and ends the call, once. */
  const finish = (session: FlowSession): void => {
    if (finished) return;
    finished = true;
    enter('done');
    say(session, probeGoodbye);
    session.end();
  };

  /**
   * Opens the keypad test's confirmation, which lives `PROBE_DRAFT_LIFE_MS` from now. When the gate
   * refuses, the call says goodbye and ends.
   */
  const openKeypadTest = (session: FlowSession): void => {
    try {
      session.gate.begin({
        subject: { kind: 'draft', draftId: PROBE_DRAFT_ID },
        targetVersion: PROBE_TARGET_VERSION,
        currentTargetVersion: () => PROBE_TARGET_VERSION,
        readback: probeConsentReadback,
        expiresAt: clock.now() + PROBE_DRAFT_LIFE_MS,
      });
    } catch {
      log({ event: 'probeKeypadTestFailed' }, 'the probe keypad test could not start');
      finish(session);
    }
  };

  /** From the question to the total and the keypad test, once per call. */
  const goOn = (session: FlowSession): void => {
    if (wentOn) return;
    wentOn = true;
    stopAwaitingWords(session);
    enter('consent');
    session.input.setMode('menu');
    say(session, () => sampleTotalLine(basket));
    openKeypadTest(session);
  };

  /**
   * The star key in the question or keypad-test stage: pauses speech interpretation, or resumes
   * it. Pausing ends a pending keypad test as `paused` (the session does that), and a new one is
   * opened at once, after the pause line, so the keypad test can still be tried while paused.
   * Resuming leaves an open keypad test exactly as it is.
   */
  const togglePause = (session: FlowSession): void => {
    const pausing = !session.paused();
    session.setPaused(pausing);
    // The session ignores the change once the call is over.
    if (session.paused() !== pausing) return;
    log({ event: 'probePause', state: pausing ? 'paused' : 'resumed' }, 'probe pause changed');
    say(session, pausing ? probePaused : probeResumed);
    if (pausing && stage === 'consent' && session.gate.pending() === null) {
      openKeypadTest(session);
    }
  };

  /** Speaks what the language service made of the question, then goes on. */
  const answer = (turn: SpeechTurn, proposal: IntentProposal, session: FlowSession): void => {
    log(
      proposal.ok
        ? { event: 'probeModelOutcome', outcome: 'intent', intentKind: proposal.intent.kind }
        : { event: 'probeModelOutcome', outcome: proposal.failure },
      'probe model outcome',
    );
    const acted = turn.turn.act(() => {
      // The question has been worked out: the gate holds nothing for it any more.
      session.gate.understood(turn.turn);
      if (stage !== 'question') return;
      const line = proposal.ok
        ? probeUnderstood(proposal.intent.kind)
        : probeNotUnderstood(proposal.failure);
      say(session, () => line);
      goOn(session);
    });
    if (!acted) log({ event: 'probeAnswerDropped' }, 'a probe answer came for a turn that is over');
  };

  const ask = (turn: SpeechTurn, session: FlowSession): void => {
    const built = buildIntentContext({
      utterance: turn.text,
      candidates: sampleCandidates(basket),
      recentTurns: [],
      pendingClarification: null,
    });
    log({ event: 'probeQuestion' }, 'probe question sent to the language service');
    asked = turn.turn;
    const failed = (): void => {
      answer(turn, { ok: false, failure: UNAVAILABLE_FAILURE }, session);
    };
    let pending: Promise<IntentProposal>;
    try {
      pending = deps.intents.propose(built.context, turn.turn.signal);
    } catch {
      failed();
      return;
    }
    const stopWaiting = startWaitingLine(scheduler, session, turn.turn);
    pending.then(
      (proposal) => {
        stopWaiting();
        answer(turn, proposal, session);
      },
      () => {
        stopWaiting();
        failed();
      },
    );
  };

  return {
    prompts: PROBE_PROMPTS,

    started(session) {
      ofCall = session;
      session.input.setMode('conversation');
      enter('question');
      say(session, probeGreeting);
    },

    key(key, session) {
      // The key itself is caller input: only the stage is logged.
      log({ event: 'probeKey', stage }, 'a key reached the probe flow');
      stopAwaitingWords(session);
      // Star pauses or resumes, and does nothing else, while there is a question or a keypad test.
      if (key === '*') {
        if (stage === 'question' || stage === 'consent') togglePause(session);
        return;
      }
      if (stage !== 'question') return;
      // A late model answer for the question can no longer speak.
      session.turns.invalidate('newInput');
      goOn(session);
    },

    digitsCollected() {
      // The probe never collects digits.
    },

    /**
     * The caller is speaking, without words so far. The session ends the question's turn just before
     * it says this of a sound that ended it. A turn that words or a key ended is not taken for one:
     * `speech` and `key` have let go of it by now. An answer dropped later plays no part in this.
     */
    callerActive() {
      if (stage !== 'question') return;
      if (asked?.isCurrent() === false) {
        asked = null;
        wordlessSound.questionEnded();
      } else wordlessSound.sign();
    },

    speech(turn, session) {
      stopAwaitingWords(session);
      // One question per call, and only speech heard in conversation mode goes to the model.
      if (stage !== 'question' || turn.mode !== 'conversation') {
        // Nothing is worked out of these words: a keypad test they held is released at once.
        session.gate.understood(turn.turn);
        return;
      }
      ask(turn, session);
    },

    consented(_confirmation: Confirmation, session) {
      if (stage !== 'consent') return;
      sayResult(session, 'fresh');
      finish(session);
    },

    confirmationEnded(_confirmation: Confirmation, reason: ConfirmationEndReason, session) {
      if (stage !== 'consent') return;
      switch (reason) {
        case 'callEnded':
          enter('done');
          return;
        case 'paused':
          // Star ended it; the key handler has already opened the next keypad test. Nothing is
          // said here and the call goes on.
          return;
        case 'expired':
          sayResult(session, 'expired');
          break;
        default:
          // `cancelled`: a 2 at any time, armed or not. No other reason can occur in this flow,
          // and any other is said as one.
          sayResult(session, 'cancelled');
          break;
      }
      finish(session);
    },

    gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session) {
      log({ event: 'probeGateKey', gateResult: result }, 'the consent gate reported a key');
      if (stage !== 'consent' || result !== 'discarded' || pending === null) return;
      // A readback in flight means the key came before the gate armed; none in flight means the
      // readback had been interrupted. Every other result is said by the session or above;
      // `held` never comes on this call, because the flow releases every hold at once.
      const line: ProbeConsentResult = pending.utteranceId !== null ? 'early' : 'interrupted';
      say(session, () => probeConsentResult(line), PROBE_KEY_RESULT_COALESCE_KEY);
    },

    ended(_source, session) {
      stopAwaitingWords(session);
      enter('done');
      // The configured trackers record the shapes of event messages; this is where they are logged.
      for (const shape of session.playback.observedShapes()) {
        log(
          {
            event: 'probeEventShape',
            reportedType: shape.reportedType,
            fieldNames: [...shape.fieldNames],
          },
          'probe event shape',
        );
      }
    },
  };
}

/** The flow when the full conversation is configured: it says so and ends the call. */
export function createUnavailableFlow(deps: CallFlowDeps): CallFlow {
  const nothing = (): void => undefined;
  return {
    prompts: sessionPrompts,
    started(session) {
      safeLog(
        deps.logger,
        { event: 'fullFlowUnavailable' },
        'the full conversation is not available',
      );
      session.speech.say({ priority: 'answer', render: fullFlowUnavailable });
      session.end();
    },
    key: nothing,
    digitsCollected: nothing,
    speech: nothing,
    consented: nothing,
    confirmationEnded: nothing,
    ended: nothing,
  };
}
