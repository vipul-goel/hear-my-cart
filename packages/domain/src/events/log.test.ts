import { BasketIdSchema, EventSchema, type Event, type EventId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { createBasket, loadSample, scanItem } from '../basket/index.js';
import type { BasketScope, DomainContext, EventDraft } from '../effects.js';
import { createIdSource, createSeededRandom, type IdSource } from '../kernel/index.js';
import { appendEvents, createEventLog, type EventLogState } from './index.js';
import { COFFEE, LANE, START_MS, TEA, demoCatalog, only, valueOf } from './test-support.js';

const SCOPE: BasketScope = Object.freeze({
  basketId: BasketIdSchema.parse('basket-log'),
  generation: 3,
});

/** A context whose IDs come from a source seeded with `seed`, and a twin that predicts them. */
function contexts(seed: number): {
  readonly ctx: (now: number) => DomainContext;
  readonly twin: IdSource;
} {
  const random = createSeededRandom(seed);
  const ids = createIdSource(random);
  return {
    ctx: (now) => ({ now, ids, random }),
    twin: createIdSource(createSeededRandom(seed)),
  };
}

function started(scope: BasketScope = SCOPE): EventDraft {
  return { ...scope, revision: 0, kind: 'basketStarted', payload: { mode: 'staffed', lane: LANE } };
}

function pairing(scope: BasketScope = SCOPE): EventDraft {
  return { ...scope, kind: 'pairingChanged', payload: { status: 'issued', voidReason: null } };
}

function health(scope: BasketScope = SCOPE): EventDraft {
  return { ...scope, kind: 'sourceHealthChanged', payload: { sourceHealth: 'stale' } };
}

function readyAt(revision: number, scope: BasketScope = SCOPE): EventDraft {
  return {
    ...scope,
    revision,
    kind: 'basketStateChanged',
    payload: { from: 'SCANNING', to: 'READY', reason: 'ready' },
  };
}

/** A log of `SCOPE` that has numbered its `basketStarted`. */
function startedLog(ctx: DomainContext): EventLogState {
  return valueOf(appendEvents(createEventLog(SCOPE), [started()], ctx)).log;
}

function sequencesOf(events: readonly Event[]): number[] {
  return events.map((event) => event.sequence);
}

describe('numbering', () => {
  it('[T13] a generation starts at sequence 0 with its basketStarted and each later event takes the next sequence', () => {
    const catalog = demoCatalog();
    const lineIds = createIdSource(createSeededRandom(77));
    const { ctx, twin } = contexts(9);
    const change = createBasket({ id: SCOPE.basketId, generation: 3, mode: 'staffed', lane: LANE });
    const sample = valueOf(loadSample(change.basket, catalog, lineIds.commandId(), lineIds));
    const scan = valueOf(scanItem(sample.basket, catalog, TEA, lineIds.commandId(), lineIds));

    const log = createEventLog(SCOPE);
    expect(log).toEqual({ ...SCOPE, nextSequence: 0 });
    const first = valueOf(appendEvents(log, change.events, ctx(START_MS)));
    const second = valueOf(appendEvents(first.log, sample.events, ctx(START_MS + 10)));
    const third = valueOf(
      appendEvents(second.log, [...scan.events, pairing()], ctx(START_MS + 25)),
    );
    const events = [...first.events, ...second.events, ...third.events];

    expect(events.map((event) => event.kind)).toEqual([
      'basketStarted',
      'sampleLoaded',
      'lineChanged',
      'pairingChanged',
    ]);
    expect(sequencesOf(events)).toEqual([0, 1, 2, 3]);
    expect(events.map((event) => event.emittedAt)).toEqual([
      START_MS,
      START_MS + 10,
      START_MS + 25,
      START_MS + 25,
    ]);
    // Each event has a new ID, drawn from ctx.ids in order.
    const expectedIds: EventId[] = events.map(() => twin.eventId());
    expect(events.map((event) => event.eventId)).toEqual(expectedIds);
    expect(new Set(expectedIds).size).toBe(events.length);
    for (const event of events) {
      expect(EventSchema.safeParse(event).error).toBeUndefined();
      expect([event.basketId, event.generation]).toEqual([SCOPE.basketId, SCOPE.generation]);
    }
    // The drafts' own fields are kept as they were.
    expect(third.events[0]).toEqual({
      ...scan.events[0],
      eventId: expectedIds[2],
      sequence: 2,
      emittedAt: START_MS + 25,
    });
    expect([first.log.nextSequence, second.log.nextSequence, third.log.nextSequence]).toEqual([
      1, 2, 4,
    ]);
  });

  it('[T13] events that are not basket changes take sequences in the same order', () => {
    const { ctx } = contexts(2);
    const log = startedLog(ctx(START_MS));
    const appended = valueOf(
      appendEvents(log, [health(), pairing(), readyAt(1), health()], ctx(START_MS + 1)),
    );
    expect(appended.events.map((event) => [event.sequence, event.kind])).toEqual([
      [1, 'sourceHealthChanged'],
      [2, 'pairingChanged'],
      [3, 'basketStateChanged'],
      [4, 'sourceHealthChanged'],
    ]);
    expect(appended.log.nextSequence).toBe(5);
  });

  it('[F07] appending returns a new log and leaves the given one as it was', () => {
    const { ctx } = contexts(3);
    const log = startedLog(ctx(START_MS));
    const before = { ...log };
    const appended = valueOf(appendEvents(log, [pairing(), health()], ctx(START_MS)));
    expect(log).toEqual(before);
    expect(Object.isFrozen(log)).toBe(true);
    expect(appended.log).toEqual({ ...SCOPE, nextSequence: 3 });
    expect(Object.isFrozen(appended.log)).toBe(true);
  });

  it('[F07] an empty append numbers nothing and draws no ID', () => {
    const { ctx, twin } = contexts(4);
    const log = startedLog(ctx(START_MS));
    twin.eventId();
    const appended = valueOf(appendEvents(log, [], ctx(START_MS)));
    expect(appended.events).toEqual([]);
    expect(appended.log).toBe(log);
    const next = valueOf(appendEvents(log, [pairing()], ctx(START_MS)));
    expect(only(next.events).eventId).toBe(twin.eventId());
  });
});

describe('refusals', () => {
  it('[T13] a draft of another basket or another generation is refused, and nothing is numbered', () => {
    const otherBasket: BasketScope = {
      basketId: BasketIdSchema.parse('basket-other'),
      generation: 3,
    };
    const otherGeneration: BasketScope = { basketId: SCOPE.basketId, generation: 4 };
    for (const [name, foreign] of [
      ['another basket', otherBasket],
      ['another generation', otherGeneration],
    ] as const) {
      const { ctx, twin } = contexts(5);
      const log = startedLog(ctx(START_MS));
      twin.eventId();
      const before = { ...log };
      // The foreign draft comes last: the valid drafts before it are not numbered either.
      const result = appendEvents(log, [pairing(), health(), pairing(foreign)], ctx(START_MS));
      expect(result, name).toEqual({ ok: false, error: 'otherBasket' });
      expect(log, name).toEqual(before);
      // No ID was drawn: the next accepted append takes the ID the twin predicts.
      const next = valueOf(appendEvents(log, [pairing()], ctx(START_MS)));
      expect(only(next.events).eventId, name).toBe(twin.eventId());
      expect(only(next.events).sequence, name).toBe(1);
    }
  });

  it('[T13] a draft that would not pass the event schema is refused, all or nothing', () => {
    const invalid: Record<string, EventDraft> = {
      'an impossible state change': {
        ...SCOPE,
        revision: 1,
        kind: 'basketStateChanged',
        payload: { from: 'CLOSED', to: 'READY', reason: 'ready' },
      },
      'a negative total': {
        ...SCOPE,
        revision: 1,
        kind: 'sampleLoaded',
        payload: {
          commandId: createIdSource(createSeededRandom(1)).commandId(),
          lines: [],
          totalPaise: -1,
        },
      },
      'a pairing void without a reason': {
        ...SCOPE,
        kind: 'pairingChanged',
        payload: { status: 'void', voidReason: null },
      },
      'a fractional revision': { ...readyAt(1), revision: 1.5 },
    };
    for (const [name, draft] of Object.entries(invalid)) {
      const { ctx, twin } = contexts(6);
      const log = startedLog(ctx(START_MS));
      twin.eventId();
      const result = appendEvents(log, [pairing(), draft, pairing()], ctx(START_MS));
      expect(result, name).toEqual({ ok: false, error: 'invalidEvent' });
      expect(log.nextSequence, name).toBe(1);
      const next = valueOf(appendEvents(log, [pairing()], ctx(START_MS)));
      expect(only(next.events).eventId, name).toBe(twin.eventId());
    }
  });

  it('[T13] the first event of a generation must be its basketStarted, and there is no other', () => {
    const { ctx } = contexts(7);
    const empty = createEventLog(SCOPE);
    expect(appendEvents(empty, [pairing()], ctx(START_MS))).toEqual({
      ok: false,
      error: 'invalidEvent',
    });
    expect(appendEvents(empty, [readyAt(1), started()], ctx(START_MS))).toEqual({
      ok: false,
      error: 'invalidEvent',
    });
    const log = startedLog(ctx(START_MS));
    expect(appendEvents(log, [started()], ctx(START_MS))).toEqual({
      ok: false,
      error: 'invalidEvent',
    });
    expect(appendEvents(log, [pairing(), started()], ctx(START_MS))).toEqual({
      ok: false,
      error: 'invalidEvent',
    });
    expect(
      valueOf(appendEvents(empty, [started(), pairing()], ctx(START_MS))).log.nextSequence,
    ).toBe(2);
  });

  it('[F07] a time that is not whole epoch milliseconds is refused', () => {
    for (const now of [-1, 1.5, Number.NaN]) {
      const { ctx } = contexts(8);
      expect(appendEvents(createEventLog(SCOPE), [started()], ctx(now)), String(now)).toEqual({
        ok: false,
        error: 'invalidEvent',
      });
    }
  });
});

describe('the numbered events', () => {
  it('[F07] are deeply frozen copies, and the drafts are neither frozen nor changed', () => {
    const { ctx } = contexts(10);
    const draft: EventDraft = {
      ...SCOPE,
      revision: 0,
      kind: 'basketStarted',
      payload: { mode: 'staffed', lane: LANE },
    };
    const before = JSON.stringify(draft);
    const event = only(valueOf(appendEvents(createEventLog(SCOPE), [draft], ctx(START_MS))).events);
    expect(Object.isFrozen(event)).toBe(true);
    expect(Object.isFrozen(event.payload)).toBe(true);
    expect(event.payload).not.toBe(draft.payload);
    expect(Object.isFrozen(draft)).toBe(false);
    expect(Object.isFrozen(draft.payload)).toBe(false);
    expect(JSON.stringify(draft)).toBe(before);
  });

  it('[F07] a numbered line change carries its lines as frozen copies', () => {
    const catalog = demoCatalog();
    const ids = createIdSource(createSeededRandom(11));
    const { ctx } = contexts(12);
    const change = createBasket({ id: SCOPE.basketId, generation: 3, mode: 'staffed', lane: LANE });
    const sample = valueOf(loadSample(change.basket, catalog, ids.commandId(), ids));
    const scan = valueOf(scanItem(sample.basket, catalog, COFFEE, ids.commandId(), ids));
    let log = valueOf(appendEvents(createEventLog(SCOPE), change.events, ctx(START_MS))).log;
    log = valueOf(appendEvents(log, sample.events, ctx(START_MS))).log;
    const draft = only(scan.events);
    const event = only(valueOf(appendEvents(log, scan.events, ctx(START_MS))).events);
    if (event.kind !== 'lineChanged' || draft.kind !== 'lineChanged') {
      throw new Error('expected a line change');
    }
    expect(event.payload).toEqual(draft.payload);
    expect(event.payload.after).not.toBe(draft.payload.after);
    expect(Object.isFrozen(event.payload.after)).toBe(true);
    expect(Object.isFrozen(event.payload.before)).toBe(true);
  });
});
