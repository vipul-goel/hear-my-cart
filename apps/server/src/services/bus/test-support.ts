/*
 * Test helpers shared by the bus, store, request service and cashier adapter tests: the services'
 * dependencies on a fake clock and scheduler, a seeded random source, and a logger whose lines are
 * captured. Nothing here is used by production code.
 */
import {
  BasketIdSchema,
  CallHandleSchema,
  LaneLabelSchema,
  type BasketId,
  type CallHandle,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import { createCatalog, type Catalog } from '@hear-my-cart/domain/catalog';
import { createSeededRandom, type RandomSource } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';

import fixture from '../../../../../fixtures/basket.json' with { type: 'json' };
import { loadConfig } from '../../config/index.js';
import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import type { ServiceDeps } from '../ports.js';

/** When every test clock starts. */
export const START_MS = Date.UTC(2026, 0, 5, 9, 30);

export interface CountingRandom extends RandomSource {
  /** How many values were drawn. */
  draws(): number;
}

/** A seeded random source that counts its draws. */
export function countingRandom(seed: number): CountingRandom {
  const inner = createSeededRandom(seed);
  let draws = 0;
  return {
    nextUint32: () => {
      draws += 1;
      return inner.nextUint32();
    },
    nextInt: (maxExclusive: number) => {
      draws += 1;
      return inner.nextInt(maxExclusive);
    },
    draws: () => draws,
  };
}

export interface ServiceBench {
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly deps: ServiceDeps;
}

/** The services' dependencies: the default configuration, a fake clock and a captured logger. */
export function serviceDeps(options: { readonly random?: RandomSource } = {}): ServiceBench {
  const loaded = loadConfig({}, { generateSessionSecret: () => 's'.repeat(48) });
  if (!loaded.ok) throw new Error('expected the default configuration');
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  return {
    scheduler,
    capture,
    deps: {
      config: loaded.config,
      logger: createLogger({ destination: capture.destination }),
      clock: scheduler,
      scheduler,
      random: options.random ?? createSeededRandom(7),
    },
  };
}

/** The demo catalog, from the fixture the server bundles. */
export function testCatalog(): Catalog {
  const built = createCatalog(fixture);
  if (!built.ok) throw new Error('expected the fixture to be a valid catalog');
  return built.value;
}

export const laneLabel = (text: string): LaneLabel => LaneLabelSchema.parse(text);
export const callHandle = (text: string): CallHandle => CallHandleSchema.parse(text);
export const basketId = (text: string): BasketId => BasketIdSchema.parse(text);

/** The level of each captured line: 40 is a warning, 50 an error. */
export function levelsOf(capture: LineCapture): unknown[] {
  return capture.records().map((record) => record['level']);
}
