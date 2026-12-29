import type { FastifyInstance } from 'fastify';

import { createIntentProvider, keepReady } from '../ai/index.js';
import type { AppLogger } from '../logging/index.js';
import { createMetricsRecorder } from '../metrics/index.js';
import type { AppPlugin } from '../plugins.js';
import type { VoiceFacades } from '../services/facade.js';
import { createCallFlow } from './dialog/probe/index.js';
import { yesNo } from './dialog/spoken/index.js';
import { createCallSession, createPlaybackTracker } from './session/index.js';
import { registerVoiceWebhooks } from './twilio/http/index.js';
import { relayMessages } from './twilio/messages/index.js';
import { createPendingCallStore } from './twilio/pending-calls.js';
import { registerRelaySocket } from './twilio/relay/index.js';
import { createSignatureValidator } from './twilio/signature/index.js';
import type { AcceptedCall, ConnectRelayCall, PendingCallStore } from './twilio/types.js';

/** The name under which the composition root shares the voice wiring with the voice plugin. */
export const VOICE_WIRING = 'voiceWiring';

/**
 * What the composition root (`wiring/compose.ts`) gives the voice plugin: the services side of
 * every call. It decorates the app's root with it before the app's plugin list is registered.
 */
export interface VoiceWiring {
  /**
   * Called once, as the voice plugin registers, with its store of calls, from which the wiring can
   * hear the end of every call, whichever signal ends it first (`PendingCallStore.onEnded`).
   */
  attach(calls: PendingCallStore): void;
  /** The facades of a call that has just connected; undefined when it gets none. */
  facadesFor(call: AcceptedCall): VoiceFacades | undefined;
}

/** The voice wiring on the app's root, or null on an app whose root has none. */
function voiceWiringOf(fastify: FastifyInstance): VoiceWiring | null {
  return fastify.hasDecorator(VOICE_WIRING)
    ? fastify.getDecorator<VoiceWiring>(VOICE_WIRING)
    : null;
}

/**
 * The voice plugin: the signed telephony webhooks, the relay WebSocket, and one call session per
 * connected call. This is the only place where the parts of the voice side meet:
 *
 * - one store of calls, shared by the webhooks and the socket;
 * - one signature validator, built from the configured public origin, account and signing
 *   secret, used by both;
 * - one intent provider for the app. When the app was built with `prepareModel` it is prepared once
 *   the server listens, and again as a call connects after a long time without an answer
 *   (`ai/keep-ready.ts`). Neither the server nor a call waits for that, and a preparation still
 *   running when the app closes is ended. Without `prepareModel` nothing is ever sent to the
 *   provider but the questions of a call;
 * - one metrics recorder, over the app's own logger, that every session gives its latencies to;
 * - the composition root's wiring, when the app's root has it (`VoiceWiring`): it is handed the
 *   store of calls once, before any call, and is asked for the facades of each call that connects.
 *   A call gets none when the wiring gives none, or when building them throws, which is logged;
 * - per call: a playback tracker of the configured kind, the call flow the configuration names,
 *   over the call's facades when it has them, and the session that joins them to the socket. The
 *   session is given the closed lists of `yesNo`, which say what is a spoken yes or no to a readback.
 *   The flow of the first live-call checks takes keys alone, and its session is given none.
 *
 * All state belongs to the app that registered the plugin.
 */
export const voicePlugin: AppPlugin = async (fastify, context) => {
  const { config, logger, clock, scheduler, random } = context;

  const calls = createPendingCallStore({
    clock,
    scheduler,
    random,
    reportError: (error) => {
      logger.error({ err: error }, 'a call-end listener failed');
    },
  });
  const signatures = createSignatureValidator(config);
  const provider = createIntentProvider({ config, clock, scheduler, logger });
  const ready = context.prepareModel === true ? keepReady(provider, clock) : null;
  const intents = ready?.intents ?? provider;
  if (ready !== null) {
    fastify.addHook('onListen', (done) => {
      ready.check();
      done();
    });
    fastify.addHook('onClose', (_instance, done) => {
      ready.stop();
      done();
    });
  }
  const metrics = createMetricsRecorder({ logger });
  const wiring = voiceWiringOf(fastify);
  wiring?.attach(calls);

  /** The facades of a call from the composition root; none without it, or when they fail. */
  const facadesOf = (call: AcceptedCall, callLogger: AppLogger): VoiceFacades | undefined => {
    try {
      return wiring?.facadesFor(call);
    } catch (error) {
      callLogger.error({ err: error }, 'the facades of a call could not be built');
      return undefined;
    }
  };

  const connect: ConnectRelayCall = (call, port) => {
    ready?.check();
    // The handle is the only identifier of a call that appears in a log line.
    const callLogger = logger.child({ call: call.handle });
    const facades = facadesOf(call, callLogger);
    const session = createCallSession({
      call,
      port,
      messages: relayMessages,
      clock,
      scheduler,
      logger: callLogger,
      timing: config.timing,
      tracker: createPlaybackTracker(config.playbackTracker, { clock, logger: callLogger }),
      flow: createCallFlow({
        call: call.handle,
        config,
        logger: callLogger,
        clock,
        scheduler,
        intents,
        ...(facades === undefined ? {} : { facades }),
      }),
      readAnswer: config.voiceFlow === 'probe' ? undefined : yesNo,
      metrics,
    });
    session.start();
    return session;
  };

  await registerVoiceWebhooks(fastify, { config, logger, clock, signatures, calls });
  await registerRelaySocket(fastify, {
    config,
    logger,
    clock,
    scheduler,
    signatures,
    calls,
    messages: relayMessages,
    connect,
  });
};
