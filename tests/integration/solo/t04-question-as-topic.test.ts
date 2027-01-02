import { describe, expect, it } from 'vitest';

import { speak } from '../staffed/spoken-support.js';
import { yesAndOne } from '../staffed/offer-support.js';
import { scriptOtherWords } from '../staffed/t06-spoken-support.js';
import {
  NUMBER_A,
  ONE_COFFEE,
  SAMPLE,
  TWO_COFFEES,
  aboutItem,
  askInDemo,
  openShop,
} from './helpers/index.js';
import { demoBySpeech } from './spoken-support.js';

/*
 * The question that docs/DEMO_PLAN.md, section 2, prints for right after the first total of a solo
 * demo, when the model takes it for a request to ask the cashier (docs/TEST_PLAN.md, T04;
 * docs/FEATURES.md, F02 criterion 6 and F04 criterion 11).
 */

const QUESTION = 'Why are there two coffees?';

describe('[T04] "Why are there two coffees?" right after the first total of a demo', () => {
  it('[T04] [F02] the count of the instant coffee is said, nothing is asked for, and the demo goes on with its next step', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await demoBySpeech(shop, NUMBER_A);
    const demo = shop.demoOf(caller);
    const bill = JSON.stringify(demo.bill());
    scriptOtherWords(world);
    world.model.whenAsked(
      QUESTION,
      aboutItem('instant coffee', (ref) => ({ kind: 'topicDraft', topic: 'itemQuestion', ref })),
    );

    expect(await speak(world, caller, QUESTION)).toEqual([TWO_COFFEES]);
    await yesAndOne(world, caller);
    expect(demo.cards, 'no request').toEqual([]);
    expect(demo.actions).toEqual([]);
    expect(demo.bill()?.totalPaise).toBe(SAMPLE);
    expect(JSON.stringify(demo.bill())).toBe(bill);

    // Step 4 of the printed path: its readback comes as if nothing had been asked before.
    await askInDemo(world, caller, ONE_COFFEE);
    expect(demo.cards, 'a readback sends nothing').toEqual([]);
  });
});
