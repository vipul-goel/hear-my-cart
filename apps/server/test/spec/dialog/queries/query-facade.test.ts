import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import type { Event, LineId, Revision } from '@hear-my-cart/contracts';
import { createCatalog, type Catalog } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { BasketFacts, BasketView, QueryFacade } from '../../../../src/services/facade.js';
import { createQueryFacade } from '../../../../src/services/query/index.js';
import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import { ScriptedRegister } from './scripted-source.js';
import { NO_ITEM_DISCOUNT, expectNoAmount } from './spoken.js';

/*
 * The query facade over a register the test drives: the call's view of its basket, and the
 * latest changes it keeps, from the moment the call gets its basket. Latest changes are the last
 * three changes of the current generation since the call was linked to it.
 */

const FIXTURE_PATH = fileURLToPath(
  new URL('../../../../../../fixtures/basket.json', import.meta.url),
);

/** The demo catalog from the fixture, with the completeness it declares or the one given. */
function demoCatalog(completeness?: {
  readonly prices: boolean;
  readonly discounts: boolean;
}): Catalog {
  const fixture: unknown = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));
  if (typeof fixture !== 'object' || fixture === null)
    throw new Error('The fixture is not an object.');
  const built = createCatalog(completeness === undefined ? fixture : { ...fixture, completeness });
  if (!built.ok) throw new Error(`The fixture was refused: ${built.error}.`);
  return built.value;
}

function facts(view: BasketView): BasketFacts {
  if (!view.available) throw new Error(`The view is unavailable: ${view.reason}.`);
  return view;
}

type LineChanged = Extract<Event, { readonly kind: 'lineChanged' }>;

/** The register writes to lines among the events, as revision and line. */
function writes(
  events: readonly Event[],
): { readonly revision: Revision; readonly lineId: LineId }[] {
  return events
    .filter((event): event is LineChanged => event.kind === 'lineChanged')
    .map((event) => ({ revision: event.revision, lineId: event.payload.after.lineId }));
}

/** The changes the call's view keeps, as revision and line. */
function kept(query: QueryFacade): { readonly revision: Revision; readonly lineId: LineId }[] {
  return facts(query.view()).changes.map((change) => ({
    revision: change.revision,
    lineId: change.after.lineId,
  }));
}

describe('[F02] latest changes through the query facade', () => {
  it('[F02] latest changes hold nothing from before the call got its basket', () => {
    const catalog = demoCatalog();
    const register = new ScriptedRegister(catalog);
    register.loadSample();
    register.scan('BRD');
    register.setQuantity('TEA', 2);

    const query = createQueryFacade({ catalog, source: register.source });
    expect(query.view()).toEqual({ available: false, reason: 'notLinked' });

    register.link();
    const linkedAt = register.events.length;
    const linked = facts(query.view());
    expect(linked.lines.find((line) => line.item.sku === 'BRD')?.quantity).toBe(2);
    expect(linked.changes).toEqual([]);

    register.setQuantity('COF-I', 1);
    register.offer('RIC');
    expect(kept(query)).toEqual(writes(register.events.slice(linkedAt)));
    expect(facts(query.view()).changes.map((change) => change.after.item.sku)).toEqual([
      'COF-I',
      'RIC',
    ]);
    query.close();
  });

  it('[F02] latest changes hold the last three changes of the current generation, oldest first', () => {
    const catalog = demoCatalog();
    const register = new ScriptedRegister(catalog);
    register.loadSample();
    const query = createQueryFacade({ catalog, source: register.source });
    register.link();
    const linkedAt = register.events.length;
    expect(facts(query.view()).changes).toEqual([]);

    register.scan('COF-F');
    register.setQuantity('BRD', 2);
    register.setQuantity('TEA', 3);
    register.offer('RIC');
    register.setQuantity('COF-I', 1);

    const all = writes(register.events.slice(linkedAt));
    expect(all).toHaveLength(5);
    expect(kept(query)).toEqual(all.slice(-3));
    expect(facts(query.view()).changes.map((change) => change.after.item.sku)).toEqual([
      'TEA',
      'RIC',
      'COF-I',
    ]);
    query.close();
  });

  it('[F02] latest changes hold nothing from an earlier generation', () => {
    const catalog = demoCatalog();
    const register = new ScriptedRegister(catalog);
    register.loadSample();
    const query = createQueryFacade({ catalog, source: register.source });
    register.link();
    register.setQuantity('COF-I', 1);
    register.scan('BRD');
    expect(kept(query)).toHaveLength(2);

    // The lane is reset: the link ends, the next generation starts and changes before the call
    // is linked to it again.
    register.unlink();
    expect(query.view()).toEqual({ available: false, reason: 'notLinked' });
    register.reset();
    register.loadSample();
    register.scan('TEA');

    register.link();
    const linkedAt = register.events.length;
    expect(facts(query.view()).changes).toEqual([]);

    register.setQuantity('RIC', 2);
    expect(kept(query)).toEqual(writes(register.events.slice(linkedAt)));
    expect(kept(query)).toHaveLength(1);
    query.close();
  });
});

describe('[T03] incomplete data through the query facade', () => {
  it('[T03] a fixture that declares its data incomplete gives a view whose total is spoken as unavailable', () => {
    const catalog = demoCatalog({ prices: false, discounts: false });
    const register = new ScriptedRegister(catalog);
    register.loadSample();
    const query = createQueryFacade({ catalog, source: register.source });
    register.link();

    const view = query.view();
    expect(facts(view).pricesComplete).toBe(false);
    expect(facts(view).discountsComplete).toBe(false);
    expectNoAmount(queryAnswer(view, { field: 'total' }), 'the total');
    expect(queryAnswer(view, { field: 'discount' })).not.toMatch(NO_ITEM_DISCOUNT);
    query.close();
  });
});
