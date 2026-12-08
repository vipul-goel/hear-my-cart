/*
 * The event log, written from the event log and freshness rules and the events contract: each
 * basket generation has its own sequence, starting with its basketStarted event at 0; every event
 * carries a new ID for de-duplication and the time it was numbered; a draft of another basket or
 * generation, or one the contracts schema would refuse, is never numbered.
 */
import { BasketIdSchema, EventSchema, type EventId } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { createBasket, loadSample, scanItem } from '../../../src/basket/index.js';
import type { EventDraft } from '../../../src/effects.js';
import { appendEvents, createEventLog } from '../../../src/events/index.js';
import { createIdSource, createSeededRandom, type IdSource } from '../../../src/kernel/index.js';
import { LANE, START_MS, TEA, deepCopy, demoCatalog, must, unwrap } from './event-harness.js';

const SCOPE = { basketId: BasketIdSchema.parse('basket-log'), generation: 1 };

/** An ID source that keeps the event IDs it mints. */
function recordingIds(seed: number): { readonly ids: IdSource; readonly minted: EventId[] } {
  const inner = createIdSource(createSeededRandom(seed));
  const minted: EventId[] = [];
  const ids: IdSource = {
    basketId: () => inner.basketId(),
    lineId: () => inner.lineId(),
    requestId: () => inner.requestId(),
    draftId: () => inner.draftId(),
    commandId: () => inner.commandId(),
    eventId: () => {
      const id = inner.eventId();
      minted.push(id);
      return id;
    },
    pairingOfferId: () => inner.pairingOfferId(),
  };
  return { ids, minted };
}

/** The first drafts of a generation: its start, the sample and a tea scan. */
function firstDrafts(): { readonly started: EventDraft[]; readonly later: EventDraft[] } {
  const catalog = demoCatalog();
  const lineIds = createIdSource(createSeededRandom(81));
  const started = createBasket({
    id: SCOPE.basketId,
    generation: SCOPE.generation,
    mode: 'staffed',
    lane: LANE,
  });
  const loaded = unwrap(
    loadSample(started.basket, catalog, lineIds.commandId(), lineIds),
    'Load sample',
  );
  const scanned = unwrap(
    scanItem(loaded.basket, catalog, TEA, lineIds.commandId(), lineIds),
    'Scanning tea',
  );
  return { started: [...started.events, ...loaded.events], later: [...scanned.events] };
}

describe('[T13] the event log of a basket generation', () => {
  test('[T13] a new log starts at sequence 0, and drafts take the next sequences in order, each with a new event ID from the context and its time', () => {
    const log = createEventLog(SCOPE);
    expect(log).toMatchObject({ ...SCOPE, nextSequence: 0 });
    const { started } = firstDrafts();
    const { ids, minted } = recordingIds(82);

    const appended = unwrap(
      appendEvents(log, started, { now: START_MS + 250, ids, random: createSeededRandom(83) }),
      'Appending the first drafts',
    );

    expect(appended.events.map((event) => [event.kind, event.sequence])).toEqual([
      ['basketStarted', 0],
      ['sampleLoaded', 1],
    ]);
    appended.events.forEach((event, index) => {
      EventSchema.parse(event);
      expect(event).toMatchObject({
        ...must(started[index], 'the draft'),
        emittedAt: START_MS + 250,
      });
      expect(minted).toContain(event.eventId);
    });
    expect(new Set(appended.events.map((event) => event.eventId)).size).toBe(2);
    expect(appended.log).toMatchObject({ ...SCOPE, nextSequence: 2 });
  });

  test('[T13] a later append continues the sequence with new event IDs', () => {
    const { started, later } = firstDrafts();
    const { ids } = recordingIds(84);
    const random = createSeededRandom(85);
    const first = unwrap(
      appendEvents(createEventLog(SCOPE), started, { now: START_MS, ids, random }),
      'The first append',
    );

    const second = unwrap(
      appendEvents(first.log, later, { now: START_MS + 1_000, ids, random }),
      'The second append',
    );

    expect(second.events.map((event) => [event.kind, event.sequence, event.emittedAt])).toEqual([
      ['lineChanged', 2, START_MS + 1_000],
    ]);
    expect(second.log.nextSequence).toBe(3);
    const allIds = [...first.events, ...second.events].map((event) => event.eventId);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  test('[T13] a draft of another basket or another generation is refused and nothing is numbered', () => {
    const log = createEventLog(SCOPE);
    const before = deepCopy(log);
    const { started } = firstDrafts();
    const context = {
      now: START_MS,
      ids: createIdSource(createSeededRandom(86)),
      random: createSeededRandom(87),
    };
    const elsewhere = BasketIdSchema.parse('basket-elsewhere');
    const otherBasket = createBasket({
      id: elsewhere,
      generation: SCOPE.generation,
      mode: 'staffed',
      lane: LANE,
    }).events;
    const otherGeneration = createBasket({
      id: SCOPE.basketId,
      generation: SCOPE.generation + 1,
      mode: 'staffed',
      lane: LANE,
    }).events;
    const sampleElsewhere: EventDraft = {
      ...must(started[1], 'the sample draft'),
      basketId: elsewhere,
    };

    expect(appendEvents(log, otherBasket, context)).toEqual({ ok: false, error: 'otherBasket' });
    expect(appendEvents(log, otherGeneration, context)).toEqual({
      ok: false,
      error: 'otherBasket',
    });
    // One draft of another basket among drafts of this one: none of them is numbered.
    expect(appendEvents(log, [...started, sampleElsewhere], context)).toEqual({
      ok: false,
      error: 'otherBasket',
    });
    expect(log).toEqual(before);
  });

  test('[T13] a draft the contracts event schema would refuse is not numbered', () => {
    const { started } = firstDrafts();
    const ids = createIdSource(createSeededRandom(88));
    const context = { now: START_MS, ids, random: createSeededRandom(89) };
    // A started log, so that only the schema can refuse the drafts below.
    const { log } = unwrap(
      appendEvents(createEventLog(SCOPE), started, context),
      'Appending the first drafts',
    );
    const before = deepCopy(log);
    const mismatched: EventDraft = {
      kind: 'basketStateChanged',
      basketId: SCOPE.basketId,
      generation: SCOPE.generation,
      revision: 2,
      payload: { from: 'READY', to: 'CLOSED', reason: 'laneCancelled' },
    };
    const emptySample: EventDraft = {
      kind: 'sampleLoaded',
      basketId: SCOPE.basketId,
      generation: SCOPE.generation,
      revision: 2,
      payload: { commandId: ids.commandId(), lines: [], totalPaise: 0 },
    };

    expect(appendEvents(log, [mismatched], context)).toEqual({ ok: false, error: 'invalidEvent' });
    expect(appendEvents(log, [emptySample], context)).toEqual({ ok: false, error: 'invalidEvent' });
    expect(log).toEqual(before);
  });
});
