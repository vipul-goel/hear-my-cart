import type { FastifyInstance } from 'fastify';

import type { PluginContext } from '../plugins.js';
import { VOICE_WIRING, type VoiceWiring } from '../voice/plugin.js';

/**
 * The composition root: the only part of the app allowed to join the voice side to the register's
 * services (`subscriptions.ts` lists which part acts on which message of the bus). The app calls it
 * once, on its root instance, before its plugin list is registered.
 */
export type ComposeApp = (fastify: FastifyInstance, context: PluginContext) => void;

/** Wiring that gives no call its facades and does nothing with the store of calls. */
const NO_WIRING: VoiceWiring = Object.freeze({
  attach: (): void => undefined,
  facadesFor: (): undefined => undefined,
});

/**
 * Decorates the app's root with the voice wiring the voice plugin reads (`VOICE_WIRING`). As built
 * now, the wiring gives no call its facades, so each call gets the flow it got before there was
 * any wiring: the probe flow when the voice flow is `probe`, otherwise the flow that says the full
 * conversation is not available yet (`voice/dialog/probe`). The register plugin shares its
 * services on the root only as it registers, after this call: wiring that needs them reads them
 * once the voice plugin hands it its store of calls (`VoiceWiring.attach`), which it does after the
 * register plugin.
 */
export const composeApp: ComposeApp = (fastify) => {
  fastify.decorate(VOICE_WIRING, NO_WIRING);
};
