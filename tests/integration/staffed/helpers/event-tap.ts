import type { Event } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { registerWebSocketServer, requestIdFor } from '@hear-my-cart/server/app';
import {
  clientErrorHandlerWith,
  installRequestHandling,
  securityHeadersFor,
} from '@hear-my-cart/server/http';
import type { PluginContext } from '@hear-my-cart/server/plugins';
import { registerPlugin, registerServicesOf } from '@hear-my-cart/server/register';
import type { RegisterServices } from '@hear-my-cart/server/services';
import { createVoiceWiring, type VoiceWiring } from '@hear-my-cart/server/wiring';
import Fastify, { LogController, type FastifyBaseLogger } from 'fastify';

import {
  createScriptedVoiceApp,
  type ScriptedVoiceApp,
  type ScriptedVoiceAppOptions,
} from '../../../support/mock-relay-caller/index.js';

/*
 * Register events lost, repeated or out of order on their way to the calls.
 *
 * The register's services are frozen and give a call its events directly, so nothing can come between
 * them in the app a server runs. This world therefore stands on two loopback servers with one clock,
 * one log, one random source and one configuration: the register's own plugin on one, the voice side
 * on the other, joined by the server's own wiring over the register's real services. Only two things
 * a call reads pass through a tap here: the events of its basket, and the snapshots it asks for. The
 * store, the cashier's socket, the cards and the announcements about a request are not touched.
 *
 * A call asks for a snapshot by itself as soon as it sees that it missed an event, and the register
 * has one at once. So a missed event alone is made good before the caller can ask anything. To see
 * the time in between, withhold the snapshots as well.
 */

/** The events and snapshots of one basket generation, on their way to the call linked to it. */
export class EventTap {
  readonly #seen: Event[] = [];
  readonly #listeners = new Set<(event: Event) => void>();
  #waiting: Event[] = [];
  #holding = false;
  #withheld = false;
  #snapshotsRefused = 0;

  /** Every event of the basket the register published since the tap was first used. */
  seen(): readonly Event[] {
    return [...this.#seen];
  }

  /** The events held back and not delivered yet, oldest first. */
  waiting(): readonly Event[] {
    return [...this.#waiting];
  }

  /** From now on events wait here instead of reaching the call. */
  hold(): void {
    this.#holding = true;
  }

  /**
   * Delivers these events to the call now, in this order. One that was waiting no longer waits; one
   * that was delivered before is a replay. Settle the world afterwards.
   */
  deliver(...events: readonly Event[]): void {
    if (this.#listeners.size === 0) throw new Error('No call follows this basket.');
    this.#waiting = this.#waiting.filter((event) => !events.includes(event));
    this.#tell(events);
  }

  /** Loses these events for good, or every waiting one when none is named. */
  drop(...events: readonly Event[]): void {
    this.#waiting =
      events.length === 0 ? [] : this.#waiting.filter((event) => !events.includes(event));
  }

  /** Delivers whatever waits, in its own order, and lets later events through at once. */
  release(): void {
    this.#holding = false;
    const waiting = this.#waiting;
    this.#waiting = [];
    this.#tell(waiting);
  }

  /** A call that asks for a snapshot of the basket gets none until `giveSnapshots`. */
  withholdSnapshots(): void {
    this.#withheld = true;
  }

  /** Snapshots are given again; a call asks at its next event or question. */
  giveSnapshots(): void {
    this.#withheld = false;
  }

  /** How many times a call asked for a snapshot and got none: above zero, it saw a gap. */
  snapshotsRefused(): number {
    return this.#snapshotsRefused;
  }

  #tell(events: readonly Event[]): void {
    for (const event of events) for (const listener of [...this.#listeners]) listener(event);
  }

  /** For the wiring below: one event the register published. */
  published(event: Event): void {
    this.#seen.push(event);
    if (this.#holding) this.#waiting.push(event);
    else this.#tell([event]);
  }

  /** For the wiring below: a call follows the basket, until it calls what this gives back. */
  follow(listener: (event: Event) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** For the wiring below: whether a call that asks now gets a snapshot. */
  givesSnapshot(): boolean {
    if (this.#withheld) this.#snapshotsRefused += 1;
    return !this.#withheld;
  }
}

/** Two servers that are one shop, with a tap on the events of every basket generation. */
export interface TappedApp {
  readonly voice: ScriptedVoiceApp;
  readonly services: RegisterServices;
  /** The address the register page and its socket are served from. */
  readonly registerOrigin: string;
  readonly tap: (scope: BasketScope) => EventTap;
  close(): Promise<void>;
}

type Parts = Parameters<NonNullable<ScriptedVoiceAppOptions['wiring']>>[0];
type CallStore = Parameters<VoiceWiring['attach']>[0];

/** Builds the two servers. The header above says what is tapped and what is not. */
export async function createTappedApp(
  options: Omit<ScriptedVoiceAppOptions, 'facades' | 'wiring'>,
): Promise<TappedApp> {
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

  const taps = new Map<string, EventTap>();
  const tap = (scope: BasketScope): EventTap => {
    const key = `${scope.basketId} ${String(scope.generation)}`;
    const known = taps.get(key);
    if (known !== undefined) return known;
    const made = new EventTap();
    taps.set(key, made);
    services.bus.subscribeBasket(scope, (event) => {
      made.published(event);
    });
    return made;
  };

  /** The services as the voice side reads them. */
  const tapped: RegisterServices = {
    ...services,
    bus: { ...services.bus, subscribeBasket: (scope, listener) => tap(scope).follow(listener) },
    store: {
      ...services.store,
      snapshot: (scope) => (tap(scope).givesSnapshot() ? services.store.snapshot(scope) : null),
    },
  };
  const { scheduler, logger } = parts;
  given.wiring = createVoiceWiring({ services: () => tapped, scheduler, logger });
  given.wiring.attach(calls);

  return {
    voice,
    services,
    registerOrigin: register.origin,
    tap,
    async close() {
      await voice.close();
      await register.close();
    },
  };
}

/** The register's own plugin on a loopback server of its own, as the server registers it. */
async function createRegisterServer(parts: Parts): Promise<{
  readonly services: RegisterServices;
  readonly origin: string;
  close(): Promise<void>;
}> {
  const { config, logger, scheduler, random } = parts;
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
