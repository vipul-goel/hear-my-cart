import type { CallHandle, EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { createFakeIntentProvider, type FakeIntentProvider } from '@hear-my-cart/server/ai';
import { registerWebSocketServer, requestIdFor } from '@hear-my-cart/server/app';
import { formatConfigIssues, loadConfig, type AppConfig } from '@hear-my-cart/server/config';
import {
  clientErrorHandlerWith,
  installRequestHandling,
  locateWebRoot,
  securityHeadersFor,
} from '@hear-my-cart/server/http';
import {
  createLineCapture,
  createLogger,
  type AppLogger,
  type LineCapture,
} from '@hear-my-cart/server/logging';
import { createMetricsRecorder } from '@hear-my-cart/server/metrics';
import { selectPlugins, type PluginContext } from '@hear-my-cart/server/plugins';
import { registerServicesOf } from '@hear-my-cart/server/register';
import type { RegisterServices } from '@hear-my-cart/server/services';
import { createCallFlow, type VoiceFacades } from '@hear-my-cart/server/voice/dialog';
import {
  createCallSession,
  createPlaybackTracker,
  createScriptedPlaybackTracker,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
} from '@hear-my-cart/server/voice/session';
import {
  createPendingCallStore,
  http as voiceHttp,
  messages,
  relay,
  signature,
  type AcceptedCall,
  type ConnectRelayCall,
} from '@hear-my-cart/server/voice/twilio';
import { createVoiceWiring, type VoiceWiring } from '@hear-my-cart/server/wiring';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';

import { yesNo } from '../../../apps/server/src/voice/dialog/spoken/index.js';

/*
 * A voice app for tests that need a readback to finish playing, and say so themselves.
 *
 * The real app has the fail-closed playback tracker unless it is configured otherwise. That one
 * always answers "unknown", so with it the consent gate never arms, and a fresh key can never be
 * shown. The event tracker does report that a readback finished, but only from the platform's
 * events, which a test has to play in full (`SpeechPlayer`). This app is the voice part of the real
 * app, and a call of it differs from a call of the real app in three ways:
 * - it gets a scripted playback tracker that the test can reach and finish, unless the `tracker`
 *   option asks for the one of the real app;
 * - its intents come from the scriptable fake provider, which the test can reach too;
 * - the test chooses where its facades come from, and by default it has none, while a call of the
 *   real app gets its facades from the composition root's wiring when the app has the register's
 *   services, the wiring could be built and listens to the store of calls, and the facades build;
 *   otherwise it has none. The choices:
 *   - the `wiring` option is the composition root's side of every call, as the real app has it:
 *     the app hands the wiring its store of calls once and asks it for the facades of each call
 *     that connects. Built with the composition root's own wiring over register services made on
 *     this app's parts, it gives a call the facades a call of the real app gets, and tears them
 *     down when the call ends;
 *   - the `facades` option gives each connected call facades the test builds itself, such as the
 *     fake facades;
 *   - with neither, a call has no facades: with the voice flow `full` it gets the line that the
 *     full conversation is not available, and the call ends.
 * With facades and the voice flow `full`, the call runs the conversation; the probe flow ignores
 * them. As in the real app, only a call of the voice flow `full` can be answered with a spoken yes or
 * no: the probe flow is confirmed by keys alone. The `flow` option gives each call a flow that the
 * test builds itself, for a part of the conversation that a caller cannot reach.
 *
 * Everything else is the production wiring of the voice plugin, part for part: one call store,
 * one signature validator built from the configuration, the signed webhooks, the signed relay
 * socket, the relay message codec, the app's one metrics recorder, one call session per connected
 * call and the configured call flow, with the root request handling and the root WebSocket
 * registration of the real app and the redacting logger writing into a line capture. Time comes
 * only from a fake scheduler. It listens on loopback only.
 *
 * With the `register` option the app is the whole server, for tests in which a cashier's register
 * and a call meet. The production plugins are then registered on it from the server's own plugin
 * list, in its order: the health route and the built page when a web root is given, the register's
 * services with the lane endpoint, the cashier sessions and the register socket, and, outside
 * production, the development test seam. In the voice plugin's place stands the voice part above,
 * and its calls get their facades from the composition root's own `createVoiceWiring` over those
 * same services. A register page, a script that holds the services and a call therefore meet in one
 * bill, one pairing service and one clock. What still differs from the real app (`buildApp`):
 * - the scripted playback tracker and the scriptable fake provider, as above;
 * - the voice part is registered on the root instance, not in a scope of its own, and the wiring
 *   is handed to it directly, not through the decorator `composeApp` puts on the root;
 * - the scheduler is the fake one itself: timers still pending when the app closes are not
 *   cancelled, and run only if a test goes on advancing the clock;
 * - an error the framework raises before routing, such as a malformed URL, gets the framework's
 *   own answer, not the app's;
 * - no file is served unless `webRoot` names a folder: there is no default one.
 */

/** What the app is built on, for a wiring built on the same parts. */
export interface ScriptedVoiceAppParts {
  readonly config: AppConfig;
  /** The app's logger, which writes into the app's line capture. */
  readonly logger: AppLogger;
  /** The app's clock and scheduler. */
  readonly scheduler: FakeScheduler;
  /** The app's random source, the one its store of calls draws from. */
  readonly random: RandomSource;
}

export interface ScriptedVoiceAppOptions {
  /** The configuration source. It must give the public base URL, account and signing secret. */
  readonly env: EnvSource;
  /** Seed of the random source. Default: a fixed value. */
  readonly seed?: number;
  /** Start of the fake clock in epoch milliseconds. Default: a fixed value. */
  readonly startMs?: number;
  /**
   * The playback tracker of each call. `scripted`: one that the test finishes. `configured`: the one
   * that `PLAYBACK_TRACKER` names, made as in the real app; `trackers` then gives none. Default:
   * `scripted`, whatever the configuration says.
   */
  readonly tracker?: 'scripted' | 'configured';
  /**
   * Builds the facades of each connected call, given the call's handle and the app's scheduler,
   * which is also its clock. With them, and the voice flow `full`, the call runs the conversation;
   * the probe flow ignores them. Default: none; then a call has no facades unless the `wiring`
   * option gives them. Give this or `wiring`, not both.
   */
  readonly facades?: (call: CallHandle, scheduler: FakeScheduler) => VoiceFacades;
  /**
   * Builds, once, the composition root's wiring from the app's own parts, such as
   * `createVoiceWiring` from `@hear-my-cart/server/wiring` over register services made on them.
   * The app hands it its store of calls once, before any call, and asks it for the facades of
   * each call that connects, as the voice plugin does. A call gets none when the wiring gives
   * none, or when building them throws, which is logged. Default: none. Give this or `facades`,
   * not both.
   */
  readonly wiring?: (parts: ScriptedVoiceAppParts) => VoiceWiring;
  /**
   * Builds the flow of each connected call from what the app has for it. Default: the configured
   * flow, as in the real app.
   */
  readonly flow?: typeof createCallFlow;
}

/** What the `register` option may say. An empty object gives the register with no page. */
export interface ScriptedRegister {
  /**
   * Absolute directory of the built web app, such as `defaultWebRoot()` from
   * `@hear-my-cart/server/app`. Default: none, so that a test without a browser needs no build. A
   * folder that holds no build is not an error, as in the real app: `webServed` is then false.
   */
  readonly webRoot?: string | null;
}

/**
 * The options of an app with the register on it. Its calls get their facades from the composition
 * root's wiring over the register's services, so neither `facades` nor `wiring` is given.
 */
export interface ScriptedRegisterAppOptions extends Omit<
  ScriptedVoiceAppOptions,
  'facades' | 'wiring'
> {
  /** Puts the register on the app: its services, its routes and socket, and the built page. */
  readonly register: ScriptedRegister;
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
  /** The scripted tracker of every connected call, oldest first. None with a configured tracker. */
  trackers(): readonly ScriptedPlaybackTracker[];
  /** Closes the app. Safe to call more than once. */
  close(): Promise<void>;
}

/** A scripted voice app with the register on it. */
export interface ScriptedRegisterApp extends ScriptedVoiceApp {
  /** The register's services, the ones the page's socket and every call use. */
  readonly services: RegisterServices;
  /** True when the built web app is served. */
  readonly webServed: boolean;
}

const DEFAULT_SEED = 20_260_101;
const DEFAULT_START_MS = 1_767_225_600_000;
const LOCAL_SESSION_SECRET = 's'.repeat(48);

export async function createScriptedVoiceApp(
  options: ScriptedRegisterAppOptions,
): Promise<ScriptedRegisterApp>;
export async function createScriptedVoiceApp(
  options: ScriptedVoiceAppOptions,
): Promise<ScriptedVoiceApp>;
export async function createScriptedVoiceApp(
  options: ScriptedVoiceAppOptions & Partial<Pick<ScriptedRegisterAppOptions, 'register'>>,
): Promise<ScriptedVoiceApp | ScriptedRegisterApp> {
  if (options.facades !== undefined && options.wiring !== undefined) {
    throw new Error(
      'Give the scripted voice app the facades option or the wiring option, not both.',
    );
  }
  if (
    options.register !== undefined &&
    (options.facades !== undefined || options.wiring !== undefined)
  ) {
    throw new Error(
      'The register option gives the calls their facades: give it without facades and wiring.',
    );
  }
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
    // As in the real app, bytes that are no HTTP request are answered and leave no log line.
    clientErrorHandler: clientErrorHandlerWith(securityHeadersFor(config)),
    // The real app's request identifiers: letters only, so request lines never carry a digit.
    genReqId: () => {
      requestCount += 1;
      return requestIdFor(requestCount);
    },
  });
  installRequestHandling(fastify, clock);
  await registerWebSocketServer(fastify);

  // With the register: the server's own plugins around the voice part, in the server's order.
  const { register } = options;
  const webRoot = await locateWebRoot(register?.webRoot ?? null);
  const context: PluginContext = { config, logger, clock, scheduler, random, webRoot };
  const plugins = register === undefined ? [] : selectPlugins(config);
  const voiceAt = plugins.findIndex(({ name }) => name === 'voice');
  for (const { plugin } of plugins.slice(0, Math.max(0, voiceAt))) {
    await fastify.register(plugin, { ...context });
  }
  const services = register === undefined ? null : registerServicesOf(fastify);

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
  const metrics = createMetricsRecorder({ logger });
  // As the voice plugin does with the composition root's wiring: built once, handed the store of
  // calls once, before any call.
  const wiring =
    services === null
      ? (options.wiring?.({ config, logger, scheduler, random }) ?? null)
      : createVoiceWiring({ services: () => services, scheduler, logger });
  wiring?.attach(calls);

  /** The facades of a call from the wiring; none without it, or when they fail, as in the app. */
  const wiredFacadesOf = (call: AcceptedCall, callLogger: AppLogger): VoiceFacades | undefined => {
    try {
      return wiring?.facadesFor(call);
    } catch (error) {
      callLogger.error({ err: error }, 'the facades of a call could not be built');
      return undefined;
    }
  };

  const trackerFor = (callLogger: AppLogger): PlaybackTracker => {
    if (options.tracker === 'configured') {
      return createPlaybackTracker(config.playbackTracker, { clock, logger: callLogger });
    }
    const tracker = createScriptedPlaybackTracker();
    trackers.push(tracker);
    return tracker;
  };

  const flowOf = options.flow ?? createCallFlow;
  const connect: ConnectRelayCall = (call, port) => {
    const callLogger = logger.child({ call: call.handle });
    const tracker = trackerFor(callLogger);
    const facades =
      options.facades === undefined
        ? wiredFacadesOf(call, callLogger)
        : options.facades(call.handle, scheduler);
    const session = createCallSession({
      call,
      port,
      messages: messages.relayMessages,
      clock,
      scheduler,
      logger: callLogger,
      timing: config.timing,
      tracker,
      flow: flowOf({
        call: call.handle,
        config,
        logger: callLogger,
        clock,
        scheduler,
        intents,
        ...(facades === undefined ? {} : { facades }),
      }),
      ...(config.voiceFlow === 'full' ? { readAnswer: yesNo } : {}),
      metrics,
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
  for (const { plugin } of plugins.slice(voiceAt + 1)) {
    await fastify.register(plugin, { ...context });
  }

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

  const app: ScriptedVoiceApp = {
    origin: `http://127.0.0.1:${String(address.port)}`,
    port: address.port,
    config,
    capture,
    scheduler,
    intents,
    trackers: () => [...trackers],
    close,
  };
  return services === null ? app : { ...app, services, webServed: webRoot !== null };
}
