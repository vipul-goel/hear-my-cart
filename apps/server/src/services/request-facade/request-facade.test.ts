import {
  DraftIdSchema,
  READBACK_STATES,
  RequestIdSchema,
  type CallHandle,
  type DraftId,
  type Request,
  type RequestId,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { basketId, callHandle } from '../bus/test-support.js';
import type { Consent, DraftFacts, RequestFacade, SubmitRefusal } from '../facade.js';
import type { RequestServiceRefusal } from '../ports.js';
import { createRequestFacade } from './index.js';

/*
 * The request facade of one call over doubles that accept everything, so that a refusal can only
 * come from the facade itself. The two scopes the call is given differ, which they never do in the
 * product, so that a test sees which of them was used.
 */

const CALL_A = callHandle('calla');
const CALL_B = callHandle('callb');
const LINKED: BasketScope = { basketId: basketId('linked'), generation: 1 };
const CURRENT: BasketScope = { basketId: basketId('current'), generation: 2 };
const MOVED: BasketScope = { basketId: basketId('moved'), generation: 3 };

const draftId = (text: string): DraftId => DraftIdSchema.parse(text);
/** The request the double makes of a draft. */
const requestOf = (draft: DraftId): RequestId => RequestIdSchema.parse(`request-${draft}`);

/** The draft the call holds, at the line version it was read back at. */
const DRAFT = draftId('held');
const LINE_VERSION = 4;
/** A request the call of `ready` has sent. */
const SENT_DRAFT = draftId('earlier');
const SENT = requestOf(SENT_DRAFT);
const UNSENT = RequestIdSchema.parse('request-unsent');

const heldDraft = (id: DraftId, lineVersion: number): DraftFacts =>
  ({ draft: { draftId: id, lineVersion }, targetVersion: lineVersion }) as DraftFacts;
const request = (requestId: RequestId, version = 1, status = 'QUEUED'): Request =>
  ({ requestId, version, status }) as Request;

type Action = 'submit' | 'withdraw';
type Outcome = Result<Request, SubmitRefusal>;
type Failure =
  | 'scope'
  | 'currentScope'
  | 'draft.current'
  | 'within, before the work'
  | 'within, after the work'
  | 'the service'
  | 'the withdrawal, later';

/** What the doubles answer now. */
interface Now {
  scope: BasketScope | null;
  currentScope: BasketScope | null;
  held: DraftFacts | null;
  open: Request | null;
  refusal: RequestServiceRefusal | null;
  fails: Failure | null;
}

const RIGHT: Readonly<Now> = {
  scope: LINKED,
  currentScope: CURRENT,
  held: heldDraft(DRAFT, LINE_VERSION),
  open: null,
  refusal: null,
  fails: null,
};

const FAILURE = new Error('a double failed');

/** The request service of one or more calls. */
interface Book {
  readonly stored: Map<RequestId, Request>;
  /** Each submit and withdrawal handed over, and where `within` began and ended. */
  readonly steps: unknown[][];
  readonly reads: unknown[][];
}

const emptyBook = (): Book => ({ stored: new Map(), steps: [], reads: [] });

function rig(call: CallHandle = CALL_A, book: Book = emptyBook()) {
  const now: Now = { ...RIGHT };
  const told: DraftId[] = [];
  const reports: unknown[][] = [];
  let draftAsks = 0;
  const failIf = (failure: Failure): void => {
    if (now.fails === failure) throw FAILURE;
  };
  const facade: RequestFacade = createRequestFacade({
    call,
    scope: () => {
      failIf('scope');
      return now.scope;
    },
    currentScope: () => {
      failIf('currentScope');
      return now.currentScope;
    },
    draft: {
      current: () => {
        draftAsks += 1;
        failIf('draft.current');
        return now.held;
      },
    },
    requests: {
      openRequest(scope) {
        book.reads.push(['openRequest', scope]);
        failIf('the service');
        return now.open;
      },
      request(scope, requestId) {
        book.reads.push(['request', scope, requestId]);
        failIf('the service');
        return book.stored.get(requestId) ?? null;
      },
      submit(scope, draft) {
        book.steps.push(['submit', scope, draft]);
        failIf('the service');
        if (now.refusal !== null) return err(now.refusal);
        const made = request(requestOf(draft));
        book.stored.set(made.requestId, made);
        return ok(made);
      },
      withdraw(scope, requestId, version) {
        book.steps.push(['withdraw', scope, requestId, version]);
        failIf('the service');
        if (now.fails === 'the withdrawal, later') return Promise.reject(FAILURE);
        if (now.refusal !== null) return Promise.resolve(err(now.refusal));
        const withdrawn = request(requestId, version + 1, 'WITHDRAWN');
        book.stored.set(requestId, withdrawn);
        return Promise.resolve(ok(withdrawn));
      },
    },
    draftSent: (draft) => {
      told.push(draft);
    },
    within: (work) => {
      failIf('within, before the work');
      book.steps.push(['within']);
      const done = work();
      book.steps.push(['within ends']);
      failIf('within, after the work');
      return done;
    },
    report: (...args) => {
      reports.push(args);
    },
  });

  return {
    now,
    book,
    told,
    reports,
    facade,
    /** How often the facade asked for the call's draft. */
    draftAsks: () => draftAsks,
    set(change: Partial<Now>): void {
      Object.assign(now, change);
    },
    act(action: Action, consent: Consent): Promise<Outcome> {
      return action === 'submit'
        ? Promise.resolve(facade.submit(consent))
        : facade.withdraw(consent);
    },
    /** Sends the request of a draft with a fresh consent. */
    send(draft: DraftId): void {
      const sent = facade.submit(
        consentOf('submit', { call, subject: { kind: 'draft', draftId: draft } }),
      );
      if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
    },
  };
}

/** A call that holds a draft and has sent a request, so that either action can be taken. */
function ready() {
  const r = rig();
  r.send(SENT_DRAFT);
  r.book.steps.length = 0;
  r.told.length = 0;
  return r;
}

let consents = 0;

/** A fresh consent of call A that is right for the action, but for what is changed in it. */
function consentOf(action: Action, change: Readonly<Record<string, unknown>> = {}): Consent {
  consents += 1;
  return {
    id: `consent-${String(consents)}`,
    call: CALL_A,
    subject:
      action === 'submit'
        ? { kind: 'draft', draftId: DRAFT }
        : { kind: 'withdrawal', requestId: SENT },
    targetVersion: action === 'submit' ? LINE_VERSION : 1,
    state: 'consumed',
    ...change,
  };
}

/** A value whose field throws as it is read. */
function unreadable<T extends object>(value: T, field: string): T {
  return Object.defineProperty({ ...value }, field, {
    get() {
      throw new Error('a field that cannot be read');
    },
  });
}

const refused = (error: SubmitRefusal) => ({ ok: false, error });
const ACTIONS: readonly Action[] = ['submit', 'withdraw'];

type Spoil = (right: Consent, action: Action) => unknown;

/** A consent wrong in its call, its state or its kind alone: it is not used up. */
const NOT_USED_UP: [string, Spoil][] = [
  ['of another call', (right) => ({ ...right, call: CALL_B })],
  ...READBACK_STATES.filter((state) => state !== 'consumed').map((state): [string, Spoil] => [
    `that is ${state}`,
    (right) => ({ ...right, state }),
  ]),
  [
    'for the other kind of subject',
    // It names both a draft and a request, so that only its kind is wrong.
    (right, action) => ({
      ...right,
      subject: {
        kind: action === 'submit' ? 'withdrawal' : 'draft',
        draftId: DRAFT,
        requestId: SENT,
      },
    }),
  ],
];

const NO_CONSENT: [string, Spoil][] = [
  ...[undefined, null, 7, {}].map((id): [string, Spoil] => [
    `whose ID is ${JSON.stringify(id) ?? 'undefined'}`,
    (right) => ({ ...right, id }),
  ]),
  ...['id', 'call', 'state', 'subject'].map((field): [string, Spoil] => [
    `whose ${field} throws as it is read`,
    (right) => unreadable(right, field),
  ]),
  [
    'whose kind of subject throws as it is read',
    (right) => ({ ...right, subject: unreadable(right.subject, 'kind') }),
  ],
  ['that is null', () => null],
  ['that is undefined', () => undefined],
];

const forEachAction = <T extends unknown[]>(cases: readonly T[]): [Action, ...T][] =>
  ACTIONS.flatMap((action) => cases.map((row): [Action, ...T] => [action, ...row]));

describe('[T06] what is no consent of the call', () => {
  it.each(forEachAction([...NOT_USED_UP, ...NO_CONSENT]))(
    '[T06] %s refuses a consent %s and hands nothing over',
    async (action, _name, spoil) => {
      const r = ready();
      const wrong = spoil(consentOf(action), action) as Consent;
      expect(await r.act(action, wrong)).toEqual(refused('notConsented'));
      expect(r.book.steps).toEqual([]);
      expect(r.told).toEqual([]);
      expect(r.reports).toEqual([]);
      // Nothing else stood in the way.
      expect(await r.act(action, consentOf(action))).toMatchObject({ ok: true });
    },
  );

  it.each(forEachAction(NOT_USED_UP))(
    '[T06] %s does not use up a consent %s: the same ID put right is taken, once',
    async (action, _name, spoil) => {
      const r = ready();
      const right = consentOf(action);
      await r.act(action, spoil(right, action) as Consent);
      expect(await r.act(action, right)).toMatchObject({ ok: true });
      expect(await r.act(action, right)).toEqual(refused('notConsented'));
      expect(r.book.steps.filter(([step]) => step === action)).toHaveLength(1);
    },
  );

  it.each(ACTIONS)(
    '[T06] %s with a consent whose version cannot be read is refused and hands nothing over',
    async (action) => {
      const r = ready();
      const wrong = unreadable(consentOf(action), 'targetVersion');
      expect(await r.act(action, wrong)).toMatchObject({ ok: false });
      expect(r.book.steps).toEqual([]);
      expect(r.told).toEqual([]);
    },
  );
});

describe('[T06] a consent is used once', () => {
  it.each(forEachAction(ACTIONS.map((second): [Action] => [second])))(
    '[T06] after a %s that was taken, a %s with the same consent ID is refused',
    async (first, second) => {
      const r = ready();
      const { id } = consentOf(first);
      expect(await r.act(first, consentOf(first, { id }))).toMatchObject({ ok: true });
      const before = [...r.book.steps];
      expect(await r.act(second, consentOf(second, { id }))).toEqual(refused('notConsented'));
      expect(r.book.steps).toEqual(before);
      expect(await r.act(second, consentOf(second))).toMatchObject({ ok: true });
    },
  );

  it.each<[Action, SubmitRefusal, string, Partial<Now>, Readonly<Record<string, unknown>>]>([
    ['submit', 'notLinked', 'no current scope', { currentScope: null }, {}],
    ['submit', 'targetChanged', 'another version', {}, { targetVersion: LINE_VERSION + 1 }],
    ['submit', 'draftExpired', 'the service', { refusal: 'draftExpired' }, {}],
    ['submit', 'notAllowed', 'a throw', { fails: 'the service' }, {}],
    ['withdraw', 'notLinked', 'no current scope', { currentScope: null }, {}],
    [
      'withdraw',
      'notFound',
      'an unsent request',
      {},
      { subject: { kind: 'withdrawal', requestId: UNSENT } },
    ],
    ['withdraw', 'staleVersion', 'the service', { refusal: 'staleVersion' }, {}],
    ['withdraw', 'notAllowed', 'a throw', { fails: 'the service' }, {}],
  ])(
    '[T06] a %s refused as %s (%s) uses the consent up, also once all is put right',
    async (action, error, _cause, state, change) => {
      const r = ready();
      const { id } = consentOf(action);
      r.set(state);
      expect(await r.act(action, consentOf(action, { id, ...change }))).toEqual(refused(error));
      r.set(RIGHT);
      const before = [...r.book.steps];
      expect(await r.act(action, consentOf(action, { id }))).toEqual(refused('notConsented'));
      expect(r.book.steps).toEqual(before);
      expect(await r.act(action, consentOf(action))).toMatchObject({ ok: true });
    },
  );

  it('[T06] two facades share no consent and no sent request', async () => {
    const a = ready();
    const b = rig(CALL_B, a.book);
    const consent = consentOf('submit');
    expect(a.facade.submit(consent)).toMatchObject({ ok: true });
    expect(b.facade.latest()).toBeNull();
    expect(b.facade.submit(consent)).toEqual(refused('notConsented'));
    expect(b.facade.submit({ ...consent, call: CALL_B })).toMatchObject({ ok: true });

    const withdrawal = consentOf('withdraw');
    expect(await a.facade.withdraw(withdrawal)).toMatchObject({ ok: true });
    // Call B takes the same consent ID for its own call, and finds that it sent no such request.
    expect(await b.facade.withdraw({ ...withdrawal, call: CALL_B })).toEqual(refused('notFound'));
  });
});

describe('[T06] a submit', () => {
  it('[T06] sends the draft of the consent once, in the current scope, inside within', () => {
    const r = rig();
    const sent = r.facade.submit(consentOf('submit'));
    expect(sent).toEqual(ok(request(requestOf(DRAFT))));
    expect(r.book.steps).toEqual([['within'], ['submit', CURRENT, DRAFT], ['within ends']]);
    expect(r.told).toEqual([DRAFT]);
    expect(r.reports).toEqual([]);
  });

  it('[T06] is refused as notLinked with no current scope, though the call has a scope', () => {
    const r = rig();
    r.set({ currentScope: null });
    expect(r.facade.submit(consentOf('submit'))).toEqual(refused('notLinked'));
    expect(r.book.steps).toEqual([]);
    expect(r.told).toEqual([]);
  });

  it('[T06] with no current scope and a changed line version is notLinked, and the draft is not asked for', () => {
    const r = rig();
    const changed = { targetVersion: LINE_VERSION + 1 };
    r.set({ currentScope: null });
    expect(r.facade.submit(consentOf('submit', changed))).toEqual(refused('notLinked'));
    expect(r.draftAsks()).toBe(0);
    expect(r.book.steps).toEqual([]);
    // With a current scope the version alone decides.
    r.set(RIGHT);
    expect(r.facade.submit(consentOf('submit', changed))).toEqual(refused('targetChanged'));
    expect(r.draftAsks()).toBe(1);
  });

  it.each([LINE_VERSION - 1, LINE_VERSION + 1])(
    '[T06] is refused as targetChanged when the held draft is at version 4 and the consent at %i',
    (targetVersion) => {
      const r = rig();
      expect(r.facade.submit(consentOf('submit', { targetVersion }))).toEqual(
        refused('targetChanged'),
      );
      expect(r.book.steps).toEqual([]);
      expect(r.told).toEqual([]);
    },
  );

  it.each<[string, DraftFacts | null]>([
    ['no draft', null],
    ['another draft', heldDraft(draftId('other'), LINE_VERSION + 1)],
  ])('[T06] leaves the decision to the request service when the call holds %s', (_name, held) => {
    const r = rig();
    r.set({ held, refusal: 'draftNotFound' });
    expect(r.facade.submit(consentOf('submit'))).toEqual(refused('draftNotFound'));
    r.set({ refusal: null });
    expect(r.facade.submit(consentOf('submit'))).toMatchObject({ ok: true });
    expect(r.told).toEqual([DRAFT]);
  });

  it.each<RequestServiceRefusal>(['draftExpired', 'targetChanged', 'requestOpen', 'unknownBasket'])(
    '[T06] gives back the refusal %s of the request service, and the draft does not count as sent',
    (refusal) => {
      const r = rig();
      r.set({ refusal });
      expect(r.facade.submit(consentOf('submit'))).toEqual(refused(refusal));
      expect(r.book.steps).toEqual([['within'], ['submit', CURRENT, DRAFT], ['within ends']]);
      expect(r.told).toEqual([]);
      expect(r.facade.latest()).toBeNull();
      expect(r.reports).toEqual([]);
    },
  );
});

describe('[F06] a withdrawal', () => {
  it('[F06] hands over any request the call sent, at the version of the consent, in the scope that is current', async () => {
    const r = ready();
    r.send(DRAFT);
    r.book.steps.length = 0;
    r.set({ currentScope: MOVED });
    const withdrawn = await r.facade.withdraw(consentOf('withdraw', { targetVersion: 7 }));
    expect(withdrawn).toEqual(ok(request(SENT, 8, 'WITHDRAWN')));
    expect(r.book.steps).toEqual([['withdraw', MOVED, SENT, 7]]);
    expect(r.reports).toEqual([]);
  });

  it('[F06] of a request the call did not send is notFound, also when it is the open one or another call sent it', async () => {
    const a = ready();
    const b = rig(CALL_B, a.book);
    b.set({ open: request(UNSENT) });
    for (const requestId of [UNSENT, SENT]) {
      const consent = consentOf('withdraw', {
        call: CALL_B,
        subject: { kind: 'withdrawal', requestId },
      });
      expect(await b.facade.withdraw(consent)).toEqual(refused('notFound'));
    }
    expect(b.book.steps).toEqual([]);
    expect(b.reports).toEqual([]);
  });

  it('[F06] of what a refused submit named is notFound', async () => {
    const r = rig();
    r.set({ refusal: 'requestOpen' });
    expect(r.facade.submit(consentOf('submit'))).toEqual(refused('requestOpen'));
    r.set(RIGHT);
    r.book.steps.length = 0;
    for (const requestId of [requestOf(DRAFT), DRAFT]) {
      const consent = consentOf('withdraw', { subject: { kind: 'withdrawal', requestId } });
      expect(await r.facade.withdraw(consent)).toEqual(refused('notFound'));
    }
    expect(r.book.steps).toEqual([]);
  });

  it.each([
    ['a request the call sent', SENT],
    ['one it did not send', UNSENT],
  ])('[F06] of %s is notLinked with no current scope', async (_name, requestId) => {
    const r = ready();
    r.set({ currentScope: null });
    const consent = consentOf('withdraw', { subject: { kind: 'withdrawal', requestId } });
    expect(await r.facade.withdraw(consent)).toEqual(refused('notLinked'));
    expect(r.book.steps).toEqual([]);
  });

  it.each<RequestServiceRefusal>(['staleVersion', 'notAllowed', 'unknownBasket'])(
    '[F06] gives back the refusal %s of the request service',
    async (refusal) => {
      const r = ready();
      r.set({ refusal });
      expect(await r.facade.withdraw(consentOf('withdraw'))).toEqual(refused(refusal));
      expect(r.book.steps).toHaveLength(1);
      expect(r.reports).toEqual([]);
    },
  );
});

describe('[F06] the requests the call can read', () => {
  it('[F06] latest is null before a send, then the request sent last, read again each time', () => {
    const r = rig();
    expect(r.facade.latest()).toBeNull();
    expect(r.book.reads).toEqual([]);

    const [first, second] = [draftId('first'), draftId('second')];
    r.send(first);
    expect(r.facade.latest()).toEqual(request(requestOf(first)));
    r.send(second);
    expect(r.told).toEqual([first, second]);
    expect(r.facade.latest()).toEqual(request(requestOf(second)));

    const delivered = request(requestOf(second), 2, 'DELIVERED');
    r.book.stored.set(delivered.requestId, delivered);
    expect(r.facade.latest()).toEqual(delivered);
  });

  it('[F06] latest keeps to the scope the request was sent in, also once the call has another or none', () => {
    const r = ready();
    for (const scope of [MOVED, null]) {
      r.set({ scope, currentScope: scope });
      expect(r.facade.latest()).toEqual(request(SENT));
      expect(r.book.reads.at(-1)).toEqual(['request', CURRENT, SENT]);
    }
  });

  it('[F06] latest is not changed by a refused submit, and is null only while the service throws', () => {
    const r = ready();
    r.set({ refusal: 'requestOpen' });
    expect(r.facade.submit(consentOf('submit'))).toEqual(refused('requestOpen'));
    expect(r.facade.latest()).toEqual(request(SENT));
    r.set({ fails: 'the service' });
    expect(r.facade.latest()).toBeNull();
    r.set(RIGHT);
    expect(r.facade.latest()).toEqual(request(SENT));
  });

  it('[F06] open is the open request of the scope the call has, current or not', () => {
    const r = rig();
    expect(r.facade.open()).toBeNull();
    r.set({ open: request(UNSENT), currentScope: null });
    expect(r.facade.open()).toEqual(request(UNSENT));
    expect(r.book.reads).toEqual([
      ['openRequest', LINKED],
      ['openRequest', LINKED],
    ]);
  });

  it('[F06] open is null with no scope, and asks nothing', () => {
    const r = rig();
    r.set({ open: request(UNSENT), scope: null });
    expect(r.facade.open()).toBeNull();
    expect(r.book.reads).toEqual([]);
  });

  it.each<Failure>(['scope', 'the service'])('[F06] open is null when %s throws', (fails) => {
    const r = rig();
    r.set({ open: request(UNSENT), fails });
    expect(r.facade.open()).toBeNull();
  });
});

describe('[T06] a step that fails', () => {
  /** One report, of the error itself and the fixed words: nothing of the consent is in it. */
  const expectReported = (reports: readonly unknown[][], words: string): void => {
    expect(reports).toEqual([[FAILURE, words]]);
    expect(reports[0]?.[0]).toBe(FAILURE);
  };

  it.each<Failure>([
    'currentScope',
    'draft.current',
    'within, before the work',
    'within, after the work',
    'the service',
  ])('[T06] a submit is notAllowed when %s throws, and nothing counts as sent', async (fails) => {
    const r = rig();
    r.set({ fails });
    expect(r.facade.submit(consentOf('submit'))).toEqual(refused('notAllowed'));
    expectReported(r.reports, 'A submit of a call failed; nothing was sent.');
    expect(r.told).toEqual([]);

    r.set(RIGHT);
    expect(r.facade.latest()).toBeNull();
    const withdrawal = consentOf('withdraw', {
      subject: { kind: 'withdrawal', requestId: requestOf(DRAFT) },
    });
    expect(await r.facade.withdraw(withdrawal)).toEqual(refused('notFound'));
  });

  it.each<Failure>(['currentScope', 'the service', 'the withdrawal, later'])(
    '[T06] a withdrawal is notAllowed when %s throws, and the request stays as it is',
    async (fails) => {
      const r = ready();
      r.set({ fails });
      expect(await r.facade.withdraw(consentOf('withdraw'))).toEqual(refused('notAllowed'));
      expectReported(r.reports, 'A withdrawal of a call failed.');

      r.set(RIGHT);
      expect(r.facade.latest()).toEqual(request(SENT));
      expect(await r.facade.withdraw(consentOf('withdraw'))).toMatchObject({ ok: true });
    },
  );
});
