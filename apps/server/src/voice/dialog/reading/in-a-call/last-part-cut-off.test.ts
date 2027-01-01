import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_ON,
  cutOff,
  prompt,
  type Wire,
} from '../../../session/playback/test-support.js';
import { NOTHING_NEW } from '../../../templates/reading/index.js';
import { TEA } from '../../controller/key-lines-support.js';
import { longCatalog, oneOfEach } from '../test-support.js';
import { callUnderWay, type CallThatReads } from './test-support.js';

/*
 * The last part of the answer to "What did I miss?", cut off (docs/FEATURES.md, F03; docs/TEST_PLAN.md,
 * T05): a part that was cut off has told nothing, so it is said again after the quiet window, as an
 * earlier part is, whatever the caller has chosen to hear. With a playback tracker that reports the cut,
 * and with one that reports nothing, as on a phone call, where the estimate alone says what was over.
 */

const TEA_AGAIN = 'Tea again. Two boxes now, three hundred twenty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';
const MISSED = `${TEA_AGAIN} ${TOTAL_1300}`;

const QUIET_MS = 1_500;

const TRACKERS = ['event', 'failClosed'] as const;
/** What is read by itself, as the caller sets it. */
const LESS = ['Only totals, please.', 'Stop reading.'] as const;

const CASES = TRACKERS.flatMap((tracker) => LESS.map((less) => [tracker, less] as const));

/** The caller's voice cuts off what is being said, and these words of theirs follow, if any. */
const voice = (...words: readonly Wire[]): Wire[] => [CALLER_ON, ...cutOff(), CALLER_OFF, ...words];

/** A caller who wants less read, and has missed a tea since. */
async function missing(tracker: 'event' | 'failClosed', less: string): Promise<CallThatReads> {
  const call = await callUnderWay({ tracker });
  await call.h.utter(less);
  await call.heardOut();
  call.h.fakes.register.scan(TEA);
  await call.heardOut();
  return call;
}

/** They ask what they missed, and a second of the answer is played. */
async function asked(call: CallThatReads): Promise<void> {
  await call.h.utter('What did I miss?');
  call.hear(SPEECH_ON);
  await call.h.settle(1_000);
}

describe('[F03][T05] the last part of what the caller missed is cut off', () => {
  it.each(CASES)(
    '[F03][T05] %s tracker, after "%s": by a cough, and it comes again after the quiet, once',
    async (tracker, less) => {
      const call = await missing(tracker, less);
      await asked(call);
      expect(call.fresh()).toEqual([MISSED]);
      call.hear(...voice());
      await call.h.settle(QUIET_MS - 100);
      expect(call.fresh(), 'within the quiet').toEqual([]);
      expect(await call.heardOut()).toEqual([MISSED]);
      await call.h.utter('What did I miss?');
      expect(await call.heardOut(), 'it is told by now').toEqual([`${NOTHING_NEW} ${TOTAL_1300}`]);
    },
  );

  it.each(CASES)(
    '[F03][T05] %s tracker, after "%s": "stop" over it, or the setting again, ends it',
    async (tracker, less) => {
      for (const words of ['Stop.', 'Stop reading.']) {
        const call = await missing(tracker, less);
        await asked(call);
        call.fresh();
        call.hear(...voice(prompt(words)));
        expect((await call.heardOut()).join(' '), words).not.toMatch(/tea|total is/iu);
      }
    },
  );

  it.each(TRACKERS)(
    '[F03][T05] %s tracker, a long answer: of its two parts only the last is cut off, and only that one comes again',
    async (tracker) => {
      const call = await callUnderWay({ tracker, lines: [], catalog: longCatalog() });
      await call.h.utter('Stop reading.');
      await call.heardOut();
      for (const { sku } of oneOfEach(8)) call.h.fakes.register.scan(sku);
      await call.h.utter('What did I miss?');
      await call.h.settle(1_000);
      const [first = ''] = call.fresh();
      expect(first).toMatch(/coffee.*rice.*bread.*tea/iu);
      // Until the second part is a second old.
      while (call.lines.at(-1)?.text === first) await call.h.settle(50);
      call.hear(SPEECH_ON);
      await call.h.settle(1_000);
      const [last = ''] = call.fresh();
      expect(last).toMatch(/honey.*Your current total is/u);
      call.hear(...voice());
      expect(await call.heardOut()).toEqual([last]);
    },
  );

  it.each(TRACKERS)(
    '[F03] %s tracker, with nothing new: the answer comes again all the same, unless the caller has had the whole bill meanwhile',
    async (tracker) => {
      for (const words of [null, 'Read every item.']) {
        const call = await callUnderWay({ tracker });
        await asked(call);
        const [answer = ''] = call.fresh();
        expect(answer).toContain(NOTHING_NEW);
        call.hear(...voice(...(words === null ? [] : [prompt(words)])));
        const said = await call.heardOut();
        if (words === null) expect(said).toEqual([answer]);
        else {
          expect(said).toHaveLength(1);
          expect(said[0]).toMatch(/coffee.*rice.*bread.*tea.*total is/iu);
        }
      }
    },
  );

  it.each(TRACKERS)(
    '[F03] %s tracker: a repeat of an answer that was heard, cut off: nothing of it was missed, and nothing follows',
    async (tracker) => {
      const call = await missing(tracker, 'Stop reading.');
      await call.h.utter('What did I miss?');
      expect(await call.heardOut()).toEqual([MISSED]);
      await call.h.utter('Repeat.');
      call.hear(SPEECH_ON);
      await call.h.settle(1_000);
      expect(call.fresh()).toEqual([MISSED]);
      call.hear(CALLER_ON, INTERRUPT, CALLER_OFF);
      expect(await call.heardOut()).toEqual([]);
    },
  );
});
