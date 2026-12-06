import { createIntentProvider } from '../ai/index.js';
import type { AppPlugin } from '../plugins.js';
import { createCallFlow } from './dialog/probe/index.js';
import { createCallSession, createPlaybackTracker } from './session/index.js';
import { registerVoiceWebhooks } from './twilio/http/index.js';
import { relayMessages } from './twilio/messages/index.js';
import { createPendingCallStore } from './twilio/pending-calls.js';
import { registerRelaySocket } from './twilio/relay/index.js';
import { createSignatureValidator } from './twilio/signature/index.js';
import type { ConnectRelayCall } from './twilio/types.js';

/**
 * The voice plugin: the signed telephony webhooks, the relay WebSocket, and one call session per
 * connected call. This is the only place where the parts of the voice side meet:
 *
 * - one store of calls, shared by the webhooks and the socket;
 * - one signature validator, built from the configured public origin, account and signing
 *   secret, used by both;
 * - one intent provider for the app;
 * - per call: a playback tracker of the configured kind, the call flow the configuration names,
 *   and the session that joins them to the socket.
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
  const intents = createIntentProvider({ config, clock, scheduler, logger });

  const connect: ConnectRelayCall = (call, port) => {
    // The handle is the only identifier of a call that appears in a log line.
    const callLogger = logger.child({ call: call.handle });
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
      }),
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
