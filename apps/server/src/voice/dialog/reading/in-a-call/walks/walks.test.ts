import { CommandIdSchema, type Sku } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import {
  SAMPLE_LINES,
  type FakeLineSeed,
} from '../../../../../../../../tests/support/fake-facade/index.js';
import type { BasketNotice, Question } from '../../../../../services/facade.js';
import { lineChange } from '../../../../../services/requests/test-support.js';
import { estimatedSpeakingMs } from '../../../../session/speaking-time.js';
import { SHALL_I_GO_ON } from '../../../controller/open-answers.js';
import { BREAD, COFFEE, RICE, TEA } from '../../../controller/key-lines-support.js';
import { SOLO_FINISHED } from '../../../solo/words.js';
import { READ_EVERY_ITEM } from '../../../../templates/reading/index.js';
import { READING_LEVELS } from '../../index.js';
import { oneOfEach, skuOf } from '../../test-support.js';
import { reportsOf, walkedCall, type WalkedCall } from './test-support.js';

/*
 * Whole calls at random (docs/FEATURES.md, F03 and F06; docs/TEST_PLAN.md, T05 and T06): a cashier who
 * scans slowly and quickly, changes, removes, discounts and decides, a shopper who speaks, asks,
 * presses keys and sends requests at any time, a shop with its noise, and a bill, a platform and a
 * socket that fail at times. What was said and what of it was heard is known here from the phone line
 * of the test (`test-support.ts`), and not from what the reading takes as told.
 *
 * As each line of the reading is sent it is checked that nothing should have held it, above all no
 * question that waits for its yes, that its words fit the bill of that moment, and that each item, the
 * total or an offer in it is news. Once all is quiet, the shopper knows the bill as it stands. So
 * every change was told, alone or put together with others, and none of them twice.
 */

/** How many calls are walked, in how many tests. */
const WALKS = 640;
const TESTS = 8;
const STEPS = 18;

const TRACKERS = ['failClosed', 'event', 'scripted'] as const;
/** How long a line plays, in tenths of the time that the call allows for it. */
const PACES = [4, 5, 6, 7, 8] as const;
const BILLS: readonly (readonly FakeLineSeed[])[] = [
  [],
  SAMPLE_LINES,
  [{ sku: COFFEE, quantity: 2 }],
  oneOfEach(8),
];
const SOLO_SCANS = [COFFEE, RICE, COFFEE, BREAD, TEA] as const;
const GOODS: readonly Sku[] = [COFFEE, RICE, BREAD, TEA, skuOf('COF-F'), skuOf('MAD-1')];
const RICE_OFFER_PAISE = 4_000;

const WAITS_MS = [0, 1, 50, 300, 750, 1_000, 2_000, 3_000, 6_000, 12_000] as const;
/** From one scan to the next of a cashier in a hurry. */
const QUICK_MS = [0, 50, 300, 750] as const;
/** How long a sound or the words of the caller take. */
const SPEAKING_MS = [60, 500, 1_500, 4_000] as const;
/** From a key to the platform's report of what it cut off, as on live calls. */
const REPORTED_MS = [3, 8, 14] as const;

/** What has to come up in each test, or it would prove nothing of it. */
const HAS_TO_HAPPEN = [
  'a line of the reading',
  'a line of the reading cut off',
  'a scan',
  'a scan between a question and its yes',
  'a duplicate',
  'a change undone',
  'a request sent',
  'a request approved',
  'a request declined',
  'the feed lost',
  'the feed back',
  'a level',
  'a level by voice',
  'what was not told is asked',
  'a question answered',
  'the keypad menu',
  'a platform error',
  'the socket failed',
  'ready',
  'a solo demo over',
] as const;
type Happening = (typeof HAS_TO_HAPPEN)[number];

const lineWords = ({ call }: WalkedCall): string => call.lines.at(-1)?.text ?? '';

/** One call, from its bill to its end. Counts what came up in it. */
async function walk(seed: number, count: (what: Happening, times?: number) => void): Promise<void> {
  const random = createSeededRandom(seed);
  const pick = <T>(from: readonly T[]): T => {
    const one = from[random.nextInt(from.length)];
    if (one === undefined) throw new Error('nothing to pick from');
    return one;
  };
  const oneIn = (many: number): boolean => random.nextInt(many) === 0;

  const solo = seed % 4 === 3;
  const walked = await walkedCall({
    mode: solo ? 'solo' : 'staffed',
    tracker: pick(TRACKERS),
    pace: pick(PACES) / 10,
    lines: solo ? [] : pick(BILLS),
    ...(solo ? { toScan: SOLO_SCANS } : {}),
  });
  const { call, resolver, phone, shopper, note } = walked;
  const { h, reading } = call;
  const { register, requests, query } = h.fakes;
  let lastNotice: BasketNotice | null = null;
  query.onNotice((notice) => {
    lastNotice = notice;
  });

  const settle = (ms: number): Promise<void> => h.settle(ms);
  const pending = () => h.callSession.gate.pending();
  const lost = (): boolean => !query.view().available;
  const onBill = (): Sku[] => GOODS.filter((sku) => register.line(sku) !== null);

  /* The cashier */

  const scan = (sku: Sku): void => {
    note(`scans ${sku}`);
    count('a scan');
    if (pending() !== null) count('a scan between a question and its yes');
    register.scan(sku);
  };
  const setQuantity = (sku: Sku, quantity: number): void => {
    note(`sets ${sku} to ${String(quantity)}`);
    register.setQuantity(sku, quantity);
  };
  const decide = (approves: boolean): void => {
    const request = h.fakes.request.open();
    const view = query.view();
    if (request === null || !view.available) return;
    const { requestId, lineId, proposedQuantity } = lineChange(request);
    const line = view.lines.find((one) => one.lineId === lineId);
    const changes = line !== undefined && line.quantity !== proposedQuantity;
    if (!approves || proposedQuantity === null || !changes) {
      note('declines');
      count('a request declined');
      requests.update(requestId, { status: 'DECLINED', decision: 'declined' });
      return;
    }
    note('approves');
    count('a request approved');
    requests.update(requestId, {
      status: 'APPROVED_PENDING',
      decision: 'approved',
      commandId: CommandIdSchema.parse('fake-approved-command'),
    });
    const written = register.setQuantity(line.item.sku, proposedQuantity);
    requests.update(requestId, {
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: {
        revision: view.revision + 1,
        lineVersion: written.version,
        quantity: written.quantity,
        discountPaise: written.discountPaise,
      },
    });
  };

  /* The caller */

  const press = async (key: string): Promise<void> => {
    note(`presses ${key}`);
    walked.callerActs('key');
    phone.key(key, pick(REPORTED_MS));
    await settle(20);
  };
  const speak = async (words: string | null): Promise<void> => {
    note(words === null ? 'a sound' : `speaks: ${words}`);
    walked.callerActs('voice');
    phone.voice(h.callSession.paused());
    await settle(pick(SPEAKING_MS));
    walked.callerActs('voice');
    phone.silence(words);
    await settle(0);
  };
  const ask = async (): Promise<void> => {
    const about = onBill().map((sku) => register.line(sku)?.lineId);
    const lineId = about.length === 0 ? undefined : pick(about);
    const whole: readonly Question[] = [{ field: 'total' }, { field: 'discount' }];
    const ofLine: readonly Question[] =
      lineId === undefined
        ? []
        : (['quantity', 'linePrice', 'discount', 'size', 'unitPrice'] as const).map((field) => ({
            field,
            lineId,
          }));
    resolver.next = { kind: 'query', question: pick([...whole, ...ofLine]) };
    count('a question answered');
    await speak('How is that one doing?');
    resolver.next = { kind: 'abandoned' };
  };
  const request = async (): Promise<void> => {
    const [sku] = onBill().length === 0 ? [] : [pick(onBill())];
    const line = sku === undefined ? null : register.line(sku);
    if (line === null) return;
    const proposal = oneIn(2)
      ? ({ kind: 'remove' } as const)
      : ({
          kind: 'setQuantity',
          quantity: pick([1, 2, 3].filter((n) => n !== line.quantity)),
        } as const);
    resolver.next = { kind: 'change', change: { lineId: line.lineId, proposal } };
    await speak('I would like that changed.');
    resolver.next = { kind: 'abandoned' };
  };
  /** Answers the question that waits for its yes, mostly once it was heard to its end. */
  const answer = async (): Promise<void> => {
    for (let looks = 0; looks < 60 && pending()?.state === 'reading'; looks += 1) await settle(250);
    if (pending() === null) return;
    await settle(pick([400, 3_500, 5_000]));
    const sent = requests.sent().length;
    const how = pick(['1', '1', 'Yes.', 'Yes.', '2', 'No.']);
    await (how === '1' || how === '2' ? press(how) : speak(how));
    if (requests.sent().length > sent) count('a request sent');
  };

  /* One thing after another */

  const steps: readonly (readonly [times: number, step: () => Promise<void> | void])[] = [
    [
      solo ? 0 : 5,
      () => {
        scan(pick(GOODS));
      },
    ],
    [
      solo ? 0 : 3,
      async () => {
        for (let more = 2 + random.nextInt(4); more > 0; more -= 1) {
          scan(pick(GOODS));
          await settle(pick(QUICK_MS));
        }
      },
    ],
    [
      solo ? 0 : 4,
      () => {
        const here = onBill();
        if (here.length === 0) return;
        const sku = pick(here);
        const now = register.line(sku)?.quantity;
        setQuantity(sku, pick([0, 1, 2, 3, 4].filter((quantity) => quantity !== now)));
      },
    ],
    [
      solo ? 0 : 2,
      () => {
        const rice = register.line(RICE);
        if (rice === null) return;
        note('the rice offer, on or off');
        register.setDiscount(RICE, rice.discountPaise === 0 ? RICE_OFFER_PAISE : 0);
      },
    ],
    [
      solo ? 0 : 2,
      async () => {
        const sku = pick(GOODS);
        const before = register.line(sku)?.quantity ?? 0;
        scan(sku);
        await settle(pick(QUICK_MS));
        setQuantity(sku, before);
        count('a change undone');
      },
    ],
    [
      2,
      () => {
        if (lastNotice === null || lost()) return;
        note('a duplicate');
        count('a duplicate');
        reading.noticed(lastNotice);
      },
    ],
    [3, () => speak(null)],
    [1, () => speak('Well, let me see.')],
    [4, ask],
    [4, () => press(pick(['0', '3', '3', '5', '6', '7', '7', '*']))],
    [
      1,
      async () => {
        count('the keypad menu');
        await press('#');
        await settle(pick(WAITS_MS));
        await press('0');
      },
    ],
    [3, request],
    [
      2,
      () => {
        count('a level');
        reading.setLevel(pick([...READING_LEVELS, 'items', 'items']), h.view());
      },
    ],
    [
      2,
      async () => {
        const before = reading.level();
        await speak(pick(['Read every item.', 'Only totals.', 'Can you stop reading?']));
        if (reading.level() !== before) count('a level by voice');
      },
    ],
    [
      2,
      async () => {
        count('what was not told is asked');
        await speak('What did I miss?');
      },
    ],
    [
      solo ? 0 : 2,
      () => {
        count(lost() ? 'the feed back' : 'the feed lost');
        note(lost() ? 'the feed is back' : 'the feed is lost');
        register.setAvailability(lost() ? null : 'stale');
      },
    ],
    [
      1,
      () => {
        note('a platform error');
        count('a platform error');
        phone.fails();
      },
    ],
    [1, walked.losesNextReading],
    [
      3,
      () => {
        decide(oneIn(2));
      },
    ],
  ];
  const often = steps.flatMap(([times, step]) => Array.from({ length: times }, () => step));

  for (let taken = 0; taken < STEPS && !h.callSession.ended; taken += 1) {
    if (pending() !== null && oneIn(2)) await answer();
    else if ([SHALL_I_GO_ON, READ_EVERY_ITEM].some((asks) => lineWords(walked).endsWith(asks))) {
      await speak(pick(['Yes.', 'No.', 'Yes.']));
    } else await pick(often)();
    await settle(pick(WAITS_MS));
  }

  /* Then all is quiet */

  const story = (when: string): string =>
    `walk ${String(seed)}, ${when}:\n${walked.story.join('\n')}\n`;
  const allIsTold = (when: string): void => {
    const view = query.view();
    if (!view.available) throw new Error('expected the bill');
    const reports = reportsOf(shopper.knows(), view);
    expect(walked.faults, story(when)).toEqual([]);
    expect(phone.waiting(), story(when)).toBe(0);
    expect(reports.knows, story(when)).toEqual(reports.bill);
  };
  /** By then everything was said and heard. Lines that wait for one another can take minutes. */
  const heardOut = async (): Promise<void> => {
    await call.heardOut();
    for (let more = 0; more < 20 && (phone.waiting() > 0 || !reading.over()); more += 1) {
      await call.heardOut();
    }
  };
  note('all is quiet from here');
  if (lost()) register.setAvailability(null);
  while (walked.menuOpen()) await press('0');
  if (reading.level() !== 'items') reading.setLevel('items', h.view());
  decide(true);
  await heardOut();
  allIsTold('once all was quiet');

  if (solo) {
    await press('8');
    const asksToEnd = (): number => h.types().filter((type) => type === 'end').length;
    // The quiet that ends a demo counts every line whole, also one that was cut off.
    const atLatest = call.lines.reduce((ms, { text }) => ms + estimatedSpeakingMs(text), 60_000);
    for (let ms = 0; ms < atLatest && asksToEnd() === 0; ms += 1_000) await settle(1_000);
    await heardOut();
    allIsTold('at the end of the demo');
    expect(lineWords(walked), story('at the end of the demo')).toBe(SOLO_FINISHED);
    expect(asksToEnd()).toBe(1);
    count('a solo demo over');
  } else if (oneIn(2)) {
    register.setState('READY');
    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await settle(pick(WAITS_MS));
    if (lineWords(walked).endsWith(READ_EVERY_ITEM)) await speak(pick(['Yes.', 'No.']));
    await heardOut();
    allIsTold('at Ready');
    count('ready');
  }
  h.hangUp();
  await settle(60_000);
  expect(call.fresh(), story('after the call')).toEqual([]);
  expect(h.scheduler.pendingCount(), story('after the call')).toBe(0);

  const read = ({ priority }: { readonly priority: string }): boolean => priority === 'reading';
  count('a line of the reading', call.lines.filter(read).length);
  count('a line of the reading cut off', walked.missed.filter(read).length);
  count('the socket failed', walked.lostToSocket());
}

describe('[T05][T06][F03] the reading on calls where anything happens', () => {
  it.each(Array.from({ length: TESTS }, (_, at) => at))(
    '[T05][T06][F03][F06] %i: every change is told once, from the bill as it stands, and nothing between a question and its yes',
    async (part) => {
      const happened = new Map<Happening, number>();
      const failed: { readonly seed: number; readonly error: unknown }[] = [];
      const each = WALKS / TESTS;
      for (let seed = part * each; seed < (part + 1) * each; seed += 1) {
        try {
          await walk(seed, (what, times = 1) => {
            happened.set(what, (happened.get(what) ?? 0) + times);
          });
        } catch (error) {
          failed.push({ seed, error });
        }
      }
      const [first] = failed;
      if (first?.error instanceof Error) {
        const { error } = first;
        error.message = `walks ${failed.map(({ seed }) => seed).join(', ')} failed. ${error.message}`;
        throw error;
      }
      const missing = HAS_TO_HAPPEN.filter((what) => (happened.get(what) ?? 0) === 0);
      expect(missing, 'what did not come up in these walks').toEqual([]);
    },
  );
});
