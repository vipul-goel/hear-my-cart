/**
 * Seeded random inputs to reconcile: every open status and the closed ones, every kind of request,
 * the bound line below, at or above its expected version or missing, values that do and do not meet
 * the request, the same item under a new line ID, snapshots behind and past an applied revision,
 * live and stale sources (given with the snapshot and on the snapshot itself), baskets in each
 * state, other baskets and generations, and no record or a record of each outcome with every
 * rejection. Every verdict is checked against the rules below and every settlement is
 * handed to the requests reducer's `settle` for the same request. The inputs are the same on every
 * run.
 */
import {
  BASKET_STATES,
  FailedReasonSchema,
  RequestObservedLineSchema,
  VerifiedOriginSchema,
  isOpenRequestStatus,
  type Line,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COMMAND_REJECTIONS, classifyRejection } from '../commands/index.js';
import type { LedgerRecord } from '../executor/index.js';
import { createSeededRandom, type RandomSource } from '../kernel/index.js';
import { meetsRequest, type LineRequestEntry, type RequestBook } from '../requests/index.js';
import {
  BREAD,
  COFFEE,
  Driver,
  FACTS,
  RICE,
  RICE_OFFER_PAISE,
  SUBJECTS,
  TEA,
  driveTo,
  makeLine,
  specifiedEdge,
  type Subject,
} from '../requests/test-support.js';
import type { LifecycleEvent } from '../requests/transitions.js';
import { isObservedLine, reconcile, type ReconcileInput, type Verdict } from './index.js';
import {
  OTHER_BASKET_ID,
  appliedAt,
  basketWith,
  copyOf,
  lineAt,
  settleIn,
  subjectAt,
} from './test-support.js';

const INPUTS = 6_000;
const SEED = 20_261_208;
/** At most this many problems are kept per rule, so a broken rule reports briefly. */
const PROBLEMS_KEPT = 12;

const OPEN_STATUSES: readonly RequestStatus[] = [
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
  'APPROVED_PENDING',
  'UNCERTAIN',
];
const CLOSED_STATUSES: readonly RequestStatus[] = [
  'VERIFIED',
  'REVIEWED_NO_CHANGE',
  'DECLINED',
  'WITHDRAWN',
  'STALE',
  'EXPIRED',
  'FAILED',
];
const BEFORE_APPROVAL: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);
const AFTER_APPROVAL: ReadonlySet<RequestStatus> = new Set(['APPROVED_PENDING', 'UNCERTAIN']);

/** A rice line that already carried the offer when the review was asked for: no offer is left. */
const RICE_ALREADY_DISCOUNTED: Subject = {
  name: 'discountReview',
  line: lineAt(RICE, 1, 1, RICE_OFFER_PAISE),
  proposal: { kind: 'discountReview' },
  facts: FACTS.rice,
  meeting: null,
  conflicting: lineAt(RICE, 2, 2, RICE_OFFER_PAISE),
};

const KINDS: readonly (readonly [string, Subject])[] = [
  ['setQuantity', SUBJECTS.setQuantity],
  ['remove', SUBJECTS.remove],
  ['priceReview', SUBJECTS.priceReview],
  ['discountReview', SUBJECTS.discountReview],
  ['discountReviewWithoutOffer', SUBJECTS.discountReviewWithoutOffer],
  ['discountReviewAlreadyDiscounted', RICE_ALREADY_DISCOUNTED],
];
const EXPECTED_VERSIONS = [1, 2, 5];

const OTHER_ITEMS: readonly Line[] = [COFFEE, RICE, BREAD, TEA];
const QUANTITIES = [0, 1, 1, 2, 2, 3, 5, 99];
const DISCOUNTS = [0, 0, RICE_OFFER_PAISE, 1_000, 2_500];

const RULES = [
  'total',
  'unchanged',
  'deterministic',
  'shape',
  'evidence',
  'state',
  'revision',
  'verified',
  'stale',
  'origin',
  'failed',
  'ledgerUnread',
  'settle',
] as const;
type Rule = (typeof RULES)[number];

type Relation = 'below' | 'at' | 'above' | 'missing';
type Scope = 'same' | 'otherBasket' | 'otherGeneration';

/** A request in a status, with the book that holds it. */
interface Case {
  readonly kind: string;
  readonly subject: Subject;
  readonly book: RequestBook;
  readonly entry: LineRequestEntry;
}

interface Generated {
  readonly index: number;
  readonly c: Case;
  readonly relation: Relation;
  readonly scope: Scope;
  readonly input: ReconcileInput;
}

interface Results {
  readonly problems: Record<Rule, string[]>;
  /** What the inputs and verdicts covered, as short keys. */
  readonly covered: Set<string>;
  readonly counts: { inputs: number; settlements: number; pending: number };
}

/*
 * Cases and inputs
 */

function pick<T>(random: RandomSource, items: readonly T[]): T {
  const item = items[random.nextInt(items.length)];
  if (item === undefined) throw new Error('nothing to pick from');
  return item;
}

function shuffle<T>(random: RandomSource, items: T[]): void {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const other = random.nextInt(index + 1);
    const item = items[index];
    const swap = items[other];
    if (item === undefined || swap === undefined) continue;
    items[index] = swap;
    items[other] = item;
  }
}

interface Cases {
  readonly beforeApproval: Case[];
  readonly afterApproval: Case[];
  readonly closed: Case[];
}

/** Every request kind at several expected versions, in every status the reducer can bring it to. */
function buildCases(): Cases {
  const cases: Cases = { beforeApproval: [], afterApproval: [], closed: [] };
  for (const [kind, base] of KINDS) {
    for (const version of EXPECTED_VERSIONS) {
      const subject = subjectAt(base, version);
      for (const status of [...OPEN_STATUSES, ...CLOSED_STATUSES]) {
        const driver = new Driver();
        if (!driveTo(driver, subject, status)) continue;
        const entry = driver.latest();
        if (entry?.request.status !== status) continue;
        const group = BEFORE_APPROVAL.has(status)
          ? cases.beforeApproval
          : AFTER_APPROVAL.has(status)
            ? cases.afterApproval
            : cases.closed;
        group.push({ kind, subject, book: driver.book, entry });
      }
    }
  }
  return cases;
}

/** The bound line at `version`: as submitted, as the subject's changes leave it, or anything. */
function boundLine(random: RandomSource, subject: Subject, version: number, at: boolean): Line {
  const { line } = subject;
  if (at && random.nextInt(3) !== 0) {
    return lineAt(line, version, line.quantity, line.discountPaise);
  }
  const roll = random.nextInt(4);
  if (roll === 0 && subject.meeting !== null) {
    return lineAt(line, version, subject.meeting.quantity, subject.meeting.discountPaise);
  }
  if (roll === 1) {
    return lineAt(line, version, subject.conflicting.quantity, subject.conflicting.discountPaise);
  }
  const quantity = random.nextInt(3) === 0 ? random.nextInt(100) : pick(random, QUANTITIES);
  return lineAt(line, version, quantity, quantity === 0 ? 0 : pick(random, DISCOUNTS));
}

/** No record, or a record of each outcome; the line changes are drawn more often than one in six. */
function ledgerRecord(random: RandomSource, revision: number): LedgerRecord | null {
  const roll = random.nextInt(20);
  if (roll < 2) return null;
  if (roll < 8) return appliedAt(Math.max(0, revision + random.nextInt(9) - 4));
  if (roll < 11) {
    return {
      outcome: 'rejected',
      rejection: pick(random, ['lineChanged', 'lineRemoved'] as const),
    };
  }
  if (roll < 16) return { outcome: 'rejected', rejection: pick(random, COMMAND_REJECTIONS) };
  return { outcome: 'unknown' };
}

/**
 * One input. `sources` draws the source health given with the snapshot, from a stream of its own,
 * so the other draws are the same whatever it gives.
 */
function generate(
  random: RandomSource,
  sources: RandomSource,
  cases: Cases,
  index: number,
): Generated {
  const group = random.nextInt(20);
  const c = pick(
    random,
    group < 2 ? cases.closed : group < 11 ? cases.beforeApproval : cases.afterApproval,
  );
  const { request } = c.entry;
  const expected = request.expected.lineVersion;
  const base = c.subject.line;

  const scopeRoll = random.nextInt(10);
  const scope: Scope =
    scopeRoll === 0 ? 'otherBasket' : scopeRoll === 1 ? 'otherGeneration' : 'same';
  const revision = random.nextInt(40);
  const relation: Relation =
    random.nextInt(10) === 0
      ? 'missing'
      : pick(random, ['below', 'at', 'at', 'above', 'above', 'above'] as const);

  const lines: Line[] = [];
  let bound: Line | null = null;
  if (relation !== 'missing') {
    const version =
      relation === 'below'
        ? random.nextInt(expected)
        : relation === 'at'
          ? expected
          : expected + 1 + random.nextInt(3);
    bound = boundLine(random, c.subject, version, relation === 'at');
    lines.push(bound);
  }
  // The same item under a new line ID, possible only beside a removed or missing bound line.
  if ((bound === null || bound.quantity === 0) && random.nextInt(2) === 0) {
    lines.push(
      makeLine({
        lineId: `${base.lineId}-again`,
        sku: base.sku,
        size: base.size,
        unitPricePaise: base.unitPricePaise,
        quantity: 1 + random.nextInt(3),
        version: 1 + random.nextInt(4),
        discountPaise: pick(random, [0, RICE_OFFER_PAISE]),
      }),
    );
  }
  for (const other of OTHER_ITEMS) {
    if (other.sku !== base.sku && random.nextInt(2) === 0) {
      lines.push(lineAt(other, 1 + random.nextInt(3), random.nextInt(4)));
    }
  }
  shuffle(random, lines);

  const snapshot = basketWith(c.entry, lines, {
    basketId: scope === 'otherBasket' ? OTHER_BASKET_ID : request.basketId,
    generation:
      scope === 'otherGeneration' ? request.generation + 1 + random.nextInt(3) : request.generation,
    revision,
    sourceHealth: random.nextInt(8) === 0 ? 'stale' : 'live',
    state: pick(random, ['SCANNING', 'READY', 'CLOSED'] as const),
  });
  return {
    index,
    c,
    relation,
    scope,
    input: {
      entry: c.entry,
      snapshot,
      command: ledgerRecord(random, revision),
      sourceHealth: sources.nextInt(8) === 0 ? 'stale' : 'live',
    },
  };
}

/*
 * Checks
 */

function recordKey(record: LedgerRecord | null): string {
  if (record === null) return 'none';
  return record.outcome === 'rejected' ? `rejected:${record.rejection}` : record.outcome;
}

function verdictKey(verdict: Verdict): string {
  switch (verdict.verdict) {
    case 'pending':
      return `pending:${verdict.reason}`;
    case 'verified':
      return `verified:${verdict.origin}`;
    case 'stale':
      return 'stale';
    case 'failed':
      return `failed:${verdict.reason}`;
  }
}

/** What the contracts and the verdict type refuse in a verdict; empty when it is well formed. */
function shapeProblems(verdict: Verdict): string[] {
  const problems: string[] = [];
  const keys = Object.keys(verdict).sort().join(',');
  const expectKeys = (wanted: string): void => {
    if (keys !== wanted) problems.push(`fields ${keys}, not ${wanted}`);
  };
  if (!Object.isFrozen(verdict)) problems.push('the verdict is not frozen');
  switch (verdict.verdict) {
    case 'pending':
      expectKeys('reason,verdict');
      break;
    case 'verified':
      expectKeys('observed,origin,verdict');
      if (!VerifiedOriginSchema.safeParse(verdict.origin).success) problems.push('origin');
      if (!RequestObservedLineSchema.safeParse(verdict.observed).success) problems.push('observed');
      if (!Object.isFrozen(verdict.observed)) problems.push('the observed line is not frozen');
      break;
    case 'stale':
      expectKeys('observed,verdict');
      if (!RequestObservedLineSchema.safeParse(verdict.observed).success) problems.push('observed');
      if (!Object.isFrozen(verdict.observed)) problems.push('the observed line is not frozen');
      break;
    case 'failed':
      expectKeys('reason,verdict');
      if (!FailedReasonSchema.safeParse(verdict.reason).success) problems.push('reason');
      break;
  }
  return problems;
}

function lifecycleEvent(
  verdict: Exclude<Verdict, { readonly verdict: 'pending' }>,
): LifecycleEvent {
  switch (verdict.verdict) {
    case 'verified':
      return verdict.origin === 'MANUAL' ? 'verifiedManual' : 'verifiedCommand';
    case 'stale':
      return 'stale';
    case 'failed':
      return 'failed';
  }
}

function check(g: Generated, results: Results): void {
  const { c, input } = g;
  const { request } = c.entry;
  const { snapshot, command } = input;
  const label = `input ${String(g.index)} (${c.kind} ${request.status}, line ${g.relation}, ${g.scope}, basket ${snapshot.sourceHealth}, source ${input.sourceHealth}, record ${recordKey(command)})`;
  const fail = (rule: Rule, text: string): void => {
    if (results.problems[rule].length < PROBLEMS_KEPT) {
      results.problems[rule].push(`${label}: ${text}`);
    }
  };
  results.counts.inputs += 1;

  const before = JSON.stringify(input);
  let verdict: Verdict;
  try {
    verdict = reconcile(input);
  } catch (error) {
    fail('total', `threw ${String(error)}`);
    return;
  }
  const said = JSON.stringify(verdict);
  if (JSON.stringify(input) !== before) fail('unchanged', 'an input changed');
  if (JSON.stringify(reconcile(copyOf(input))) !== said) fail('deterministic', 'a copy differs');
  for (const problem of shapeProblems(verdict)) fail('shape', problem);

  // The basket's state is not read: the same snapshot in any other state gives the same verdict.
  for (const state of BASKET_STATES) {
    if (state === snapshot.state) continue;
    const restated = JSON.stringify(reconcile({ ...input, snapshot: { ...snapshot, state } }));
    if (restated !== said) fail('state', `as ${state}: ${restated}, as ${snapshot.state}: ${said}`);
  }

  const status = request.status;
  const open = isOpenRequestStatus(status);
  const approved = AFTER_APPROVAL.has(status);
  const sameScope = snapshot.id === request.basketId && snapshot.generation === request.generation;
  // Live only when the source state given and the snapshot both say so.
  const live = input.sourceHealth === 'live' && snapshot.sourceHealth === 'live';
  const bound = snapshot.lines.find((line) => line.lineId === request.lineId) ?? null;
  const meaning = command?.outcome === 'rejected' ? classifyRejection(command.rejection) : null;

  // Evidence first, in order; and only then a verdict that is not about evidence.
  const missing = !open
    ? 'notOpen'
    : !sameScope
      ? 'otherBasket'
      : !live
        ? 'sourceStale'
        : bound === null
          ? 'lineMissing'
          : null;
  const evidenceReasons: readonly string[] = [
    'notOpen',
    'otherBasket',
    'sourceStale',
    'lineMissing',
  ];
  if (missing !== null && said !== JSON.stringify({ verdict: 'pending', reason: missing })) {
    fail('evidence', `expected pending ${missing}, got ${said}`);
  }
  if (missing === 'sourceStale') {
    results.covered.add(
      snapshot.sourceHealth === 'live' ? 'sourceStale:givenOnly' : 'sourceStale:basket',
    );
  }
  if (
    missing === null &&
    verdict.verdict === 'pending' &&
    evidenceReasons.includes(verdict.reason)
  ) {
    fail('evidence', `all evidence was there, got ${said}`);
  }
  if (verdict.verdict !== 'pending' && (!open || !sameScope || !live)) {
    fail('evidence', `settled from a stale, closed or other-basket input: ${said}`);
  }

  // An applied write settles nothing until the snapshot reaches the revision the write produced.
  if (missing === null && approved && command?.outcome === 'applied') {
    const behind = snapshot.revision < command.revision;
    results.covered.add(behind ? 'applied:snapshotBehindRevision' : 'applied:revisionReached');
    if (behind && said !== JSON.stringify({ verdict: 'pending', reason: 'snapshotBehind' })) {
      fail('revision', `revision ${String(command.revision)} not yet shown, got ${said}`);
    }
  }

  // Before approval the ledger record is not read.
  if (open && !approved) {
    const others: (LedgerRecord | null)[] = [
      null,
      appliedAt(snapshot.revision),
      { outcome: 'unknown' },
      { outcome: 'rejected', rejection: 'lineChanged' },
      { outcome: 'rejected', rejection: 'basketClosed' },
    ];
    for (const other of others) {
      const alone = JSON.stringify(reconcile({ ...input, command: other }));
      if (alone !== said) fail('ledgerUnread', `with record ${recordKey(other)}: ${alone}`);
    }
  }

  results.covered.add(verdictKey(verdict));
  results.covered.add(`${verdictKey(verdict)}|${status}`);
  if (verdict.verdict === 'pending') {
    results.counts.pending += 1;
    return;
  }

  // A settlement: from the bound line at a later version, reported exactly as the snapshot shows it.
  if (verdict.verdict !== 'failed') {
    const rule: Rule = verdict.verdict === 'verified' ? 'verified' : 'stale';
    const exact =
      bound === null
        ? null
        : JSON.stringify({
            revision: snapshot.revision,
            lineVersion: bound.version,
            quantity: bound.quantity,
            discountPaise: bound.discountPaise,
          });
    if (JSON.stringify(verdict.observed) !== exact) fail(rule, `observed ${said}, bound ${exact}`);
    // A request of one of the four line kinds is settled by an observed line, never by an item.
    if (!isObservedLine(verdict.observed)) {
      fail(rule, 'settled without an observed line');
      return;
    }
    if (verdict.observed.lineVersion <= request.expected.lineVersion) {
      fail(rule, `settled at line version ${String(verdict.observed.lineVersion)}`);
    }
    const meets = meetsRequest(c.entry, verdict.observed);
    if (verdict.verdict === 'verified' && !meets) fail('verified', 'the line does not meet it');
    if (verdict.verdict === 'stale' && meets) fail('stale', 'the line meets the request');
  }
  if (verdict.verdict === 'verified') {
    const manualAllowed = !approved || meaning === 'lineChanged';
    const commandAllowed =
      approved &&
      (command?.outcome === 'applied' ||
        (command?.outcome === 'unknown' && status === 'UNCERTAIN'));
    if (verdict.origin === 'MANUAL' && !manualAllowed) fail('origin', `MANUAL with ${said}`);
    if (verdict.origin === 'COMMAND' && !commandAllowed) fail('origin', `COMMAND with ${said}`);
  }
  if (verdict.verdict === 'failed') {
    if (!approved || meaning === null || meaning === 'lineChanged' || verdict.reason !== meaning) {
      fail('failed', `failed ${verdict.reason}, the record means ${String(meaning)}`);
    }
  }

  // Every settlement is accepted by `settle` for the same request, and leads where the table says.
  results.counts.settlements += 1;
  results.covered.add(`${verdictKey(verdict)}|${status}|${recordKey(command)}`);
  const settlement =
    verdict.verdict === 'verified' ? `verified:${verdict.origin}` : verdict.verdict;
  results.covered.add(`state:${snapshot.state}|${settlement}`);
  const step = settleIn(c.book, verdict);
  if (step.outcome !== 'applied') {
    fail('settle', `settle ${step.outcome}${step.outcome === 'rejected' ? ` ${step.reason}` : ''}`);
    return;
  }
  const settled = step.state.closed.at(-1)?.request;
  const to = specifiedEdge(status, lifecycleEvent(verdict));
  if (settled?.requestId !== request.requestId || to === null || settled.status !== to) {
    fail('settle', `went to ${String(settled?.status)}, the table says ${String(to)}`);
    return;
  }
  const recorded = JSON.stringify({
    origin: settled.origin,
    observed: verdict.verdict === 'failed' ? request.observed : settled.observed,
    failedReason: settled.failedReason,
  });
  const wanted = JSON.stringify({
    origin: verdict.verdict === 'verified' ? verdict.origin : null,
    observed: verdict.verdict === 'failed' ? request.observed : verdict.observed,
    failedReason: verdict.verdict === 'failed' ? verdict.reason : null,
  });
  if (recorded !== wanted) fail('settle', `recorded ${recorded}, the verdict says ${wanted}`);
}

let cached: Results | null = null;

/** Generates and checks every input once; the tests below read the same results. */
function results(): Results {
  if (cached === null) {
    const problems = {} as Record<Rule, string[]>;
    for (const rule of RULES) problems[rule] = [];
    const fresh: Results = {
      problems,
      covered: new Set(),
      counts: { inputs: 0, settlements: 0, pending: 0 },
    };
    const cases = buildCases();
    const random = createSeededRandom(SEED);
    const sources = createSeededRandom(SEED + 1);
    for (let index = 0; index < INPUTS; index += 1) {
      const g = generate(random, sources, cases, index);
      fresh.covered.add(`status:${g.c.entry.request.status}`);
      fresh.covered.add(`kind:${g.c.kind}|${g.c.entry.request.status}`);
      fresh.covered.add(`relation:${g.relation}`);
      fresh.covered.add(`scope:${g.scope}`);
      fresh.covered.add(`record:${g.c.entry.request.status}|${recordKey(g.input.command)}`);
      check(g, fresh);
    }
    cached = fresh;
  }
  return cached;
}

describe('seeded random reconcile inputs', () => {
  it('[T08] reconcile never throws for inputs that pass their schemas, and never changes them', () => {
    expect(results().problems.total).toEqual([]);
    expect(results().problems.unchanged).toEqual([]);
  });

  it('[T08] equal inputs give equal verdicts, each new, frozen and passing the contracts schemas', () => {
    expect(results().problems.deterministic).toEqual([]);
    expect(results().problems.shape).toEqual([]);
  });

  it('[T08] [T09] no settlement comes from a closed request, another basket or generation, a stale source or a missing line, and the first missing evidence names the reason', () => {
    expect(results().problems.evidence).toEqual([]);
  });

  it('[T08] [T09] verified only when the bound line, at a later version than expected, meets the request', () => {
    expect(results().problems.verified).toEqual([]);
  });

  it('[T09] stale only when the bound line, at a later version than expected, does not meet the request', () => {
    expect(results().problems.stale).toEqual([]);
  });

  it('[T08] [T09] origin MANUAL only before approval or after a line-changed rejection, origin COMMAND only after approval', () => {
    expect(results().problems.origin).toEqual([]);
  });

  it('[T08] failed only after approval, with a rejection classified as a failure and its reason', () => {
    expect(results().problems.failed).toEqual([]);
  });

  it("[T08] [T09] the basket's state is not read: the same snapshot as SCANNING, READY or CLOSED gives the same verdict", () => {
    expect(results().problems.state).toEqual([]);
  });

  it('[T08] an applied write settles nothing while the snapshot is behind the revision the write produced', () => {
    expect(results().problems.revision).toEqual([]);
  });

  it('[T09] before approval the ledger record is not read', () => {
    expect(results().problems.ledgerUnread).toEqual([]);
  });

  it('[T08] [T09] every settlement is applied by settle for the same request and leads to the status the lifecycle table gives', () => {
    expect(results().problems.settle).toEqual([]);
  });

  it('[T08] [T09] the inputs reach every status, kind, record and verdict', () => {
    const run = results();
    expect(run.counts.inputs).toBe(INPUTS);
    expect(run.counts.settlements).toBeGreaterThan(INPUTS / 5);
    expect(run.counts.pending).toBeGreaterThan(INPUTS / 5);

    const required: string[] = [
      ...['below', 'at', 'above', 'missing'].map((relation) => `relation:${relation}`),
      ...['same', 'otherBasket', 'otherGeneration'].map((scope) => `scope:${scope}`),
      ...[...OPEN_STATUSES, ...CLOSED_STATUSES].map((status) => `status:${status}`),
      ...KINDS.flatMap(([kind]) => [...BEFORE_APPROVAL].map((status) => `kind:${kind}|${status}`)),
      ...['setQuantity', 'remove', 'discountReview'].flatMap((kind) =>
        [...AFTER_APPROVAL].map((status) => `kind:${kind}|${status}`),
      ),
      ...OPEN_STATUSES.flatMap((status) =>
        ['none', 'applied', 'unknown', ...COMMAND_REJECTIONS.map((r) => `rejected:${r}`)].map(
          (record) => `record:${status}|${record}`,
        ),
      ),
      ...[
        'notOpen',
        'otherBasket',
        'sourceStale',
        'lineMissing',
        'unchanged',
        'awaitingResult',
        'snapshotBehind',
        'unconfirmed',
      ].map((reason) => `pending:${reason}`),
      ...[...BEFORE_APPROVAL].flatMap((status) => [
        `verified:MANUAL|${status}`,
        `stale|${status}`,
        `pending:unchanged|${status}`,
        `pending:snapshotBehind|${status}`,
      ]),
      ...[...AFTER_APPROVAL].flatMap((status) => [
        `verified:COMMAND|${status}|applied`,
        `verified:MANUAL|${status}|rejected:lineChanged`,
        `verified:MANUAL|${status}|rejected:lineRemoved`,
        `stale|${status}|applied`,
        `stale|${status}|rejected:lineChanged`,
        `stale|${status}|rejected:lineRemoved`,
        `pending:awaitingResult|${status}`,
        `pending:snapshotBehind|${status}`,
        `pending:unconfirmed|${status}`,
        ...COMMAND_REJECTIONS.filter((r) => classifyRejection(r) !== 'lineChanged').map(
          (r) => `failed:${classifyRejection(r)}|${status}|rejected:${r}`,
        ),
      ]),
      'verified:COMMAND|UNCERTAIN|unknown',
      'applied:snapshotBehindRevision',
      'applied:revisionReached',
      'sourceStale:givenOnly',
      'sourceStale:basket',
      ...BASKET_STATES.flatMap((state) =>
        ['verified:COMMAND', 'verified:MANUAL', 'stale', 'failed'].map(
          (settlement) => `state:${state}|${settlement}`,
        ),
      ),
    ];
    expect(required.filter((key) => !run.covered.has(key))).toEqual([]);
  });
});
