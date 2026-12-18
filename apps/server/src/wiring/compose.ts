import type { Scheduler } from '@hear-my-cart/domain/kernel';
import type { FastifyInstance } from 'fastify';

import type { AppLogger } from '../logging/index.js';
import type { PluginContext } from '../plugins.js';
import { REGISTER_SERVICES } from '../register/plugin.js';
import type { VoiceFacades } from '../services/facade.js';
import type { CallerKey, PairingService, RegisterServices } from '../services/ports.js';
import { VOICE_WIRING, type VoiceWiring } from '../voice/plugin.js';
import { createCallLifecycle, type CallLifecycle } from '../voice/session/lifecycle/index.js';
import type { AcceptedCall, PendingCallStore } from '../voice/twilio/types.js';
import { createWiredCalls, type WiredCalls } from './calls.js';

export type { VoiceWiring } from '../voice/plugin.js';

/**
 * The composition root: the only part of the app allowed to join the voice side to the register's
 * services (`subscriptions.ts` lists which part acts on which message of the bus). The app calls it
 * once, on its root instance, before its plugin list is registered.
 */
export type ComposeApp = (fastify: FastifyInstance, context: PluginContext) => void;

export interface VoiceWiringDeps {
  /**
   * The register's services, read once, as the voice plugin hands over its store of calls; null
   * when the app has none.
   */
  readonly services: () => RegisterServices | null;
  /** The app's scheduler: the facades keep their time on it, and a put-off teardown waits on it. */
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
}

/**
 * The voice wiring over the register's services (`VoiceWiring`):
 *
 * - `attach` reads the services once and listens to the store of calls for the end of every call
 *   (`createCallLifecycle`). With no services, it listens to nothing and every call gets no
 *   facades. It never throws: it catches whatever fails while it reads the services, builds the
 *   wiring or listens to the store, logs it (a failing log line is ignored too), and the wiring
 *   then gives no call its facades, so that no call gets facades whose end nobody would hear. A
 *   second call does nothing.
 * - `facadesFor` builds the four facades of a call that has just connected, over the services and
 *   bound to that call alone (`wireCall` in `call.ts`), and has the lifecycle tear them down when
 *   the call ends; undefined while the wiring has no services. It throws for a programming
 *   mistake, a call asked for twice, and passes on whatever stopped a call's facades being built:
 *   that call then has no facades, nothing stays subscribed for it, and its end tears nothing down.
 * - The caller's number of a call, when it has one, is turned into the pairing service's key once,
 *   as its facades are built (`callerKeyOf`). The facades keep the key for as long as they live
 *   and hand it to pairing with every code entry; nothing here keeps or logs the number.
 */
export function createVoiceWiring(deps: VoiceWiringDeps): VoiceWiring {
  const { scheduler, logger } = deps;
  let ready: {
    readonly calls: WiredCalls;
    readonly lifecycle: CallLifecycle;
    readonly pairing: Pick<PairingService, 'callerKey'>;
  } | null = null;
  let attached = false;

  return Object.freeze({
    attach(store: PendingCallStore): void {
      if (attached) return;
      attached = true;
      try {
        const services = deps.services();
        if (services === null) return;
        const calls = createWiredCalls({ services, scheduler, logger });
        const lifecycle = createCallLifecycle({ steps: calls, scheduler, logger });
        if (lifecycle.attach(store)) ready = { calls, lifecycle, pairing: services.pairing };
      } catch (error: unknown) {
        ready = null;
        try {
          logger.error({ err: error }, 'the voice wiring could not be attached');
        } catch {
          // A failing log line changes nothing.
        }
      }
    },

    facadesFor(call: AcceptedCall): VoiceFacades | undefined {
      if (ready === null) return undefined;
      const facades = ready.calls.connect(call.handle, callerKeyOf(call, ready.pairing, logger));
      ready.lifecycle.track(call.handle);
      return facades;
    },
  });
}

/**
 * The pairing service's key of a call's caller number (`PairingService.callerKey`, a keyed hash
 * with a server secret), or null when the call has no number, so that the call shares the limit
 * of every caller whose number is withheld.
 *
 * A key that cannot be made is null too: the call then shares that limit, which is the stricter
 * choice, so a failure never frees a caller from the limit on code entries. The failure is logged
 * with the call's handle and fixed words; nothing of the number or of the error goes in the line.
 */
function callerKeyOf(
  call: AcceptedCall,
  pairing: Pick<PairingService, 'callerKey'>,
  logger: AppLogger,
): CallerKey | null {
  const number = call.callerNumber;
  if (number === undefined) return null;
  try {
    return pairing.callerKey(number);
  } catch {
    try {
      logger.error(
        { call: call.handle, outcome: 'withheld', reason: 'callerKeyFailed' },
        'the caller key of a call could not be made; its code entries share the limit for withheld numbers',
      );
    } catch {
      // A failing log line changes nothing.
    }
    return null;
  }
}

/** The register's services on the app's root, or null when the register plugin shared none. */
function registerServicesOn(fastify: FastifyInstance): RegisterServices | null {
  return fastify.hasDecorator(REGISTER_SERVICES)
    ? fastify.getDecorator<RegisterServices>(REGISTER_SERVICES)
    : null;
}

/**
 * Decorates the app's root with the voice wiring the voice plugin reads (`VOICE_WIRING`). The
 * register plugin shares its services on the root only as it registers, after this call, and the
 * voice plugin hands the wiring its store of calls after that (`VoiceWiring.attach`), so the wiring
 * reads the services then. A connected call of an app with the register's services gets its
 * facades, and with the voice flow `full` runs the conversation over them; the probe flow ignores
 * them. Whatever ends the call, its end tears them down once. An app without those services gives
 * no call its facades.
 */
export const composeApp: ComposeApp = (fastify, context) => {
  fastify.decorate(
    VOICE_WIRING,
    createVoiceWiring({
      services: () => registerServicesOn(fastify),
      scheduler: context.scheduler,
      logger: context.logger,
    }),
  );
};
