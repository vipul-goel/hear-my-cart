import { describe, expect, it } from 'vitest';

import { queryAnswer } from '../../../../src/voice/templates/query/index.js';
import {
  DIAGNOSIS,
  RICE_SIZE,
  TWO_PACKETS_ON_THE_REGISTER,
  expectInstantCoffeePrices,
} from '../queries/spoken.js';
import {
  aboutItem,
  createResolverHarness,
  expectKind,
  expectNothingDrafted,
} from './resolver-harness.js';

/*
 * Questions about the bill through the resolver: a question gets an answer about the line the
 * caller means, from the register's current state, and never a draft. The answer is rendered from
 * the call's view as the call renders it.
 */

describe('[T04] questions get answers, never drafts', () => {
  it('[T04] [T15] "why two?" about the coffee is answered with what the register shows, and nothing is drafted', async () => {
    const h = createResolverHarness();
    h.model(
      'How many coffees?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    h.model(
      'Why two?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );

    const first = await h.say('How many coffees?');
    expectKind(first, 'query');

    const resolution = await h.say('Why two?');
    expectKind(resolution, 'query');
    expect(resolution.question).toEqual({ field: 'quantity', lineId: h.line('COF-I').lineId });
    const words = queryAnswer(h.facades.query.view(), resolution.question);
    expect(words).toMatch(TWO_PACKETS_ON_THE_REGISTER);
    expect(words).not.toMatch(DIAGNOSIS);
    expectNothingDrafted(h, resolution);
  });

  it('[T04] [T15] asked for the unit price and then the line price of instant coffee, the call answers each distinctly', async () => {
    const h = createResolverHarness();
    h.model(
      'How much is one packet of coffee?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
    );
    h.model(
      'How much is the coffee line?',
      aboutItem('coffee', (ref) => ({ kind: 'query', field: 'linePrice', ref })),
    );
    const coffee = h.line('COF-I').lineId;

    const unit = await h.say('How much is one packet of coffee?');
    expectKind(unit, 'query');
    expect(unit.question).toEqual({ field: 'unitPrice', lineId: coffee });

    const line = await h.say('How much is the coffee line?');
    expectKind(line, 'query');
    expect(line.question).toEqual({ field: 'linePrice', lineId: coffee });

    const view = h.facades.query.view();
    expectInstantCoffeePrices(queryAnswer(view, unit.question), queryAnswer(view, line.question));
    expect(h.draftsRequested()).toBe(0);
  });
});

describe('[F02] size questions', () => {
  it('[F02] [T15] "what size is the rice?" is answered with the size the catalog gives', async () => {
    const h = createResolverHarness();
    h.model(
      'What size is the rice?',
      aboutItem('rice', (ref) => ({ kind: 'query', field: 'size', ref })),
    );

    const resolution = await h.say('What size is the rice?');
    expectKind(resolution, 'query');
    expect(resolution.question).toEqual({ field: 'size', lineId: h.line('RIC').lineId });
    expect(queryAnswer(h.facades.query.view(), resolution.question)).toMatch(RICE_SIZE);
    expectNothingDrafted(h, resolution);
  });
});
