import { describe, expect, it } from 'vitest';

import {
  INITIAL_VIEW,
  type LaneError,
  type RegisterView,
  type SessionPhase,
} from '../../state/view.js';
import {
  GENERATION,
  LANE,
  PHASES_NOT_LIVE,
  asSent,
  basketOf,
  click,
  controlNamed,
  controlsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  textOf,
} from '../basket/test-support.js';
import { LanePanel } from './index.js';
import {
  extendSessionCommand,
  formatClockTime,
  idleWarning,
  loadSampleCommand,
  showsLoadSample,
} from './session.js';

/** A fresh basket: SCANNING at revision 0 of its generation, as after Reset. */
const FRESH_BASKET = basketOf({ lines: [], revision: 0 });

const EXPIRES_AT = Date.UTC(2026, 11, 9, 10, 32, 5);

const controlsFor = (view: RegisterView) =>
  controlsIn(renderPanel(LanePanel, view, recorder().actions));

/** The text of the panel's status region. */
function statusText(view: RegisterView): string {
  const html = markup(LanePanel, view);
  const region = /<div role="status">([\s\S]*?)<\/div>/.exec(html);
  if (region === null) throw new Error('no status region');
  return textOf(region[1] ?? '');
}

describe('LanePanel', () => {
  it('[F09] offers Start empty and Load sample when no lane is open and after the session ended', () => {
    for (const phase of ['noLane', 'ended'] as const) {
      const view: RegisterView = { ...INITIAL_VIEW, phase };
      expect(
        controlsFor(view).map((control) => [control.name, control.disabled]),
        phase,
      ).toEqual([
        ['Start empty', false],
        ['Load sample', false],
      ]);
      expect(textOf(markup(LanePanel, view)), phase).toContain(
        'Open a lane with an empty basket, or with the sample lines loaded.',
      );
    }
  });

  it('[F09] Start empty opens a lane with an empty basket, and Load sample one with the sample lines', () => {
    const { actions, sent, opened } = recorder();
    const controls = controlsIn(renderPanel(LanePanel, INITIAL_VIEW, actions));
    click(controlNamed(controls, 'Start empty'));
    click(controlNamed(controls, 'Load sample'));
    expect(opened).toEqual(['empty', 'sample']);
    expect(sent).toEqual([]);
  });

  it('[F09] keeps the lane buttons, off, while a lane request is on its way', () => {
    const view: RegisterView = { ...INITIAL_VIEW, phase: 'opening' };
    expect(controlsFor(view).map((control) => [control.name, control.disabled])).toEqual([
      ['Start empty', true],
      ['Load sample', true],
    ]);
    const { actions, opened } = recorder();
    controlsIn(renderPanel(LanePanel, view, actions)).forEach(click);
    expect(opened).toEqual([]);
  });

  it('[F09] offers no new lane while a lane session is held', () => {
    for (const phase of ['connecting', 'live', 'reconnecting'] as const) {
      expect(controlsFor(liveView({ phase })), phase).toEqual([]);
    }
  });

  it('[T16] gives the connection phase in words, in a polite status region', () => {
    const words: Record<SessionPhase, string> = {
      noLane: 'No lane is open.',
      opening: 'Opening a lane.',
      connecting: 'Connecting to the lane.',
      live: 'Connected. The screen shows the current basket.',
      reconnecting: 'Connection lost. Reconnecting; what is shown may be out of date.',
      ended: 'The session ended. Open a new lane to continue.',
    };
    for (const [phase, text] of Object.entries(words)) {
      const view = liveView({ phase: phase as SessionPhase });
      expect(statusText(view), phase).toBe(text);
    }
  });

  it('[F09] shows the lane label', () => {
    expect(textOf(markup(LanePanel, liveView()))).toContain(`Lane label: ${LANE}`);
    expect(textOf(markup(LanePanel, INITIAL_VIEW))).not.toContain('Lane label');
  });

  it('[T16] says why the last lane request failed', () => {
    const words: Record<LaneError, string> = {
      rateLimited:
        'The lane did not open: too many lanes were opened from this address. Try again later.',
      refused: 'The lane did not open: the server refused the request.',
      unavailable: 'The lane did not open: the server could not be reached. Try again.',
    };
    for (const [laneError, text] of Object.entries(words)) {
      const view: RegisterView = { ...INITIAL_VIEW, laneError: laneError as LaneError };
      expect(statusText(view), laneError).toBe(`No lane is open.${text}`);
    }
  });

  it("[T16] shows the server's last error as plain text", () => {
    const view = liveView({ serverError: 'rateLimited' });
    expect(statusText(view)).toBe(
      'Connected. The screen shows the current basket.Server error: too many actions came in a short time. Wait a moment and try again.',
    );
    expect(statusText(liveView({ serverError: 'sessionExpired', phase: 'ended' }))).toContain(
      'Server error: the session expired.',
    );
  });

  it('[F09] offers Load sample on a fresh basket while live, and it sends LoadSample on that generation', () => {
    const view = liveView({ basket: FRESH_BASKET });
    expect(showsLoadSample(view)).toBe(true);
    expect(loadSampleCommand(view)).toEqual({ type: 'LoadSample', generation: GENERATION });

    const { actions, sent, opened } = recorder();
    const controls = controlsIn(renderPanel(LanePanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      ['Load sample', false],
    ]);
    controls.forEach(click);
    expect(sent).toEqual([{ type: 'LoadSample', generation: GENERATION }]);
    expect(opened).toEqual([]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] offers Load sample only at revision 0 of a SCANNING basket', () => {
    const changed = liveView({ basket: basketOf({ lines: [], revision: 1 }) });
    const ready = liveView({ basket: basketOf({ lines: [], revision: 0, state: 'READY' }) });
    const closed = liveView({ basket: basketOf({ lines: [], revision: 0, state: 'CLOSED' }) });
    for (const view of [liveView(), changed, ready, closed]) {
      expect(showsLoadSample(view)).toBe(false);
      expect(loadSampleCommand(view)).toBeNull();
      expect(controlsFor(view)).toEqual([]);
    }
  });

  it("[T16] shows the idle warning with its expiry on this browser's clock, and a Stay signed in button", () => {
    const offset = 5_000;
    const view = liveView({ sessionExpiresAt: EXPIRES_AT, serverClockOffsetMs: offset });
    const browserTime = new Date(EXPIRES_AT - offset);
    expect(idleWarning(view)).toEqual({ expiresAt: browserTime });

    const html = markup(LanePanel, view);
    expect(html.toLowerCase()).toContain(
      `<time datetime="${browserTime.toISOString().toLowerCase()}">`,
    );
    expect(statusText(view)).toBe(
      `Connected. The screen shows the current basket.Idle warning: this session ends at ${formatClockTime(browserTime)} unless you stay signed in.`,
    );
    expect(controlsFor(view).map((control) => [control.name, control.disabled])).toEqual([
      ['Stay signed in', false],
    ]);
  });

  it('[F09] shows the expiry as a time of day', () => {
    expect(formatClockTime(new Date(EXPIRES_AT), 'UTC')).toMatch(/^10:32:05\s?(am|AM)$/);
    expect(formatClockTime(new Date(Date.UTC(2026, 11, 9, 15, 4, 0)), 'UTC')).toMatch(
      /^3:04:00\s?(pm|PM)$/,
    );
  });

  it('[F09] says the session ends soon when its expiry cannot be shown as a date', () => {
    const view = liveView({ sessionExpiresAt: Number.MAX_SAFE_INTEGER });
    expect(idleWarning(view)).toEqual({ expiresAt: null });
    expect(statusText(view)).toContain(
      'Idle warning: this session ends soon unless you stay signed in.',
    );
    expect(markup(LanePanel, view)).not.toContain('<time');
  });

  it('[F09] Stay signed in sends ExtendSession', () => {
    const view = liveView({ sessionExpiresAt: EXPIRES_AT });
    expect(extendSessionCommand(view)).toEqual({ type: 'ExtendSession' });
    const { actions, sent } = recorder();
    click(controlNamed(controlsIn(renderPanel(LanePanel, view, actions)), 'Stay signed in'));
    expect(sent).toEqual([{ type: 'ExtendSession' }]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] shows no idle warning when none stands', () => {
    expect(idleWarning(liveView())).toBeNull();
    expect(extendSessionCommand(liveView())).toBeNull();
    expect(statusText(liveView())).not.toContain('Idle warning');
    const ended = liveView({ phase: 'ended', sessionExpiresAt: EXPIRES_AT });
    expect(idleWarning(ended)).toBeNull();
  });

  it('[T16] every lane control but opening a new lane is off unless the lane is live', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase, basket: FRESH_BASKET, sessionExpiresAt: EXPIRES_AT });
      expect([loadSampleCommand(view), extendSessionCommand(view)], phase).toEqual([null, null]);
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(LanePanel, view, actions));
      for (const control of controls) {
        const opensLane = control.name === 'Start empty' || control.name === 'Load sample';
        const on = opensLane && (phase === 'noLane' || phase === 'ended');
        expect(control.disabled, `${phase}: ${control.name}`).toBe(!on);
      }
      controls.filter((control) => control.disabled).forEach(click);
      expect(sent, phase).toEqual([]);
    }
    const reconnecting = liveView({
      phase: 'reconnecting',
      basket: FRESH_BASKET,
      sessionExpiresAt: EXPIRES_AT,
    });
    expect(controlsFor(reconnecting).map((control) => [control.name, control.disabled])).toEqual([
      ['Stay signed in', true],
      ['Load sample', true],
    ]);
  });

  it('[T16] uses native buttons only, with no tabindex or autofocus', () => {
    const views = [
      INITIAL_VIEW,
      liveView({ basket: FRESH_BASKET, sessionExpiresAt: EXPIRES_AT }),
      liveView({ basket: sampleBasketIn('CLOSED') }),
    ];
    for (const view of views) {
      const html = markup(LanePanel, view);
      expect((html.match(/<button /g) ?? []).length).toBe(
        (html.match(/<button type="button"/g) ?? []).length,
      );
      expect(html).not.toMatch(/tabindex|autofocus|<input|<h[12][\s>]/i);
    }
  });
});
