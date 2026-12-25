import type { Locator, Page } from '@playwright/test';

import {
  CATALOG,
  ITEMS,
  SAMPLE_ITEMS,
  expect,
  test,
  type RegisterPage,
  type ServerSide,
} from '../register/fixtures.js';
import { expectAccessible, newCard, pressWithKeyboard, withdraw } from './support.js';

/*
 * What axe does not check, on a register with a closed card, an open card and a pending caller
 * (docs/TEST_PLAN.md T16; docs/TRD.md section 12): reflow on a narrow screen, larger and more
 * widely spaced text, reduced motion, forced colours, target size, the heading outline and named
 * regions, and the browser's message on a quantity field that holds no whole number from 0 to 99.
 */

test.describe.configure({ mode: 'parallel' });

/** The smallest target WCAG 2.2 AA asks for, in CSS pixels. */
const MIN_TARGET = 24;

interface BusyRegister {
  readonly closed: Locator;
  readonly open: Locator;
}

/** A sample lane with a withdrawn removal card, an open rice card and a caller to accept. */
async function busyRegister(reg: RegisterPage, server: ServerSide): Promise<BusyRegister> {
  const lane = await reg.startLane('sample');
  const removal = await newCard(reg, server, lane, ITEMS.bread, { kind: 'remove' });
  await withdraw(server, removal.created);
  await expect(reg.cardStatus(removal.card)).toHaveText(/withdrawn/i);
  const review = await newCard(reg, server, lane, ITEMS.rice, { kind: 'discountReview' });
  server.pendingCaller(await reg.issueCode());
  await expect(
    reg.section('Pairing').getByRole('button', { name: 'Accept caller', exact: true }),
  ).toBeVisible();
  return { closed: removal.card, open: review.card };
}

/** What the page shows cut off, on top of another control or past its sides. */
interface Layout {
  /** How far the document scrolls sideways, in CSS pixels. */
  readonly sideways: number;
  /** Elements that hide part of their own content. */
  readonly clipped: readonly string[];
  /** Controls that cover part of another control. */
  readonly overlapping: readonly string[];
  /** Controls that reach past the left or right side of the document. */
  readonly outside: readonly string[];
  /** Controls smaller than the given size either way. */
  readonly small: readonly string[];
  /** How many controls were looked at. */
  readonly controls: number;
}

function readLayout(minTarget: number): Layout {
  const root = document.documentElement;
  const name = (element: Element): string =>
    `${element.tagName.toLowerCase()} "${(element.textContent ?? '').trim().slice(0, 40)}"`;
  const hidden = (element: Element): boolean =>
    element.closest('.visually-hidden') !== null || !element.checkVisibility();
  const clipped = Array.from(document.body.querySelectorAll('*'))
    .filter((element) => !hidden(element))
    .filter((element) => {
      const style = getComputedStyle(element);
      const cuts = (value: string) => value === 'hidden' || value === 'clip';
      return (
        (cuts(style.overflowX) && element.scrollWidth > element.clientWidth + 1) ||
        (cuts(style.overflowY) && element.scrollHeight > element.clientHeight + 1)
      );
    })
    .map(name);
  const controls = Array.from(
    document.querySelectorAll<HTMLElement>('main button, main input'),
  ).filter((element) => !hidden(element));
  const boxes = controls.map((element) => element.getBoundingClientRect());
  const overlapping: string[] = [];
  boxes.forEach((box, first) => {
    boxes.forEach((other, second) => {
      const across = Math.min(box.right, other.right) - Math.max(box.left, other.left);
      const down = Math.min(box.bottom, other.bottom) - Math.max(box.top, other.top);
      const [one, two] = [controls[first], controls[second]];
      if (first < second && across > 1 && down > 1 && one !== undefined && two !== undefined) {
        overlapping.push(`${name(one)} and ${name(two)}`);
      }
    });
  });
  const outside = controls
    .filter((_, index) => {
      const box = boxes[index];
      return box !== undefined && (box.left < -0.5 || box.right > root.scrollWidth + 0.5);
    })
    .map(name);
  const small = controls
    .filter((_, index) => {
      const box = boxes[index];
      return box !== undefined && (box.width < minTarget || box.height < minTarget);
    })
    .map(name);
  return {
    sideways: root.scrollWidth - root.clientWidth,
    clipped,
    overlapping,
    outside,
    small,
    controls: controls.length,
  };
}

async function layoutOf(page: Page): Promise<Layout> {
  return page.evaluate(readLayout, MIN_TARGET);
}

/**
 * Tabs from the skip link once for every control that is on, and returns how many different
 * controls had focus while in view.
 */
async function tabThrough(reg: RegisterPage): Promise<{ reached: number; on: number }> {
  const on = await reg.page.locator('main button:enabled, main input:enabled').count();
  await reg.page.getByRole('link', { name: 'Skip to main content' }).focus();
  const reached = new Set<number>();
  for (let press = 0; press < on; press += 1) {
    await reg.page.keyboard.press('Tab');
    const index = await reg.page.evaluate(() => {
      const element = document.activeElement;
      if (element === null) return -1;
      const box = element.getBoundingClientRect();
      const inView = box.bottom > 0 && box.top < window.innerHeight;
      const all = Array.from(document.querySelectorAll('main button, main input'));
      return inView ? all.indexOf(element) : -1;
    });
    if (index >= 0) reached.add(index);
  }
  return { reached: reached.size, on };
}

/** Adds a style sheet of the reader's own to the page, as a browser setting or an add-on would. */
async function addReaderStyle(page: Page, css: string): Promise<void> {
  await page.evaluate((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  }, css);
}

const bodyFontSize = (page: Page): Promise<number> =>
  page.evaluate(() => Number.parseFloat(getComputedStyle(document.body).fontSize));

test('[T16] at 320 CSS pixels wide a busy register needs no sideways scrolling, cuts off and overlaps nothing, keeps its table and 24 pixel targets, works by keyboard and has no axe violation', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { viewport: { width: 320, height: 640 } } });
  const { open } = await busyRegister(reg, server);
  expect(await reg.page.evaluate(() => document.documentElement.clientWidth)).toBe(320);

  const layout = await layoutOf(reg.page);
  expect(layout.controls).toBeGreaterThan(20);
  expect(layout).toMatchObject({
    sideways: 0,
    clipped: [],
    overlapping: [],
    outside: [],
    small: [],
  });

  // The table is drawn as blocks here, and assistive technology still has its rows and names.
  for (const item of SAMPLE_ITEMS) {
    await expect(reg.basketRow(item)).toHaveCount(1);
    expect(await reg.basketRow(item).ariaSnapshot()).toMatch(/Unit price: ?₹/);
  }
  await expect(open.getByRole('button')).toHaveCount(4);
  const tabbed = await tabThrough(reg);
  expect(tabbed.reached, 'controls that had focus in view').toBe(tabbed.on);
  await expectAccessible(reg, 'a busy register on a narrow screen');
});

test('[T16] with text at twice its size, and again with wider text spacing, a busy register cuts off and overlaps nothing and every control is still reached by Tab', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await busyRegister(reg, server);
  const before = await bodyFontSize(reg.page);

  await addReaderStyle(reg.page, 'html { font-size: 200% !important; }');
  expect(await bodyFontSize(reg.page), 'the text is at twice its size').toBeCloseTo(2 * before);
  expect(await layoutOf(reg.page)).toMatchObject({ clipped: [], overlapping: [], outside: [] });
  let tabbed = await tabThrough(reg);
  expect(tabbed.on).toBeGreaterThan(20);
  expect(tabbed.reached, 'controls that had focus in view').toBe(tabbed.on);

  // The spacing values of WCAG 2.2 success criterion 1.4.12.
  await addReaderStyle(
    reg.page,
    '* { line-height: 1.5 !important; letter-spacing: 0.12em !important; ' +
      'word-spacing: 0.16em !important; } p { margin-bottom: 2em !important; }',
  );
  expect(
    await reg.page.evaluate(() => getComputedStyle(document.body).letterSpacing),
    'the wider spacing is in force',
  ).not.toBe('normal');
  expect(await layoutOf(reg.page)).toMatchObject({ clipped: [], overlapping: [], outside: [] });
  tabbed = await tabThrough(reg);
  expect(tabbed.reached, 'controls that had focus in view').toBe(tabbed.on);
});

test('[T16] with reduced motion asked for, nothing on a busy register moves or fades', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { reducedMotion: 'reduce' } });
  await busyRegister(reg, server);
  expect(
    await reg.page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches),
  ).toBe(true);
  const moving = await reg.page.evaluate(() => {
    const found: string[] = [];
    const all = Array.from(document.querySelectorAll('*'));
    for (const element of all) {
      for (const pseudo of [null, '::before', '::after']) {
        const style = getComputedStyle(element, pseudo);
        const still = (list: string) => list.split(',').every((each) => each.trim() === '0s');
        if (style.animationName !== 'none' || !still(style.transitionDuration)) {
          found.push(`${element.tagName.toLowerCase()} ${element.className} ${pseudo ?? ''}`);
        }
      }
    }
    return { elements: all.length, found, running: document.getAnimations().length };
  });
  expect(moving.elements).toBeGreaterThan(50);
  expect(moving.found).toEqual([]);
  expect(moving.running).toBe(0);
});

test('[T16] with forced colours, open and closed cards, controls that are on and off and the focused control still differ by their lines', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister({ contextOptions: { forcedColors: 'active' } });
  const { open, closed } = await busyRegister(reg, server);
  expect(await reg.page.evaluate(() => matchMedia('(forced-colors: active)').matches)).toBe(true);

  const border = (target: Locator) =>
    target.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.borderTopStyle, width: Number.parseFloat(style.borderTopWidth) };
    });
  const openBorder = await border(open);
  const closedBorder = await border(closed);
  expect(openBorder.style).toBe('solid');
  expect(closedBorder.style).toBe('dashed');
  expect(openBorder.width).toBeGreaterThan(closedBorder.width);

  expect((await border(reg.cardButton(open, 'Decline'))).style).toBe('solid');
  expect((await border(reg.cardButton(closed, 'Decline'))).style).toBe('dashed');

  for (const target of [
    reg.scanButton(ITEMS.tea),
    reg.quantityField(ITEMS.tea),
    reg.cardButton(open, 'Decline'),
    reg.chimeCheckbox(),
  ]) {
    await reg.tabFromTopTo(target);
    const outline = await target.evaluate((element) => {
      const style = getComputedStyle(element);
      return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
    });
    expect(outline.style, 'the focused control has an outline').toBe('solid');
    expect(outline.width).toBeGreaterThanOrEqual(2);
  }
});

test('[T16] with cards shown, the headings give one outline with no level left out, each of the eight sections is a named region and the basket table has its name', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  await busyRegister(reg, server);
  const outline = await reg.page
    .locator('h1, h2, h3, h4, h5, h6')
    .evaluateAll((headings) =>
      headings.map((each) => `${each.tagName.toLowerCase()} ${each.textContent ?? ''}`),
    );
  expect(outline).toEqual([
    'h1 Hear My Cart register',
    'h2 Lane',
    'h2 Pairing',
    'h2 Catalog',
    'h2 Basket',
    'h2 Discounts',
    'h2 Total',
    'h2 Requests',
    `h3 ${ITEMS.bread.label}`,
    `h3 ${ITEMS.rice.label}`,
    'h2 Checkout',
  ]);
  await expect(reg.page.getByRole('region')).toHaveCount(8);
  await expect(reg.section('Basket').getByRole('table')).toHaveAccessibleName(
    'Items in the basket',
  );
  await expect(reg.section('Catalog').getByRole('listitem')).toHaveCount(CATALOG.length);
});

test('[T16] a quantity field that holds no whole number from 0 to 99 sends nothing, takes focus and carries the browser message, and axe finds no violation', async ({
  openRegister,
}) => {
  const reg = await openRegister();
  await reg.startLane('sample');
  const field = reg.quantityField(ITEMS.tea);
  await field.evaluate((element) => {
    element.addEventListener('invalid', () => {
      element.dataset.refusals = String(Number(element.dataset.refusals ?? '0') + 1);
    });
  });
  const mark = reg.frames.mark();
  let refusals = 0;
  for (const [typed, flaw] of [
    ['100', 'rangeOverflow'],
    ['', 'valueMissing'],
    ['1.5', 'stepMismatch'],
  ] as const) {
    await reg.tabFromTopTo(field);
    await reg.page.keyboard.press('ControlOrMeta+A');
    await reg.page.keyboard.press('Delete');
    await reg.page.keyboard.type(typed);
    await reg.tabTo(reg.setQuantityButton(ITEMS.tea));
    await reg.page.keyboard.press('Enter');
    refusals += 1;
    await expect(field).toHaveAttribute('data-refusals', String(refusals));
    await expect(field).toBeFocused();
    const state = await field.evaluate((element: HTMLInputElement, key) => {
      return { flawed: element.validity[key], message: element.validationMessage };
    }, flaw);
    expect(state.flawed, `"${typed}" is refused as ${flaw}`).toBe(true);
    expect(state.message).not.toBe('');
    await expectAccessible(reg, `a quantity field holding "${typed}"`);
  }
  await reg.sync();
  expect(reg.frames.commandsOf('SetQuantity', mark)).toEqual([]);

  await pressWithKeyboard(reg, field);
  await reg.page.keyboard.press('ControlOrMeta+A');
  await reg.page.keyboard.type('3');
  await reg.page.keyboard.press('Enter');
  await expect(reg.lineQuantity(ITEMS.tea)).toHaveText('3');
});
