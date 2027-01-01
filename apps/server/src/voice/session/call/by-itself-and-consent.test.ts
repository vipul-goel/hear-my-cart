import { DraftIdSchema, RequestIdSchema, VersionSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  CALLER_ON,
  PLATFORM_ERROR,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  prompt,
} from '../playback/test-support.js';
import { REPLAY_HOLD_LIMIT_MS, type ConfirmationSubject, type Utterance } from '../types.js';
import {
  GUARD_MS,
  LAST_PIECE,
  PLAYED,
  QUIET_MS,
  READBACK,
  TRACKERS,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  questionEnds,
  restMs,
  type CallHarness,
} from './test-support.js';

/*
 * What the call says by itself and the consent gate of the real session: an alert and the correction
 * of a value already said are not sent between a question and its yes, and hold up nothing that the
 * gate has to say (docs/TEST_PLAN.md, T05, T06 and T13). `reading-and-consent.test.ts` has the same of
 * the reading of the bill. What these lines say once the question is over is in `dialog/alerts` and
 * `session/facts`: here each has fixed words.
 */

const NEWS = 'Your current total is one thousand five hundred forty rupees.';
const FLOW_SAYS = 'What the flow says.';

interface Kind {
  readonly name: string;
  readonly line: Pick<Utterance, 'priority' | 'corrects'>;
  /** Speech interpretation is paused: the caller answers by key alone. */
  readonly paused: boolean;
}

const ALERT: Kind = { name: 'an alert', line: { priority: 'alert' }, paused: false };
const CORRECTION: Kind = {
  name: 'a correction',
  line: { priority: 'alert', corrects: true },
  paused: false,
};
const IN_PAUSE: Kind = {
  name: 'a correction with speech paused',
  line: { priority: 'answer', corrects: true },
  paused: true,
};

const DRAFT: ConfirmationSubject = { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') };
const OFFER: ConfirmationSubject = {
  kind: 'withdrawal',
  requestId: RequestIdSchema.parse('request-a'),
};

/** Each line while a draft waits, and while an offer to withdraw does. */
const CASES = [ALERT, CORRECTION, IN_PAUSE].flatMap((kind) => [
  { ...kind, subject: DRAFT, question: 'a draft' },
  { ...kind, subject: OFFER, question: 'an offer to withdraw' },
]);

/** The call says it by itself. */
function news(h: CallHarness, { line }: Pick<Kind, 'line'>): void {
  h.session.speech.say({ ...line, render: () => NEWS });
}

/** Opens a question about this, and lets its first second be played. */
function asking(h: CallHarness, { subject, paused }: (typeof CASES)[number]): void {
  if (paused) h.session.setPaused(true);
  h.ask({ subject });
  h.send();
  expect(h.fresh()).toEqual([READBACK]);
  h.scheduler.advanceBy(300);
  h.hear(SPEECH_ON);
  h.scheduler.advanceBy(1_000);
}

/** Everything sent since this was asked last, the time moved on by this much first. */
function after(h: CallHarness, ms: number): string[] {
  h.scheduler.advanceBy(ms);
  return h.fresh();
}

const consents = (h: CallHarness): number => h.told.filter((what) => what === 'consented').length;

describe.each(TRACKERS)('[T05][T06] $name: what the call says by itself and a question', (on) => {
  it.each(CASES)(
    '[T05][T06][F05] $name, queued in the moment before $question is read back or at any time after: not sent as long as that waits, and once after',
    ({ line, subject, paused }) => {
      for (const before of [true, false]) {
        const h = harness(on.track);
        if (paused) h.session.setPaused(true);
        if (before) news(h, { line });
        h.ask({ subject });
        expect(after(h, 0)).toEqual([READBACK]);
        h.scheduler.advanceBy(5_000);
        if (!before) news(h, { line });
        const sent = after(h, 39_000);
        expect(h.session.gate.pending(), 'still open').not.toBeNull();
        expect(sent).not.toContain(NEWS);
        h.scheduler.advanceBy(10_000);
        expect(h.told).toContain('expired');
        expect(after(h, 60_000).filter((words) => words === NEWS)).toHaveLength(1);
      }
    },
  );

  it.each(CASES)(
    '[T06][F05] $name holds up no reading of $question: after a cut, after a platform error, and for a 7 or words that are no answer',
    (one) => {
      const signs = [
        cutOff(),
        [PLATFORM_ERROR],
        [keyPress('7')],
        ...(one.paused ? [] : [[prompt('how much is that')]]),
      ];
      for (const wires of signs) {
        const lines = (queued: boolean): string[] => {
          const h = harness(on.track);
          if (one.paused) h.session.setPaused(true);
          if (queued) news(h, one);
          h.ask({ subject: one.subject });
          h.send();
          h.scheduler.advanceBy(300);
          h.hear(SPEECH_ON);
          h.scheduler.advanceBy(1_000);
          h.hear(...wires);
          const sent = after(h, 20_000);
          expect(h.session.gate.pending(), 'still open').not.toBeNull();
          return sent;
        };
        const without = lines(false);
        expect(without.filter((words) => words === READBACK).length).toBeGreaterThan(1);
        expect(lines(true)).toEqual(without);
      }
    },
  );

  it.each(CASES)(
    '[T05][T06][F05] $name goes once $question is over, whatever ended it, and behind what the flow says to that',
    (one) => {
      for (const reason of ['cancelled', 'replaced', 'targetChanged', 'laneReset'] as const) {
        const h = harness(on.track);
        asking(h, one);
        news(h, one);
        h.scheduler.advanceBy(3_000);
        h.fresh();
        h.session.gate.end(reason);
        h.say('answer', FLOW_SAYS);
        expect(after(h, 0), reason).toEqual([FLOW_SAYS, NEWS]);
      }
    },
  );

  it.each(CASES)(
    '[T06][F05] $name goes after a 2, which ends $question, and after a spoken no with the quiet that follows words',
    (one) => {
      for (const spoken of one.paused ? [false] : [false, true]) {
        const h = harness(on.track);
        asking(h, one);
        news(h, one);
        h.hear(spoken ? prompt('no') : keyPress('2'));
        h.say('answer', FLOW_SAYS);
        expect(h.session.gate.pending()).toBeNull();
        if (spoken) {
          expect(after(h, QUIET_MS - 1)).toEqual([FLOW_SAYS]);
          expect(after(h, 1)).toEqual([NEWS]);
        } else expect(after(h, 0)).toEqual([FLOW_SAYS, NEWS]);
      }
    },
  );

  it.each(CASES)(
    '[T05][T06][F05] $name goes on waiting when another question takes the place of $question at once',
    (one) => {
      const h = harness(on.track);
      asking(h, one);
      news(h, one);
      h.ask({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-b') },
        targetVersion: VersionSchema.parse(6),
        currentTargetVersion: () => VersionSchema.parse(6),
      });
      expect(h.told).toContain('replaced');
      expect(after(h, 0)).toEqual([READBACK]);
      expect(after(h, 30_000)).not.toContain(NEWS);
      expect(h.session.gate.pending()).not.toBeNull();
      h.session.gate.end('cancelled');
      expect(after(h, 0)).toEqual([NEWS]);
    },
  );

  it.each(CASES)(
    '[T05][T06][F05] $question is opened as $name is being worded: the words it has by then are not sent, and it is worded anew once that is over',
    (one) => {
      const h = harness(on.track);
      if (one.paused) h.session.setPaused(true);
      let wordings = 0;
      h.session.speech.say({
        ...one.line,
        render: () => {
          wordings += 1;
          if (wordings === 1) h.ask({ subject: one.subject });
          return NEWS;
        },
      });
      expect(after(h, 0)).toEqual([READBACK]);
      expect(after(h, 30_000)).not.toContain(NEWS);
      expect(wordings).toBe(1);
      h.session.gate.end('cancelled');
      expect(after(h, 0)).toEqual([NEWS]);
      expect(wordings).toBe(2);
    },
  );

  it('[T06][F03] speech is paused with a question open, which ends it: an alert waits for the pause to be over, and a correction queued as an answer goes', () => {
    const h = harness(on.track);
    h.asking();
    news(h, ALERT);
    h.session.speech.say({ ...IN_PAUSE.line, render: () => 'The total changed.' });
    expect(after(h, 5_000)).not.toContain('The total changed.');
    h.session.setPaused(true);
    h.say('answer', FLOW_SAYS);
    expect(h.told).toContain('paused');
    expect(after(h, 60_000)).toEqual([FLOW_SAYS, 'The total changed.']);
    h.session.setPaused(false);
    expect(after(h, 0)).toEqual([NEWS]);
  });
});

describe('[T05][T06] a yes counts with a line waiting that the call wants to say by itself', () => {
  it.each(CASES)(
    '[T05][T06][F05] $name queued while $question is read back: the first 1 after the guard window gives consent, once, with nothing read again, and the line follows',
    (one) => {
      for (const played of PLAYED) {
        const h = harness(eventTracker);
        asking(h, one);
        news(h, one);
        questionEnds(h, played);
        h.scheduler.advanceBy(restMs(played) + GUARD_MS);
        expect(h.session.gate.pending()?.state).toBe('armed');
        expect(after(h, 2_000)).toEqual([]);
        h.hear(keyPress('1'));
        h.say('answer', FLOW_SAYS);
        h.say('outcome', 'It is on the cashier’s screen.');
        expect(consents(h)).toBe(1);
        expect(after(h, 0)).toEqual(['It is on the cashier’s screen.', FLOW_SAYS, NEWS]);
        expect(after(h, 60_000)).toEqual([]);
        expect(consents(h)).toBe(1);
      }
    },
  );

  it.each(CASES.filter(({ paused }) => !paused))(
    '[T05][T06][F05] $name queued while $question waits for its answer: the first spoken yes gives consent, once, with nothing read again, and the line follows in the next quiet',
    (one) => {
      const h = harness(eventTracker);
      asking(h, one);
      questionEnds(h, 'as one piece');
      h.scheduler.advanceBy(1_000);
      news(h, one);
      h.scheduler.advanceBy(WELL_AFTER_MS);
      expect(h.fresh()).toEqual([]);
      h.hear(CALLER_ON);
      h.scheduler.advanceBy(400);
      h.hear(prompt('yes'));
      h.say('answer', FLOW_SAYS);
      expect(consents(h)).toBe(1);
      expect(after(h, QUIET_MS - 1)).toEqual([FLOW_SAYS]);
      expect(after(h, 1)).toEqual([NEWS]);
      expect(after(h, 60_000)).toEqual([]);
      expect(consents(h)).toBe(1);
    },
  );

  it('[T06][F05] a question read again after a cut, with speech paused and a correction waiting before it: the 1 after that reading gives consent', () => {
    const h = harness(eventTracker);
    h.session.setPaused(true);
    news(h, IN_PAUSE);
    h.ask({ subject: OFFER });
    expect(after(h, 300)).toEqual([READBACK]);
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    h.hear(...cutOff());
    expect(after(h, REPLAY_HOLD_LIMIT_MS - 1)).toEqual([]);
    expect(after(h, 1), 'read again, and nothing before or after it').toEqual([READBACK]);
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    h.hear(piece(READBACK), { type: 'info', name: 'agentSpeaking', value: 'off' });
    h.scheduler.advanceBy(GUARD_MS);
    h.hear(keyPress('1'));
    h.say('answer', FLOW_SAYS);
    expect(consents(h)).toBe(1);
    expect(after(h, 0)).toEqual([FLOW_SAYS, NEWS]);
  });

  it('[T06][F05] a yes after a line that is not held, as an outcome, still sends nothing, and the question is read again past what waits', () => {
    for (const one of [ALERT, CORRECTION]) {
      const h = harness(eventTracker);
      h.reading();
      news(h, one);
      h.hear(piece(LAST_PIECE), { type: 'info', name: 'agentSpeaking', value: 'off' });
      h.scheduler.advanceBy(1_000);
      h.say('outcome', 'The cashier approved another request.');
      expect(after(h, WELL_AFTER_MS)).toEqual(['The cashier approved another request.']);
      h.hear(CALLER_ON);
      h.scheduler.advanceBy(400);
      h.hear(prompt('yes'));
      expect(consents(h)).toBe(0);
      const sent = after(h, 5_000);
      expect(sent.at(-1)).toBe(READBACK);
      expect(sent).not.toContain(NEWS);
      expect(h.session.gate.pending()).not.toBeNull();
    }
  });
});
