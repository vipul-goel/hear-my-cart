import { AI_PROVIDERS, type EnvSource } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import basket from '../../../../fixtures/basket.json' with { type: 'json' };
import { buildApp, createSystemClock, createSystemScheduler, type App } from '../app.js';
import { loadConfig, type AppConfig } from '../config/index.js';
import { createLineCapture, createLogger } from '../logging/index.js';
import { REGISTER_SERVICES, registerServicesOf } from './index.js';

const openApps: App[] = [];

afterEach(async () => {
  await Promise.all(openApps.splice(0).map((app) => app.close()));
});

function configFrom(source: EnvSource): AppConfig {
  const result = loadConfig(source, { generateSessionSecret: () => 's'.repeat(48) });
  if (!result.ok) throw new Error('expected a configuration');
  return result.config;
}

/** A complete production environment, built at run time; the live provider comes from the contract. */
function productionSource(): Record<string, string> {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: provider,
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  };
}

async function start(source: EnvSource): Promise<App> {
  const app = await buildApp({
    config: configFrom(source),
    logger: createLogger({ destination: createLineCapture().destination }),
    clock: createSystemClock(),
    scheduler: createSystemScheduler(),
    random: createSeededRandom(5),
    webRoot: null,
  });
  openApps.push(app);
  return app;
}

describe('[F10] register plugin', () => {
  it('[F10] shares one set of register services with the plugins registered after it', async () => {
    const app = await start({});
    const services = registerServicesOf(app.fastify);
    expect(app.fastify.getDecorator(REGISTER_SERVICES)).toBe(services);
    expect(Object.isFrozen(services)).toBe(true);
    expect(services.catalog.items.map((item) => item.sku)).toEqual(
      basket.catalog.map((item) => item.sku),
    );
    expect(services.catalog.currency).toBe('INR');
  });

  it('[T08] outside production the services carry a fault switch for the test seam', async () => {
    const app = await start({});
    const { faults } = registerServicesOf(app.fastify);
    expect(faults).not.toBeNull();
    expect(app.plugins).toContain('dev');
  });

  it('[T15] in production there is no fault switch and no development plugin', async () => {
    const app = await start(productionSource());
    expect(registerServicesOf(app.fastify).faults).toBeNull();
    expect(app.plugins).toEqual(['security', 'http', 'register', 'voice']);
  });

  it('[F10] two apps share no register services and no fault switch', async () => {
    const first = registerServicesOf((await start({})).fastify);
    const second = registerServicesOf((await start({})).fastify);
    expect(first).not.toBe(second);
    expect(first.faults).not.toBe(second.faults);
    expect(first.bus).not.toBe(second.bus);
    expect(first.store).not.toBe(second.store);
  });

  it('[F10] an instance without the register plugin has no register services', async () => {
    const bare = Fastify();
    await bare.ready();
    expect(() => registerServicesOf(bare)).toThrow('The register plugin must be registered');
    await bare.close();
  });
});
