import {
  COMMAND_REJECT_REASONS,
  LANE_PAIRING_STATUSES,
  PAIRING_VOID_REASONS,
  type CommandRejectReason,
  type LanePairingStatus,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW, type CommandDraft, type RegisterView } from '../../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  asSent,
  click,
  controlNamed,
  controlsIn,
  elementsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  renderedText,
  sampleBasketIn,
  sentCommand,
  textOf,
} from '../basket/test-support.js';
import { formatClockTime } from '../lane/session.js';
import { PairingPanel } from './index.js';
import {
  LINKED_NOTE,
  NO_PAIRING_TEXT,
  acceptPairCommand,
  codeValidUntil,
  issueButton,
  issueCodeCommand,
  latestPairingRefusal,
  pairingRefusalText,
  pairingRoomClass,
  pairingStatusText,
  pendingCallerAnnouncement,
  rejectPairCommand,
  spacedDigits,
} from './pairing.js';
import { CODE, CODE_EXPIRES_AT, OFFER_EXPIRES_AT, offerOf, pairingOf } from './test-support.js';

const OFFSET = 4_000;

/** A live lane with this pairing status, and the standing offer while it is confirmed. */
function viewWith(status: LanePairingStatus, fields: Partial<RegisterView> = {}): RegisterView {
  return liveView({
    pairing: pairingOf(status),
    pairingOffer: status === 'confirmed' ? offerOf() : null,
    serverClockOffsetMs: OFFSET,
    ...fields,
  });
}

const controlsFor = (view: RegisterView) =>
  controlsIn(renderPanel(PairingPanel, view, recorder().actions)).map((control) => [
    control.name,
    control.disabled,
  ]);

/** The first paragraph of the panel: the status in words. */
function statusLine(view: RegisterView): string {
  const tree = renderPanel(PairingPanel, view, recorder().actions);
  const [first] = elementsIn(tree);
  if (first === undefined || first.type !== 'p') throw new Error('no status line');
  return renderedText(first);
}

/** The text of the panel's polite status region. */
function liveRegionText(view: RegisterView): string {
  const regions = elementsIn(renderPanel(PairingPanel, view, recorder().actions)).filter(
    (element) => element.props.role === 'status',
  );
  expect(regions).toHaveLength(1);
  const [region] = regions;
  return region === undefined ? '' : renderedText(region);
}

const rejected = (reason: CommandRejectReason) => ({ outcome: 'rejected' as const, reason });

describe('PairingPanel', () => {
  it('[F01] says where the pairing stands in words, for every status and every void reason', () => {
    const words: Record<Exclude<LanePairingStatus, 'void'>, string> = {
      idle: 'No code has been issued for this lane.',
      issued: 'A code is ready. Read it to the caller. It works once.',
      reserved: 'A caller entered the code and is hearing the store and lane read back.',
      confirmed: 'A caller confirmed the store and lane and is waiting for you to accept.',
      linked: 'A call is linked to this lane.',
    };
    for (const [status, text] of Object.entries(words)) {
      const view = viewWith(status as LanePairingStatus);
      expect(pairingStatusText(view.pairing), status).toBe(text);
      expect(statusLine(view), status).toBe(text);
    }
    const reasons = {
      expired: 'The code is void: it was not used within 90 seconds.',
      shopperRejected: 'The code is void: the caller rejected the store and lane.',
      cashierRejected: 'The code is void: you rejected the pending caller.',
      notAccepted: 'The code is void: the pending caller was not accepted in time.',
      abandoned: 'The code is void: the caller hung up before pairing completed.',
      laneReset: 'The code is void: the lane was reset.',
    };
    expect(Object.keys(reasons).sort()).toEqual([...PAIRING_VOID_REASONS].sort());
    for (const [voidReason, text] of Object.entries(reasons)) {
      const view = liveView({
        pairing: pairingOf('void', { voidReason: voidReason as keyof typeof reasons }),
      });
      expect(statusLine(view), voidReason).toBe(text);
    }
    expect(statusLine(INITIAL_VIEW)).toBe(NO_PAIRING_TEXT);
    expect(statusLine(liveView())).toBe('Pairing is available once the lane connects.');
    const all = [...Object.values(words), ...Object.values(reasons), NO_PAIRING_TEXT];
    expect(new Set(all).size).toBe(LANE_PAIRING_STATUSES.length - 1 + 6 + 1);
  });

  it('[T16] marks the status line only while a call is linked and after the cashier rejected the caller', () => {
    const classOf = (view: RegisterView) =>
      elementsIn(renderPanel(PairingPanel, view, recorder().actions))[0]?.props.className;
    for (const status of LANE_PAIRING_STATUSES.filter((each) => each !== 'void')) {
      const expected = status === 'linked' ? 'pairing-linked' : undefined;
      expect(pairingRoomClass(pairingOf(status)), status).toBe(expected);
      expect(classOf(viewWith(status)), status).toBe(expected);
    }
    for (const voidReason of PAIRING_VOID_REASONS) {
      const expected = voidReason === 'cashierRejected' ? 'pairing-rejected' : undefined;
      const pairing = pairingOf('void', { voidReason });
      expect(pairingRoomClass(pairing), voidReason).toBe(expected);
      expect(classOf(liveView({ pairing })), voidReason).toBe(expected);
    }
    expect(pairingRoomClass(null)).toBeUndefined();
    expect(classOf(INITIAL_VIEW)).toBeUndefined();
  });

  it('[F01] shows the six digits and the time the code stays valid only while it is issued', () => {
    const view = viewWith('issued');
    const validUntil = new Date(CODE_EXPIRES_AT - OFFSET);
    expect(codeValidUntil(view)).toEqual(validUntil);
    const html = markup(PairingPanel, view);
    expect(textOf(html)).toContain(`Code: ${spacedDigits(CODE)}`);
    expect(textOf(html)).toContain(`Valid until ${formatClockTime(validUntil)}.`);
    expect(html.toLowerCase()).toContain(
      `<time datetime="${validUntil.toISOString().toLowerCase()}">`,
    );
    expect(spacedDigits(CODE)).toBe('4 8 2 9 1 5');

    for (const status of LANE_PAIRING_STATUSES.filter((each) => each !== 'issued')) {
      const other = viewWith(status);
      const text = textOf(markup(PairingPanel, other));
      expect(text, status).not.toContain('Code:');
      expect(text, status).not.toContain('Valid until');
      expect(text, status).not.toMatch(/\d \d \d \d \d \d/);
      expect(codeValidUntil(other), status).toBeNull();
    }
  });

  it('[F01] says the code is valid for 90 seconds when its expiry cannot be shown as a time', () => {
    const view = liveView({
      pairing: pairingOf('issued', { codeExpiresAt: Number.MAX_SAFE_INTEGER }),
    });
    expect(codeValidUntil(view)).toBeNull();
    const html = markup(PairingPanel, view);
    expect(textOf(html)).toContain('It stays valid for 90 seconds after it was issued.');
    expect(html).not.toContain('<time');
  });

  it('[F01] offers Issue code when no code was issued, and it sends IssueCode on the basket generation', () => {
    const view = viewWith('idle');
    expect(issueCodeCommand(view)).toEqual({ type: 'IssueCode', generation: GENERATION });
    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(PairingPanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      ['Issue code', false],
    ]);
    controls.forEach(click);
    expect(sent).toEqual([{ type: 'IssueCode', generation: GENERATION }]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F01] offers Issue new code after every kind of void, and it sends IssueCode', () => {
    for (const voidReason of PAIRING_VOID_REASONS) {
      const view = liveView({ pairing: pairingOf('void', { voidReason }) });
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(PairingPanel, view, actions));
      expect(
        controls.map((control) => [control.name, control.disabled]),
        voidReason,
      ).toEqual([['Issue new code', false]]);
      controls.forEach(click);
      expect(sent, voidReason).toEqual([{ type: 'IssueCode', generation: GENERATION }]);
    }
  });

  it('[F01] keeps Issue new code, off, while a call is linked, says why, and sends nothing', () => {
    const view = viewWith('linked');
    expect(issueButton(view)).toEqual({ text: 'Issue new code', command: null, linked: true });
    expect(issueCodeCommand(view)).toBeNull();
    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(PairingPanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      ['Issue new code', true],
    ]);
    controls.forEach(click);
    expect(sent).toEqual([]);
    expect(textOf(markup(PairingPanel, view))).toContain(LINKED_NOTE);
    expect(LINKED_NOTE).toBe('A new code cannot be issued while a call is linked to this lane.');
  });

  it('[F01] offers no Issue button while a code is open or before the pairing state arrives', () => {
    for (const status of ['issued', 'reserved', 'confirmed'] as const) {
      const view = viewWith(status);
      expect(issueButton(view), status).toBeNull();
      expect(issueCodeCommand(view), status).toBeNull();
      const names = controlsFor(view).map(([name]) => name);
      expect(
        names.filter((name) => String(name).startsWith('Issue')),
        status,
      ).toEqual([]);
    }
    expect(issueButton(liveView())).toBeNull();
    expect(controlsFor(liveView())).toEqual([]);
    expect(controlsFor(INITIAL_VIEW)).toEqual([]);
  });

  it('[F01] Issue code is off on a closed basket', () => {
    for (const status of ['idle', 'void'] as const) {
      const view = viewWith(status, { basket: sampleBasketIn('CLOSED') });
      expect(issueCodeCommand(view), status).toBeNull();
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(PairingPanel, view, actions));
      expect(
        controls.map((control) => control.disabled),
        status,
      ).toEqual([true]);
      controls.forEach(click);
      expect(sent, status).toEqual([]);
    }
  });

  it('[F01] a pending caller has Accept and Reject, which answer the standing offer with its generation and ID', () => {
    const offer = offerOf('offer-pending');
    const view = viewWith('confirmed', { pairingOffer: offer });
    const deadline = new Date(OFFER_EXPIRES_AT - OFFSET);
    expect(acceptPairCommand(view)).toEqual({
      type: 'AcceptPair',
      generation: GENERATION,
      offerId: 'offer-pending',
    });
    expect(rejectPairCommand(view)).toEqual({
      type: 'RejectPair',
      generation: GENERATION,
      offerId: 'offer-pending',
    });

    const text = textOf(markup(PairingPanel, view));
    expect(text).toContain(
      `Pending caller: accept or reject the caller by ${formatClockTime(deadline)}.`,
    );
    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(PairingPanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      ['Accept caller', false],
      ['Reject caller', false],
    ]);
    click(controlNamed(controls, 'Accept caller'));
    click(controlNamed(controls, 'Reject caller'));
    expect(sent).toEqual([
      { type: 'AcceptPair', generation: GENERATION, offerId: 'offer-pending' },
      { type: 'RejectPair', generation: GENERATION, offerId: 'offer-pending' },
    ]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F01] offers Accept and Reject only while an offer stands', () => {
    const waiting = viewWith('confirmed', { pairingOffer: null });
    expect(acceptPairCommand(waiting)).toBeNull();
    expect(rejectPairCommand(waiting)).toBeNull();
    expect(controlsFor(waiting)).toEqual([]);
    expect(textOf(markup(PairingPanel, waiting))).not.toContain('Pending caller');
    for (const status of ['idle', 'issued', 'reserved', 'linked', 'void'] as const) {
      const names = controlsFor(viewWith(status)).map(([name]) => name);
      expect(names, status).not.toContain('Accept caller');
      expect(names, status).not.toContain('Reject caller');
    }
  });

  it('[F01] says when to answer a pending caller by in words when the time cannot be shown', () => {
    const view = viewWith('confirmed', {
      pairingOffer: offerOf('offer-late', { expiresAt: Number.MAX_SAFE_INTEGER }),
    });
    const html = markup(PairingPanel, view);
    expect(textOf(html)).toContain('Pending caller: accept or reject the caller.');
    expect(html).not.toContain('<time');
  });

  it('[F01] nothing in the panel sends unless the lane is live', () => {
    const cases: [string, Partial<RegisterView>][] = [
      ['idle', { pairing: pairingOf('idle') }],
      ['void', { pairing: pairingOf('void') }],
      ['pending caller', { pairing: pairingOf('confirmed'), pairingOffer: offerOf() }],
    ];
    for (const phase of PHASES_NOT_LIVE) {
      for (const [name, fields] of cases) {
        const view = liveView({ phase, ...fields });
        expect(
          [issueCodeCommand(view), acceptPairCommand(view), rejectPairCommand(view)],
          `${phase}, ${name}`,
        ).toEqual([null, null, null]);
        const { actions, sent } = recorder();
        const controls = controlsIn(renderPanel(PairingPanel, view, actions));
        expect(controls.length, `${phase}, ${name}`).toBeGreaterThan(0);
        expect(
          controls.every((control) => control.disabled),
          `${phase}, ${name}`,
        ).toBe(true);
        controls.forEach(click);
        expect(sent, `${phase}, ${name}`).toEqual([]);
      }
    }
  });

  it('[T16] keeps the code out of every live region, and shows it only once', () => {
    const view = viewWith('issued');
    const html = markup(PairingPanel, view);
    expect(html.split(spacedDigits(CODE))).toHaveLength(2);
    expect(html).not.toContain(CODE);
    expect(liveRegionText(view)).toBe('');
    const refused = viewWith('issued', {
      recent: [sentCommand({ type: 'IssueCode', generation: GENERATION }, rejected('rateLimited'))],
    });
    expect(liveRegionText(refused)).not.toMatch(/\d/);
    expect(pendingCallerAnnouncement(offerOf(), OFFSET)).not.toMatch(/\d \d \d|\d{6}/);
  });

  it('[T16] gives the reason when the latest pairing command was refused, in a status region', () => {
    const issue = { type: 'IssueCode', generation: GENERATION } as const;
    const accept = {
      type: 'AcceptPair',
      generation: GENERATION,
      offerId: offerOf().offerId,
    } as const;
    const reject = {
      type: 'RejectPair',
      generation: GENERATION,
      offerId: offerOf().offerId,
    } as const;
    const cases: [CommandDraft, CommandRejectReason, string][] = [
      [
        issue,
        'requestSettling',
        'Issue code was refused: an approved request from the last call is still being settled.',
      ],
      [issue, 'callLinked', 'Issue code was refused: a call is linked to this lane.'],
      [
        issue,
        'basketClosed',
        'Issue code was refused: the basket is closed, and Reset starts a new one.',
      ],
      [
        accept,
        'notFound',
        'Accept caller was refused: the register could not find that caller or code.',
      ],
      [
        reject,
        'staleGeneration',
        'Reject caller was refused: this basket was already replaced by a new one.',
      ],
    ];
    for (const [command, reason, text] of cases) {
      const view = viewWith('void', { recent: [sentCommand(command, rejected(reason))] });
      expect(latestPairingRefusal(view)).toEqual({ command: command.type, reason });
      expect(liveRegionText(view)).toBe(text);
    }
  });

  it('[T16] looks only at the latest pairing command, and keeps an empty status region in place', () => {
    const issue = { type: 'IssueCode', generation: GENERATION } as const;
    const scan = { type: 'Scan', generation: GENERATION, sku: 'TEA' } as const;
    const refusedThenScanned = viewWith('void', {
      recent: [
        sentCommand(issue, rejected('rateLimited')),
        sentCommand(scan, { outcome: 'applied' }),
      ],
    });
    expect(latestPairingRefusal(refusedThenScanned)?.reason).toBe('rateLimited');
    for (const result of [{ outcome: 'applied' as const }, null, { outcome: 'unknown' as const }]) {
      const view = viewWith('issued', {
        recent: [sentCommand(issue, rejected('rateLimited')), sentCommand(issue, result)],
      });
      expect(latestPairingRefusal(view)).toBeNull();
      expect(liveRegionText(view)).toBe('');
    }
    expect(latestPairingRefusal(viewWith('idle'))).toBeNull();
    expect(liveRegionText(INITIAL_VIEW)).toBe('');
  });

  it('[F01] words every reason the register can give, without its code', () => {
    const texts = COMMAND_REJECT_REASONS.map((reason) =>
      pairingRefusalText({ command: 'IssueCode', reason }),
    );
    expect(new Set(texts).size).toBe(COMMAND_REJECT_REASONS.length);
    COMMAND_REJECT_REASONS.forEach((reason, index) => {
      const text = texts[index] ?? '';
      expect(text, reason).toMatch(/^Issue code was refused: [a-z].+\.$/);
      expect(text, reason).not.toContain(reason);
    });
  });

  it('[T16] uses native buttons only, with no heading above level three, tabindex or autofocus', () => {
    const views = [
      INITIAL_VIEW,
      ...LANE_PAIRING_STATUSES.map((status) => viewWith(status)),
      viewWith('confirmed', { phase: 'reconnecting' }),
    ];
    for (const view of views) {
      const html = markup(PairingPanel, view);
      expect((html.match(/<button /g) ?? []).length).toBe(
        (html.match(/<button type="button"/g) ?? []).length,
      );
      expect(html).not.toMatch(/tabindex|autofocus|<h[12][\s>]|style=|<script/i);
      expect(html.toLowerCase()).not.toMatch(/transcript|paid|payment/);
      for (const element of elementsIn(renderPanel(PairingPanel, view, recorder().actions))) {
        const handlers = Object.keys(element.props).filter((prop) => /^on[A-Z]/.test(prop));
        for (const handler of handlers) {
          expect(element.type === 'button' && handler === 'onClick', handler).toBe(true);
        }
        expect(element.props.tabIndex).toBeUndefined();
        expect(element.props.autoFocus).toBeUndefined();
      }
    }
  });
});
