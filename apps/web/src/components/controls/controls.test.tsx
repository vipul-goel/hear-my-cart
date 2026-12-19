import { COMMAND_REJECT_REASONS, type CommandRejectReason } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW, type CommandDraft, type RegisterView } from '../../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  asSent,
  click,
  controlsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  sentCommand,
  textOf,
} from '../basket/test-support.js';
import {
  endCommand,
  latestCheckoutRefusal,
  readyCommand,
  refusalText,
  resetCommand,
} from './checkout.js';
import { ControlsPanel } from './index.js';

const SCANNING_NAMES = [
  'Ready for review',
  'End: cancel the lane',
  'Reset: cancel this basket and start a new one',
];
const READY_NAMES = [
  'Ready for review',
  'End: complete the simulated checkout',
  'Reset: cancel this basket and start a new one',
];
const CLOSED_NAMES = ['Ready for review', 'End', 'Reset: start a new basket'];

const controlsFor = (view: RegisterView) =>
  controlsIn(renderPanel(ControlsPanel, view, recorder().actions));

const rejected = (reason: CommandRejectReason) => ({ outcome: 'rejected' as const, reason });
const APPLIED = { outcome: 'applied' as const };

/** The text of the panel's status region. */
function statusText(view: RegisterView): string {
  const html = markup(ControlsPanel, view);
  const region = /<p role="status"[^>]*>([\s\S]*?)<\/p>/.exec(html);
  if (region === null) throw new Error('no status region');
  return textOf(region[1] ?? '');
}

describe('ControlsPanel', () => {
  it("[F09] Ready, End and Reset send their commands on the basket's current generation", () => {
    const view = liveView();
    expect(readyCommand(view)).toEqual({ type: 'Ready', generation: GENERATION });
    expect(endCommand(view)).toEqual({ type: 'End', generation: GENERATION, state: 'SCANNING' });
    expect(resetCommand(view)).toEqual({ type: 'Reset', generation: GENERATION });

    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(ControlsPanel, view, actions));
    expect(controls.map((control) => control.name)).toEqual(SCANNING_NAMES);
    controls.forEach(click);
    expect(sent).toEqual([
      { type: 'Ready', generation: GENERATION },
      { type: 'End', generation: GENERATION, state: 'SCANNING' },
      { type: 'Reset', generation: GENERATION },
    ]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it("[T16] End's name says what End does now: cancel the lane from SCANNING, complete the simulated checkout from READY", () => {
    expect(controlsFor(liveView()).map((control) => control.name)).toEqual(SCANNING_NAMES);
    const ready = liveView({ basket: sampleBasketIn('READY') });
    expect(controlsFor(ready).map((control) => control.name)).toEqual(READY_NAMES);
    expect(controlsFor(ready).every((control) => !control.disabled)).toBe(true);
    expect(endCommand(ready)).toEqual({ type: 'End', generation: GENERATION, state: 'READY' });
  });

  it.each([
    { name: 'End: cancel the lane', state: 'SCANNING', sends: [{ state: 'SCANNING' }] },
    { name: 'End: complete the simulated checkout', state: 'READY', sends: [{ state: 'READY' }] },
    { name: 'End', state: 'CLOSED', sends: [] },
  ] as const)(
    '[T11] the button "$name" of a $state basket sends that state with End, and nothing when it is CLOSED',
    ({ name, state, sends }) => {
      const { actions, sent } = recorder();
      const view = liveView({ basket: sampleBasketIn(state) });
      const button = controlsIn(renderPanel(ControlsPanel, view, actions))[1];
      if (button === undefined) throw new Error('no End button');
      expect(button.name).toBe(name);
      click(button);
      expect(sent).toEqual(
        sends.map((named) => ({ type: 'End', generation: GENERATION, ...named })),
      );
      for (const command of sent) expect(() => asSent(command)).not.toThrow();
    },
  );

  it('[F09] a closed basket turns Ready and End off and keeps Reset on', () => {
    const view = liveView({ basket: sampleBasketIn('CLOSED') });
    expect(readyCommand(view)).toBeNull();
    expect(endCommand(view)).toBeNull();
    expect(resetCommand(view)).toEqual({ type: 'Reset', generation: GENERATION });

    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(ControlsPanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      [CLOSED_NAMES[0], true],
      [CLOSED_NAMES[1], true],
      [CLOSED_NAMES[2], false],
    ]);
    controls.forEach(click);
    expect(sent).toEqual([{ type: 'Reset', generation: GENERATION }]);
    expect(textOf(markup(ControlsPanel, view))).toContain(
      'The basket is closed. Reset starts a new basket on this lane.',
    );
  });

  it('[T16] Ready, End and Reset are off unless the lane is live', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase });
      expect([readyCommand(view), endCommand(view), resetCommand(view)], phase).toEqual([
        null,
        null,
        null,
      ]);
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(ControlsPanel, view, actions));
      expect(
        controls.map((control) => control.name),
        phase,
      ).toEqual(SCANNING_NAMES);
      expect(
        controls.every((control) => control.disabled),
        phase,
      ).toBe(true);
      controls.forEach(click);
      expect(sent, phase).toEqual([]);
    }
  });

  it('[T16] uses native buttons and never says paid or payment', () => {
    for (const state of ['SCANNING', 'READY', 'CLOSED'] as const) {
      const html = markup(ControlsPanel, liveView({ basket: sampleBasketIn(state) }));
      expect(html.match(/<button type="button"/g), state).toHaveLength(3);
      expect(html, state).not.toMatch(/tabindex|autofocus/i);
      expect(html.toLowerCase(), state).not.toMatch(/paid|payment/);
    }
    for (const reason of COMMAND_REJECT_REASONS) {
      for (const command of ['Ready', 'End', 'Reset'] as const) {
        expect(refusalText({ command, reason }).toLowerCase()).not.toMatch(/paid|payment/);
      }
    }
  });

  it('[T16] gives the reason when the latest Ready, End or Reset was refused, in a status region', () => {
    const ready = { type: 'Ready', generation: GENERATION } as const;
    const end = { type: 'End', generation: GENERATION, state: 'READY' } as const;
    const reset = { type: 'Reset', generation: GENERATION } as const;
    const cases: [CommandDraft, CommandRejectReason, string][] = [
      [
        ready,
        'requestOpen',
        'Ready was refused: a request is still open, so the basket cannot be marked ready or ended.',
      ],
      [
        end,
        'requestOpen',
        'End was refused: a request is still open, so the basket cannot be marked ready or ended.',
      ],
      [end, 'basketClosed', 'End was refused: the basket is closed, and Reset starts a new one.'],
      [end, 'staleVersion', 'End was refused: the basket changed before the register received it.'],
      [
        reset,
        'staleGeneration',
        'Reset was refused: this basket was already replaced by a new one.',
      ],
      [ready, 'sessionExpired', 'Ready was refused: the session has expired.'],
    ];
    for (const [command, reason, text] of cases) {
      const view = liveView({ recent: [sentCommand(command, rejected(reason))] });
      expect(latestCheckoutRefusal(view)).toEqual({ command: command.type, reason });
      expect(statusText(view)).toBe(text);
    }
  });

  it('[F09] words every reason the register can give, without its code', () => {
    const texts = COMMAND_REJECT_REASONS.map((reason) => refusalText({ command: 'Ready', reason }));
    expect(new Set(texts).size).toBe(COMMAND_REJECT_REASONS.length);
    COMMAND_REJECT_REASONS.forEach((reason, index) => {
      const text = texts[index] ?? '';
      expect(text, reason).toMatch(/^Ready was refused: [a-z].+\.$/);
      expect(text, reason).not.toContain(reason);
    });
  });

  it('[F09] looks only at the latest Ready, End or Reset', () => {
    const ready = { type: 'Ready', generation: GENERATION } as const;
    const scan = { type: 'Scan', generation: GENERATION, sku: 'TEA' } as const;
    const reset = { type: 'Reset', generation: GENERATION } as const;

    // A later command of another kind leaves the refusal standing.
    const refusedThenScanned = liveView({
      recent: [sentCommand(ready, rejected('requestOpen')), sentCommand(scan, APPLIED)],
    });
    expect(latestCheckoutRefusal(refusedThenScanned)).toEqual({
      command: 'Ready',
      reason: 'requestOpen',
    });

    // A later Ready, End or Reset that was applied, or has no answer yet, clears it.
    for (const result of [APPLIED, null, { outcome: 'unknown' as const }]) {
      const view = liveView({
        recent: [sentCommand(ready, rejected('requestOpen')), sentCommand(reset, result)],
      });
      expect(latestCheckoutRefusal(view)).toBeNull();
      expect(statusText(view)).toBe('');
    }

    // A refused scan is not a refused Ready, End or Reset.
    const refusedScan = liveView({ recent: [sentCommand(scan, rejected('basketClosed'))] });
    expect(latestCheckoutRefusal(refusedScan)).toBeNull();
    expect(latestCheckoutRefusal(liveView())).toBeNull();
  });

  it('[T16] keeps an empty status region in place, so that a refusal is announced when it appears', () => {
    expect(statusText(liveView())).toBe('');
    expect(statusText(INITIAL_VIEW)).toBe('');
  });

  it('[F09] says what the controls need when no basket has arrived yet', () => {
    expect(textOf(markup(ControlsPanel, INITIAL_VIEW))).toBe(
      'Ready, End and Reset act on the basket once the lane connects.',
    );
    expect(controlsFor(INITIAL_VIEW)).toEqual([]);
  });
});
