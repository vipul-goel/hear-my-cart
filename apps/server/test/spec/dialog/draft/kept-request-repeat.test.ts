import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  QuestionCall,
  STATUS_QUESTION,
  WITHDRAWALS,
  answerWith,
  titledSettings,
  type Mode,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A caller kept a request, and asks to hear the last answer again (docs/FEATURES.md, sections 6.2,
 * 6.5 and 6.6; docs/TEST_PLAN.md, T06). A line that says the request was not withdrawn is said again
 * only while it holds. Once the request was withdrawn, approved or closed, "repeat" and 7 say how
 * things stand, and never that line: not by itself, not after an alert that came in between, and not
 * where it would be taken to speak of a later request.
 *
 * What makes a row a test of that rule is that the line would be said again if the request had stayed
 * open. For each way to keep a request a control says so, with the same steps and the exact words.
 *
 * - An approval has no news of its own, and an alert after the news of an outcome is no answer. The
 *   line is still the last answer there, and only the rule keeps it from being said.
 * - With nothing after the news of an outcome, that news is the last thing the call said, and a rule
 *   of its own has "repeat" and 7 say how the request stands.
 * - A caller withdraws a request by asking for its status and answering a new offer. Those are answers
 *   too, and the news of the withdrawal is itself the last thing said there: such a row cannot tell
 *   whether the rule holds. So the request is also withdrawn on the register with no words of the
 *   caller, which leaves the line the last answer. The same holds for a later request: once the caller
 *   asks for it, and once with no words of theirs.
 * - Once speech is on again after a pause, "Speech is on again." is the last answer, whatever becomes
 *   of the request. The line for the pause is the last answer only while speech is paused. Then only
 *   keys work and no alert is said.
 *
 * The shopper has nothing read by itself after the opening, since alerts are told only then: of a line
 * that was read by itself "repeat" and 7 say that line again.
 */

const KEPT = 'Your request was not withdrawn and is still open.';
const TIME_WAS_UP = 'The offer to withdraw timed out. Your request was not withdrawn.';
const STATUS_CHANGED = 'The status of your request changed, so it was not withdrawn.';
const KEPT_ON_PAUSE = 'Your request was not withdrawn.';
const ON_AGAIN = 'Speech is on again.';

const WITHDREW = 'You withdrew your request for instant coffee. Two packets are on the register.';
const APPROVED = 'Approved. I’m waiting for the register.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const EXPIRED =
  'Your request for instant coffee expired before the cashier acted on it. You can make a new request.';
const DISCUSS = 'The cashier would like to check the item with you.';
const DELIVERED: Readonly<Record<Mode, string>> = {
  staffed: 'Your request is on the cashier’s screen.',
  solo: 'The simulated cashier received your request and is checking it.',
};
/** The bill with one coffee, and with one, two or three boxes of tea. */
const APPLIED = ['nine hundred', 'one thousand sixty', 'one thousand two hundred twenty'].map(
  (rupees) => `Your bill now shows one packet. Your current total is ${rupees} rupees.`,
);

const lastRequest = (call: QuestionCall): Request => {
  const last = call.fakes.requests.sent().at(-1);
  if (last === undefined) throw new Error('No request was sent.');
  return last;
};

function approve(call: QuestionCall): void {
  const { requestId, timestamps } = lastRequest(call);
  const now = call.now();
  call.fakes.requests.update(requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...timestamps, approvedAt: now, updatedAt: now },
  });
}

/** The register shows the change that the cashier approved. */
function apply(call: QuestionCall): void {
  approve(call);
  const line = call.fakes.register.setQuantity('COF-I', 1);
  const view = call.fakes.query.view();
  if (!view.available) throw new Error('The bill cannot be read.');
  call.fakes.requests.update(lastRequest(call).requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: line.version,
      quantity: 1,
      discountPaise: line.discountPaise,
    },
  });
}

/** The ways to ask to hear it again. */
interface Again {
  readonly what: '"repeat"' | '7';
  readonly act: (call: QuestionCall) => Promise<void>;
}
const SEVEN: Again = { what: '7', act: (call) => call.press('7') };
const AGAIN: readonly Again[] = [
  { what: '"repeat"', act: (call) => call.answer('Repeat.') },
  SEVEN,
];

/** A way to keep a request. */
interface Keep {
  readonly how: string;
  readonly act: (call: QuestionCall) => Promise<void>;
  /** What is said for a repeat then, while the request is open. */
  readonly line: (again: Again) => string;
}

/** Each leaves the line that the request was not withdrawn as the last answer. */
const KEEP: readonly Keep[] = [
  { how: 'a no', act: (call) => call.words('No.'), line: () => KEPT },
  { how: 'a 2', act: (call) => call.press('2'), line: () => KEPT },
  {
    how: 'an offer that timed out',
    act: (call) => call.silence(DRAFT_EXPIRY_MS + 1_000),
    line: () => TIME_WAS_UP,
  },
  {
    how: 'an offer that ended as the cashier wanted to talk',
    act: async (call) => {
      call.fakes.requests.update(lastRequest(call).requestId, { status: 'DISCUSS' });
      await call.pass(2_000);
    },
    line: ({ what }) =>
      `${STATUS_CHANGED} ${what === '7' ? 'Press 6 for its status.' : 'You can ask for its status.'}`,
  },
];

/** Another answer is the last one after this. */
const PAUSE_AND_ON_AGAIN: Keep = {
  how: 'a pause, and speech on again',
  act: async (call) => {
    await call.press('*');
    await call.hearOut();
    await call.press('*');
  },
  line: () => ON_AGAIN,
};

/** What becomes of the request after that. */
interface End {
  readonly how: string;
  readonly status: Request['status'];
  readonly act: (call: QuestionCall) => Promise<void> | void;
  /** How the request stands then, after so many changes of the tea. */
  readonly standing: (alerts: number) => string;
  /** The call says so by itself, as a line that is no answer. */
  readonly news: boolean;
}

const update =
  (change: Partial<Request>) =>
  (call: QuestionCall): void => {
    call.fakes.requests.update(lastRequest(call).requestId, change);
  };

const DECLINE: End = {
  how: 'declined',
  status: 'DECLINED',
  act: update({ status: 'DECLINED', decision: 'declined' }),
  standing: () => DECLINED,
  news: true,
};

/** Each leaves the last answer as it was. */
const ENDS: readonly End[] = [
  {
    how: 'withdrawn with no words of the caller',
    status: 'WITHDRAWN',
    act: update({ status: 'WITHDRAWN' }),
    standing: () => WITHDREW,
    news: true,
  },
  {
    how: 'approved',
    status: 'APPROVED_PENDING',
    act: approve,
    standing: () => APPROVED,
    news: false,
  },
  {
    how: 'approved and applied',
    status: 'VERIFIED',
    act: apply,
    standing: (alerts) => APPLIED[alerts] ?? 'no such bill',
    news: true,
  },
  DECLINE,
  {
    how: 'expired',
    status: 'EXPIRED',
    act: update({ status: 'EXPIRED', expiredReason: 'timeout' }),
    standing: () => EXPIRED,
    news: true,
  },
];

/** This one brings new answers. */
const WITHDRAWN_BY_VOICE: End = {
  how: 'withdrawn by the caller, whose own words bring new answers',
  status: 'WITHDRAWN',
  act: async (call) => {
    await call.answer(STATUS_QUESTION);
    expect(call.lines().at(-1), 'a new offer').toContain(call.asks);
    await call.freshYes();
  },
  standing: () => WITHDREW,
  news: true,
};

/** What the model makes of words about the tea, with the reference the call gave it. */
const aboutTheTea =
  (kind: 'watch' | 'removeDraft') =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const tea = candidates.find(({ label }) => /\btea\b/i.test(label));
    if (tea === undefined) throw new Error('No tea was among the items sent to the model.');
    return answerWith({ kind, ref: tea.ref });
  };

/** The caller follows the tea, and the offer to withdraw the coffee was heard to its end. */
async function offered(setting: Setting): Promise<QuestionCall> {
  const call = new QuestionCall({ ...setting, readsNothing: true });
  await call.linked();
  await call.pass(3_000);
  call.reply('Follow the tea.', aboutTheTea('watch'));
  await call.answer('Follow the tea.');
  await call.silence(3_000);
  await call.askAnew();
  await call.untilArmed();
  expect(call.heard()).toEqual([]);
  return call;
}

/** The cashier scans one more tea. */
function scanTea(call: QuestionCall): void {
  const quantity = call.fakes.register.line('TEA')?.quantity ?? 0;
  call.fakes.register.setQuantity('TEA', quantity + 1);
}

/** The same, and the caller hears of it. */
async function hearAlert(call: QuestionCall): Promise<void> {
  const from = call.lines().length;
  scanTea(call);
  await call.silence(5_000);
  expect(call.lines().slice(from).join(' '), 'an alert').toMatch(
    /\bboxes of tea are on the register\b/i,
  );
}

/** Everything was heard. The caller asks to hear it again. Gives what is said for that. */
async function askAgain(call: QuestionCall, again: Again): Promise<string[]> {
  await call.silence(3_000);
  call.heard();
  await again.act(call);
  await call.pass(2_000);
  return call.heard();
}

/** The caller asks twice, and each time hears this line and nothing else. */
async function expectSaid(call: QuestionCall, again: Again, line: string): Promise<void> {
  for (const time of ['first', 'second']) {
    expect(await askAgain(call, again), `${again.what}, the ${time} time`).toEqual([line]);
  }
}

type When = 'before' | 'after';
const ALERTS: readonly (readonly [string, readonly When[]])[] = [
  ['nothing else', []],
  ['an alert before that', ['before']],
  ['an alert after that', ['after']],
  ['an alert before and after that', ['before', 'after']],
];

/** The request was kept, and then this became of it, or nothing did: the steps are the same. */
async function keptThen(
  setting: Setting,
  keep: Keep,
  end: End | null,
  alerts: readonly When[],
): Promise<QuestionCall> {
  const call = await offered(setting);
  await keep.act(call);
  await call.silence(3_000);
  const before = alerts.filter((when) => when === 'before').length;
  if (before > 0) await hearAlert(call);
  const from = call.lines().length;
  await end?.act(call);
  await call.silence(3_000);
  if (end === null) {
    expect(['DELIVERED', 'DISCUSS'], 'still open').toContain(lastRequest(call).status);
  } else {
    expect(lastRequest(call).status).toBe(end.status);
    const news = call.lines().slice(from).includes(end.standing(before));
    expect(news, 'news of it').toBe(end.news);
  }
  if (alerts.includes('after')) await hearAlert(call);
  return call;
}

/** The offer was heard, and speech is paused. Nothing the caller says is taken up. */
async function paused(setting: Setting): Promise<QuestionCall> {
  const call = await offered(setting);
  await call.press('*');
  await call.silence(3_000);
  expect(call.lines().at(-1)).toBe(KEPT_ON_PAUSE);
  return call;
}

/**
 * A later request, for the bread, that no words of the caller asked for: it is placed as if it had
 * been sent, so that the last answer stays what it was.
 */
function placeLater(call: QuestionCall): void {
  const { fakes } = call;
  const bread = fakes.register.line('BRD');
  if (bread === null) throw new Error('No bread is on the bill.');
  const made = fakes.draft.create(bread.lineId, { kind: 'setQuantity', quantity: 5 });
  if (!made.ok) throw new Error(`The request was refused: ${made.error}`);
  const { draft } = made.value;
  const placed = fakes.request.submit({
    id: 'placed-later',
    call: fakes.callHandle,
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion: draft.lineVersion,
    state: 'consumed',
  });
  if (!placed.ok) throw new Error(`The request was refused: ${placed.error}`);
}

const titledKeep = (keeps: readonly Keep[]) => keeps.map((keep) => [keep.how, keep] as const);
const titledEnds = (ends: readonly End[]) => ends.map((end) => [end.how, end] as const);

describe.each(titledSettings(WITHDRAWALS))('[T06] %s, kept', (_title, setting) => {
  describe.each(titledKeep(KEEP))('[T06] after %s', (_how, keep) => {
    it.each(ALERTS)(
      '[T06][F05] the request stays open, with %s: "repeat" and 7 say the line again, each time',
      async (_between, alerts) => {
        for (const again of AGAIN) {
          const call = await keptThen(setting, keep, null, alerts);
          await expectSaid(call, again, keep.line(again));
        }
      },
    );

    describe.each(titledEnds([...ENDS, WITHDRAWN_BY_VOICE]))(
      '[T06] the request is %s',
      (_end, end) => {
        it.each(ALERTS)(
          '[T06][F05] with %s: "repeat" and 7 say how it stands, and no longer that it was not withdrawn, or that it is still open',
          async (_between, alerts) => {
            for (const again of AGAIN) {
              const call = await keptThen(setting, keep, end, alerts);
              await expectSaid(call, again, end.standing(alerts.length));
            }
          },
        );
      },
    );
  });

  describe('[T06] while speech is paused', () => {
    it('[T06][F05] the request stays open: 7 says the line again, each time', async () => {
      await expectSaid(await paused(setting), SEVEN, KEPT_ON_PAUSE);
    });

    it.each(titledEnds(ENDS))(
      '[T06][F05] the request is %s: 7 says how it stands, and no longer that it was not withdrawn',
      async (_how, end) => {
        const call = await paused(setting);
        await end.act(call);
        await call.silence(3_000);
        expect(lastRequest(call).status).toBe(end.status);
        await expectSaid(call, SEVEN, end.standing(0));
      },
    );

    it('[T06][F05] the request is withdrawn with 6 and 1: 7 says so', async () => {
      const call = await paused(setting);
      await call.press('6');
      await call.untilArmed();
      await call.press('1');
      await call.silence(3_000);
      call.expectOnce();
      await expectSaid(call, SEVEN, WITHDREW);
    });

    it('[T06][F05] the request is approved and applied, and the call then corrects the total, which is a direct answer while speech is paused: 7 says that total', async () => {
      const corrected = 'Your current total is one thousand sixty rupees.';
      const call = await paused(setting);
      apply(call);
      await call.silence(3_000);
      call.heard();
      scanTea(call);
      await call.silence(5_000);
      expect(call.heard()).toEqual([corrected]);
      await expectSaid(call, SEVEN, corrected);
    });
  });

  describe('[T06] after a pause, and speech on again', () => {
    it.each(ALERTS)(
      '[T06][F05] the request stays open, with %s: "repeat" and 7 say that speech is on again, the last answer',
      async (_between, alerts) => {
        for (const again of AGAIN) {
          const call = await keptThen(setting, PAUSE_AND_ON_AGAIN, null, alerts);
          await expectSaid(call, again, ON_AGAIN);
        }
      },
    );

    describe.each(titledEnds([...ENDS, WITHDRAWN_BY_VOICE]))(
      '[T06] the request is %s',
      (_end, end) => {
        it.each(ALERTS)(
          '[T06][F05] with %s: "repeat" and 7 say how it stands if that was the last thing said, or else the last answer, and never that it was not withdrawn',
          async (_between, alerts) => {
            const isLast = end.news && !alerts.includes('after');
            for (const again of AGAIN) {
              const call = await keptThen(setting, PAUSE_AND_ON_AGAIN, end, alerts);
              const line =
                isLast || end === WITHDRAWN_BY_VOICE ? end.standing(alerts.length) : ON_AGAIN;
              await expectSaid(call, again, line);
            }
          },
        );
      },
    );
  });

  it.each(titledKeep([...KEEP, PAUSE_AND_ON_AGAIN]))(
    '[T06][F05] after %s, once the request was declined and a later one was sent by the caller: "repeat" and 7 speak of the later one',
    async (_how, keep) => {
      for (const again of AGAIN) {
        const call = await offered(setting);
        await keep.act(call);
        await call.declineOpen();
        call.reply('Remove the tea.', aboutTheTea('removeDraft'));
        await call.answer('Remove the tea.');
        await call.untilArmed();
        await call.press('1');
        expect(call.fakes.requests.sent(), 'a later request').toHaveLength(2);
        await call.hearOutcome();
        expect(call.fakes.request.open()?.kind).toBe('remove');
        await expectSaid(call, again, DELIVERED[setting.mode]);
        // The tea is what the later request is about: any change of it would end that request.
        update({ status: 'DISCUSS' })(call);
        await call.silence(5_000);
        await expectSaid(call, again, DISCUSS);
      }
    },
  );

  /** The request was declined, a later one was sent with no words of the caller, and an alert came. */
  async function laterWithNoWords(keep: Keep): Promise<QuestionCall> {
    const call = await keptThen(setting, keep, DECLINE, []);
    placeLater(call);
    await call.silence(3_000);
    expect(call.fakes.request.open()?.status, 'on its way to the cashier').toBe('QUEUED');
    await hearAlert(call);
    return call;
  }

  it.each(titledKeep(KEEP))(
    '[T06][F05] after %s, once the request was declined, a later one was sent with no words of the caller and an alert was said: "repeat" and 7 speak of the later one',
    async (_how, keep) => {
      for (const again of AGAIN) {
        await expectSaid(await laterWithNoWords(keep), again, 'Sending your request.');
      }
    },
  );

  it('[T06][F05] the same after a pause, and speech on again: the last answer is said, so nothing in those steps was an answer', async () => {
    for (const again of AGAIN) {
      await expectSaid(await laterWithNoWords(PAUSE_AND_ON_AGAIN), again, ON_AGAIN);
    }
  });
});
