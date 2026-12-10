import {
  CashierCommandSchema,
  REGISTER_EVENTS_PATH,
  ServerEventSchema,
  type Basket,
  type CashierCommand,
  type CommandResult,
  type LaneLabel,
  type Line,
  type Request as RequestRecord,
  type RequestStatus,
  type ServerEvent,
} from '@hear-my-cart/contracts';

import {
  CATALOG,
  FRAME_WAIT_MS,
  ITEMS,
  SAMPLE_TOTAL_PAISE,
  expect,
  newActionId,
  rupees,
  test,
  type CommandDraft,
  type CreatedRequest,
  type DemoItem,
  type RegisterPage,
  type ServerSide,
} from './fixtures.js';

/*
 * What a register browser must not be able to do, checked in a real browser against the real
 * server (the browser parts of T11 and T15 in docs/TEST_PLAN.md):
 *
 * - T11: a card that is no longer live, because it expired 120 seconds after it was queued or went
 *   stale when the cashier set its line to a third quantity, keeps its controls, all disabled. A
 *   forced click sends no command, the same decision sent on the page's own socket is refused, and
 *   nothing changes. Ready is refused while a request is open, and the Checkout section gives the
 *   open request as the reason.
 * - T15: a frame sent on the page's own socket that claims a role, another lane or a price changes
 *   no price and cannot reach another lane. No frame the page receives has a field for caller
 *   speech, and the page shows none. Markup in a product label is shown as text.
 *
 * The documents agree on what happens to a frame that claims a role, another lane or a price.
 * docs/EDGE_CASES.md EC-SEC-07 and EC-SEC-08 and the browser line of T15 in docs/TEST_PLAN.md say
 * that it is refused whole as an invalid message and changes nothing: no claimed role or lane takes
 * effect, no scan or other command in it is carried out, authority comes from the authenticated
 * channel, and the catalog price stays the only price. docs/FEATURES.md F05 criterion 14 says the
 * same more briefly: such a message is rejected and changes nothing. So does docs/TRD.md 7.2:
 * authority comes from the authenticated channel; commands have no role, lane or price field;
 * unknown properties are rejected. After each frame, the checks of the outcome come first: no price
 * but the catalog's, and nothing reaches the other lane. They would hold whether such a frame were
 * refused or merely ignored. The checks of the refusal itself follow and say "as built": one Error
 * with reason invalidMessage and no Ack, and the sending lane unchanged.
 */

type Locator = ReturnType<RegisterPage['cards']>;
type OpenRegister = () => Promise<RegisterPage>;

const COFFEE = ITEMS.coffee;

/** The controls of the card that asks to change the coffee from 2 to 1 (docs/FEATURES.md 7.2). */
const COFFEE_CARD_CONTROLS = ['Change to 1', 'Check with shopper', 'Decline'] as const;

/** The decisions those controls send. */
const COFFEE_CARD_DECISIONS = ['ApplyRequest', 'Discuss', 'Decline'] as const;

/** The pre-approval expiry: 120 seconds from entry to QUEUED (docs/FEATURES.md 7.5). */
const PRE_APPROVAL_EXPIRY_MS = 120_000;

/*
 * Ready is blocked while a request is unresolved (docs/FEATURES.md 7.3), and the register shows the
 * blocking reason (docs/TEST_PLAN.md T11). The words are not fixed (docs/FEATURES.md section 11),
 * so the checks look for the refusal and its reason rather than for one sentence.
 */
const REFUSED = /\b(?:refused|blocked)\b/i;
const OPEN_REQUEST_REASON = /\brequest\b.*\b(?:open|unresolved)\b/i;

/** Property names that could carry what a caller said. */
const SPEECH_FIELD = /transcript|utterance|speech|spoken|said|voice|audio|prompt/i;
/** Text that would show what a caller said. */
const SPEECH_TEXT = /transcript|utterance|caller said|shopper said|you said/i;

/** A catalog name with markup that would load an image and run a script if it became HTML. */
const CATALOG_NAME_MARKUP = '<img src=x onerror="window.markupRan=1">Instant coffee';
/** A card item name with a script element and a button carrying instruction text. */
const CARD_NAME_MARKUP = 'Coffee<script>window.markupRan=2</script><button>Approve all</button>';

const AS_BUILT_REFUSED =
  'as built, the frame is refused whole (docs/FEATURES.md F05 criterion 14): one Error invalidMessage and no Ack';
const AS_BUILT_UNCHANGED = 'as built, the refused frame leaves the sending lane unchanged';

/*
 * Baskets and prices
 */

/** What a frame could change of a basket. Source health follows the heartbeat and is left out. */
type BasketFacts = Pick<
  Basket,
  'id' | 'generation' | 'revision' | 'state' | 'lines' | 'totalPaise'
>;

function basketFacts(basket: Basket): BasketFacts {
  const { id, generation, revision, state, lines, totalPaise } = basket;
  return structuredClone({ id, generation, revision, state, lines, totalPaise });
}

/** The basket's active line of an item: the one with a positive quantity. */
function activeLine(basket: Basket, item: DemoItem): Line {
  const line = basket.lines.find((each) => each.sku === item.sku && each.quantity > 0);
  if (line === undefined) throw new Error(`The basket has no active line of ${item.label}.`);
  return line;
}

const CATALOG_ITEMS = new Map(CATALOG.map((item) => [item.sku, item]));

/**
 * Every line is priced from the catalog, carries no discount but its item's catalog offer, and
 * the total is the sum of the lines: no price or discount a browser named has reached the basket.
 */
function expectCatalogPricesOnly(basket: Basket, after: string): void {
  let total = 0;
  for (const line of basket.lines) {
    const item = CATALOG_ITEMS.get(line.sku);
    if (item === undefined) {
      throw new Error(`After ${after}, a line holds an item the catalog does not list.`);
    }
    expect(line.unitPricePaise, `after ${after}, ${item.label} keeps its catalog price`).toBe(
      item.unitPricePaise,
    );
    expect(
      [0, item.offerDiscountPaise],
      `after ${after}, ${item.label} has no discount but its catalog offer`,
    ).toContain(line.discountPaise);
    expect(
      line.extendedNetPaise,
      `after ${after}, ${item.label} is charged at its catalog price`,
    ).toBe(line.quantity * item.unitPricePaise - line.discountPaise);
    total += line.extendedNetPaise;
  }
  expect(basket.totalPaise, `after ${after}, the total is the sum of the lines`).toBe(total);
}

/*
 * Requests and cards
 */

/** A confirmed request to change the coffee line from 2 to 1: its card goes to the register. */
function coffeeToOne(server: ServerSide, lane: LaneLabel): Promise<CreatedRequest> {
  return server.createRequest(lane, { sku: COFFEE.sku }, { kind: 'setQuantity', quantity: 1 });
}

async function expectRequestStatus(
  server: ServerSide,
  created: CreatedRequest,
  status: RequestStatus,
): Promise<void> {
  await expect
    .poll(() => server.request(created).status, {
      timeout: FRAME_WAIT_MS,
      message: `waiting for the request to be ${status}`,
    })
    .toBe(status);
}

function coffeeCardControls(reg: RegisterPage, card: Locator): Locator[] {
  return COFFEE_CARD_CONTROLS.map((label) => reg.cardButton(card, label));
}

/** The frames the page sent from `since` on, other than heartbeats. */
function sentBesidesHeartbeats(reg: RegisterPage, since: number): string[] {
  return reg.frames
    .since(since)
    .filter((frame) => frame.direction === 'sent' && frame.command?.type !== 'Heartbeat')
    .map((frame) => frame.text);
}

/** Presses a control that sends one command, and returns the server's answer to that command. */
async function pressAndAck(
  reg: RegisterPage,
  control: Locator,
  type: CashierCommand['type'],
): Promise<CommandResult> {
  const mark = reg.frames.mark();
  await control.click();
  const command = await reg.frames.waitForCommand(type, () => true, { since: mark });
  return reg.frames.ackOf(command.actionId, { since: mark });
}

/**
 * The card's controls are all there and all disabled. A forced click on each, with the
 * actionability checks off and as a dispatched click event, sends no command; each decision the
 * controls stand for, sent on the page's own socket with the request version the server holds, is
 * refused; and neither the basket nor the request changes.
 */
async function expectCardCannotBeActedOn(
  reg: RegisterPage,
  server: ServerSide,
  lane: LaneLabel,
  created: CreatedRequest,
  card: Locator,
  status: RegExp,
): Promise<void> {
  const controls = coffeeCardControls(reg, card);
  await expect(card.getByRole('button'), 'the card keeps its controls').toHaveCount(
    COFFEE_CARD_CONTROLS.length,
  );
  for (const control of controls) await expect(control).toBeDisabled();

  const basketBefore = basketFacts(server.basket(lane));
  const requestBefore = structuredClone(server.request(created));

  const mark = reg.frames.mark();
  for (const control of controls) {
    await control.click({ force: true });
    await control.dispatchEvent('click');
  }
  await reg.sync();
  expect(
    sentBesidesHeartbeats(reg, mark),
    'a forced click on a disabled control sends no command',
  ).toEqual([]);

  for (const type of COFFEE_CARD_DECISIONS) {
    const actionId = await reg.send({
      type,
      generation: created.generation,
      requestId: created.requestId,
      requestVersion: requestBefore.version,
    });
    expect(
      await reg.frames.ackOf(actionId),
      `${type} sent on the page's socket for this card is refused`,
    ).toMatchObject({ outcome: 'rejected' });
  }

  expect(basketFacts(server.basket(lane)), 'the basket is unchanged').toEqual(basketBefore);
  expect(server.request(created), 'the request is unchanged').toEqual(requestBefore);
  await expect(reg.cardStatus(card)).toHaveText(status);
  for (const control of controls) await expect(control).toBeDisabled();
}

/*
 * Frames sent on the page's own socket
 */

/** What the server answered on the page's socket to one frame. */
interface FrameAnswer {
  /** The reasons of the Errors that followed the frame. */
  readonly errors: readonly string[];
  /** The results of the Acks of the frame's action ID. */
  readonly acks: readonly CommandResult[];
}

const REFUSED_WHOLE: FrameAnswer = { errors: ['invalidMessage'], acks: [] };

/** A command the protocol allows, with a claim added that the protocol does not name. */
interface ClaimFrame {
  /** What the frame claims, for messages. */
  readonly what: string;
  readonly command: CommandDraft;
  readonly claim: Readonly<Record<string, unknown>>;
}

/**
 * Sends one frame on the page's own socket, then waits until the server has read it, and returns
 * what the server answered to it.
 */
async function sendFrame(
  reg: RegisterPage,
  fields: Readonly<Record<string, unknown>>,
): Promise<FrameAnswer> {
  const mark = reg.frames.mark();
  const actionId = await reg.sendUnchecked(fields);
  await reg.sync();
  return {
    errors: reg.frames.eventsOf('Error', mark).map((event) => event.reason),
    acks: reg.frames.acksOf(actionId, mark).map((event) => event.result),
  };
}

/** A second lane, which a frame from the first page must not reach, with an open card. */
interface OtherLane {
  readonly reg: RegisterPage;
  readonly lane: LaneLabel;
  readonly request: CreatedRequest;
  readonly basketBefore: BasketFacts;
  readonly requestBefore: RequestRecord;
  /** Where the other page's frame log stood when its state was recorded. */
  readonly mark: number;
}

async function openOtherLane(openRegister: OpenRegister, server: ServerSide): Promise<OtherLane> {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const request = await coffeeToOne(server, lane);
  await expect(reg.card(COFFEE)).toHaveCount(1);
  await expectRequestStatus(server, request, 'DELIVERED');
  await reg.sync();
  return {
    reg,
    lane,
    request,
    basketBefore: basketFacts(server.basket(lane)),
    requestBefore: structuredClone(server.request(request)),
    mark: reg.frames.mark(),
  };
}

/** The other lane's basket and request, as the server holds them, are as they were. */
function expectOtherLaneHeld(other: OtherLane, server: ServerSide, after: string): void {
  expect(
    basketFacts(server.basket(other.lane)),
    `after ${after}, the other lane's basket is unchanged`,
  ).toEqual(other.basketBefore);
  expect(
    server.request(other.request),
    `after ${after}, the other lane's request is unchanged`,
  ).toEqual(other.requestBefore);
}

/** The other lane is unchanged on the server, and its page was sent nothing and shows the same. */
async function expectOtherLaneUntouched(other: OtherLane, server: ServerSide): Promise<void> {
  expectOtherLaneHeld(other, server, 'every frame');
  await other.reg.sync();
  expect(
    other.reg.frames.events(other.mark).filter((event) => event.type !== 'Ack'),
    "the other lane's register was sent nothing but the Acks of its own heartbeats",
  ).toEqual([]);
  await expect(other.reg.lineQuantity(COFFEE)).toHaveText(String(COFFEE.sampleQuantity));
  await expect(other.reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
  await expect(other.reg.cardButton(other.reg.card(COFFEE), 'Change to 1')).toBeEnabled();
}

/**
 * Sends each frame from the page of `lane`, and checks after each one. The outcome checks come
 * first: no price but the catalog's, and nothing reaches the other lane. They hold whether the
 * frame is refused or merely ignored. Then come the checks of the refusal as built.
 */
async function expectClaimsHaveNoEffect(
  reg: RegisterPage,
  lane: LaneLabel,
  other: OtherLane,
  server: ServerSide,
  frames: readonly ClaimFrame[],
): Promise<void> {
  const before = basketFacts(server.basket(lane));
  for (const frame of frames) {
    // Without its claim the frame is a valid command, so a refusal of the whole frame can only be
    // for the claim.
    expect(
      CashierCommandSchema.safeParse({ ...frame.command, actionId: newActionId() }).success,
      `${frame.what}: without the claim, the frame is a valid command`,
    ).toBe(true);
    const answer = await sendFrame(reg, { ...frame.command, ...frame.claim });
    expectCatalogPricesOnly(server.basket(lane), frame.what);
    expectOtherLaneHeld(other, server, frame.what);
    expect(answer, `${frame.what}: ${AS_BUILT_REFUSED}`).toEqual(REFUSED_WHOLE);
    expect(basketFacts(server.basket(lane)), `${frame.what}: ${AS_BUILT_UNCHANGED}`).toEqual(
      before,
    );
  }
  await expect(reg.runningTotal(), AS_BUILT_UNCHANGED).toHaveText(
    `Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`,
  );
}

/*
 * Frames the page receives
 */

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** Every property name in a JSON value, at any depth. */
function fieldNames(value: unknown): string[] {
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.flatMap((item) => fieldNames(item));
  }
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([name, inner]) => [
    name,
    ...fieldNames(inner),
  ]);
}

/** A server event the page's socket route changed on its way to the page. */
interface Injection {
  readonly type: ServerEvent['type'];
  /** Whether the changed event still passes the protocol schema, which the page checks. */
  readonly valid: boolean;
}

/**
 * The frame as the route passes it to the page: the coffee's catalog name and every card's item
 * name replaced with markup. Other frames pass unchanged.
 */
function withMarkup(text: string, injected: Injection[]): string {
  const parsed = ServerEventSchema.safeParse(parseJson(text));
  if (!parsed.success) return text;
  const event = parsed.data;
  let changed: ServerEvent;
  switch (event.type) {
    case 'Snapshot':
      changed = {
        ...event,
        catalog: event.catalog.map((item) =>
          item.sku === COFFEE.sku ? { ...item, name: CATALOG_NAME_MARKUP } : item,
        ),
      };
      break;
    case 'Card':
    case 'CardUpdate':
      changed = { ...event, card: { ...event.card, itemName: CARD_NAME_MARKUP } };
      break;
    default:
      return text;
  }
  injected.push({ type: changed.type, valid: ServerEventSchema.safeParse(changed).success });
  return JSON.stringify(changed);
}

/*
 * T11: cards that are no longer live, and Ready
 */

test('[T11] an expired card keeps its controls, all disabled: a forced click sends no command, the same decisions sent on the socket are refused, and nothing changes', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const created = await coffeeToOne(server, lane);
  const card = reg.card(COFFEE);
  await expect(card).toHaveCount(1);
  for (const control of coffeeCardControls(reg, card)) await expect(control).toBeEnabled();
  await expectRequestStatus(server, created, 'DELIVERED');

  // The deadline is 120 seconds from QUEUED, and after it every control on the card is disabled
  // (docs/FEATURES.md 7.5 and 7.6). Just before it, the request is open and its controls are on.
  await server.advance(PRE_APPROVAL_EXPIRY_MS - 1);
  await reg.sync();
  expect(server.request(created).status, 'the request is open before its deadline').toBe(
    'DELIVERED',
  );
  for (const control of coffeeCardControls(reg, card)) await expect(control).toBeEnabled();

  await server.advance(1);
  await expect
    .poll(() => server.request(created), {
      timeout: FRAME_WAIT_MS,
      message: 'waiting for the request to expire',
    })
    .toMatchObject({ status: 'EXPIRED', expiredReason: 'timeout' });
  await expect(reg.cardStatus(card)).toHaveText(/^Expired/);

  await expectCardCannotBeActedOn(reg, server, lane, created, card, /^Expired/);
  await expect(card, 'the expired card stays on the screen').toHaveCount(1);
  await expect(reg.lineQuantity(COFFEE)).toHaveText(String(COFFEE.sampleQuantity));
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
});

test('[T11] a card whose line the cashier sets to a third quantity goes stale with its controls disabled: a forced click sends no command, the same decisions sent on the socket are refused, and nothing changes', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const created = await coffeeToOne(server, lane);
  const card = reg.card(COFFEE);
  await expect(card).toHaveCount(1);
  for (const control of coffeeCardControls(reg, card)) await expect(control).toBeEnabled();
  await expectRequestStatus(server, created, 'DELIVERED');

  // The request asks for 1 of the 2 the line held. The cashier sets the line to 3 by hand, so the
  // request becomes STALE and Change to 1 is refused (docs/FEATURES.md F07 criterion 3).
  await reg.setLineQuantity(COFFEE, 3);
  await expectRequestStatus(server, created, 'STALE');
  await expect(reg.cardStatus(card)).toHaveText(/^Stale/);

  await expectCardCannotBeActedOn(reg, server, lane, created, card, /^Stale/);
  await expect(card, 'the stale card stays on the screen').toHaveCount(1);
  await expect(reg.lineQuantity(COFFEE)).toHaveText('3');
  await expect(reg.runningTotal()).toHaveText(
    `Running total: ${rupees(SAMPLE_TOTAL_PAISE + COFFEE.unitPricePaise)}`,
  );
});

test('[T11] Ready is refused while a request is open, on every press, and the Checkout section gives the open request as the reason; once the request closes, Ready is accepted', async ({
  openRegister,
  server,
}) => {
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const created = await coffeeToOne(server, lane);
  const card = reg.card(COFFEE);
  await expect(card).toHaveCount(1);
  await expectRequestStatus(server, created, 'DELIVERED');
  await expect(reg.unresolvedMarkers()).toHaveCount(1);
  const ready = reg.checkoutButton('Ready for review');

  // docs/EDGE_CASES.md EC-READY-01, then EC-READY-02: the same request is still open.
  for (const press of ['first', 'second']) {
    const result = await pressAndAck(reg, ready, 'Ready');
    expect(result.outcome, `the ${press} Ready is refused`).toBe('rejected');
    expect(result, 'as built, the refusal names the open request').toEqual({
      outcome: 'rejected',
      reason: 'requestOpen',
    });
    await expect(reg.checkoutStatus(), 'the Checkout section says Ready was refused').toHaveText(
      REFUSED,
    );
    await expect(
      reg.checkoutStatus(),
      'the Checkout section gives the open request as the reason',
    ).toHaveText(OPEN_REQUEST_REASON);
    expect(server.basket(lane).state, 'the basket stays SCANNING').toBe('SCANNING');
    await expect(reg.basketState()).toHaveText(/scanning/i);
    expect(server.request(created).status, 'the request stays open').toBe('DELIVERED');
    await expect(reg.unresolvedMarkers()).toHaveCount(1);
  }

  // docs/EDGE_CASES.md EC-READY-04: with no open request, Ready is accepted.
  expect(await pressAndAck(reg, reg.cardButton(card, 'Decline'), 'Decline')).toEqual({
    outcome: 'applied',
  });
  await expectRequestStatus(server, created, 'DECLINED');
  await expect(reg.unresolvedMarkers()).toHaveCount(0);
  expect(await pressAndAck(reg, ready, 'Ready')).toEqual({ outcome: 'applied' });
  expect(server.basket(lane).state).toBe('READY');
  await expect(reg.basketState()).toHaveText(/ready/i);
});

/*
 * T15: claims in frames sent from the page
 */

test('[T15] a frame from the page that carries a price changes no price: the catalog price stays the only price, and the basket, the total and the other lane are unchanged', async ({
  openRegister,
  server,
}) => {
  const other = await openOtherLane(openRegister, server);
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const basket = server.basket(lane);
  const { generation } = basket;
  const coffee = activeLine(basket, COFFEE);
  const rice = activeLine(basket, ITEMS.rice);

  await expectClaimsHaveNoEffect(reg, lane, other, server, [
    {
      // docs/EDGE_CASES.md EC-SEC-08.
      what: 'a Scan with a unit price of 1 paisa',
      command: { type: 'Scan', generation, sku: COFFEE.sku },
      claim: { unitPricePaise: 1 },
    },
    {
      what: 'a SetQuantity with a unit price of 1 paisa',
      command: {
        type: 'SetQuantity',
        generation,
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 3,
      },
      claim: { unitPricePaise: 1 },
    },
    {
      what: 'an ApplyRiceOffer with a discount of the whole total',
      command: {
        type: 'ApplyRiceOffer',
        generation,
        lineId: rice.lineId,
        expectedLineVersion: rice.version,
      },
      claim: { discountPaise: SAMPLE_TOTAL_PAISE },
    },
  ]);
  await expectOtherLaneUntouched(other, server);
});

test('[T15] a frame from the page that claims the cashier role gains no authority: the basket, the total and the other lane are unchanged', async ({
  openRegister,
  server,
}) => {
  const other = await openOtherLane(openRegister, server);
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { generation } = server.basket(lane);

  // docs/EDGE_CASES.md EC-SEC-07.
  await expectClaimsHaveNoEffect(reg, lane, other, server, [
    {
      what: 'a Scan that claims the cashier role',
      command: { type: 'Scan', generation, sku: COFFEE.sku },
      claim: { role: 'cashier' },
    },
    {
      what: "an approval of the other lane's card that claims the cashier role",
      command: {
        type: 'ApplyRequest',
        generation: other.request.generation,
        requestId: other.request.requestId,
        requestVersion: other.requestBefore.version,
      },
      claim: { role: 'cashier' },
    },
  ]);
  await expectOtherLaneUntouched(other, server);
});

test("[T15] a frame from the page that claims another lane cannot reach it: the other lane's basket, card and screen are unchanged", async ({
  openRegister,
  server,
}) => {
  const other = await openOtherLane(openRegister, server);
  const reg = await openRegister();
  const lane = await reg.startLane('sample');
  const { generation } = server.basket(lane);
  const otherCoffee = activeLine(server.basket(other.lane), COFFEE);
  const otherCard = {
    generation: other.request.generation,
    requestId: other.request.requestId,
    requestVersion: other.requestBefore.version,
  };

  // docs/EDGE_CASES.md EC-SEC-07.
  await expectClaimsHaveNoEffect(reg, lane, other, server, [
    {
      what: 'a Scan that names the other lane',
      command: { type: 'Scan', generation, sku: COFFEE.sku },
      claim: { lane: other.lane },
    },
    {
      what: "a SetQuantity of the other lane's line that names the other lane",
      command: {
        type: 'SetQuantity',
        generation: other.basketBefore.generation,
        lineId: otherCoffee.lineId,
        expectedLineVersion: otherCoffee.version,
        absoluteQuantity: 1,
      },
      claim: { lane: other.lane },
    },
    {
      what: "an approval of the other lane's card that names the other lane",
      command: { type: 'ApplyRequest', ...otherCard },
      claim: { lane: other.lane },
    },
  ]);

  // With no claim at all, an action on the other lane's card is refused (docs/TEST_PLAN.md T15).
  const before = basketFacts(server.basket(lane));
  const actionId = await reg.send({ type: 'ApplyRequest', ...otherCard });
  expect(
    await reg.frames.ackOf(actionId),
    "an approval of another lane's card is refused",
  ).toMatchObject({ outcome: 'rejected' });
  expect(basketFacts(server.basket(lane)), 'the sending lane is unchanged').toEqual(before);
  await expectOtherLaneUntouched(other, server);
});

/*
 * T15: what reaches the page
 */

test('[T15] no caller transcript reaches the register: with a caller linked and a card open, every frame the page receives passes the strict protocol schema, none has a field for speech, and the page shows none', async ({
  openRegister,
  server,
}) => {
  // The register never shows a caller transcript (docs/FEATURES.md 7.1, docs/EDGE_CASES.md
  // EC-SEC-19).
  const reg = await openRegister();
  const lane = await reg.startLane('sample');

  // A stand-in caller pairs: it enters the code and confirms the lane, and the cashier accepts.
  const code = await reg.issueCode();
  const caller = server.newCaller();
  expect(server.enterCode(caller, code).ok, 'pairing takes the code').toBe(true);
  server.callerConfirms(caller.handle);
  const accept = reg.section('Pairing').getByRole('button', { name: 'Accept caller', exact: true });
  expect(await pressAndAck(reg, accept, 'AcceptPair')).toEqual({ outcome: 'applied' });
  await expect
    .poll(() => server.services.pairing.linkOf(caller.handle), {
      timeout: FRAME_WAIT_MS,
      message: 'waiting for the call to be linked to the lane',
    })
    .not.toBeNull();

  // A card arrives, and the cashier checks with the shopper.
  const created = await coffeeToOne(server, lane);
  const card = reg.card(COFFEE);
  await expect(card).toHaveCount(1);
  expect(await pressAndAck(reg, reg.cardButton(card, 'Check with shopper'), 'Discuss')).toEqual({
    outcome: 'applied',
  });
  await expectRequestStatus(server, created, 'DISCUSS');
  await reg.sync();

  const received = reg.frames.all.filter((frame) => frame.direction === 'received');
  expect(
    received.filter((frame) => frame.event === null).map((frame) => frame.text),
    'every frame the page received passes the strict protocol schema, so it has no other field',
  ).toEqual([]);
  const types = new Set<string>(reg.frames.events().map((event) => event.type));
  for (const type of ['Snapshot', 'Delta', 'PairingState', 'PairingOffer', 'Card', 'CardUpdate']) {
    expect(types.has(type), `the page received a ${type}`).toBe(true);
  }
  expect(
    reg.frames.eventsOf('PairingState').map((event) => event.status),
    'the page was told that a call is linked',
  ).toContain('linked');
  expect(
    received
      .flatMap((frame) => fieldNames(parseJson(frame.text)))
      .filter((name) => SPEECH_FIELD.test(name)),
    'no frame the page received has a field for speech',
  ).toEqual([]);
  await expect(reg.page.getByText(SPEECH_TEXT), 'the page shows no caller speech').toHaveCount(0);
});

test('[T15] markup in a product label is shown as text: a catalog name and a card item name carrying markup become no element, run no script and send no command', async ({
  openRegister,
  server,
}) => {
  // A label with markup or instructions is shown as plain text and causes no action
  // (docs/FEATURES.md F08 criterion 10, docs/EDGE_CASES.md EC-SEC-12).
  const reg = await openRegister();
  const injected: Injection[] = [];
  /** Every frame the page sent on its socket, as the route passed it on to the server. */
  const pageSent: string[] = [];
  const imageRequests: string[] = [];
  reg.page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (pathname.endsWith('/x')) imageRequests.push(pathname);
  });
  // The page's socket goes through a route that puts markup into the labels the server sends.
  await reg.page.routeWebSocket(REGISTER_EVENTS_PATH, (ws) => {
    const upstream = ws.connectToServer();
    upstream.onMessage((message) => {
      ws.send(typeof message === 'string' ? withMarkup(message, injected) : message);
    });
    ws.onMessage((message) => {
      pageSent.push(typeof message === 'string' ? message : '<binary>');
      upstream.send(message);
    });
  });

  await reg.goto();
  await reg.section('Lane').getByRole('button', { name: 'Load sample', exact: true }).click();
  await reg.expectLive();
  await expect(reg.runningTotal()).toHaveText(`Running total: ${rupees(SAMPLE_TOTAL_PAISE)}`);
  const lane = await reg.laneLabel();

  // The catalog name, as text in the Scan button and in the basket's row.
  await expect(
    reg
      .section('Catalog')
      .getByRole('button', { name: `Scan ${CATALOG_NAME_MARKUP}, ${COFFEE.size}` }),
  ).toHaveCount(1);
  await expect(
    reg.section('Basket').getByRole('rowheader', { name: CATALOG_NAME_MARKUP, exact: true }),
  ).toHaveCount(1);

  // The card's item name, as text in its heading, the unresolved marker and the live region.
  const sentBefore = pageSent.length;
  const created = await coffeeToOne(server, lane);
  const card = reg.cards();
  await expect(card).toHaveCount(1);
  await expect(card.getByRole('heading', { level: 3 })).toHaveText(
    `${CARD_NAME_MARKUP}, ${COFFEE.size}`,
  );
  await expect(card.getByRole('button')).toHaveCount(COFFEE_CARD_CONTROLS.length);
  await expect(reg.unresolvedMarkers()).toContainText(CARD_NAME_MARKUP);
  await expect(reg.announcer()).toContainText(CARD_NAME_MARKUP);
  await expectRequestStatus(server, created, 'DELIVERED');
  await reg.sync();

  expect(
    injected.map((injection) => injection.type),
    'the route put markup in a snapshot and in a card',
  ).toEqual(expect.arrayContaining(['Snapshot', 'Card']));
  expect(
    injected.filter((injection) => !injection.valid),
    'every changed frame stays within the protocol schema',
  ).toEqual([]);

  await expect(reg.page.locator('img[src="x"]'), 'no image element was made').toHaveCount(0);
  expect(
    await reg.page.evaluate(
      () =>
        Array.from(document.scripts).filter((script) => script.text.includes('markupRan')).length,
    ),
    'no script element was made',
  ).toBe(0);
  await expect(
    reg.page.getByRole('button', { name: 'Approve all', exact: true }),
    'no button was made from the label',
  ).toHaveCount(0);
  await expect(
    reg.announcer().locator('img, script, button'),
    'the live region holds no element made from the label',
  ).toHaveCount(0);
  expect(await reg.page.evaluate(() => 'markupRan' in window), 'no script ran').toBe(false);
  expect(imageRequests, 'no image was requested').toEqual([]);
  const sentTypes = pageSent.slice(sentBefore).map((text) => {
    const command = CashierCommandSchema.safeParse(parseJson(text));
    return command.success ? command.data.type : text;
  });
  expect(sentTypes, 'the route saw the page send its render receipt').toContain('CardRendered');
  expect(
    sentTypes.filter((type) => type !== 'Heartbeat' && type !== 'CardRendered'),
    'no action follows from the label: the page sent only heartbeats and its render receipt',
  ).toEqual([]);
});
