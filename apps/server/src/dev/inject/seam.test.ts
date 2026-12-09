import { LaneLabelSchema } from '@hear-my-cart/contracts';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { createFaultSwitch, createRegisterServices } from '../../services/index.js';
import type { EventBus } from '../../services/index.js';
import {
  TEST_SEAM_COMMIT_FAULT_PATH,
  TEST_SEAM_FAULTS_PATH,
  TEST_SEAM_RECEIPT_FAULT_PATH,
  TEST_SEAM_REQUESTS_PATH,
  TEST_SEAM_ROUTES,
  registerTestSeam,
  testSeamUrl,
  type TestSeamPath,
} from './index.js';
import {
  closeApps,
  everyRoute,
  laneWithSample,
  localConfig,
  pluginContext,
  postRequest,
  putFault,
  sendRaw,
  startApp,
} from './test-support.js';

afterEach(closeApps);

describe('[T08] how the seam follows a lane to clear its faults', () => {
  it('[T08] subscribes to a lane once, on the first fault set for it, and again only for a later lane with the same label', async () => {
    const context = pluginContext(localConfig());
    const { config, logger, clock, scheduler, random } = context;
    const faults = createFaultSwitch();
    const services = createRegisterServices({ config, logger, clock, scheduler, random, faults });
    const subscribed: string[] = [];
    const bus: EventBus = {
      ...services.bus,
      subscribeLane(lane, listener) {
        subscribed.push(lane);
        return services.bus.subscribeLane(lane, listener);
      },
    };
    const fastify = Fastify();
    await fastify.register(registerTestSeam, { ...context, services: { ...services, bus } });
    await fastify.ready();
    const put = (path: TestSeamPath, lane: string, body: object) =>
      fastify.inject({ method: 'PUT', url: testSeamUrl(path, lane), payload: body });
    const laneA = LaneLabelSchema.parse('Lane A');
    services.openLane(laneA);

    // Refusals subscribe nothing.
    expect((await put(TEST_SEAM_COMMIT_FAULT_PATH, 'Lane B', { kind: 'lost' })).statusCode).toBe(
      404,
    );
    expect((await put(TEST_SEAM_COMMIT_FAULT_PATH, 'Lane A', { kind: 'gone' })).statusCode).toBe(
      400,
    );
    expect(subscribed).toEqual([]);

    for (const [path, body] of [
      [TEST_SEAM_COMMIT_FAULT_PATH, { kind: 'lost' }],
      [TEST_SEAM_RECEIPT_FAULT_PATH, { kind: 'drop' }],
      [TEST_SEAM_COMMIT_FAULT_PATH, { kind: 'none' }],
    ] as const) {
      expect((await put(path, 'Lane A', body)).statusCode).toBe(204);
    }
    const cleared = await fastify.inject({
      method: 'DELETE',
      url: testSeamUrl(TEST_SEAM_FAULTS_PATH, 'Lane A'),
    });
    expect(cleared.statusCode).toBe(204);
    expect((await put(TEST_SEAM_RECEIPT_FAULT_PATH, 'Lane A', { kind: 'drop' })).statusCode).toBe(
      204,
    );
    expect(subscribed).toEqual(['Lane A']);

    services.closeLane(laneA);
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'none' });

    services.openLane(laneA);
    expect((await put(TEST_SEAM_COMMIT_FAULT_PATH, 'Lane A', { kind: 'lost' })).statusCode).toBe(
      204,
    );
    expect((await put(TEST_SEAM_COMMIT_FAULT_PATH, 'Lane A', { kind: 'lost' })).statusCode).toBe(
      204,
    );
    expect(subscribed).toEqual(['Lane A', 'Lane A']);
    services.closeLane(laneA);
    expect(faults.commitFault(laneA)).toEqual({ kind: 'none' });

    await fastify.close();
  });
});

describe('[T15] what the seam leaves in the logs', () => {
  it('[T15] writes nothing beyond the request line, which names the route pattern and never the lane or the body', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane Zephyr');
    world.capture.clear();

    const statuses: number[] = [];
    const record = (response: { statusCode: number }) => statuses.push(response.statusCode);
    record(await postRequest(world, lane.label, { sku: 'COF-I', proposal: { kind: 'remove' } }));
    record(await postRequest(world, lane.label, { sku: 'BRD', proposal: { kind: 'remove' } }));
    record(await postRequest(world, lane.label, { sku: 'NOPE', proposal: { kind: 'remove' } }));
    record(
      await postRequest(world, lane.label, { sku: 'COF-I', proposal: { kind: 'quietmarker' } }),
    );
    record(
      await putFault(world, 'commit', lane.label, { kind: 'reject', rejection: 'quietmarker' }),
    );
    record(await putFault(world, 'receipt', lane.label, { kind: 'delay', delayMs: 3_000 }));
    for (const response of await everyRoute(world, lane.label)) record(response);
    for (const response of await everyRoute(world, 'Lane Quokka')) record(response);
    for (const response of await everyRoute(world, 'Lane_Quokka')) record(response);
    expect(statuses).toEqual([
      201, 409, 409, 400, 400, 204, 409, 204, 204, 204, 404, 404, 404, 404, 400, 400, 400, 400,
    ]);

    const lines = world.capture.records();
    expect(lines.map((line) => line.msg)).toEqual(statuses.map(() => 'request completed'));
    const patterns: unknown[] = TEST_SEAM_ROUTES.map((route) => route.path);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual([
        'durationMs',
        'level',
        'method',
        'msg',
        'reqId',
        'route',
        'statusCode',
        'time',
      ]);
      expect(patterns).toContain(line.route);
    }
    expect(lines.map((line) => line.statusCode)).toEqual(statuses);
    for (const text of world.capture.lines) {
      expect(text).not.toMatch(/Zephyr|Quokka|COF-I|BRD|NOPE|quietmarker/);
    }
  });

  it('[T15] a body that is not JSON, which the app refuses before the seam reads it, leaves no lane or body in the logs either', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane Zephyr');
    world.capture.clear();

    const routes: readonly (readonly ['POST' | 'PUT', TestSeamPath])[] = [
      ['POST', TEST_SEAM_REQUESTS_PATH],
      ['PUT', TEST_SEAM_COMMIT_FAULT_PATH],
    ];
    for (const [method, path] of routes) {
      const payload = '{"kind":"quietmarker"';
      const response = await sendRaw(world, method, path, lane.label, payload, 'application/json');
      expect(response.statusCode).toBe(400);
      expect(response.body).toBe('{"error":"Bad Request"}');
    }

    const completed = world.capture.records().filter((line) => line.msg === 'request completed');
    expect(completed.map((line) => line.route)).toEqual([
      TEST_SEAM_REQUESTS_PATH,
      TEST_SEAM_COMMIT_FAULT_PATH,
    ]);
    expect(world.capture.lines.length).toBeGreaterThan(0);
    for (const text of world.capture.lines) {
      expect(text).not.toMatch(/Zephyr|quietmarker/);
    }
  });
});
