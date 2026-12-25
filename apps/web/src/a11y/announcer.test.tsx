import { ActionIdSchema, type RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { PHASES_NOT_LIVE, liveView, markup } from '../components/basket/test-support.js';
import { PairingPanel } from '../components/pairing/index.js';
import { pendingCallerAnnouncement } from '../components/pairing/pairing.js';
import { CODE, OFFER_EXPIRES_AT, offerOf, pairingOf } from '../components/pairing/test-support.js';
import { RequestPanel } from '../components/requests/index.js';
import { requestCardOf, sameCardAgain } from '../components/requests/test-support.js';
import { INITIAL_VIEW, type RegisterView } from '../state/view.js';
import {
  NO_BREAK_SPACE,
  cardArrivalAnnouncement,
  cardChangeAnnouncement,
  createAnnouncements,
  type Announcements,
} from './announcements.js';
import { ANNOUNCER_ID, Announcer } from './index.js';

/** The browser's clock runs four seconds behind the server's in these views. */
const OFFSET = 4000;

/** What the live region says after the register shows `view`. */
const say = (announcements: Announcements, view: RegisterView) => announcements.next(view);

const coffee = (fields: Parameters<typeof requestCardOf>[0] = {}): RequestCard =>
  requestCardOf({ requestId: 'req-coffee', ...fields });

const rice = (fields: Parameters<typeof requestCardOf>[0] = {}): RequestCard =>
  requestCardOf({ requestId: 'req-rice', kind: 'discountReview', ...fields });

/** Every source file of the register's pairing and request panels and of its live region. */
const SOURCES = import.meta.glob<string>(
  [
    './*.{ts,tsx}',
    '!./*.test.{ts,tsx}',
    '../components/pairing/*.{ts,tsx}',
    '!../components/pairing/*.test.{ts,tsx}',
    '../components/requests/*.{ts,tsx}',
    '!../components/requests/*.test.{ts,tsx}',
  ],
  { query: '?raw', import: 'default', eager: true },
);

describe('the live region', () => {
  it('[T16] is one polite status region, present and empty at first in every phase', () => {
    const empty = `<div id="${ANNOUNCER_ID}" role="status" class="visually-hidden"></div>`;
    const views = [
      INITIAL_VIEW,
      liveView(),
      liveView({ cards: [coffee()], pairingOffer: offerOf(), pairing: pairingOf('confirmed') }),
      ...PHASES_NOT_LIVE.map((phase) => liveView({ phase, cards: [coffee()] })),
    ];
    for (const view of views) {
      expect(markup(Announcer, view), view.phase).toBe(empty);
    }
  });

  it('[T16][F09] announces a card that arrives with its item and size, what is asked and its status', () => {
    const announcements = createAnnouncements();
    expect(say(announcements, liveView())).toBeNull();
    expect(say(announcements, liveView({ cards: [coffee()] }))).toBe(
      'New request: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: New, waiting for your decision.',
    );
    expect(cardArrivalAnnouncement(requestCardOf({ kind: 'remove' }))).toBe(
      'New request: Bread, 400 g. Remove the item: quantity from 1 to 0. Status: New, waiting for your decision.',
    );
    expect(
      cardArrivalAnnouncement(requestCardOf({ kind: 'priceReview', status: 'DELIVERED' })),
    ).toBe(
      'New request: Tea, 250 g. Review the price against the catalog. Status: Waiting for your decision.',
    );
    expect(cardArrivalAnnouncement(rice())).toBe(
      'New request: Rice, 5 kg. Check for a discount: the catalog offers ₹40.00 off. Status: New, waiting for your decision.',
    );
    // A page opened after a request was decided hears it without "New".
    expect(cardArrivalAnnouncement(coffee({ status: 'VERIFIED', origin: 'MANUAL' }))).toBe(
      'Request: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Verified: the register already showed it after a manual edit.',
    );
  });

  it('[T16] announces each change of status once, and says when the controls went off', () => {
    const announcements = createAnnouncements();
    say(announcements, liveView({ cards: [coffee()] }));
    // The render receipt moves the card to DELIVERED, and that change is announced too.
    expect(
      say(announcements, liveView({ cards: [coffee({ status: 'DELIVERED', requestVersion: 2 })] })),
    ).toBe(
      'Request updated: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Waiting for your decision.',
    );
    expect(
      say(announcements, liveView({ cards: [coffee({ status: 'DISCUSS', requestVersion: 3 })] })),
    ).toBe(
      'Request updated: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Checking with the shopper. The request stays open.',
    );
    // The same status again, as a new object: not announced again.
    expect(
      say(announcements, liveView({ cards: [coffee({ status: 'DISCUSS', requestVersion: 3 })] })),
    ).toBeNull();
    // EC-A11Y-08: a card that expires while focus is elsewhere.
    expect(
      say(announcements, liveView({ cards: [coffee({ status: 'EXPIRED', requestVersion: 4 })] })),
    ).toBe(
      'Request updated: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Expired: not approved within 2 minutes. Its controls are now disabled.',
    );

    // EC-A11Y-03: the shopper withdraws a request whose card is on screen.
    const withdrawn = createAnnouncements();
    say(withdrawn, liveView({ cards: [rice({ status: 'DELIVERED' })] }));
    expect(
      say(withdrawn, liveView({ cards: [rice({ status: 'WITHDRAWN', requestVersion: 2 })] })),
    ).toBe(
      'Request updated: Rice, 5 kg. Check for a discount: the catalog offers ₹40.00 off. Status: Withdrawn by the shopper. Its controls are now disabled.',
    );

    // Approved, then verified: the controls were already off.
    const approved = createAnnouncements();
    say(approved, liveView({ cards: [coffee({ status: 'APPROVED_PENDING' })] }));
    const verified = coffee({ status: 'VERIFIED', requestVersion: 2 });
    expect(say(approved, liveView({ cards: [verified] }))).toBe(
      cardChangeAnnouncement(verified, false),
    );
    expect(cardChangeAnnouncement(verified, false)).toBe(
      'Request updated: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Verified: the register shows the approved change.',
    );
  });

  it('[T16] does not announce a card re-sent unchanged after a reconnect, and announces one that changed meanwhile', () => {
    const announcements = createAnnouncements();
    const cards = [coffee({ status: 'DELIVERED' }), rice({ status: 'DISCUSS' })];
    expect(say(announcements, liveView({ cards }))).toBe(
      `${cardArrivalAnnouncement(cards[0]!)} ${cardArrivalAnnouncement(cards[1]!)}`,
    );
    // The connection drops: the cards stay as they were until the next snapshot.
    expect(say(announcements, liveView({ cards, phase: 'reconnecting' }))).toBeNull();
    // The first snapshot of the new connection clears the cards, and the server sends them again.
    expect(say(announcements, liveView({ cards: [] }))).toBeNull();
    const resent = sameCardAgain(cards[0]!);
    expect(say(announcements, liveView({ cards: [resent] }))).toBeNull();
    const settled = rice({ status: 'VERIFIED', requestVersion: 2 });
    expect(say(announcements, liveView({ cards: [resent, settled] }))).toBe(
      'Request updated: Rice, 5 kg. Check for a discount: the catalog offers ₹40.00 off. Status: Verified: the register shows the approved change. Its controls are now disabled.',
    );
  });

  it('[T16][F09] announces a card that first arrives DELIVERED on arrival only, and not again when it is re-sent, after a reconnect too', () => {
    const announcements = createAnnouncements();
    // A page opened after the card's receipt went through: its arrival is said, and no change.
    const delivered = coffee({ status: 'DELIVERED', requestVersion: 2 });
    expect(say(announcements, liveView({ cards: [delivered] }))).toBe(
      'New request: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Waiting for your decision.',
    );
    // The same card again, as a new object.
    expect(say(announcements, liveView({ cards: [sameCardAgain(delivered)] }))).toBeNull();
    // The connection drops, the first snapshot of the new connection clears the cards, and the
    // server sends the card again, unchanged.
    expect(say(announcements, liveView({ cards: [delivered], phase: 'reconnecting' }))).toBeNull();
    expect(say(announcements, liveView({ cards: [] }))).toBeNull();
    expect(say(announcements, liveView({ cards: [sameCardAgain(delivered)] }))).toBeNull();
  });

  it('[T16] does not announce a QUEUED card re-sent unchanged after a reconnect, and announces its later move to DELIVERED once', () => {
    const announcements = createAnnouncements();
    const queued = coffee();
    expect(say(announcements, liveView({ cards: [queued] }))).toBe(
      'New request: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: New, waiting for your decision.',
    );
    // The connection drops before the receipt goes through. The first snapshot of the new
    // connection clears the cards, and the server sends the card again, still QUEUED.
    expect(say(announcements, liveView({ cards: [queued], phase: 'reconnecting' }))).toBeNull();
    expect(say(announcements, liveView({ cards: [] }))).toBeNull();
    expect(say(announcements, liveView({ cards: [sameCardAgain(queued)] }))).toBeNull();
    // The page paints it and sends its receipt: the move to DELIVERED is announced, once.
    const delivered = coffee({ status: 'DELIVERED', requestVersion: 2 });
    expect(say(announcements, liveView({ cards: [delivered] }))).toBe(
      'Request updated: Instant coffee, 200 g. Change the quantity from 2 to 1. Status: Waiting for your decision.',
    );
    // Not again: neither as a new object, nor after another reconnect.
    expect(say(announcements, liveView({ cards: [sameCardAgain(delivered)] }))).toBeNull();
    expect(say(announcements, liveView({ cards: [delivered], phase: 'reconnecting' }))).toBeNull();
    expect(say(announcements, liveView({ cards: [] }))).toBeNull();
    expect(say(announcements, liveView({ cards: [sameCardAgain(delivered)] }))).toBeNull();
  });

  it('[T16] announces a pending caller once, in the live region only, and not again when the offer is re-sent after a reconnect', () => {
    const offer = offerOf('offer-pending');
    const confirmed = liveView({
      pairing: pairingOf('confirmed'),
      pairingOffer: offer,
      serverClockOffsetMs: OFFSET,
    });
    const announcements = createAnnouncements();
    const text = say(announcements, confirmed);
    expect(text).toBe(pendingCallerAnnouncement(offer, OFFSET));
    expect(text).toMatch(
      /^A caller is waiting to pair with this lane\. Accept or reject the caller in the Pairing section by /,
    );
    expect(say(announcements, confirmed)).toBeNull();
    // After a reconnect the first snapshot clears the offer, and the server sends it again.
    expect(say(announcements, liveView({ pairing: null, pairingOffer: null }))).toBeNull();
    expect(say(announcements, { ...confirmed, pairingOffer: offerOf('offer-pending') })).toBeNull();
    // A later caller is a new offer.
    const next = offerOf('offer-later', { expiresAt: OFFER_EXPIRES_AT + 120_000 });
    expect(say(announcements, { ...confirmed, pairingOffer: next })).toBe(
      pendingCallerAnnouncement(next, OFFSET),
    );
    // One with the same words as the last announcement still changes the region.
    const again = offerOf('offer-again', { expiresAt: OFFER_EXPIRES_AT + 120_000 });
    expect(say(announcements, { ...confirmed, pairingOffer: again })).toBe(
      `${pendingCallerAnnouncement(again, OFFSET)}${NO_BREAK_SPACE}`,
    );

    // The pairing and request panels hold no live text of their own about the caller.
    const panels = markup(PairingPanel, confirmed) + markup(RequestPanel, confirmed);
    expect(panels.match(/role="status"[^>]*>[^<]+</g)).toBeNull();
    expect(panels).not.toContain('aria-live');
    expect(panels).not.toContain('A caller is waiting');
  });

  it('[T16] says once that a request closed while the register was disconnected, with no word of how', () => {
    const announcements = createAnnouncements();
    const held = coffee({ status: 'DELIVERED' });
    say(announcements, liveView({ cards: [held] }));
    expect(say(announcements, liveView({ cards: [], closedWhileDisconnected: [] }))).toBeNull();

    const closed = liveView({ cards: [], closedWhileDisconnected: [held] });
    expect(say(announcements, closed)).toBe(
      'The request for Instant coffee, 200 g closed while the register was disconnected. This page was not told how. Check the basket.',
    );
    // Not again: on a new view, a new list or a lost connection.
    expect(say(announcements, closed)).toBeNull();
    expect(say(announcements, { ...closed, closedWhileDisconnected: [held] })).toBeNull();
    expect(say(announcements, { ...closed, phase: 'reconnecting' })).toBeNull();
  });

  it('[T16] says two requests that closed at once in one text', () => {
    const view = liveView({ closedWhileDisconnected: [coffee(), rice()] });
    expect(say(createAnnouncements(), view)).toBe(
      'The request for Instant coffee, 200 g closed while the register was disconnected. This page was not told how. Check the basket. The request for Rice, 5 kg closed while the register was disconnected. This page was not told how. Check the basket.',
    );
  });

  it('[T16] says nothing in the live region of a refused command', () => {
    const announcements = createAnnouncements();
    const cards = [coffee({ status: 'DELIVERED' })];
    say(announcements, liveView({ cards }));
    const refusals = {
      card: {
        actionId: ActionIdSchema.parse('act-1'),
        command: {
          type: 'Decline',
          generation: cards[0]!.generation,
          requestId: cards[0]!.requestId,
          requestVersion: 1,
        },
        reason: 'staleVersion',
        order: 1,
        line: null,
        card: cards[0]!,
      },
    } as const;
    expect(say(announcements, liveView({ cards, refusals }))).toBeNull();
    // The same announcer does speak when the card changes.
    const next = [coffee({ status: 'DECLINED', requestVersion: 2 })];
    expect(say(announcements, liveView({ cards: next, refusals }))).not.toBeNull();
  });

  it('[T16] never says the pairing code', () => {
    const view = liveView({
      pairing: pairingOf('issued', { code: CODE }),
      pairingOffer: offerOf(),
      cards: [coffee()],
    });
    const text = say(createAnnouncements(), view) ?? '';
    expect(text).not.toBe('');
    expect(text).not.toContain(CODE);
    expect(text.replace(/\D/g, '')).not.toContain(CODE);
  });

  it('[T16] says several things at once in one text, in screen order', () => {
    const offer = offerOf();
    const view = liveView({ pairingOffer: offer, cards: [coffee(), rice()] });
    expect(say(createAnnouncements(), view)).toBe(
      [
        pendingCallerAnnouncement(offer, view.serverClockOffsetMs),
        cardArrivalAnnouncement(coffee()),
        cardArrivalAnnouncement(rice()),
      ].join(' '),
    );
  });

  it('[T16] repeats a text the same as the last one with a no-break space, so that it is read again', () => {
    const announcements = createAnnouncements();
    const first = coffee({ requestId: 'req-1' });
    const second = coffee({ requestId: 'req-2' });
    const third = coffee({ requestId: 'req-3' });
    const text = cardArrivalAnnouncement(first);
    expect(say(announcements, liveView({ cards: [first] }))).toBe(text);
    expect(say(announcements, liveView({ cards: [first, second] }))).toBe(
      `${text}${NO_BREAK_SPACE}`,
    );
    expect(say(announcements, liveView({ cards: [first, second, third] }))).toBe(text);
    expect(NO_BREAK_SPACE).toBe(' ');
  });

  it("[T16] announces once under StrictMode's mount, unmount and mount", () => {
    // The effect runs twice with the same view; the second run has nothing new to say.
    const announcements = createAnnouncements();
    const view = liveView({ cards: [coffee()], pairingOffer: offerOf() });
    expect(say(announcements, view)).not.toBeNull();
    expect(say(announcements, view)).toBeNull();
  });

  it('[T16] moves no focus: no source of these panels focuses, scrolls, sets autofocus or a tab index, or writes to the title, storage, address or console', () => {
    const files = Object.keys(SOURCES);
    for (const expected of [
      './announcer.tsx',
      './announcements.ts',
      '../components/pairing/index.tsx',
      '../components/pairing/pairing.ts',
      '../components/requests/index.tsx',
      '../components/requests/content.tsx',
      '../components/requests/effects.ts',
    ]) {
      expect(files).toContain(expected);
    }
    expect(files.some((file) => file.includes('.test.'))).toBe(false);
    const forbidden: readonly (readonly [RegExp, string])[] = [
      [/\.focus\s*\(/, 'moves focus'],
      [/autoFocus|autofocus/, 'sets autofocus'],
      [/tabIndex|tabindex/, 'sets a tab index'],
      [/scrollIntoView|scrollTo\s*\(|scrollBy\s*\(/, 'scrolls'],
      [/aria-live|role="alert"/, 'adds an assertive or second live region'],
      [/document\.title/, 'writes the title'],
      [/localStorage|sessionStorage|indexedDB|document\.cookie/, 'writes to storage'],
      [/\bhistory\.\w|\blocation\.\w/, 'changes the address'],
      [/\bconsole\.\w/, 'writes to the console'],
    ];
    for (const [file, source] of Object.entries(SOURCES)) {
      for (const [pattern, what] of forbidden) {
        expect(pattern.test(source), `${file} ${what}`).toBe(false);
      }
    }
  });
});
