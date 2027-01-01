import {
  CommandIdSchema,
  isLineChange,
  type BasketState,
  type LineId,
  type LineRequest,
  type Quantity,
  type Sku,
} from '@hear-my-cart/contracts';

import type {
  BasketNotice,
  BasketView,
  FactsUnavailableReason,
  LineFacts,
  Question,
  VoiceFacades,
} from '../../../services/facade.js';
import type { SaidLine } from '../../session/facts/types.js';
import type { FlowSession, SpeechPriority } from '../../session/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import type { CallMode, DialogDeps, Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  lineOf,
  quietMs,
  type WordsResolver,
} from './key-lines-support.js';
import type { MenuCall } from './menu-repeat-support.js';
import type { NoticeListener } from './notice-listeners.js';

/*
 * Helpers for the tests of what a call's record of spoken facts is told (spoken-facts.test.ts;
 * session/facts/types.ts is the contract). The record is the tests' own: a notice listener that
 * writes down every notice, every line with the view it was given, and every end of the call.
 *
 * The calls are those of the conversation tests: the sample basket, whose first item is instant
 * coffee (two packets), then rice, bread and tea (one each), with a resolver the test drives. The
 * basket starts at revision one, and each change of it adds one.
 *
 * Nothing here is used by production code. It imports no test harness: it works on any call that
 * has the members of `FactsCall`, as the conversation harness has.
 */

/** What these helpers use of a call under test. */
export interface FactsCall extends MenuCall {
  readonly scheduler: { now(): number };
  readonly callSession: MenuCall['callSession'] & { onMessage(message: RelayCallMessage): void };
  readonly fakes: MenuCall['fakes'] & {
    readonly register: {
      setQuantity(sku: Sku, quantity: Quantity): LineFacts;
      setAvailability(reason: 'stale' | 'gap' | null): void;
      setState(state: BasketState): void;
    };
  };
  hangUp(): void;
}

/* ------------------------------------------------------------------------------------------ *
 * A record of the test's own
 * ------------------------------------------------------------------------------------------ */

/** A line as the record was told it. */
export interface Told {
  readonly priority: SpeechPriority;
  readonly words: string;
  readonly states: readonly Question[];
  readonly at: number;
  /** The revision of the view it was given inside `said`, or why that view gave no facts. */
  readonly bill: number | FactsUnavailableReason;
}

export interface Recording {
  readonly listener: NoticeListener;
  /** Every line told so far, oldest first, with the revision of the view it was given. */
  readonly told: readonly Told[];
  /** The lines told since the previous call of `fresh`. */
  fresh(): Told[];
  readonly notices: readonly BasketNotice[];
  /**
   * The session handed with the latest notice: the conversation's own view of it, through which
   * every dialog queues its lines.
   */
  session(): FlowSession;
  /** How many times it was told that the call is over. */
  stops(): number;
}

export const billOf = (view: BasketView): Told['bill'] =>
  view.available ? view.revision : view.reason;

export function recording(): Recording {
  const told: Told[] = [];
  const notices: BasketNotice[] = [];
  let handed: FlowSession | null = null;
  let seen = 0;
  let stops = 0;
  return {
    listener: {
      noticed(notice: BasketNotice, session: FlowSession): void {
        notices.push(notice);
        handed = session;
      },
      said(line: SaidLine): void {
        const { priority, words, states, at } = line;
        told.push({ priority, words, states, at, bill: billOf(line.view()) });
      },
      stop(): void {
        stops += 1;
      },
    },
    told,
    fresh() {
      const recent = told.slice(seen);
      seen = told.length;
      return recent;
    },
    notices,
    session() {
      if (handed === null) throw new Error('expected a notice before now');
      return handed;
    },
    stops: () => stops,
  };
}

/** The question about one line of the bill. */
export const about = (field: Question['field'], lineId: LineId): Question => ({ field, lineId });

/** The platform reports an error to the call. */
export function platformError(h: FactsCall): void {
  const message = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
}

/* ------------------------------------------------------------------------------------------ *
 * The cashier
 * ------------------------------------------------------------------------------------------ */

/** The request open now, which changes or reviews a line. */
export function openRequest(h: FactsCall): LineRequest {
  const open = h.fakes.request.open();
  if (open === null || !isLineChange(open)) throw new Error('expected a request open');
  return open;
}

/** The cashier approves the open request, which alone is not said. */
export function approve(h: FactsCall): void {
  const request = openRequest(h);
  const now = h.scheduler.now();
  h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  });
}

/** The register has taken the line of the open, approved request off the bill: it is verified. */
export function verifyRemoval(h: FactsCall): void {
  const request = openRequest(h);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const removed = view.removed.find((line) => line.lineId === request.lineId);
  if (removed === undefined) throw new Error('expected the item removed');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
  });
}

/* ------------------------------------------------------------------------------------------ *
 * One call that uses most keys
 * ------------------------------------------------------------------------------------------ */

/**
 * A linked call from its first line to its end: the keys 0 to 7, star and the hash key, and 8 and 9
 * in a solo demo; questions, alerts and a repeat in speech; a request prepared in the keypad menu,
 * read back, sent, offered for withdrawal, kept, and verified; alerts; pause; a stale source and
 * live again; the review total and its withdrawal; an outcome cut into; a platform error; the words
 * that end the call. Everything it does is the same each time, whatever listens to it.
 */
export async function mostKeys(call: {
  readonly h: FactsCall;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}): Promise<void> {
  const { h, resolver, mode } = call;
  const { register, pairing } = h.fakes;
  const press = async (key: string): Promise<void> => {
    h.press(key);
    await h.settle();
  };
  const speak = async (next: Resolution): Promise<void> => {
    resolver.next = next;
    h.speak('Some words of the caller.');
    await h.settle(AFTER_MS);
  };
  const { lineId } = lineOf(h, COFFEE);
  for (const key of ['0', '3', '4', '5', '7']) await press(key);
  await speak({ kind: 'query', question: about('quantity', lineId) });
  await speak({ kind: 'repeat' });
  await speak({ kind: 'alerts', repeats: true, discounts: true });
  register.scan(BREAD);
  await h.settle(AFTER_MS);
  // The keypad menu, its next item, and out of it again.
  for (const key of ['#', '2', '0', '4']) await press(key);
  // The removal of instant coffee, read back, heard and sent.
  for (const key of ['#', '1', '2']) await press(key);
  await h.armReadback();
  await press('1');
  h.tracker.finish();
  // Its status and the offer to withdraw it, which is heard, and the request is kept.
  await press('6');
  await h.armReadback();
  await press('2');
  if (mode === 'solo') await press('9');
  approve(h);
  register.setQuantity(COFFEE, 0);
  verifyRemoval(h);
  await h.settle(AFTER_MS);
  // The caller cuts into the outcome, which is said again.
  h.interrupt();
  await h.settle(quietMs(h));
  h.tracker.finish();
  for (const key of ['7', '*', '3', '*']) await press(key);
  register.setAvailability('stale');
  await press('3');
  register.setAvailability(null);
  await press('3');
  if (mode === 'solo') {
    await press('8');
  } else {
    register.setState('READY');
    pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    await h.settle();
  }
  await press('7');
  platformError(h);
  await h.settle();
  register.setState('SCANNING');
  pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
  await h.settle();
  h.tracker.finish();
  pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
  await h.settle(AFTER_MS);
  h.hangUp();
  await h.settle();
}

/* ------------------------------------------------------------------------------------------ *
 * What a call asks its facades
 * ------------------------------------------------------------------------------------------ */

/** The same dependencies, with every call of a facade method written down as `facade.method`. */
export function watchedFacades(deps: DialogDeps, calls: string[]): DialogDeps {
  const watch = <T extends object>(name: string, facade: T): T => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(facade)) {
      const method: unknown = Reflect.get(facade, key);
      copy[key] =
        typeof method === 'function'
          ? (...args: unknown[]): unknown => {
              calls.push(`${name}.${key}`);
              return Reflect.apply(method, facade, args) as unknown;
            }
          : method;
    }
    return copy as T;
  };
  const { query, draft, request, session } = deps.facades;
  const facades: VoiceFacades = {
    query: watch('query', query),
    draft: watch('draft', draft),
    request: watch('request', request),
    session: watch('session', session),
  };
  return { ...deps, facades };
}

/* ------------------------------------------------------------------------------------------ *
 * A listener's fault, as it is logged
 * ------------------------------------------------------------------------------------------ */

/** What each log line about a listener that failed holds, without the logger's own fields. */
export function listenerFaults(capture: MenuCall['capture']): Record<string, unknown>[] {
  return capture
    .records()
    .filter((record) => record.event === 'noticeListenerFailed')
    .map((record) =>
      Object.fromEntries(
        Object.entries(record).filter(([name]) => !['level', 'time', 'call'].includes(name)),
      ),
    );
}

/** The one log line of a listener that failed: at a notice, or at the step named. */
export function listenerFault(step?: 'said' | 'states' | 'stop'): Record<string, unknown> {
  return {
    event: 'noticeListenerFailed',
    ...(step === undefined ? {} : { step }),
    msg: 'a listener of the basket notices failed',
  };
}
