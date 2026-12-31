import { DEMO_LANES_PATH, type CashierCommand, type LaneLabel } from '@hear-my-cart/contracts';
import type { Locator } from '@playwright/test';

import {
  ITEMS,
  PHASE_TEXT,
  SAMPLE_ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  rupees,
  test,
  type DemoItem,
  type LaneStart,
  type OpenRegisterOptions,
  type RegisterPage,
  type SeamProposal,
  type ServerSide,
} from '../register/fixtures.js';
import { CARD_STATUS, PAIRING_TEXT } from '../staffed/words.js';
import {
  connectionToHold,
  exposedAs,
  exposedText,
  exposedTree,
  expectStill,
  framesDrawn,
  linkCall,
  movedButtons,
  placedButtons,
  type HeldConnection,
  type PlacedButton,
  type Size,
} from './look-support.js';
import { newCard } from './support.js';

/*
 * A second press at the same place acts on nothing else (docs/TEST_PLAN.md T16, docs/FEATURES.md
 * sections 7.1 and 7.2, docs/TRD.md section 12). A press changes the page. From the press until the
 * page is at rest after the register's answer, no other control that is on may lie where the
 * pressed one was: for Start empty and Load sample when they open a lane, for the first time and
 * after the session has ended; for Load sample on a new basket; for Issue code, Reject caller,
 * Issue new code and Accept caller; and for every control of every kind of card. One other control
 * is let through: after Load sample has opened a lane, the Load sample button of the new basket,
 * until the sample lines are there. All of this is tried where the page has three columns and where
 * it has two, there also in a low window and with text at twice its size. Check with shopper moves
 * no button of its card. A double-click does nothing but what its button stands for. The words that
 * keep the room for this are not given to a screen reader.
 */

// A test here makes up to ten presses and looks at every frame. The limit is for a slow machine.
test.describe.configure({ mode: 'parallel', timeout: 90_000 });

/** A window of a cashier's desk and the size of its text. */
interface Setting {
  readonly size: Size;
  /** Whether the reader has set all text to twice its size. */
  readonly doubled: boolean;
  /** In how many columns the page stands then. A test below counts them. */
  readonly columns: 2 | 3;
}

/** The smallest window with three columns. The double-clicks are made in it. */
const SMALLEST: Setting = { size: { width: 1280, height: 720 }, doubled: false, columns: 3 };
const SETTINGS: readonly Setting[] = [
  SMALLEST,
  { size: { width: 1440, height: 800 }, doubled: false, columns: 3 },
  { size: { width: 1920, height: 1000 }, doubled: false, columns: 3 },
  { size: { width: 1024, height: 768 }, doubled: false, columns: 2 },
  // What a window of 1920 x 1000 becomes when the browser shows the page at 200%.
  { size: { width: 960, height: 500 }, doubled: false, columns: 2 },
  { size: { width: 1920, height: 1000 }, doubled: true, columns: 2 },
];

/** An idle cashier session ends after 30 minutes, with a warning 2 minutes before (section 7.5). */
const IDLE_END_MS = 30 * 60_000;
const IDLE_WARNING_MS = IDLE_END_MS - 2 * 60_000;

/** How long the register takes to write an approved change here, on the server's clock. */
const WRITE_MS = 1_000;

const { coffee, rice, bread, tea } = ITEMS;

const CHECK = 'Check with shopper';
const DECLINE = 'Decline';
const REVIEWED = 'Reviewed, no change';

const CHECKING = 'Checking with the shopper. The request stays open.';

/** A kind of request card, with its controls as the card table has them (docs/FEATURES.md 7.2). */
interface CardKind {
  readonly what: string;
  readonly item: DemoItem;
  readonly proposal: SeamProposal;
  /** The control that approves a change, or null when the card offers none. */
  readonly approve: string | null;
  /** Every control of the card, in order. */
  readonly controls: readonly string[];
}

const QUANTITY: CardKind = {
  what: 'a quantity',
  item: coffee,
  proposal: { kind: 'setQuantity', quantity: 1 },
  approve: 'Change to 1',
  controls: ['Change to 1', CHECK, DECLINE],
};

const KINDS: readonly CardKind[] = [
  QUANTITY,
  {
    what: 'a removal',
    item: bread,
    proposal: { kind: 'remove' },
    approve: 'Remove Bread',
    controls: ['Remove Bread', CHECK, DECLINE],
  },
  {
    what: 'a price review',
    item: coffee,
    proposal: { kind: 'priceReview' },
    approve: null,
    controls: [REVIEWED, CHECK, DECLINE],
  },
  {
    what: 'a discount review with an offer',
    item: rice,
    proposal: { kind: 'discountReview' },
    approve: 'Apply ₹40.00 Rice discount',
    controls: ['Apply ₹40.00 Rice discount', REVIEWED, CHECK, DECLINE],
  },
  {
    what: 'a discount review without an offer',
    item: coffee,
    proposal: { kind: 'discountReview' },
    approve: null,
    controls: [REVIEWED, CHECK, DECLINE],
  },
];

const named = ({ size: { width, height }, doubled, columns }: Setting): string =>
  `${String(width)} x ${String(height)}${doubled ? ' with text at twice its size' : ''}, in ` +
  `${columns === 2 ? 'two' : 'three'} columns`;

const laneButton = (reg: RegisterPage, name: string): Locator =>
  reg.section('Lane').getByRole('button', { name, exact: true });
const pairingButton = (reg: RegisterPage, name: string): Locator =>
  reg.section('Pairing').getByRole('button', { name, exact: true });

/*
 * The page in a setting
 */

/** Opens a register page, not yet loaded, in a setting, with its connection in the test's hands. */
async function openAt(
  openRegister: (options: OpenRegisterOptions) => Promise<RegisterPage>,
  { size, doubled }: Setting,
): Promise<{ readonly reg: RegisterPage; readonly connection: HeldConnection }> {
  const reg = await openRegister({ contextOptions: { viewport: size } });
  if (doubled) {
    // A style sheet of the reader's own, there again each time the page is loaded.
    await reg.context.addInitScript(() => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('html { font-size: 200% !important; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    });
  }
  return { reg, connection: await connectionToHold(reg) };
}

/** How many columns the page has: Lane, Basket and Requests side by side are three. */
async function columnsOf(reg: RegisterPage): Promise<number> {
  let columns = 1;
  let edge = Number.POSITIVE_INFINITY;
  for (const name of ['Lane', 'Basket', 'Requests'] as const) {
    const box = await reg.section(name).boundingBox();
    if (box === null) throw new Error(`The ${name} section is not drawn.`);
    if (box.x >= edge - 0.5) columns += 1;
    edge = box.x + box.width;
  }
  return columns;
}

for (const setting of SETTINGS) {
  test(`[T16] at ${named(setting)}: the page has that many columns and that text size with no lane, with the sample basket and when it is loaded again`, async ({
    openRegister,
  }) => {
    const { reg } = await openAt(openRegister, setting);
    const expectSetting = async (state: string): Promise<void> => {
      await framesDrawn(reg.page);
      const letters = await reg.page.evaluate(
        () => getComputedStyle(document.documentElement).fontSize,
      );
      expect(letters, `the size of the text ${state}`).toBe(setting.doubled ? '32px' : '16px');
      expect(await columnsOf(reg), `columns ${state}`).toBe(setting.columns);
    };
    await reg.goto();
    await expectSetting('with no lane');
    await reg.startLane('sample');
    await expectSetting('with the sample basket');
    await reg.reload();
    await reg.expectLive();
    await expectSetting('when it is loaded again');
  });
}

/*
 * What lies where a button was pressed
 */

/** What was found in the box of the pressed button. */
interface Found {
  /** How many rows of pixels the box has, and on how many the button itself was before the press. */
  readonly rows: number;
  readonly ownRows: number;
  /** Whether the press reached the button. */
  readonly pressed: boolean;
  /** Frames looked at since the press. */
  readonly frames: number;
  /** Every other control that was on there since the press, with the most rows it was found on. */
  readonly others: readonly string[];
}

/** The place of a button in the window, looked at in every frame. */
interface WatchedPlace {
  readonly x: number;
  readonly y: number;
  readonly found: () => Promise<Found>;
  readonly stop: () => Promise<void>;
}

/**
 * From now on, looks up in every frame which control lies on each row of pixels of the box that
 * `button` has in the window now, at a point every few pixels across. A label counts as its field.
 * The button itself may lie there, as long as it has the same words.
 */
async function watchPlace(button: Locator): Promise<WatchedPlace> {
  const watch = await button.evaluateHandle((own) => {
    /**
     * Closer than the width of any control, so that none can lie between two points: half of the
     * page's text size, as controls grow with it. At the normal text size that is 8 pixels.
     */
    const STEP = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 2;
    const words = (element: Element | null | undefined): string =>
      (element?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const nameOf = (control: Element): string => {
      const label = control instanceof HTMLInputElement ? control.labels?.[0] : null;
      const name = control.getAttribute('aria-label') ?? words(label ?? control);
      return `${control.tagName.toLowerCase()} "${name}"`;
    };
    const isOn = (control: Element): boolean => {
      const acts = control instanceof HTMLLabelElement ? control.control : control;
      return acts !== null && !acts.matches(':disabled');
    };

    // The browser draws a box, and finds what was clicked, by whole pixels.
    const box = own.getBoundingClientRect();
    const ys: number[] = [];
    for (let y = Math.round(box.top); y < Math.round(box.bottom); y += 1) ys.push(y);
    const xs: number[] = [];
    for (let x = Math.round(box.left); x < Math.round(box.right); x += STEP) xs.push(x);
    xs.push(Math.round(box.right) - 1);

    const ownName = nameOf(own);
    const isOwn = (control: Element) => control === own && nameOf(control) === ownName;
    /** On how many rows each control that is on lies now. */
    const look = (): Map<Element, number> => {
      const rows = new Map<Element, number>();
      for (const y of ys) {
        const onRow = new Set<Element>();
        for (const x of xs) {
          const control = document
            .elementFromPoint(x, y)
            ?.closest('button, input, select, textarea, label, a[href], summary, [role="button"]');
          if (control != null && isOn(control)) onRow.add(control);
        }
        for (const control of onRow) rows.set(control, (rows.get(control) ?? 0) + 1);
      }
      return rows;
    };

    const ownRows = look().get(own) ?? 0;
    const others = new Map<string, number>();
    let pressed = false;
    let frames = 0;
    let watching = true;
    document.addEventListener(
      'click',
      ({ target }) => {
        pressed = target instanceof Node && own.contains(target);
      },
      { capture: true, once: true },
    );
    const eachFrame = () => {
      if (!watching) return;
      if (pressed) {
        frames += 1;
        for (const [control, rows] of look()) {
          if (isOwn(control)) continue;
          const name = nameOf(control);
          others.set(name, Math.max(rows, others.get(name) ?? 0));
        }
      }
      requestAnimationFrame(eachFrame);
    };
    requestAnimationFrame(eachFrame);
    return {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      found: () => ({
        rows: ys.length,
        ownRows,
        pressed,
        frames,
        others: Array.from(
          others,
          ([name, rows]) => `${name} on ${String(rows)} of ${String(ys.length)} pixels of height`,
        ),
      }),
      stop: () => {
        watching = false;
      },
    };
  });
  const { x, y } = await watch.evaluate((place) => ({ x: place.x, y: place.y }));
  return {
    x,
    y,
    found: () => watch.evaluate((place) => place.found()),
    stop: async () => {
      await watch.evaluate((place) => {
        place.stop();
      });
      await watch.dispose();
    },
  };
}

/** What the page shows once an answer of the register has reached it. */
interface Shown {
  readonly where: Locator;
  readonly text: string | RegExp;
}

/** A press on a control, the command it sends and what the page shows after the answer. */
interface Press {
  readonly button: Locator;
  /** The button and the state it is pressed in, for the message of a failed test. */
  readonly state: string;
  readonly sends: CashierCommand['type'];
  /** What the register answers: it does what is asked, unless this says that it refuses. */
  readonly outcome?: 'applied' | 'rejected';
  /** What is shown after each answer; `then` brings the next answer. */
  readonly answers: readonly { readonly shown: Shown; readonly then?: () => Promise<void> }[];
}

/** Whether `text` stands in `where` now. Waits for nothing. */
async function stands({ where, text }: Shown): Promise<boolean> {
  const now = (await where.allInnerTexts()).join('\n').trim();
  return typeof text === 'string' ? now.includes(text) : text.test(now);
}

/**
 * Watches the place of a button that is about to be pressed, where a person sees it.
 *
 * The page is scrolled only when the button is not all in view: a button out of view comes to the
 * middle of the window, as far as the page goes. Other places are not tried here, such as a page
 * scrolled to its end or near it, where the browser moves it when it gets shorter.
 */
async function watchBefore(
  reg: RegisterPage,
  button: Locator,
  state: string,
): Promise<WatchedPlace> {
  await expect(button, state).toBeEnabled();
  await reg.page.evaluate(async () => {
    await document.fonts.ready;
  });
  await button.scrollIntoViewIfNeeded();
  await framesDrawn(reg.page);
  const place = await watchPlace(button);
  const { rows, ownRows } = await place.found();
  expect(rows, `${state}: the button has a height`).toBeGreaterThan(0);
  expect(ownRows, `${state}: the button is found on every row of its own box`).toBe(rows);
  return place;
}

/** The press reached the button, and the page has been looked at since, before any answer. */
async function expectPressed(reg: RegisterPage, place: WatchedPlace, state: string): Promise<void> {
  await framesDrawn(reg.page);
  const waiting = await place.found();
  expect(waiting.pressed, `${state}: the press reached the button`).toBe(true);
  expect(waiting.frames, `${state}: frames looked at before the answer`).toBeGreaterThan(0);
}

/** The page is looked at as it is now, when it shows `shown`. */
async function expectLookedAt(
  reg: RegisterPage,
  place: WatchedPlace,
  state: string,
  shown: string,
): Promise<void> {
  const { frames } = await place.found();
  await framesDrawn(reg.page);
  expect(
    (await place.found()).frames,
    `${state}: frames looked at after "${shown}"`,
  ).toBeGreaterThan(frames);
}

/**
 * The page comes to rest, and since the press no other control that is on lay in the place, except
 * the one with the name `except`.
 */
async function expectNothingElse(
  reg: RegisterPage,
  place: WatchedPlace,
  state: string,
  except: string | null = null,
): Promise<void> {
  await framesDrawn(reg.page);
  await expectStill(reg.page);
  await framesDrawn(reg.page);
  const { others } = await place.found();
  await place.stop();
  expect
    .soft(
      others.filter((other) => except === null || !other.startsWith(`${except} on `)),
      `on where the pressed button was: ${state}`,
    )
    .toEqual([]);
}

/**
 * Presses a button with the mouse and expects that no other control that is on lies in its place, in
 * any frame from the press until the page is at rest after the answer.
 *
 * The answer is held back until the page has been looked at without it. Then its messages reach the
 * page one by one, so that the page is looked at after each of them, as on a slow connection.
 */
async function expectPlaceKept(
  reg: RegisterPage,
  connection: HeldConnection,
  { button, state, sends, outcome = 'applied', answers }: Press,
): Promise<void> {
  const place = await watchBefore(reg, button, state);
  const since = reg.frames.mark();
  connection.hold();
  await reg.page.mouse.click(place.x, place.y);
  const { actionId } = await reg.frames.waitForCommand(sends, () => true, { since });
  await expectPressed(reg, place, state);

  for (const { shown, then } of answers) {
    expect(await stands(shown), `${state}: the answer is not shown before it came`).toBe(false);
    await expect
      .poll(
        async () => {
          while (connection.passNext()) await framesDrawn(reg.page);
          return stands(shown);
        },
        { message: `${state}: the page shows "${String(shown.text)}"`, intervals: [20] },
      )
      .toBe(true);
    await expectLookedAt(reg, place, state, String(shown.text));
    await then?.();
  }
  connection.passAll();
  const answer = await reg.frames.ackOf(actionId, { since });
  expect(answer.outcome, `${state}: the answer`).toBe(outcome);
  await expectNothingElse(reg, place, state);
}

/*
 * Opening a lane
 */

/** The button that opens a lane, by the basket the lane starts with. */
const OPENS: Readonly<Record<LaneStart, string>> = { empty: 'Start empty', sample: 'Load sample' };

/** When a lane is opened: in a browser that has had none, or where the last session has ended. */
const FIRST = 'on a first opening';
const AGAIN = 'after an ended session';

/** The types of the commands sent from `since` on, without heartbeats and receipts for cards. */
const sentSince = (reg: RegisterPage, since: number): CashierCommand['type'][] =>
  reg.frames
    .commands(since)
    .map(({ type }) => type)
    .filter((type) => type !== 'Heartbeat' && type !== 'CardRendered');

/** Nobody touches the register for so long that its session ends. */
async function endSession(reg: RegisterPage, server: ServerSide): Promise<void> {
  await server.advance(IDLE_WARNING_MS);
  await expect(laneButton(reg, 'Stay signed in')).toBeVisible();
  await server.advance(IDLE_END_MS - IDLE_WARNING_MS);
  await expect(reg.section('Lane')).toContainText(PHASE_TEXT.ended);
}

/**
 * Lets what is held through one message at a time, with the page drawn after each, until the page
 * shows `shown`. The messages after that one stay held. Returns how many were let through.
 */
async function passUntil(
  reg: RegisterPage,
  connection: HeldConnection,
  shown: Shown,
  state: string,
): Promise<number> {
  expect(await stands(shown), `${state}: "${String(shown.text)}" is not shown yet`).toBe(false);
  let passed = 0;
  await expect
    .poll(
      async () => {
        while (connection.passNext()) {
          passed += 1;
          await framesDrawn(reg.page);
          if (await stands(shown)) return true;
        }
        return false;
      },
      { message: `${state}: the page shows "${String(shown.text)}"`, intervals: [20] },
    )
    .toBe(true);
  return passed;
}

/**
 * Lets the rest through one message at a time, with the page drawn after each, until as many have
 * been let through as the register has sent from `since` on, `passed` of them before this call.
 */
async function passRest(
  reg: RegisterPage,
  connection: HeldConnection,
  since: number,
  passed: number,
  state: string,
): Promise<void> {
  let count = passed;
  await expect
    .poll(
      async () => {
        while (connection.passNext()) {
          count += 1;
          await framesDrawn(reg.page);
        }
        return reg.frames.receivedTexts(since).length - count;
      },
      { message: `${state}: messages not let through yet`, intervals: [20] },
    )
    .toBe(0);
}

/** The basket a lane starts with: empty, or each sample line once and in its quantity. */
async function expectBasket(reg: RegisterPage, start: LaneStart): Promise<void> {
  const basket = reg.section('Basket');
  if (start === 'empty') {
    await expect(basket.getByText('The basket is empty.')).toBeVisible();
    return;
  }
  for (const item of SAMPLE_ITEMS) {
    await expect(reg.lineQuantity(item)).toHaveText(String(item.sampleQuantity));
  }
  await expect(basket.getByRole('rowheader')).toHaveCount(SAMPLE_ITEMS.length);
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
}

/**
 * Opens a lane with the mouse and expects that no other control that is on lies where the button
 * was, in any frame from the press until the lane is live and at rest with its basket shown.
 *
 * The page is looked at while the server has not given it a lane, while the connection to the lane
 * has told it nothing, and after each message of that connection, up to the register's answers to
 * what the page sends of itself: its first heartbeat and, for Load sample, the sample lines.
 */
async function expectPlaceKeptOpening(
  reg: RegisterPage,
  connection: HeldConnection,
  start: LaneStart,
  when: string,
): Promise<void> {
  const state = `${OPENS[start]} ${when}`;
  const lane = reg.section('Lane');
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => {
    give = resolve;
  });
  const lanes = `**${DEMO_LANES_PATH}`;
  await reg.page.route(lanes, async (route) => {
    await given;
    await route.continue();
  });

  const place = await watchBefore(reg, laneButton(reg, OPENS[start]), state);
  const since = reg.frames.mark();
  connection.hold();
  await reg.page.mouse.click(place.x, place.y);
  await expect(lane).toContainText(PHASE_TEXT.opening);
  await expectPressed(reg, place, state);
  give();
  await expect(lane).toContainText(PHASE_TEXT.connecting);
  await expectLookedAt(reg, place, state, PHASE_TEXT.connecting);
  expect((await place.found()).others, `${state}: on before the lane is live`).toEqual([]);

  let passed = await passUntil(reg, connection, { where: lane, text: PHASE_TEXT.live }, state);
  await expectLookedAt(reg, place, state, PHASE_TEXT.live);
  await expectBasket(reg, 'empty');
  if (start === 'sample') {
    // The page itself asks for the lines. Until they are there, the new basket offers them too.
    const { actionId } = await reg.frames.waitForCommand('LoadSample', () => true, { since });
    const line: Shown = { where: reg.lineQuantity(coffee), text: String(coffee.sampleQuantity) };
    passed += await passUntil(reg, connection, line, state);
    await expect(laneButton(reg, 'Load sample')).toHaveCount(0);
    await expectLookedAt(reg, place, state, 'the sample lines');
    expect((await reg.frames.ackOf(actionId, { since })).outcome, state).toBe('applied');
  }
  const beat = await reg.frames.waitForCommand('Heartbeat', () => true, { since });
  await reg.frames.ackOf(beat.actionId, { since });
  await passRest(reg, connection, since, passed, state);
  connection.passAll();
  await reg.sync();
  await expectBasket(reg, start);
  expect(sentSince(reg, since), `commands after ${state}`).toEqual(
    start === 'sample' ? ['LoadSample'] : [],
  );
  await expectNothingElse(reg, place, state, start === 'sample' ? 'button "Load sample"' : null);
  await reg.page.unroute(lanes);
}

for (const setting of SETTINGS) {
  for (const start of ['empty', 'sample'] as const) {
    const but =
      start === 'sample'
        ? ', except the Load sample button of the new basket until the sample lines are there'
        : '';
    test(`[F09] at ${named(setting)}, after ${OPENS[start]} has opened a lane, ${FIRST} and ${AGAIN}, no other control that is on lies where it was${but}`, async ({
      openRegister,
      server,
    }) => {
      const { reg, connection } = await openAt(openRegister, setting);
      await reg.goto();
      await expectPlaceKeptOpening(reg, connection, start, FIRST);
      await endSession(reg, server);
      await expectPlaceKeptOpening(reg, connection, start, AGAIN);
    });
  }
}

/*
 * The controls of a card
 */

/** A linked call on a sample basket, and the page's connection in the test's hands. */
async function openLane(
  openRegister: (options: OpenRegisterOptions) => Promise<RegisterPage>,
  server: ServerSide,
  setting: Setting,
): Promise<{ reg: RegisterPage; connection: HeldConnection; lane: LaneLabel }> {
  const { reg, connection } = await openAt(openRegister, setting);
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  return { reg, connection, lane };
}

/** The page without a card: a closed card is not sent again to a page that is loaded anew. */
async function withoutCards(reg: RegisterPage): Promise<void> {
  await reg.reload();
  await reg.expectLive();
  await expect(reg.section('Pairing')).toContainText(PAIRING_TEXT.linked);
  await expect(reg.cards()).toHaveCount(0);
}

/** A card that has closed as verified: the shopper asked for one more packet of tea. */
async function closeCardAbove(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
): Promise<void> {
  const quantity = Number(await reg.lineQuantity(tea).innerText()) + 1;
  const { card } = await newCard(reg, server, lane, tea, { kind: 'setQuantity', quantity });
  await reg.cardButton(card, `Change to ${String(quantity)}`).click();
  await expect(reg.cardStatus(card)).toHaveText(CARD_STATUS.verified);
  // The bill line's yellow fades for a while. What is tested begins when that is over.
  await framesDrawn(reg.page);
  await reg.page.evaluate(() => {
    for (const animation of document.getAnimations()) animation.finish();
  });
}

/** The buttons of a card by their place on the page, whatever stands above the card. */
async function buttonsOf(reg: RegisterPage, card: Locator): Promise<PlacedButton[]> {
  const names = (await placedButtons(card)).map(({ name }) => name);
  const all = await placedButtons(reg.page.locator('body'));
  return all.filter(({ name }) => names.includes(name));
}

for (const setting of SETTINGS) {
  for (const { what, item, proposal, approve, controls } of KINDS) {
    for (const above of [false, true]) {
      const beside = above ? 'after a closed card' : 'alone';
      test(`[F09] at ${named(setting)}, after a press on any control of a card for ${what}, ${beside}, no other control that is on lies where it was, and ${CHECK} moves no button of the card`, async ({
        openRegister,
        server,
      }) => {
        const { reg, connection, lane } = await openLane(openRegister, server, setting);

        const nextCard = async (): Promise<Locator> => {
          if (above) await closeCardAbove(reg, server, lane);
          const { card } = await newCard(reg, server, lane, item, proposal);
          await expect(reg.cards()).toHaveCount(1);
          if (above) await expect(reg.earlierRequests()).not.toHaveCount(0);
          // These are all of its controls, and every one is pressed below.
          await expect(card.getByRole('button')).toHaveText(
            controls.map((label) => new RegExp(`^${label}`)),
          );
          return card;
        };

        const check = async (card: Locator, state: string): Promise<void> => {
          await expectPlaceKept(reg, connection, {
            button: reg.cardButton(card, CHECK),
            state: `${CHECK} on ${state}`,
            sends: 'Discuss',
            answers: [{ shown: { where: reg.cardStatus(card), text: CHECKING } }],
          });
        };

        /** Presses a control that closes the card: at once, or when the register has the change. */
        const close = async (card: Locator, label: string, state: string): Promise<void> => {
          const button = reg.cardButton(card, label);
          const where = reg.cardStatus(card);
          const pressed = `${label} on ${state}`;
          if (label === approve) {
            await server.setCommitFault(lane, { kind: 'delay', delayMs: WRITE_MS });
            await expectPlaceKept(reg, connection, {
              button,
              state: pressed,
              sends: 'ApplyRequest',
              answers: [
                {
                  shown: { where, text: CARD_STATUS.approved },
                  then: () => server.advance(WRITE_MS),
                },
                { shown: { where, text: CARD_STATUS.verified } },
              ],
            });
            await server.clearFaults(lane);
            return;
          }
          const declines = label === DECLINE;
          await expectPlaceKept(reg, connection, {
            button,
            state: pressed,
            sends: declines ? 'Decline' : 'CloseReview',
            answers: [{ shown: { where, text: declines ? /^Declined/ : /^Reviewed/ } }],
          });
        };

        const first = await nextCard();
        const before = await buttonsOf(reg, first);
        expect(before).toHaveLength(controls.length);
        await check(first, 'a new card');
        expect
          .soft(movedButtons(before, await buttonsOf(reg, first)), `moved by ${CHECK}`)
          .toEqual([]);
        // The button stays on. The register refuses the same again, and the page says so.
        await expectPlaceKept(reg, connection, {
          button: reg.cardButton(first, CHECK),
          state: `${CHECK} on a card being checked`,
          sends: 'Discuss',
          outcome: 'rejected',
          answers: [{ shown: { where: reg.section('Requests'), text: /was refused/ } }],
        });
        await close(first, DECLINE, 'a card being checked, with that refusal shown');

        // The control that changes the bill comes last, so that each request finds the same line.
        const closing = controls.filter((label) => label !== CHECK).reverse();
        for (const label of closing) {
          await withoutCards(reg);
          await close(await nextCard(), label, 'a new card');
          if (label === approve) continue;
          await withoutCards(reg);
          const checked = await nextCard();
          await reg.cardButton(checked, CHECK).click();
          await expect(reg.cardStatus(checked)).toHaveText(CHECKING);
          await close(checked, label, 'a card being checked');
        }
      });
    }
  }
}

/*
 * Pairing, and Load sample on a new basket
 */

for (const setting of SETTINGS) {
  for (const start of ['empty', 'sample'] as const) {
    const first = start === 'sample' ? 'Load sample on a new basket, ' : '';
    const basket = start === 'sample' ? 'the sample basket' : 'an empty basket';
    test(`[F09] at ${named(setting)}, after a press on ${first}Issue code, Reject caller, Issue new code or Accept caller with ${basket}, no other control that is on lies where it was`, async ({
      openRegister,
      server,
    }) => {
      const { reg, connection } = await openAt(openRegister, setting);
      await reg.startLane('empty');
      const pairing = reg.section('Pairing');
      const press = (name: string, sends: CashierCommand['type'], text: string) =>
        expectPlaceKept(reg, connection, {
          button: pairingButton(reg, name),
          state: `${name} with ${basket}`,
          sends,
          answers: [{ shown: { where: pairing, text } }],
        });

      if (start === 'sample') {
        await expectPlaceKept(reg, connection, {
          button: laneButton(reg, 'Load sample'),
          state: 'Load sample on a new basket',
          sends: 'LoadSample',
          answers: [{ shown: { where: reg.lineQuantity(coffee), text: '2' } }],
        });
      }
      await press('Issue code', 'IssueCode', 'Code:');
      server.pendingCaller(await reg.pairingCode());
      await expect(pairing).toContainText(PAIRING_TEXT.confirmed);
      await press('Reject caller', 'RejectPair', 'Issue new code');
      await press('Issue new code', 'IssueCode', 'Code:');
      server.pendingCaller(await reg.pairingCode());
      await expect(pairing).toContainText(PAIRING_TEXT.confirmed);
      await press('Accept caller', 'AcceptPair', PAIRING_TEXT.linked);
    });
  }
}

/*
 * A real double-click
 */

/** Where on a button a double-click is made, and whether its second press waits for the answer. */
const DOUBLE_CLICKS = [
  { at: 'middle', waits: false },
  { at: 'top', waits: true },
  { at: 'middle', waits: true },
  { at: 'bottom', waits: true },
] as const;

/**
 * Double-clicks a button with the mouse, near its upper or lower edge or in its middle. The second
 * press comes at once, or as soon as `answered` says that the page shows the register's answer.
 * `after` is called when both presses are made: it lets go what the test held back until then.
 * Returns the types of the commands that were sent.
 */
async function doubleClick(
  reg: RegisterPage,
  button: Locator,
  { at, waits }: (typeof DOUBLE_CLICKS)[number],
  answered: () => Promise<void>,
  after: () => void = () => undefined,
): Promise<CashierCommand['type'][]> {
  await button.scrollIntoViewIfNeeded();
  await framesDrawn(reg.page);
  const box = await button.boundingBox();
  if (box === null) throw new Error('The button is not drawn.');
  const inside = 3;
  const y = {
    top: box.y + inside,
    middle: box.y + box.height / 2,
    bottom: box.y + box.height - inside,
  }[at];
  const { mouse } = reg.page;
  const since = reg.frames.mark();
  await mouse.move(box.x + box.width / 2, y);
  await mouse.down();
  await mouse.up();
  if (waits) await answered();
  await mouse.down({ clickCount: 2 });
  await mouse.up({ clickCount: 2 });
  after();
  if (!waits) await answered();
  // Whatever the second press sent has been read by the register, and the page has its answer.
  await reg.sync();
  return sentSince(reg, since);
}

for (const start of ['empty', 'sample'] as const) {
  const leaves = start === 'sample' ? 'the sample lines loaded once' : 'the basket empty';
  test(`[F09] a double-click on ${OPENS[start]} that opens a lane, ${FIRST} and ${AGAIN}, opens one lane and leaves ${leaves} and no code issued`, async ({
    openRegister,
    server,
  }) => {
    for (const click of DOUBLE_CLICKS) {
      const { reg, connection } = await openAt(openRegister, SMALLEST);
      let lanes = 0;
      reg.page.on('request', (request) => {
        if (new URL(request.url()).pathname === DEMO_LANES_PATH) lanes += 1;
      });
      await reg.goto();
      const live: Shown = { where: reg.section('Lane'), text: PHASE_TEXT.live };
      for (const when of [FIRST, AGAIN]) {
        const second = click.waits ? 'as soon as the lane is live' : 'at once';
        const state = `${when}, at the ${click.at}, the second press ${second}`;
        if (when === AGAIN) await endSession(reg, server);
        lanes = 0;
        const button = laneButton(reg, OPENS[start]);
        await expect(button, state).toBeEnabled();
        // The second press meets the page as it is when it has just come live, however fast the
        // register answers: what it tells after that is held until the press is made.
        if (click.waits) connection.hold();
        const sent = await doubleClick(
          reg,
          button,
          click,
          async () => {
            if (click.waits) await passUntil(reg, connection, live, state);
            else await reg.expectLive();
          },
          connection.passAll,
        );
        // The page asks for the sample lines, and the second press may ask for the same again.
        expect([...new Set(sent)], `commands ${state}`).toEqual(
          start === 'sample' ? ['LoadSample'] : [],
        );
        expect(lanes, `lanes asked for ${state}`).toBe(1);
        await expectBasket(reg, start);
        const { lines } = server.basket(await reg.laneLabel());
        expect(lines, `lines the register holds ${state}`).toHaveLength(
          start === 'sample' ? SAMPLE_ITEMS.length : 0,
        );
        await expect(reg.section('Pairing')).not.toContainText('Code:');
        await expect(pairingButton(reg, 'Issue code')).toBeEnabled();
      }
    }
  });
}

test(`[F09] a double-click on ${CHECK} sends that and nothing else: the change is not approved and the bill stays`, async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { viewport: SMALLEST.size } });
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  for (const click of DOUBLE_CLICKS) {
    const state = `at the ${click.at}, ${click.waits ? 'after' : 'without'} the answer`;
    const { item, proposal } = QUANTITY;
    const { created, card } = await newCard(reg, server, lane, item, proposal);
    const status = reg.cardStatus(card);
    const sent = await doubleClick(reg, reg.cardButton(card, CHECK), click, () =>
      expect(status).toHaveText(CHECKING),
    );
    // The button is still there and on, so the second press may send the same again.
    expect(sent.length, `commands of a double-click ${state}`).toBeGreaterThan(0);
    expect(
      sent.filter((type) => type !== 'Discuss'),
      `other commands of a double-click ${state}`,
    ).toEqual([]);
    await expect(status).toHaveText(CHECKING);
    expect(server.request(created).status, state).toBe('DISCUSS');
    await expect(reg.lineQuantity(item)).toHaveText(String(item.sampleQuantity));

    await reg.cardButton(card, DECLINE).click();
    await expect(status).toHaveText(/^Declined/);
    await withoutCards(reg);
  }
});

test('[F09] a double-click on Accept caller links the caller and scans nothing', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { viewport: SMALLEST.size } });
  await reg.startLane('sample');
  const pairing = reg.section('Pairing');
  for (const click of DOUBLE_CLICKS) {
    const state = `at the ${click.at}, ${click.waits ? 'after' : 'without'} the answer`;
    const caller = server.pendingCaller(await reg.issueCode());
    const accept = pairingButton(reg, 'Accept caller');
    await expect(accept).toBeEnabled();
    const sent = await doubleClick(reg, accept, click, () =>
      expect(pairing).toContainText(PAIRING_TEXT.linked),
    );
    expect(sent.length, `commands of a double-click ${state}`).toBeGreaterThan(0);
    expect(
      sent.filter((type) => type !== 'AcceptPair'),
      `other commands of a double-click ${state}`,
    ).toEqual([]);
    await expect(pairing).toContainText(PAIRING_TEXT.linked);
    await expect(reg.lineQuantity(coffee)).toHaveText(String(coffee.sampleQuantity));

    server.services.pairing.callEnded(caller);
    await expect(pairing).not.toContainText(PAIRING_TEXT.linked);
  }
});

/*
 * The words that keep the room
 */

test(`[T16] a screen reader is given one wording of the marker and of the card's status, before and after ${CHECK}: the wording that only keeps the room is not in Chromium's own accessibility tree`, async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { viewport: SMALLEST.size } });
  const lane = await reg.startLane('sample');
  await linkCall(reg, server);
  const { item, proposal } = QUANTITY;
  const { card } = await newCard(reg, server, lane, item, proposal);

  const expectOnly = async (status: string, other: string): Promise<void> => {
    await framesDrawn(reg.page);
    const tree = await exposedTree(reg.page);
    const requests = exposedAs(tree, 'region').filter(({ name }) => name === 'Requests');
    expect(requests, 'the Requests section').toHaveLength(1);
    const section = requests.map(exposedText).join('');
    const cards = requests.flatMap((region) => exposedAs(region, 'listitem')).map(exposedText);
    expect(cards, 'the cards').toHaveLength(1);
    const times = (text: string, words: string) =>
      text.toLowerCase().split(words.toLowerCase()).length - 1;

    const marker = `Unresolved request: ${item.label}. Change the quantity from 2 to 1.`;
    expect(times(section, 'Unresolved request:'), 'markers').toBe(1);
    expect(times(section, `${marker} ${status}`), 'the marker with its status').toBe(1);
    expect(times(cards.join(''), status), 'the status on the card').toBe(1);
    // Once in the marker and once on the card, and no third time.
    expect(times(section, status), 'the status in the section').toBe(2);
    expect(times(section, other), 'the other wording').toBe(0);
  };

  await expectOnly(CARD_STATUS.delivered, CHECKING);
  await reg.cardButton(card, CHECK).click();
  await expect(reg.cardStatus(card)).toHaveText(CHECKING);
  await expectOnly(CHECKING, CARD_STATUS.delivered);
});
