import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { localConfig, pluginContext, productionConfig, startApp } from '../inject/test-support.js';
import { registerTypedCalls } from './index.js';
import { TYPED_CALL_PATH } from './protocol.js';
import {
  DialRefused,
  WORDS,
  closeAll,
  dial,
  recordsOf,
  settle,
  startListening,
} from './test-support.js';

/*
 * Where the typed call is: in a development app, and nowhere else.
 */

afterEach(closeAll);

describe('[T15] a production app', () => {
  it('[T15] has no typed call: a plain request and the terminal’s own handshake both get 404', async () => {
    const world = await startListening(productionConfig());
    expect(world.app.fastify.hasRoute({ method: 'GET', url: TYPED_CALL_PATH })).toBe(false);
    expect(world.app.fastify.printRoutes({ commonPrefix: false })).not.toContain('dev');

    const plain = await world.app.fastify.inject({ method: 'GET', url: TYPED_CALL_PATH });
    const nowhere = await world.app.fastify.inject({ method: 'GET', url: '/nowhere' });
    expect(plain.statusCode).toBe(404);
    expect(plain.body).toBe(nowhere.body);

    for (const host of ['127.0.0.1', 'localhost']) {
      const refused: unknown = await dial(world, { host }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(DialRefused);
      expect((refused as DialRefused).status).toBe(404);
    }
    expect(world.app.fastify.websocketServer.clients.size).toBe(0);
    expect(recordsOf(world, 'typed call connected')).toEqual([]);
    // The route's own check never ran: there is no route.
    expect(recordsOf(world, 'typed call handshake refused')).toEqual([]);
  });

  it('[T15] a development app has it at that path, so the test above would see it', async () => {
    const world = await startListening(localConfig());
    expect(world.app.fastify.hasRoute({ method: 'GET', url: TYPED_CALL_PATH })).toBe(true);
    const terminal = await dial(world);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.welcome]);
  });
});

describe('[T15] the plugin of the typed call', () => {
  it('[T15] refuses a production context, even if something registered it there', async () => {
    const { services } = await startApp();
    const { fastify } = await startApp().then(({ app }) => app);
    const context = { ...pluginContext(productionConfig()), services };
    // On an instance that has everything else the plugin needs.
    expect(fastify.socketRoutes).toBeDefined();
    await expect(registerTypedCalls(fastify, context)).rejects.toThrow(
      'never registered in production',
    );
    const bare = Fastify();
    await expect(registerTypedCalls(bare, context)).rejects.toThrow(
      'never registered in production',
    );
    expect(bare.hasRoute({ method: 'GET', url: TYPED_CALL_PATH })).toBe(false);
    await bare.close();
  });

  it('[T15] refuses an instance without the app’s WebSocket registration, and adds no route to it', async () => {
    const { services } = await startApp();
    const bare = Fastify();
    const context = { ...pluginContext(localConfig()), services };
    await expect(registerTypedCalls(bare, context)).rejects.toThrow('WebSocket registration');
    expect(bare.hasRoute({ method: 'GET', url: TYPED_CALL_PATH })).toBe(false);
    await bare.close();
  });
});
