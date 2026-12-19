import { describe, expect, it } from 'vitest';

import { conversationHarness, soloCall } from '../controller/test-support.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import { createSoloDialog } from './index.js';

/*
 * The solo dialog that a call is built with (docs/FEATURES.md, F06, "Solo mode"; the contract is
 * `index.ts`). It says nothing and ends no call. What the conversation tells a solo dialog, and what
 * it does with the words of one, is tested in `controller/solo-dialog.test.ts`.
 */

const QUIET_MS = 600_000;

describe('[F06] the solo dialog of a call', () => {
  it('[F06] takes every call of its interface, gives no words, and sets no timer that gives any', async () => {
    const h = conversationHarness({ start: 'solo' });
    await h.settle();
    const given: OutcomeWords[] = [];
    const dialog = createSoloDialog(h.deps);
    dialog.started({
      session: h.view(),
      spokenBy: () => h.scheduler.now(),
      say: (words) => {
        given.push(words);
      },
    });
    const announcements: readonly OutcomeAnnouncement[] = [
      { kind: 'basketReady' },
      { kind: 'reviewWithdrawn' },
      { kind: 'checkoutCompleted' },
    ];
    for (const announcement of announcements) {
      dialog.heard(announcement);
      await h.settle(QUIET_MS);
      dialog.input();
      await h.settle(QUIET_MS);
    }
    dialog.stop();
    await h.settle(QUIET_MS);
    expect(given).toEqual([]);
  });

  it('[F06] a solo call says the review total alone, and does not end in the quiet after it', async () => {
    const h = await soloCall();
    h.press('8');
    await h.settle(QUIET_MS);
    expect(h.fresh()).toEqual([
      'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Press 7 to hear it again.',
    ]);
    expect(h.types()).not.toContain('end');
  });
});
