import { EventIdSchema, EventSchema, type Event, type EventId } from '@hear-my-cart/contracts';
import type { EventDraft } from '../effects.js';
import { err, ok } from '../kernel/index.js';
import type { AppendEvents, AppendedEvents, CreateEventLog, EventLogState } from './api.js';
import { frozenCopy } from './freeze.js';

/**
 * Stands in for the event ID while the drafts are checked, so that a refused append draws no ID.
 * No rule of the event schema ties the ID to another field, so a draft that passes with this ID
 * passes with any valid one.
 */
const UNNUMBERED: EventId = EventIdSchema.parse('evt-unnumbered');

function logState(fields: EventLogState): EventLogState {
  return Object.freeze({
    basketId: fields.basketId,
    generation: fields.generation,
    nextSequence: fields.nextSequence,
  });
}

function numbered(draft: EventDraft, eventId: EventId, sequence: number, emittedAt: number): Event {
  return { ...draft, eventId, sequence, emittedAt };
}

export const newLog: CreateEventLog = (scope) =>
  logState({ basketId: scope.basketId, generation: scope.generation, nextSequence: 0 });

export const append: AppendEvents = (log, drafts, ctx) => {
  if (
    drafts.some((draft) => draft.basketId !== log.basketId || draft.generation !== log.generation)
  ) {
    return err('otherBasket');
  }
  // Check every draft before drawing any ID: a refusal numbers nothing.
  for (const [index, draft] of drafts.entries()) {
    const sequence = log.nextSequence + index;
    // The first event of a generation is its `basketStarted`, and that is its only one.
    if ((sequence === 0) !== (draft.kind === 'basketStarted')) return err('invalidEvent');
    if (!EventSchema.safeParse(numbered(draft, UNNUMBERED, sequence, ctx.now)).success) {
      return err('invalidEvent');
    }
  }

  const events: Event[] = [];
  for (const [index, draft] of drafts.entries()) {
    const eventId = ctx.ids.eventId();
    if (!EventIdSchema.safeParse(eventId).success) return err('invalidEvent');
    events.push(frozenCopy(numbered(draft, eventId, log.nextSequence + index, ctx.now)));
  }
  Object.freeze(events);

  const next =
    drafts.length === 0
      ? log
      : logState({ ...log, nextSequence: log.nextSequence + drafts.length });
  const appended: AppendedEvents = { log: next, events };
  return ok(Object.freeze(appended));
};
