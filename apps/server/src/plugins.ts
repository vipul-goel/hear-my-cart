import type { Clock, RandomSource, Scheduler } from '@hear-my-cart/domain/kernel';
import type { FastifyPluginAsync } from 'fastify';

import type { AppConfig } from './config/index.js';
import { devPlugin } from './dev/index.js';
import { httpPlugin } from './http/index.js';
import { securityPlugin } from './http/security/index.js';
import type { AppLogger } from './logging/index.js';
import { registerPlugin } from './register/index.js';
import { voicePlugin } from './voice/plugin.js';

/**
 * What every plugin receives besides the Fastify instance. Plugins take configuration, logging,
 * time and randomness from here and never from globals.
 */
export type PluginContext = {
  readonly config: AppConfig;
  readonly logger: AppLogger;
  readonly clock: Clock;
  /** The app's scheduler: every timer still pending is cancelled when the app closes. */
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  /** The directory of the built web app, or null when none is served. */
  readonly webRoot: string | null;
  /**
   * True when the voice plugin may prepare the language model before the first question, which
   * sends a request to the provider unasked. Only the entry point turns it on (`AppDeps`).
   */
  readonly prepareModel?: boolean;
};

export type AppPlugin = FastifyPluginAsync<PluginContext>;

export type PluginName = 'security' | 'http' | 'register' | 'voice' | 'dev';

export interface PluginEntry {
  readonly name: PluginName;
  readonly plugin: AppPlugin;
  /** False for a plugin that is never registered in production. */
  readonly inProduction: boolean;
}

/**
 * Every plugin, one line each, in registration order. `security` comes first: it runs in the root
 * scope, so a hook it adds reaches the routes of the plugins after it.
 */
export const PLUGINS: readonly PluginEntry[] = Object.freeze([
  { name: 'security', plugin: securityPlugin, inProduction: true },
  { name: 'http', plugin: httpPlugin, inProduction: true },
  { name: 'register', plugin: registerPlugin, inProduction: true },
  { name: 'voice', plugin: voicePlugin, inProduction: true },
  { name: 'dev', plugin: devPlugin, inProduction: false },
]);

/** The plugins to register for a configuration, in order. Production never gets `dev`. */
export function selectPlugins(config: Pick<AppConfig, 'mode'>): readonly PluginEntry[] {
  return PLUGINS.filter((entry) => entry.inProduction || config.mode !== 'production');
}
