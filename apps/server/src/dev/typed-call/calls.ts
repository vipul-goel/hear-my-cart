import type WebSocket from 'ws';

import { createIntentProvider } from '../../ai/index.js';
import type { AppLogger } from '../../logging/index.js';
import { NO_METRICS } from '../../metrics/index.js';
import type { VoiceFacades } from '../../services/facade.js';
import { createCallFlow } from '../../voice/dialog/index.js';
import { yesNo } from '../../voice/dialog/spoken/index.js';
import { createCallSession } from '../../voice/session/index.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import { createPendingCallStore } from '../../voice/twilio/pending-calls.js';
import { errorTypeOf } from '../../voice/twilio/relay/connection.js';
import type { AcceptedCall } from '../../voice/twilio/types.js';
import { createAppVoiceWiring } from '../../wiring/index.js';
import type { DevRouteOptions } from '../types.js';
import {
  openTypedConnection,
  type ConnectTypedCall,
  type TypedConnection,
  type TypedConnectionDeps,
} from './connection.js';
import { TYPED_CALL_CLOSES } from './protocol.js';

/** The typed calls of one app. */
export interface TypedCalls {
  /** Runs one call on a socket whose handshake was taken. */
  open(socket: WebSocket): void;
  /** Closes every socket and ends every call, because the server is stopping. */
  shutdown(): void;
}

/**
 * What the typed calls of an app have in common, built as the voice plugin builds it for phone
 * calls: a store of calls, the wiring that gives each call its facades, its solo demo and its
 * teardown, and one intent provider. All three are the typed calls' own; the register's services
 * are the app's.
 *
 * Per call there is a flow of the kind the configuration names, and a session with the configured
 * timing and the same reading of a spoken yes or no as on a phone call: a sentence that is typed is
 * heard as one that is said. The tracker is not the configured one: it is the call's own, which the
 * terminal's reports drive (see `playback.ts`). A phone call cannot be given it. The trackers a
 * configuration can name are the fail-closed one and the one that reads the platform's events, and
 * the voice plugin builds one of those two for every phone call; nothing outside the development
 * folder builds this one.
 * A typed call's latencies are not recorded, so that the recorded ones are of phone calls alone.
 */
function buildShared(options: DevRouteOptions): TypedConnectionDeps {
  const { config, logger, clock, scheduler, random, services } = options;

  const calls = createPendingCallStore({
    clock,
    scheduler,
    random,
    reportError: (error) => {
      logger.error({ err: error }, 'a call-end listener failed');
    },
  });
  const intents = createIntentProvider({ config, clock, scheduler, logger });
  const wiring = createAppVoiceWiring(options, () => services);
  // Attached before any call, so a call's end reaches the wiring before it reaches its socket.
  wiring.attach(calls);

  /** The facades of a call, as the voice plugin takes them: none when building them fails. */
  const facadesOf = (call: AcceptedCall, callLogger: AppLogger): VoiceFacades | undefined => {
    try {
      return wiring.facadesFor(call);
    } catch (error) {
      callLogger.error({ err: error }, 'the facades of a call could not be built');
      return undefined;
    }
  };

  const connect: ConnectTypedCall = (call, port, tracker) => {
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
      tracker,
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
      metrics: NO_METRICS,
    });
    session.start();
    return session;
  };

  return { logger, scheduler, random, calls, messages: relayMessages, connect };
}

/**
 * The typed calls of an app. What they have in common is built when the first one connects and
 * kept for the later ones, so an app that never takes a typed call builds no second set of solo
 * demos. When it cannot be built, the socket is closed as `failed`, and the next call tries again.
 */
export function createTypedCalls(options: DevRouteOptions): TypedCalls {
  const connections = new Set<TypedConnection>();
  let shared: TypedConnectionDeps | null = null;

  return Object.freeze({
    open(socket: WebSocket): void {
      try {
        shared ??= buildShared(options);
      } catch (error) {
        options.logger.error({ errorType: errorTypeOf(error) }, 'typed calls could not be set up');
        socket.close(TYPED_CALL_CLOSES.failed.code, TYPED_CALL_CLOSES.failed.reason);
        return;
      }
      openTypedConnection(socket, shared, connections);
    },
    shutdown(): void {
      for (const connection of [...connections]) connection.shutdown();
    },
  });
}
