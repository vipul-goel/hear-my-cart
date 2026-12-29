import type { Request } from '@hear-my-cart/contracts';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { staffedCall } from '../../../../src/voice/dialog/controller/test-support.js';
import { replyWith, scriptModel } from '../conversation/call-support.js';
import {
  SETTINGS,
  STATUS_QUESTION,
  WITHDRAWALS,
  armed,
  asking,
  titledSettings,
  type Kind,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * What the caller hears when an offer to withdraw a request ends, or an answer to it does not count
 * (docs/FEATURES.md, sections 6.5 and 6.8; docs/EDGE_CASES.md, EC-CONS-20; docs/TEST_PLAN.md, T06).
 *
 * The request that the offer speaks of was sent. "Nothing was sent." could be taken to mean that the
 * cashier never got it, so no line about an offer says it. They say that the request was not
 * withdrawn. The lines at the same moments of a request that waits to be sent are as they were: there
 * nothing was sent. Every line is written out here word for word.
 */

type Lines = Readonly<Record<Kind, string>>;

/** Over any line about an offer, whatever it is about. */
const SAYS_NOTHING_SENT = /\bnothing was sent\b/i;

const PAUSED =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.';

const CANCELLED: Lines = {
  draft: 'Request cancelled. Nothing was sent.',
  withdrawal: 'Your request was not withdrawn and is still open.',
};
const TIME_IS_UP: Lines = {
  draft:
    'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.',
  withdrawal: 'The offer to withdraw timed out. Your request was not withdrawn.',
};
const TOO_EARLY: Lines = {
  draft: 'That key came too early, so it did not count. Nothing was sent.',
  withdrawal: 'That key came too early, so it did not count. Your request was not withdrawn.',
};
const KEY_BETWEEN_READINGS: Lines = {
  draft: 'The message was interrupted, so that key did not count. Nothing was sent.',
  withdrawal:
    'The message was interrupted, so that key did not count. Your request was not withdrawn.',
};
const KEY_AFTER_STOP: Lines = {
  draft:
    'That key did not count. Nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  withdrawal:
    'That key did not count. Your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
};
const STOPPED: Lines = {
  draft:
    'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
  withdrawal:
    'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.',
};
const CANNOT_CONFIRM: Lines = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};

/** Said for a yes that did not count and once the call gives up. These were right before. */
const NOT_YET = 'Your request was not withdrawn yet. Let me ask again.';

/** The request that the offer is about. */
function openRequest(call: QuestionCall): Request {
  const open = call.fakes.requests.sent().at(-1);
  if (open === undefined) throw new Error('No request was sent.');
  return open;
}

function decline(call: QuestionCall): void {
  call.fakes.requests.update(openRequest(call).requestId, {
    status: 'DECLINED',
    decision: 'declined',
  });
}

/**
 * Time passes until something is said. Gives it, and what is said at once with it. A call that knows
 * no end of a line allows for the time that its lines take before it counts the silence.
 */
async function nextLines(call: QuestionCall): Promise<string[]> {
  for (let waited = 0; waited < 25_000; waited += 50) {
    const said = call.heard();
    if (said.length > 0) return said;
    await call.pass(50);
  }
  throw new Error('Nothing was said.');
}

/** A sound of the caller cuts off a reading, once there is one. */
async function soundOverReading(call: QuestionCall): Promise<void> {
  for (let waited = 0; call.player.unheard().length === 0; waited += 50) {
    if (waited > 5_000) throw new Error('No reading came.');
    await call.pass(50);
  }
  await call.player.startPlaying({ pass: call.pass });
  await call.player.cutBySound({ pass: call.pass });
}

/** The third sound in a row was just made, and nothing was said since. */
async function threeSounds(call: QuestionCall): Promise<void> {
  for (let times = 0; times < 3; times += 1) {
    await soundOverReading(call);
    expect(call.heard().join(' ')).not.toContain('three times');
  }
}

/** What was said since the last look about the offer. The news of the request itself is left out. */
const ofTheOffer = (call: QuestionCall): string[] =>
  call.heard().filter((line) => /\bwithdraw|\bstill open\b|\bnothing was sent\b/i.test(line));

/** No line of the call since the question of an offer says that nothing was sent. */
function expectTrueOfAnOffer(call: QuestionCall): void {
  if (call.kind !== 'withdrawal') return;
  const from = call.lines().findIndex((line) => line.includes(call.question));
  expect(from, 'the offer').toBeGreaterThanOrEqual(0);
  expect(call.lines().slice(from).join(' ')).not.toMatch(SAYS_NOTHING_SENT);
}

describe.each(titledSettings(SETTINGS))('[T06] %s: the words as it ends', (_title, setting) => {
  const { kind } = setting;

  it.each([
    ['a spoken no', (call: QuestionCall) => call.words('No.')],
    ['a 2', (call: QuestionCall) => call.press('2')],
  ] as const)(
    '[T06][F05] %s, once the question was heard and while it is read (EC-CONS-20)',
    async (_what, act) => {
      for (const reach of [armed, asking]) {
        const call = await reach(setting);
        await act(call);
        await call.pass(0);
        expect(call.heard()).toEqual([CANCELLED[kind]]);
        expect(call.gate()).toBe('none');
        if (kind === 'withdrawal') expect(openRequest(call).status).toBe('DELIVERED');
        call.expectNothing();
      }
    },
  );

  it('[T06][F05] no answer for 45 seconds', async () => {
    const call = await armed(setting);
    await call.silence(DRAFT_EXPIRY_MS + 1_000);
    const said = call.heard();
    expect(said.filter((line) => /timed out/.test(line))).toEqual([TIME_IS_UP[kind]]);
    expect(call.gate()).toBe('none');
    call.expectNothing();
    expectTrueOfAnOffer(call);
  });

  it.each([
    ['star', (call: QuestionCall) => call.press('*')],
    ['"stop listening"', (call: QuestionCall) => call.words('Stop listening.')],
  ] as const)('[T06][T12] a pause with %s', async (_what, act) => {
    const call = await armed(setting);
    await act(call);
    await call.pass(0);
    expect(call.heard()).toEqual(
      kind === 'draft' ? [PAUSED] : [PAUSED, 'Your request was not withdrawn.'],
    );
    expect(call.gate()).toBe('none');
    call.expectNothing();
  });

  it('[T06][F05] a key before the guard window is over', async () => {
    const call = await asking(setting);
    await call.hearOut();
    await call.press('1');
    expect(await nextLines(call)).toEqual([TOO_EARLY[kind]]);
    call.expectNothing();
    expectTrueOfAnOffer(call);
  });

  it('[T06][F05] a key between a reading that was cut off and the next one', async () => {
    const call = await asking(setting);
    await soundOverReading(call);
    await call.press('1');
    expect((await nextLines(call))[0]).toBe(KEY_BETWEEN_READINGS[kind]);
    call.expectNothing();
    expectTrueOfAnOffer(call);
  });

  it('[T06][F05] three readings cut off, and then a key that does nothing', async () => {
    const call = await asking(setting);
    await threeSounds(call);
    expect(await nextLines(call)).toEqual([STOPPED[kind]]);
    await call.hearOut();
    await call.press('1');
    expect(await nextLines(call)).toEqual([KEY_AFTER_STOP[kind]]);
    call.expectNothing();
    expectTrueOfAnOffer(call);
  });
});

/** The tracker that never knows whether a line has ended. */
const KNOWS_NO_END: readonly Setting[] = (['draft', 'withdrawal'] as const).flatMap((kind) =>
  (['staffed', 'solo'] as const).map((mode) => ({ kind, mode, tracker: 'fail-closed' as const })),
);

describe.each(titledSettings(KNOWS_NO_END))(
  '[T06] %s: it is not certain that the question was heard out',
  (_title, setting) => {
    const { kind } = setting;

    it.each([
      ['a 1', (call: QuestionCall) => call.press('1')],
      ['a yes', (call: QuestionCall) => call.answer('Yes.')],
      ['silence', (call: QuestionCall) => call.pass(0)],
    ] as const)('[T06][F05] %s (EC-CONS-17)', async (_what, act) => {
      const call = await asking(setting);
      await call.hearOut();
      await call.pass(2_000);
      call.heard();
      await act(call);
      expect(await nextLines(call)).toEqual([CANNOT_CONFIRM[kind], call.question]);
      call.expectNothing();
      expectTrueOfAnOffer(call);
    });
  },
);

describe.each(titledSettings(WITHDRAWALS))(
  '[T06] %s: the request changes while the offer waits',
  (_title, setting) => {
    it.each([
      ['a 2', 'Press 6 for its status.', ['dtmf', { digit: '2' }]],
      ['a no', 'You can ask for its status.', ['promptFinal', { text: 'No.' }]],
    ] as const)(
      '[T06][F05] declined in the instant of %s: the line does not say that it is still open',
      async (_what, wayOn, frame) => {
        const call = await armed(setting);
        const answer = call.together(frame);
        decline(call);
        await answer;
        await call.silence(3_000);
        expect(ofTheOffer(call)).toEqual([`Your request was not withdrawn. ${wayOn}`]);
        expectTrueOfAnOffer(call);
        call.expectNothing();
      },
    );

    it('[T06][F05] the cashier wants to talk about it: the offer ends, and the call says by itself that it was not withdrawn', async () => {
      const call = await armed(setting);
      call.fakes.requests.update(openRequest(call).requestId, { status: 'DISCUSS' });
      await call.silence(3_000);
      expect(ofTheOffer(call)).toEqual([
        'The status of your request changed, so it was not withdrawn. You can ask for its status.',
      ]);
      expect(call.gate()).toBe('none');
      expectTrueOfAnOffer(call);
      call.expectNothing();
    });

    it.each([
      ['a 1', 'Press 6 for its status.', (call: QuestionCall) => call.press('1')],
      ['a yes', 'You can ask for its status.', (call: QuestionCall) => call.answer('Yes.')],
    ] as const)(
      '[T06][F05] %s that finds the status changed: the same line',
      async (_what, wayOn, act) => {
        const call = await armed(setting);
        // The register took the cashier's step first, and the call has not heard of it.
        const { request } = call.fakes;
        const withdraw = request.withdraw.bind(request);
        request.withdraw = (consent) => {
          call.fakes.requests.update(openRequest(call).requestId, { status: 'DISCUSS' });
          return withdraw(consent);
        };
        await act(call);
        await call.silence(3_000);
        expect(ofTheOffer(call)).toEqual([
          `The status of your request changed, so it was not withdrawn. ${wayOn}`,
        ]);
        expect(openRequest(call).status).toBe('DISCUSS');
        expectTrueOfAnOffer(call);
      },
    );

    it('[T06][F05] a yes that does not count, as nothing shows when it was begun, keeps its own line', async () => {
      const call = await armed(setting);
      await call.words('Yes.');
      await call.pass(0);
      expect(call.heard()).toEqual([NOT_YET, call.question]);
      call.expectNothing();
    });
  },
);

/** The offer with the keys that a paused call names after it. */
const PAUSED_KEYS = ' Press 1 for yes, 2 for no.';

describe.each(titledSettings(WITHDRAWALS))(
  '[T06][T12] %s: the words while speech is paused',
  (_title, setting) => {
    /** Speech is paused, and 6 gives the offer once more. Nothing of it has been played. */
    async function pausedOffer(): Promise<QuestionCall> {
      const call = await armed(setting);
      await call.press('*');
      await call.hearOut();
      call.heard();
      await call.press('6');
      expect(call.heard().at(-1)).toBe(`${call.question}${PAUSED_KEYS}`);
      return call;
    }

    it('[T06][T12] a 2 keeps the request', async () => {
      const call = await pausedOffer();
      await call.press('2');
      expect(call.heard()).toEqual([CANCELLED.withdrawal]);
      call.expectNothing();
    });

    it('[T06][T12] three readings cut off: the keys alone', async () => {
      const call = await pausedOffer();
      await threeSounds(call);
      expect(await nextLines(call)).toEqual([
        'The message was interrupted three times, so your request was not withdrawn. Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
      ]);
      call.expectNothing();
    });

    it('[T06][T12] the status changed: the key for it', async () => {
      const call = await pausedOffer();
      call.fakes.requests.update(openRequest(call).requestId, { status: 'DISCUSS' });
      await call.silence(3_000);
      expect(ofTheOffer(call)).toEqual([
        'The status of your request changed, so it was not withdrawn. Press 6 for its status.',
      ]);
      expectTrueOfAnOffer(call);
    });
  },
);

describe.each(titledSettings(SETTINGS.filter(({ kind }) => kind === 'draft')))(
  '[T06][T12] %s, prepared while speech was on: the pause',
  (_title, setting) => {
    it('[T06][T12] ends it, and a 1 after that sends nothing', async () => {
      const call = await armed(setting);
      await call.press('*');
      await call.hearOut();
      call.heard();
      await call.press('1');
      await call.silence(3_000);
      call.expectNothing();
      expect(call.heard().join(' ')).not.toContain(call.question);
    });
  },
);

describe('[T06] an offer to withdraw that the call could not make', () => {
  it.each([
    ['6', (h: Awaited<ReturnType<typeof staffedCall>>) => h.press('6')],
    ['the status asked for in speech', null],
  ] as const)(
    '[T06][F05] after %s: the request was not withdrawn, and nothing is said of sending',
    async (_what, act) => {
      let fails = false;
      const h = await staffedCall({
        parts: (real) => ({
          ...real,
          draft: {
            ...real.draft,
            offerWithdrawal: (request, session) => {
              const { gate } = session;
              const failing: typeof gate = {
                ...gate,
                begin: (confirmation) => {
                  if (fails) throw new Error('The gate cannot open this confirmation.');
                  return gate.begin(confirmation);
                },
              };
              real.draft.offerWithdrawal(
                request,
                Object.create(session, { gate: { value: failing } }) as typeof session,
              );
            },
          },
        }),
      });
      const coffee = h.fakes.register.line('COF-I');
      if (coffee === null) throw new Error('No instant coffee is on the bill.');
      scriptModel(h).answer(STATUS_QUESTION, replyWith({ kind: 'query', field: 'status' }));
      const made = h.fakes.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
      if (!made.ok) throw new Error('The request was refused.');
      const placed = h.fakes.request.submit({
        id: 'placed-before',
        call: h.fakes.callHandle,
        subject: { kind: 'draft', draftId: made.value.draft.draftId },
        targetVersion: made.value.draft.lineVersion,
        state: 'consumed',
      });
      if (!placed.ok) throw new Error('The request was refused.');
      h.fakes.requests.update(placed.value.requestId, { status: 'DELIVERED' });
      await h.settle(3_000);
      h.fresh();

      fails = true;
      if (act === null) h.speak(STATUS_QUESTION);
      else act(h);
      await h.settle(3_000);
      const said = h.fresh();
      expect(said.at(-1)).toBe(
        'I could not offer to withdraw your request. Your request was not withdrawn.',
      );
      expect(said.join(' ')).not.toMatch(SAYS_NOTHING_SENT);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(h.fakes.request.open()?.status).toBe('DELIVERED');
    },
  );
});
