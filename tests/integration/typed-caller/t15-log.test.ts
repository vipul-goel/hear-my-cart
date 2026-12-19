import { describe, expect, it } from 'vitest';

import { TWO_COFFEES } from '../solo/helpers/words.js';
import { COFFEE_READBACK } from '../staffed/helpers/words.js';
import { sentencesInLog } from './helpers/log.js';
import { HOW_MANY, MAKE_IT_ONE, SOLO_STARTED } from './helpers/screen-words.js';
import { openShop } from './helpers/shop.js';

/*
 * Every test of this folder ends with a look for the typed sentences in the server's log
 * (helpers/shop.ts). Here that look is itself tested, on the log of a real call.
 */
describe('[T15] the server’s log of a typed call', () => {
  it('[T15] holds no typed sentence, and the check finds a line that has one, in lower case or as it was typed', async () => {
    const shop = await openShop();
    const person = await shop.dial();
    await person.presses('1', SOLO_STARTED);
    await person.says(HOW_MANY, TWO_COFFEES);
    await person.says(MAKE_IT_ONE, COFFEE_READBACK);
    const { lines } = shop.server.capture;
    const typed = [HOW_MANY, MAKE_IT_ONE];
    expect(lines.length).toBeGreaterThan(0);
    expect(sentencesInLog({ lines }, typed)).toEqual([]);

    for (const text of ['how many coffees', 'how many coffees?', HOW_MANY]) {
      const line = `${JSON.stringify({ level: 30, msg: 'a sentence was read', text })}\n`;
      expect(sentencesInLog({ lines: [...lines, line] }, typed), text).toEqual([HOW_MANY]);
    }
  });
});
