import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createSystemClock, createSystemScheduler } from '../app.js';
import { loadConfig, type AppConfig } from '../config/index.js';
import { createLineCapture, createLogger } from '../logging/index.js';
import type { PluginContext } from '../plugins.js';
import { devPlugin } from './index.js';
import { closeApps, localConfig, productionConfig, startApp } from './inject/test-support.js';

afterEach(closeApps);

/** A complete production environment, built at run time; the live provider comes from the contract. */
function productionContext(): PluginContext {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  const loaded = loadConfig({
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: provider,
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  });
  if (!loaded.ok) throw new Error('expected a configuration');
  return {
    config: loaded.config,
    logger: createLogger({ destination: createLineCapture().destination }),
    clock: createSystemClock(),
    scheduler: createSystemScheduler(),
    random: createSeededRandom(3),
    webRoot: null,
  };
}

describe('[T15] development plugin', () => {
  it('[T15] refuses to run in production, even if something registered it there', async () => {
    const fastify = Fastify();
    await expect(devPlugin(fastify, productionContext())).rejects.toThrow(
      'never registered in production',
    );
    await fastify.close();
  });

  it('[T15] registers the test seam and the typed call in a development app, and neither in production', async () => {
    const routes = ['/api/dev/lanes/:lane/requests', '/api/dev/lanes/:lane/faults', '/dev/caller'];
    const methods = ['POST', 'DELETE', 'GET'] as const;
    const present = async (config: AppConfig): Promise<boolean[]> => {
      const { app } = await startApp(config);
      return routes.map((url, index) =>
        app.fastify.hasRoute({ method: methods[index] ?? 'GET', url }),
      );
    };
    expect(await present(localConfig())).toEqual([true, true, true]);
    expect(await present(productionConfig())).toEqual([false, false, false]);
  });
});
