import type { CashierCommand } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  expect,
  test,
  type CreatedRequest,
  type RegisterPage,
} from '../register/fixtures.js';
import { expectStill, framesDrawn, resize } from './look-support.js';
import {
  CHECKOUT,
  DESKS,
  EXPIRY_MS,
  SHAPES,
  STATUS,
  addition,
  askFor,
  bySize,
  controlOf,
  expectControls,
  lineTopic,
  linesOf,
  openLane,
  sentSince,
  shownBill,
  toTop,
  topic,
  type Asked,
} from './more-requests-support.js';
import {
  advanceLive,
  expectAccessible,
  expectFocusNotMoved,
  pressWithKeyboard,
  withdraw,
} from './support.js';

/*
 * The cards of a request to add an item and of a topic for the cashier, for a keyboard and a screen
 * reader (docs/TEST_PLAN.md T16, docs/FEATURES.md F09 and sections 7.1 to 7.4): axe with the
 * WCAG 2.2 AA rule set in each state, one announcement for each change, the order of Tab, and a
 * second press at the place of a button that has closed its card.
 */

test.describe.configure({ mode: 'parallel', timeout: 90_000 });

const { coffee, filterCoffee, tea } = ITEMS;

/** The receipt is held this long on the server's clock, so that a card is seen while QUEUED. */
const RECEIPT_HOLD_MS = 1_000;

/** Every text that the announcer is given from now on, one by one. */
async function keepAnnouncements(reg: RegisterPage): Promise<() => Promise<string[]>> {
  const written = await reg.announcer().evaluateHandle((element) => {
    const texts: string[] = [];
    new MutationObserver(() => {
      texts.push(element.textContent ?? '');
    }).observe(element, { childList: true, characterData: true, subtree: true });
    return texts;
  });
  return () => written.jsonValue();
}

/** How a request ends here, and the words of its card then. */
interface Ending {
  readonly how: string;
  readonly status: (asked: Asked) => string;
  readonly make: (
    step: { readonly reg: RegisterPage; readonly card: Locator; readonly created: CreatedRequest },
    asked: Asked,
  ) => Promise<void>;
}

for (const asked of SHAPES) {
  test(`[T16] ${asked.what} has no axe violation while it waits, is checked with the shopper and is closed, in each way it can close; each change is announced once, and none moves focus`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const announced = await keepAnnouncements(reg);
    let count = 0;
    /** One more text has been announced: this change, in the words of the card, and no other. */
    const expectAnnounced = async (
      start: 'New request' | 'Request updated',
      status: string,
      closed = false,
    ): Promise<void> => {
      count += 1;
      await expect.poll(async () => (await announced()).length, { message: status }).toBe(count);
      await framesDrawn(reg.page);
      const texts = await announced();
      expect(texts, `announcements, the last for "${status}"`).toHaveLength(count);
      const text = texts.at(-1) ?? '';
      expect(text.startsWith(`${start}: ${asked.title}. `), text).toBe(true);
      if (asked.item !== null) expect(text).toContain(asked.item.label);
      if (asked.kind === 'addition') expect(text).toContain(`${asked.facts[1]?.[1] ?? ''}.`);
      const end = closed ? `${status} Its controls are now disabled.` : status;
      expect(text.endsWith(`Status: ${end}`), text).toBe(true);
    };

    const keyboard = (index: 0 | 1 | 2, key: 'Enter' | 'Space'): Ending['make'] => {
      return async ({ reg: page, card }) => {
        const button = controlOf(card, asked.controls[index]);
        await pressWithKeyboard(page, button, key);
      };
    };
    const endings: readonly Ending[] = [
      { how: 'declined', status: () => STATUS.declined, make: keyboard(2, 'Enter') },
      {
        how: 'withdrawn',
        status: () => STATUS.withdrawn,
        make: ({ created }) => withdraw(server, created),
      },
      {
        how: 'expired',
        status: ({ expired }) => expired,
        make: () => advanceLive(reg, server, EXPIRY_MS),
      },
      ...(asked.kind === 'topic'
        ? [{ how: 'done', status: () => STATUS.done, make: keyboard(0, 'Space') }]
        : [
            {
              how: 'stale',
              status: () => STATUS.staleAddition,
              make: () => reg.scanButton(filterCoffee).click(),
            },
          ]),
    ];

    for (const { how, status, make } of endings) {
      await server.setReceiptFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
      const held = reg.scanButton(tea);
      await held.focus();
      const since = reg.frames.mark();
      const created = await asked.ask(server, lane);
      const card = reg.card(asked.title);
      await expect(reg.cardStatus(card)).toHaveText(STATUS.queued);
      await expectAnnounced('New request', STATUS.queued);
      await expect(held, 'a request that arrives moves no focus').toBeFocused();
      await expectAccessible(reg, `a new card of ${asked.what}`);
      await reg.frames.waitForCommand(
        'CardRendered',
        (command) => command.requestId === created.requestId,
        { since },
      );
      await reg.sync();
      await server.advance(RECEIPT_HOLD_MS);
      await server.clearFaults(lane);
      await expect(reg.cardStatus(card)).toHaveText(STATUS.delivered);
      await expectAnnounced('Request updated', STATUS.delivered);
      await expectAccessible(reg, `a waiting card of ${asked.what}`);

      const check = controlOf(card, asked.controls[1]);
      await pressWithKeyboard(reg, check, 'Space');
      await expect(reg.cardStatus(card)).toHaveText(STATUS.checking);
      await expectAnnounced('Request updated', STATUS.checking);
      await expect(check, 'the pressed button keeps focus').toBeFocused();
      await expectAccessible(reg, `a card of ${asked.what} being checked`);

      await make({ reg, card, created }, asked);
      await expect(reg.cardStatus(card)).toHaveText(status(asked));
      await expectAnnounced('Request updated', status(asked), true);
      await expectControls(card, 'off');
      if (how === 'declined') await expectFocusNotMoved(controlOf(card, asked.controls[2]));
      if (how === 'done') await expectFocusNotMoved(controlOf(card, asked.controls[0]));
      await expectAccessible(reg, `a card of ${asked.what}, ${how}`);
    }

    if (asked.kind === 'topic') return;
    // An approval is two changes: the press, and the bill that shows the item.
    await reg.removeButton(filterCoffee).click();
    await expect(reg.basketRow(filterCoffee)).toHaveCount(0);
    const { card } = await askFor(reg, server, lane, asked);
    await expect.poll(async () => (await announced()).length).toBe(count + 2);
    count += 2;
    await server.setCommitFault(lane, { kind: 'delay', delayMs: RECEIPT_HOLD_MS });
    await pressWithKeyboard(reg, controlOf(card, asked.controls[0]));
    await expect(reg.cardStatus(card)).toHaveText(STATUS.approved);
    await expectAnnounced('Request updated', STATUS.approved, true);
    await expectAccessible(reg, `an approved card of ${asked.what}`);
    await server.advance(RECEIPT_HOLD_MS);
    await server.clearFaults(lane);
    await expect(reg.cardStatus(card)).toHaveText(STATUS.verified);
    await expectAnnounced('Request updated', STATUS.verified);
    await expectAccessible(reg, `a verified card of ${asked.what}`);
  });
}

for (const asked of [...SHAPES, topic('itemNotInStore'), lineTopic('itemReplacement', coffee)]) {
  test(`[T16] Tab reaches the buttons of the card of ${asked.what} in the order they are shown, and then Ready`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const { card } = await askFor(reg, server, lane, asked);
    for (const size of DESKS) {
      await resize(reg, size);
      await toTop(reg);
      const places = await card.getByRole('button').evaluateAll((buttons) =>
        buttons.map((button) => {
          const { left, top, bottom } = button.getBoundingClientRect();
          return { left, top, bottom };
        }),
      );
      expect(places).toHaveLength(asked.controls.length);
      for (const [index, place] of places.slice(1).entries()) {
        const before = places[index];
        if (before === undefined) throw new Error('A button has no place.');
        const below = place.top >= before.bottom - 0.5;
        const beside = Math.abs(place.top - before.top) < 1 && place.left > before.left;
        expect(below || beside, `button ${String(index + 2)} at ${bySize(size)}`).toBe(true);
      }
      await reg.tabFromTopTo(controlOf(card, asked.controls[0]));
      for (const control of asked.controls.slice(1)) {
        await reg.page.keyboard.press('Tab');
        await expect(controlOf(card, control)).toBeFocused();
      }
      await reg.page.keyboard.press('Tab');
      await expect(reg.checkoutButton('Ready for review')).toBeFocused();
    }
  });
}

/*
 * A second press
 */

interface Box {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** The controls of the page that are on and lie, in part, where `box` is in the window. */
const onWhere = (reg: RegisterPage, box: Box): Promise<string[]> =>
  reg.page.locator('main :is(button:enabled, input:enabled, a[href], summary)').evaluateAll(
    (all, was) =>
      all
        .filter((each) => {
          const now = each.getBoundingClientRect();
          return (
            now.left < was.right - 0.5 &&
            was.left < now.right - 0.5 &&
            now.top < was.bottom - 0.5 &&
            was.top < now.bottom - 0.5
          );
        })
        .map((each) => (each.textContent ?? '').trim()),
    box,
  );

const SECOND_PRESSES = [
  { at: 'middle', waits: false },
  { at: 'top', waits: true },
  { at: 'middle', waits: true },
  { at: 'bottom', waits: true },
] as const;

for (const size of DESKS) {
  for (const { asked, wraps } of [
    { asked: topic('itemNotInStore'), wraps: true },
    { asked: topic('talk'), wraps: true },
    // Its title takes two lines in the smallest of these windows alone, so that is not tested.
    { asked: lineTopic('itemReplacement', coffee), wraps: false },
  ]) {
    test(`[T16] at ${bySize(size)} a second press where "Done" was, on ${asked.what}${wraps ? ', whose title takes two lines' : ''}, does nothing, at once or once the card has closed`, async ({
      openRegister,
      server,
    }) => {
      const { reg, lane } = await openLane(openRegister, server, size);
      const { mouse } = reg.page;
      const bill = await shownBill(reg);
      for (const { at, waits } of SECOND_PRESSES) {
        const state = `a second press at the ${at}, ${waits ? 'after' : 'without'} the answer`;
        const { created, card } = await askFor(reg, server, lane, asked);
        await toTop(reg);
        if (wraps) {
          const title = card.getByRole('heading', { level: 3 });
          expect(await linesOf(title), 'lines of the title').toBe(2);
        }
        const box = await controlOf(card, asked.controls[0]).boundingBox();
        if (box === null) throw new Error('The button is not drawn.');
        const x = box.x + box.width / 2;
        const inside = 3;
        const y = {
          top: box.y + inside,
          middle: box.y + box.height / 2,
          bottom: box.y + box.height - inside,
        }[at];
        const since = reg.frames.mark();
        await mouse.move(x, y);
        await mouse.down();
        await mouse.up();
        if (waits) {
          await expect(reg.cardStatus(card)).toHaveText(STATUS.done);
          await framesDrawn(reg.page);
        }
        await mouse.down({ clickCount: 2 });
        await mouse.up({ clickCount: 2 });
        await expect(reg.cardStatus(card), state).toHaveText(STATUS.done);
        await reg.sync();
        await framesDrawn(reg.page);
        await expectStill(reg.page);

        // At once, the button may still be on: then the same is sent again, and nothing else is.
        const sent = sentSince(reg, since);
        const expected: CashierCommand['type'][] = ['CloseReview'];
        expect(waits ? sent : [...new Set(sent)], `commands of ${state}`).toEqual(expected);
        expect(server.request(created).status, state).toBe('REVIEWED_NO_CHANGE');
        expect(await shownBill(reg), `the bill after ${state}`).toEqual(bill);
        await expectControls(card, 'off');
        const was: Box = {
          left: box.x,
          right: box.x + box.width,
          top: box.y,
          bottom: box.y + box.height,
        };
        expect(await onWhere(reg, was), `on where "Done" was, after ${state}`).toEqual([]);
      }
    });
  }
}

for (const asked of [addition(2), topic('itemNotInStore'), lineTopic('itemReplacement', coffee)]) {
  test(`[T16] Ready, End and Reset stand in one place before, with and after the card of ${asked.what}, at ${DESKS.map(bySize).join(', ')}`, async ({
    openRegister,
    server,
  }) => {
    const { reg, lane } = await openLane(openRegister, server);
    const places = async (): Promise<string[]> => {
      await toTop(reg);
      const found: string[] = [];
      for (const name of CHECKOUT) {
        const box = await reg.checkoutButton(name).boundingBox();
        if (box === null) throw new Error(`${name} is not drawn.`);
        found.push(`${name} at ${box.x.toFixed(0)}, ${box.y.toFixed(0)}`);
      }
      return found;
    };
    for (const size of DESKS) {
      await resize(reg, size);
      const before = await places();
      const { card } = await askFor(reg, server, lane, asked);
      expect.soft(await places(), `with a new card at ${bySize(size)}`).toEqual(before);
      await controlOf(card, asked.controls[1]).click();
      await expect(reg.cardStatus(card)).toHaveText(STATUS.checking);
      expect.soft(await places(), `while it is checked at ${bySize(size)}`).toEqual(before);
      await controlOf(card, asked.controls[2]).click();
      await expect(reg.cardStatus(card)).toHaveText(STATUS.declined);
      expect.soft(await places(), `with the closed card at ${bySize(size)}`).toEqual(before);
    }
  });
}
