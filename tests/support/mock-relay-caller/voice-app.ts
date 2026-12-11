import type { CallHandle, EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { createFakeIntentProvider, type FakeIntentProvider } from '@hear-my-cart/server/ai';
import { registerWebSocketServer, requestIdFor } from '@hear-my-cart/server/app';
import { formatConfigIssues, loadConfig, type AppConfig } from '@hear-my-cart/server/config';
import { installRequestHandling } from '@hear-my-cart/server/http';
import { createLineCapture, createLogger, type LineCapture } from '@hear-my-cart/server/logging';
import { createCallFlow, type VoiceFacades } from '@hear-my-cart/server/voice/dialog';
import {
  createCallSession,
  createScriptedPlaybackTracker,
  type ScriptedPlaybackTracker,
} from '@hear-my-cart/server/voice/session';
import {
  createPendingCallStore,
  http as voiceHttp,
  messages,
  relay,
  signature,
  type ConnectRelayCall,
} from '@hear-my-cart/server/voice/twilio';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';

/*
 * A voice app for tests that need a readback to finish playing.
 *
 * The playback trackers the server can be configured with never report that a readback finished
 * on a test call: the fail-closed tracker always answers "unknown", and the event tracker needs
 * platform events whose shape is not known yet. So with the real app the consent gate never arms,
 * and a fresh key can never be shown. This app is the voice part of the real app with exactly two
 * differences: every call gets a scripted playback tracker that the test can reach and finish, and
 * the intent provider is the scriptable fake, which the test can reach too. A test may add a third:
 * the `facades` option gives each connected call facades the test builds, such as the fake
 * facades, so that with the voice flow `full` the call runs the conversation over them. A real
 * call has no facades yet and keeps the line that the full conversation is not available.
 *
 * Everything else is the production wiring of the voice plugin, part for part: one call store,
 * one signature validator built from the configuration, the signed webhooks, the signed relay
 * socket, the relay message codec, one call session per connected call and the configured call
 * flow, with the root request handling and the root WebSocket registration of the real app and the
 * redacting logger writing into a line capture. Time comes only from a fake scheduler. It listens
 * on loopback only.
 */

export interface ScriptedVoiceAppOptions {
  /** The configuration source. It must give the public base URL, account and signing secret. */
  readonly env: EnvSource;
  /** Seed of the random source. Default: a fixed value. */
  readonly seed?: number;
  /** Start of the fake clock in epoch milliseconds. Default: a fixed value. */
  readonly startMs?: number;
  /**
   * Builds the facades of each connected call, given the call's handle and the app's scheduler,
   * which is also its clock. With them, and the voice flow `full`, the call runs the conversation;
   * the probe flow ignores them. Default: none, so every call gets the flow a real call gets.
   */
  readonly facades?: (call: CallHandle, scheduler: FakeScheduler) => VoiceFacades;
}

export interface ScriptedVoiceApp {
  /** The address a client reaches, such as `http://127.0.0.1:<port>`. */
  readonly origin: string;
  readonly port: number;
  readonly config: AppConfig;
  /** Every log line the app wrote. */
  readonly capture: LineCapture;
  /** The app's clock and scheduler; time moves only when a test advances it. */
  readonly scheduler: FakeScheduler;
  /** The app's one intent provider. */
  readonly intents: FakeIntentProvider;
  /** The scripted tracker of every connected call, oldest first. */
  trackers(): readonly ScriptedPlaybackTracker[];
  /** Closes the app. Safe to call more than once. */
  close(): Promise<void>;
}

const DEFAULT_SEED = 20_260_101;
const DEFAULT_START_MS = 1_767_225_600_000;
const LOCAL_SESSION_SECRET = 's'.repeat(48);

export async function createScriptedVoiceApp(
  options: ScriptedVoiceAppOptions,
): Promise<ScriptedVoiceApp> {
  const loaded = loadConfig(options.env, { generateSessionSecret: () => LOCAL_SESSION_SECRET });
  if (!loaded.ok) {
    throw new Error(
      `The test environment was refused:\n${formatConfigIssues(loaded.issues).join('\n')}`,
    );
  }
  const { config } = loaded;
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const scheduler = createFakeScheduler(options.startMs ?? DEFAULT_START_MS);
  const clock = scheduler;
  const random = createSeededRandom(options.seed ?? DEFAULT_SEED);
  const trackers: ScriptedPlaybackTracker[] = [];

  const loggerInstance: FastifyBaseLogger = logger;
  let requestCount = 0;
  const fastify = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    // The real app's request identifiers: letters only, so request lines never carry a digit.
    genReqId: () => {
      requestCount += 1;
      return requestIdFor(requestCount);
    },
  });
  installRequestHandling(fastify, clock);
  await registerWebSocketServer(fastify);

  const calls = createPendingCallStore({
    clock,
    scheduler,
    random,
    reportError: (error) => {
      logger.error({ err: error }, 'a call-end listener failed');
    },
  });
  const signatures = signature.createSignatureValidator(config);
  const intents = createFakeIntentProvider({
    clock,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });

  const connect: ConnectRelayCall = (call, port) => {
    const callLogger = logger.child({ call: call.handle });
    const tracker = createScriptedPlaybackTracker();
    trackers.push(tracker);
    const session = createCallSession({
      call,
      port,
      messages: messages.relayMessages,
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
        ...(options.facades === undefined
          ? {}
          : { facades: options.facades(call.handle, scheduler) }),
      }),
    });
    session.start();
    return session;
  };

  await voiceHttp.registerVoiceWebhooks(fastify, { config, logger, clock, signatures, calls });
  await relay.registerRelaySocket(fastify, {
    config,
    logger,
    clock,
    scheduler,
    signatures,
    calls,
    messages: messages.relayMessages,
    connect,
  });

  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= fastify.close().then(() => undefined);
    return closing;
  };

  try {
    await fastify.listen({
      host: '127.0.0.1',
      port: 0,
      listenTextResolver: () => 'server listening',
    });
  } catch (error) {
    await close();
    throw error;
  }
  const address = fastify.server.address();
  if (address === null || typeof address === 'string') {
    await close();
    throw new Error('The scripted voice app is not listening on a TCP port.');
  }

  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
    config,
    capture,
    scheduler,
    intents,
    trackers: () => [...trackers],
    close,
  };
}
