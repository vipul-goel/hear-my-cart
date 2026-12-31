import type { Basket, CallHandle, RequestCard, Sku } from '@hear-my-cart/contracts';
import { registerWebSocketServer, requestIdFor } from '@hear-my-cart/server/app';
import {
  clientErrorHandlerWith,
  installRequestHandling,
  securityHeadersFor,
} from '@hear-my-cart/server/http';
import type { PluginContext } from '@hear-my-cart/server/plugins';
import { registerPlugin, registerServicesOf } from '@hear-my-cart/server/register';
import type { RegisterServices } from '@hear-my-cart/server/services';
import {
  createSimulatedCashier,
  createSoloMode,
  type SimulatedCashierDeps,
  type SoloAction,
  type SoloMode,
} from '@hear-my-cart/server/solo';
import { createVoiceWiring, type VoiceWiring } from '@hear-my-cart/server/wiring';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';

import {
  createScriptedVoiceApp,
  type ScriptedVoiceApp,
  type ScriptedVoiceAppOptions,
} from '../../../support/mock-relay-caller/index.js';

/*
 * One shop in which a call can start a solo demo or pair with a lane, and whose readbacks a test can
 * finish.
 *
 * The scripted voice app with its own register starts no solo demo, and the real app has no tracker
 * a test can finish. So this shop stands on two loopback servers with one clock, one log, one random
 * source and one configuration: the register's own plugin on one, the voice side on the other, joined
 * by the server's own wiring, which is given the server's own solo demos and simulated cashier. Every
 * demo and every simulated cashier is watched from outside; nothing they do is changed.
 */

/** The solo demo of one call, as it is seen behind the call. */
export interface WatchedDemo {
  readonly call: CallHandle;
  /** The demo's bill as its own register holds it now; null once the demo is over. */
  bill(): Basket | null;
  /** Every item the simulated cashier scanned, or tried to, in order. */
  readonly scans: readonly Sku[];
  /** Every other action the simulated cashier asked of the demo's register, in order. */
  readonly actions: readonly SoloAction['type'][];
  /** Every card the simulated cashier was shown, in order: one for each status of a request. */
  readonly cards: readonly RequestCard[];
}

/** The servers of the shop, and what was started on them. */
export interface SoloApp {
  readonly voice: ScriptedVoiceApp;
  readonly services: RegisterServices;
  /** The address the register page and its socket are served from. */
  readonly registerOrigin: string;
  /** Every demo a call started, oldest first. */
  demos(): readonly WatchedDemo[];
  /** How many simulated cashiers were ever built. */
  simulatedCashiers(): number;
  close(): Promise<void>;
}

type Parts = Parameters<NonNullable<ScriptedVoiceAppOptions['wiring']>>[0];
type CallStore = Parameters<VoiceWiring['attach']>[0];

/** The server's own solo demos, with each demo and each simulated cashier noted as it is built. */
function watchedSoloMode(parts: Parts): {
  readonly solo: SoloMode;
  readonly demos: WatchedDemo[];
  readonly built: SimulatedCashierDeps[];
} {
  const { config, logger, scheduler, random } = parts;
  const built: SimulatedCashierDeps[] = [];
  const askedOf = new Map<
    SimulatedCashierDeps,
    { readonly scans: Sku[]; readonly actions: SoloAction['type'][] }
  >();
  const demos: WatchedDemo[] = [];
  const mode = createSoloMode({
    config,
    logger,
    clock: scheduler,
    scheduler,
    random,
    createCashier: (backstage) => {
      const scans: Sku[] = [];
      const actions: SoloAction['type'][] = [];
      built.push(backstage);
      askedOf.set(backstage, { scans, actions });
      const { authority } = backstage;
      return createSimulatedCashier({
        ...backstage,
        authority: {
          capability: authority.capability,
          act: (capability, action) => {
            if (action.type === 'Scan') scans.push(action.sku);
            else actions.push(action.type);
            return authority.act(capability, action);
          },
        },
      });
    },
  });
  return {
    demos,
    built,
    solo: {
      start(call) {
        const before = built.length;
        const started = mode.start(call);
        for (const backstage of built.slice(before)) {
          const cards: RequestCard[] = [];
          backstage.onCard(({ card }) => cards.push(card));
          demos.push({
            call,
            bill: () => backstage.basket()?.basket ?? null,
            scans: askedOf.get(backstage)?.scans ?? [],
            actions: askedOf.get(backstage)?.actions ?? [],
            cards,
          });
        }
        return started;
      },
    },
  };
}

/** Builds the two servers. The header above says how they are joined. */
export async function createSoloApp(
  options: Omit<ScriptedVoiceAppOptions, 'facades' | 'wiring'>,
): Promise<SoloApp> {
  const given: { parts?: Parts; calls?: CallStore; wiring?: VoiceWiring } = {};
  const voice = await createScriptedVoiceApp({
    ...options,
    wiring: (parts) => {
      given.parts = parts;
      return {
        attach: (calls) => {
          given.calls = calls;
        },
        facadesFor: (call) => given.wiring?.facadesFor(call),
      };
    },
  });
  const { parts, calls } = given;
  if (parts === undefined || calls === undefined) {
    await voice.close();
    throw new Error('The voice app took no wiring.');
  }
  const register = await createRegisterServer(parts);
  const { services } = register;
  const { solo, demos, built } = watchedSoloMode(parts);
  const { scheduler, logger } = parts;
  given.wiring = createVoiceWiring({ services: () => services, scheduler, logger, solo });
  given.wiring.attach(calls);

  return {
    voice,
    services,
    registerOrigin: register.origin,
    demos: () => [...demos],
    simulatedCashiers: () => built.length,
    async close() {
      await voice.close();
      await register.close();
    },
  };
}

/** The register's own plugin on a loopback server of its own, as the server registers it. */
async function createRegisterServer({ config, logger, scheduler, random }: Parts): Promise<{
  readonly services: RegisterServices;
  readonly origin: string;
  close(): Promise<void>;
}> {
  const loggerInstance: FastifyBaseLogger = logger;
  let requests = 0;
  const fastify = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
    // As in the real app, bytes that are no HTTP request are answered and leave no log line.
    clientErrorHandler: clientErrorHandlerWith(securityHeadersFor(config)),
    genReqId: () => {
      requests += 1;
      return requestIdFor(requests);
    },
  });
  installRequestHandling(fastify, scheduler);
  await registerWebSocketServer(fastify);
  const context: PluginContext = {
    config,
    logger,
    clock: scheduler,
    scheduler,
    random,
    webRoot: null,
  };
  await fastify.register(registerPlugin, { ...context });
  await fastify.listen({
    host: '127.0.0.1',
    port: 0,
    listenTextResolver: () => 'server listening',
  });
  const address = fastify.server.address();
  if (address === null || typeof address === 'string') {
    await fastify.close();
    throw new Error('The register is not listening on a TCP port.');
  }
  return {
    services: registerServicesOf(fastify),
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: async () => {
      await fastify.close();
    },
  };
}
