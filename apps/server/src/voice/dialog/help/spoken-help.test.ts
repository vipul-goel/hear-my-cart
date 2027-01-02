import { READING_LEVELS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketView, LineFacts } from '../../../services/facade.js';
import {
  SKU,
  UNAVAILABLE,
  item,
  line,
  nineLineView,
  sampleLines,
  sampleView,
  view,
} from '../../templates/query/test-support.js';
import {
  HELP_ENTRIES,
  TO_HEAR_THE_KEYS,
  canDoNow,
  spokenHelpText,
  type HelpEntry,
  type HelpState,
} from './spoken-help.js';

/*
 * Help asked for in speech with nothing waiting, and what the call says it can do when it cannot help
 * with a request (docs/FEATURES.md, F03 and section 6.8): both follow the state of the bill. What a
 * call says while a confirmation waits is in help.test.ts and in the conversation's own tests.
 */

const state = (parts: Partial<HelpState> = {}): HelpState => ({
  view: sampleView(),
  mode: 'staffed',
  requestOpen: false,
  ...parts,
});

const QUESTIONS =
  'You can ask about any item, for example, how much is the rice, or say, read the whole bill.';
const CHANGE = 'You can also ask the cashier for a change, for example, remove the bread.';
const STATUS = 'You can also ask how your request stands.';
const FINISHED = "When you are done, say, I'm finished.";
const ADD_OR_HELP = 'You can also ask the cashier to add an item, or for help.';

const helpOf = (...sentences: string[]): string => [...sentences, TO_HEAR_THE_KEYS].join(' ');

const on = (sku: string, spokenName: string): LineFacts => ({
  ...line(sku),
  item: item(sku, { spokenName }),
});

describe('[F03] help says what can be asked and done now', () => {
  it('[F03] items on the bill and no request open: a question and a change, each with an item that is on it, two different ones', () => {
    expect(spokenHelpText(state())).toBe(helpOf(QUESTIONS, CHANGE, ADD_OR_HELP));
  });

  it('[F03] a request open: how it stands, in place of a change', () => {
    for (const mode of ['staffed', 'solo'] as const) {
      expect(spokenHelpText(state({ mode, requestOpen: true }))).toBe(helpOf(QUESTIONS, STATUS));
    }
  });

  it('[F03] a solo demo: also how it is ended', () => {
    expect(spokenHelpText(state({ mode: 'solo' }))).toBe(helpOf(QUESTIONS, CHANGE, FINISHED));
  });

  it('[F03] a call that reads its bill: how to hear less of it, or every item again', () => {
    const less = 'To hear less, say, only totals, or, stop reading.';
    const again = 'To hear every item again, say, read every item.';
    for (const [reads, words] of [
      ['items', less],
      ['totals', again],
      ['nothing', again],
    ] as const) {
      expect(spokenHelpText(state({ reads }))).toBe(helpOf(QUESTIONS, CHANGE, words));
      expect(spokenHelpText(state({ reads, requestOpen: true }))).toBe(
        helpOf(QUESTIONS, STATUS, words),
      );
      expect(spokenHelpText(state({ reads, view: view() })), 'no items').toBe(
        helpOf(
          'No items are on your bill yet. Once one is scanned, you can ask about it or ask for a change.',
          words,
        ),
      );
    }
  });

  it('[F03][F06] a solo demo that reads its bill: how to hear less while more is to be scanned, and how it is ended once nothing is', () => {
    const NO_ITEMS =
      'No items are on your bill yet. Once one is scanned, you can ask about it or ask for a change.';
    for (const [reads, words] of [
      ['items', 'To hear less, say, only totals, or, stop reading.'],
      ['totals', 'To hear every item again, say, read every item.'],
      ['nothing', 'To hear every item again, say, read every item.'],
    ] as const) {
      const solo = (parts: Partial<HelpState>): string =>
        spokenHelpText(state({ mode: 'solo', reads, ...parts }));
      expect(solo({ moreToScan: true })).toBe(helpOf(QUESTIONS, CHANGE, words));
      expect(solo({ moreToScan: false })).toBe(helpOf(QUESTIONS, CHANGE, FINISHED));
      expect(solo({}), 'when it is not known').toBe(helpOf(QUESTIONS, CHANGE, FINISHED));
      // With nothing on the bill there is room for one of them only.
      expect(solo({ moreToScan: true, view: view() })).toBe(helpOf(NO_ITEMS, words));
      expect(solo({ moreToScan: false, view: view() })).toBe(helpOf(NO_ITEMS, FINISHED));
      // No demo can be ended while a request is open, so the reading has the room.
      for (const moreToScan of [true, false]) {
        expect(solo({ moreToScan, requestOpen: true })).toBe(helpOf(QUESTIONS, STATUS, words));
      }
      // Marked ready before the list was done.
      expect(solo({ moreToScan: true, view: sampleView({ state: 'READY' }) })).toBe(
        helpOf(QUESTIONS, CHANGE, FINISHED),
      );
    }
  });

  it('[F03] nothing more is scanned, or the bill cannot be checked: no word of the reading, and a demo is told how it ends', () => {
    const marked = sampleView({ state: 'READY' });
    for (const reads of [null, 'items', 'totals', 'nothing'] as const) {
      expect(spokenHelpText(state({ reads, view: marked }))).toBe(
        helpOf(QUESTIONS, CHANGE, ADD_OR_HELP),
      );
      expect(spokenHelpText(state({ mode: 'solo', reads, view: marked }))).toBe(
        helpOf(QUESTIONS, CHANGE, FINISHED),
      );
      for (const shown of [sampleView({ state: 'CLOSED' }), UNAVAILABLE.stale]) {
        expect(spokenHelpText(state({ reads, view: shown }))).not.toMatch(
          /To hear (?:less|every)/u,
        );
      }
    }
  });

  it('[F03] no items: that there are none, and what can be done once one is scanned', () => {
    expect(spokenHelpText(state({ view: view() }))).toBe(
      helpOf(
        'No items are on your bill yet. Once one is scanned, you can ask about it or ask for a change.',
        ADD_OR_HELP,
      ),
    );
    expect(
      spokenHelpText(state({ view: view({ removed: [line(SKU.tea, { quantity: 0 })] }) })),
      'once something was taken off',
    ).toBe(
      helpOf(
        'No items are on your bill now. Once one is scanned, you can ask about it or ask for a change.',
        ADD_OR_HELP,
      ),
    );
    expect(spokenHelpText(state({ view: view(), requestOpen: true })), 'a request open').toBe(
      helpOf('No items are on your bill yet. Once one is scanned, you can ask about it.', STATUS),
    );
  });

  it('[T13] a bill that cannot be checked: that, what works without it, and no item, amount or change', () => {
    for (const unavailable of Object.values(UNAVAILABLE)) {
      for (const mode of ['staffed', 'solo'] as const) {
        expect(spokenHelpText(state({ mode, view: unavailable }))).toBe(
          helpOf('I cannot check the bill right now. Please ask again in a little while.'),
        );
        expect(spokenHelpText(state({ mode, view: unavailable, requestOpen: true }))).toBe(
          helpOf('I cannot check the bill right now. You can still ask how your request stands.'),
        );
      }
    }
  });

  it('[F03] one item on the bill is the example of both; an item that is off the bill is none', () => {
    const lines = [line(SKU.tea)];
    const removed = [line(SKU.rice, { quantity: 0 })];
    expect(spokenHelpText(state({ view: view({ lines, removed }) }))).toBe(
      helpOf(
        'You can ask about any item, for example, how much is the tea, or say, read the whole bill.',
        'You can also ask the cashier for a change, for example, remove the tea.',
        ADD_OR_HELP,
      ),
    );
  });

  it('[F03] two lines of one item are one example, and the shortest names are taken, in the order of the bill', () => {
    const lines = [on(SKU.coffee, 'instant coffee'), on(SKU.rice, 'brown rice'), line(SKU.tea)];
    expect(spokenHelpText(state({ view: view({ lines }) }))).toBe(
      helpOf(
        'You can ask about any item, for example, how much is the tea, or say, read the whole bill.',
        'You can also ask the cashier for a change, for example, remove the instant coffee.',
        ADD_OR_HELP,
      ),
    );
    const twice = [line(SKU.tea), line(SKU.tea, { lineId: line(SKU.rice).lineId })];
    expect(spokenHelpText(state({ view: view({ lines: twice }) }))).toContain('remove the tea.');
  });

  it('[T03] an example asks for a price only while prices and discounts are complete', () => {
    for (const parts of [{ pricesComplete: false }, { discountsComplete: false }]) {
      const words = spokenHelpText(state({ view: sampleView(parts) }));
      expect(words).toBe(
        helpOf(
          'You can ask about any item, for example, is the rice on my bill, or say, read the whole bill.',
          CHANGE,
          ADD_OR_HELP,
        ),
      );
    }
  });

  it('[F03] a closed checkout: no change, and no way to finish; one marked ready still takes a change', () => {
    for (const mode of ['staffed', 'solo'] as const) {
      expect(spokenHelpText(state({ mode, view: sampleView({ state: 'CLOSED' }) }))).toBe(
        helpOf(QUESTIONS),
      );
      expect(spokenHelpText(state({ mode, view: view({ state: 'CLOSED' }) })), 'and no items').toBe(
        helpOf('No items are on your bill yet.'),
      );
      expect(spokenHelpText(state({ mode, view: sampleView({ state: 'READY' }) }))).toContain(
        CHANGE,
      );
    }
  });

  it('[F03] names with spaces around them, and a line with no name, make no broken sentence', () => {
    const lines = [on(SKU.coffee, '  '), on(SKU.rice, ' rice ')];
    expect(spokenHelpText(state({ view: view({ lines }) }))).toBe(
      helpOf(
        QUESTIONS,
        'You can also ask the cashier for a change, for example, remove the rice.',
        ADD_OR_HELP,
      ),
    );
    expect(spokenHelpText(state({ view: view({ lines: [on(SKU.coffee, '')] }) }))).toBe(
      helpOf(
        'You can ask about any item, or say, read the whole bill.',
        'You can also ask the cashier for a change.',
        ADD_OR_HELP,
      ),
    );
  });
});

describe('[F03] help names what else the cashier can be asked for, where there is room', () => {
  const sentences = (words: string): number => words.match(/[.?!](?=\s|$)/gu)?.length ?? 0;

  it('[F03] a staffed call with items, and a bill with none: that the cashier can be asked to add an item, or for help, as the last thing before the keys', () => {
    expect(spokenHelpText(state())).toBe(helpOf(QUESTIONS, CHANGE, ADD_OR_HELP));
    expect(spokenHelpText(state({ view: view() }))).toContain(`${ADD_OR_HELP} ${TO_HEAR_THE_KEYS}`);
  });

  it('[F03] it never makes a fourth sentence: the reading and the end of a demo keep their room', () => {
    for (const parts of [
      { reads: 'items' },
      { reads: 'totals' },
      { mode: 'solo' },
      { mode: 'solo', reads: 'items', moreToScan: true },
    ] as const satisfies readonly Partial<HelpState>[]) {
      const words = spokenHelpText(state(parts));
      expect(words).not.toContain(ADD_OR_HELP);
      expect(sentences(words)).toBe(4);
    }
    for (const reads of [null, ...READING_LEVELS]) {
      for (const mode of ['staffed', 'solo'] as const) {
        for (const shown of [sampleView(), view(), sampleView({ state: 'READY' })]) {
          const words = spokenHelpText(state({ reads, mode, view: shown }));
          expect(sentences(words)).toBeLessThanOrEqual(4);
        }
      }
    }
  });

  it('[F03] not while a request is open, on a closed checkout, or while the bill cannot be checked: no other request can be made then', () => {
    for (const parts of [
      { requestOpen: true },
      { requestOpen: true, view: view() },
      { view: sampleView({ state: 'CLOSED' }) },
      { view: view({ state: 'CLOSED' }) },
      { view: UNAVAILABLE.stale },
      { view: UNAVAILABLE.notLinked },
    ] as const satisfies readonly Partial<HelpState>[]) {
      expect(spokenHelpText(state(parts))).not.toContain(ADD_OR_HELP);
    }
  });
});

describe('[F03] help is a list of entries', () => {
  const EXTRA = 'You can also ask about something else.';
  const extra = (possible: boolean): HelpEntry => ({
    possible: () => possible,
    words: () => EXTRA,
  });

  it('[F03] one more entry is said after the others, when it is possible now', () => {
    // With a request open the entries of the list leave room for one more.
    expect(spokenHelpText(state({ requestOpen: true }), [...HELP_ENTRIES, extra(true)])).toBe(
      helpOf(QUESTIONS, STATUS, EXTRA),
    );
  });

  it('[F03] an entry that is not possible now is not said, and its words are not even asked for', () => {
    let asked = 0;
    const silent: HelpEntry = {
      possible: () => false,
      words: () => {
        asked += 1;
        return EXTRA;
      },
    };
    expect(spokenHelpText(state(), [...HELP_ENTRIES, silent])).toBe(
      helpOf(QUESTIONS, CHANGE, ADD_OR_HELP),
    );
    expect(asked).toBe(0);
  });

  it('[F03] what is possible is asked of the state at that moment', () => {
    const whenOpen: HelpEntry = {
      possible: ({ requestOpen }) => requestOpen,
      words: () => EXTRA,
    };
    const entries = [...HELP_ENTRIES, whenOpen];
    expect(spokenHelpText(state(), entries)).not.toContain(EXTRA);
    expect(spokenHelpText(state({ requestOpen: true }), entries)).toContain(EXTRA);
  });

  it('[F03] at most three sentences come before the one about the keys: an entry too many is left out', () => {
    const words = spokenHelpText(state({ mode: 'solo' }), [...HELP_ENTRIES, extra(true)]);
    expect(words).toBe(helpOf(QUESTIONS, CHANGE, FINISHED));
  });
});

describe('[F03] in every state', () => {
  const VIEWS: readonly BasketView[] = [
    ...Object.values(UNAVAILABLE),
    view(),
    view({ state: 'CLOSED' }),
    view({ removed: [line(SKU.tea, { quantity: 0 })] }),
    view({ lines: sampleLines().slice(3) }),
    sampleView(),
    sampleView({ state: 'READY' }),
    sampleView({ state: 'CLOSED' }),
    sampleView({ pricesComplete: false }),
    sampleView({ discountsComplete: false }),
    nineLineView(),
  ];
  const STATES: readonly HelpState[] = VIEWS.flatMap((shown) =>
    (['staffed', 'solo', null] as const).flatMap((mode) =>
      [false, true].flatMap((requestOpen) =>
        [null, ...READING_LEVELS].flatMap((reads) =>
          [true, false].map((moreToScan) => ({
            view: shown,
            mode,
            requestOpen,
            reads,
            moreToScan,
          })),
        ),
      ),
    ),
  );

  it('[T12][F03] help names no key, asks nothing, has at most four sentences, and names only items on the bill', () => {
    const everyName = nineLineView().catalog.map(({ spokenName }) => spokenName);
    for (const each of STATES) {
      const words = spokenHelpText(each);
      expect(words).not.toMatch(/\bpress\b|\bstar\b|\bhash\b|\d/iu);
      expect(words).not.toContain('?');
      expect(words.match(/\.(?= |$)/gu)?.length ?? 0).toBeLessThanOrEqual(4);
      expect(words.endsWith(TO_HEAR_THE_KEYS)).toBe(true);
      const onBill = each.view.available
        ? each.view.lines.map(({ item: { spokenName } }) => spokenName)
        : [];
      const named = [...words.matchAll(/the ([a-z ]+?)(?: on my bill)?[,.]/gu)]
        .map(([, name]) => name ?? '')
        .filter((name) => everyName.includes(name));
      for (const name of named) expect(onBill, words).toContain(name);
    }
  });

  it('[F05] what the call says it can do: the bill, the prices and the discounts, and a change or how the request stands, each only while it can', () => {
    const cases: readonly (readonly [Partial<HelpState>, string | null])[] = [
      [
        {},
        'I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change.',
      ],
      [
        { requestOpen: true },
        'I can tell you what is on your bill, the prices and the discounts, and how your request stands.',
      ],
      [
        { view: sampleView({ pricesComplete: false }) },
        'I can tell you what is on your bill and the discounts, and ask the cashier for a change.',
      ],
      [
        { view: sampleView({ discountsComplete: false }) },
        'I can tell you what is on your bill and the prices, and ask the cashier for a change.',
      ],
      [
        { view: sampleView({ state: 'CLOSED' }) },
        'I can tell you what is on your bill, the prices and the discounts.',
      ],
      [{ view: view() }, 'I can tell you what is on your bill.'],
      [
        { view: view(), requestOpen: true },
        'I can tell you what is on your bill, and how your request stands.',
      ],
      [{ view: UNAVAILABLE.stale }, null],
      [{ view: UNAVAILABLE.gap, requestOpen: true }, null],
    ];
    for (const [parts, words] of cases) expect(canDoNow(state(parts))).toBe(words);
    for (const each of STATES) {
      expect(canDoNow(each) ?? '').not.toMatch(/\bpress\b|\bkey\b|\?|\d/iu);
    }
  });
});
