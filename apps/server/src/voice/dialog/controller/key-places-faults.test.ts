import { describe, expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import type { FlowSession, Utterance, UtteranceId } from '../../session/index.js';
import { closeBlockedWords, reviewTotalWords } from '../../templates/outcomes/index.js';
import { withdrawOffer } from '../../templates/readback/index.js';
import { createDraftDialog } from '../draft/index.js';
import { draftEndedText } from '../draft/spoken.js';
import { actionLine } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { createPauseDialog, type PauseKeys } from '../pause/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { CallMode, DialogDeps, GuidedMenu } from '../types.js';
import { createConversationFlow, type ConversationParts } from './index.js';
import type { KeyPlaces } from './key-places.js';
import {
  AFTER_MS,
  COFFEE,
  RICE,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  openMenu,
  pressKey,
  pressKeys,
  saidWithin,
  sayWords,
  wordsResolver,
} from './key-lines-support.js';
import {
  PAUSE_NOTICE,
  SOLO_RECEIVED,
  STATUS_CHANGED_ENDED,
  STATUS_KEY_SENTENCE,
  STATUS_WORDS_SENTENCE,
  coffeeRemoval,
  decline,
  firstLineAlone,
  openNow,
  receive,
  statusOf,
} from './key-sentence-support.js';
import {
  BY_SEVEN,
  REMOVAL,
  coffeeRemovalWaits,
  failedSteps,
  firstLine,
  isReadback,
  queueLosing,
  readyRefused,
  sendFromMenu,
  sendHeard,
  statusNow,
  type Call,
  type LostLine,
  type QueueFault,
} from './menu-repeat-support.js';
import {
  partsWithoutReading,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * Two faults around the lines whose last sentence holds only in one place of the call: it names a
 * key, or says what to say there (docs/FEATURES.md, F08 and sections 6.1 and 6.4).
 *
 * 1. The object that says whether the call is still in the place such a line was queued for fails:
 *    as the place of a line is taken, as it is checked when the line is sent, or as the session is
 *    wrapped for the draft dialog (`keyPlaces.line` and `keyPlaces.statusView`). Nothing says then
 *    that the sentence holds where the call is, so the line is said without it, also when
 *    it is said again and also when no key was pressed since; every other sentence is said. A
 *    consent still reaches the draft dialog, so a confirmed request is sent once and a confirmed
 *    withdrawal withdraws once; an end of a confirmation still reaches it, so its line is said,
 *    without its sentence about the status. The failure is logged as `conversationPlaceFailed` in fixed
 *    words: no word said, no key, no digit. The pause dialog asks the same object for the place of
 *    its message (`PauseKeys.message`): when that fails, or the check it gave does, the message is
 *    said without "Press star to resume.", and star acts as ever.
 * 2. The speech queue gives no id for the line of a step of the keypad menu that stays open and
 *    moves: it throws or gives back nothing, with or without the line taken. The step still counts:
 *    the menu's earlier lines that have not been sent are withdrawn, as after any move, and a line
 *    queued for the place where the menu stood is said without its sentence of that place.
 *
 * Calls are on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * with a test resolver and no model. Every line sent is checked, in order. Each case of the second
 * part is also run with no fault, and the last tests have key places that work: there each line of
 * the first part is said whole, and nothing is logged. The receipt of a request in a solo demo
 * names no key, so it is the same with and without the fault, and in the keypad menu.
 */

interface HarnessCall extends Call {
  readonly h: ConversationHarness;
}

/* ------------------------------------------------------------------------------------------ *
 * Key places that fail
 * ------------------------------------------------------------------------------------------ */

/** One way the key places fail, at every use of it. */
interface PlacesFault {
  /** As the test names say it. */
  readonly how: string;
  readonly places: (real: KeyPlaces) => KeyPlaces;
}

const FAILED = 'The key places failed.';

const LINE_NOT_TAKEN: PlacesFault = {
  how: 'the place of a line cannot be taken',
  places: (real) => ({
    ...real,
    line: () => {
      throw new Error(FAILED);
    },
  }),
};

const CHECK_FAILS: PlacesFault = {
  how: 'the check of a line fails as the line is sent',
  places: (real) => ({
    ...real,
    line: () => () => {
      throw new Error(FAILED);
    },
  }),
};

const VIEW_FAILS: PlacesFault = {
  how: 'the session cannot be wrapped for the draft dialog',
  places: (real) => ({
    ...real,
    statusView: () => {
      throw new Error(FAILED);
    },
  }),
};

const ALL_FAIL: PlacesFault = {
  how: 'no place can be taken and the session cannot be wrapped',
  places: (real) => VIEW_FAILS.places(LINE_NOT_TAKEN.places(real)),
};

const LINE_FAULTS: readonly PlacesFault[] = [LINE_NOT_TAKEN, CHECK_FAILS, ALL_FAIL];
const VIEW_FAULTS: readonly PlacesFault[] = [VIEW_FAILS, ALL_FAIL];

/** The dialog modules with key places that fail so; with null, the real ones. */
function withFault(real: ConversationParts, fault: PlacesFault | null): ConversationParts {
  if (fault === null) return real;
  if (real.keyPlaces === undefined) throw new Error('expected the key places of the call');
  return { ...real, keyPlaces: fault.places(real.keyPlaces) };
}

/**
 * A linked call whose key places fail so; with null, the real ones. `change` makes other modules of
 * the call the test's own.
 */
async function callWith(
  mode: CallMode,
  fault: PlacesFault | null,
  change: (real: ConversationParts, deps: DialogDeps) => ConversationParts = (real) => real,
): Promise<HarnessCall> {
  const resolver = wordsResolver();
  const options: Parameters<typeof soloCall>[0] = {
    parts: (real, deps) => withFault(change({ ...real, resolver }, deps), fault),
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode };
}

/** A call that sent the removal of instant coffee by a spoken change, its status heard. */
async function sentWith(
  mode: CallMode,
  fault: PlacesFault | null,
  change?: (real: ConversationParts, deps: DialogDeps) => ConversationParts,
): Promise<HarnessCall> {
  const c = await callWith(mode, fault, change);
  c.resolver.next = coffeeRemoval(c.h);
  isReadback(c.h, await sayWords(c.h, 'Remove the coffee.'));
  await sendHeard(c.h);
  return c;
}

/**
 * The failure is logged, in fixed words alone: the record has no field but the logger's own, its
 * level, the call's handle, the event and the message, and the message names no key and no digit.
 */
function placeFailureLogged(h: ConversationHarness): void {
  const failures = h.capture
    .records()
    .filter((record) => record.event === 'conversationPlaceFailed');
  expect(failures.length, 'failures of the key places logged').toBeGreaterThan(0);
  for (const failure of failures) {
    const text = JSON.stringify({ event: failure.event, msg: failure.msg });
    expect(text, 'digits or keys in the log line').not.toMatch(/[0-9*#]|\bstar\b|\bhash\b/i);
    for (const line of h.said()) {
      expect(JSON.stringify(failure), 'words said in the log line').not.toContain(line);
    }
    expect(
      Object.keys(failure).filter((field) => !LOGGED_FIELDS.has(field)),
      'other fields in the log line',
    ).toEqual([]);
  }
  expect(failedSteps(h), 'the steps of the call logged as failed').toEqual([]);
}

const LOGGED_FIELDS: ReadonlySet<string> = new Set([
  'level',
  'time',
  'pid',
  'hostname',
  'call',
  'event',
  'msg',
]);

describe('[T12][F08] a line with a sentence of one place is said without that sentence when its place cannot be taken or checked', () => {
  for (const fault of LINE_FAULTS) {
    for (const mode of ['solo', 'staffed'] as const) {
      it(`[T12][F08] ${mode} call, ${fault.how}: the first line of the call is said without a sentence that says what to ask, also said again by 7; 0 still gives help`, async () => {
        const c = await callWith(mode, fault);
        expect(c.h.said().at(-1), 'the first line of the call').toBe(firstLineAlone(mode));
        expect(await BY_SEVEN.ask(c), 'what 7 says').toEqual([firstLineAlone(mode)]);
        expect(await pressKey(c.h, '0'), 'help').toEqual([
          helpWords(keypad.table('linked', mode), false),
        ]);
        placeFailureLogged(c.h);
      });
    }

    it(`[T12][F08] solo call, ${fault.how}: the receipt of a request is said whole and names no key, also when the hash key has opened the keypad menu before it is sent, and also said again by 7`, async () => {
      const c = await sentWith('solo', fault);
      receive(c.h);
      expect(await saidWithin(c.h, 0), 'the receipt').toEqual([SOLO_RECEIVED]);
      c.h.tracker.finish();
      expect(await BY_SEVEN.ask(c), 'what 7 says').toEqual([SOLO_RECEIVED]);

      const moved = await sentWith('solo', fault);
      receive(moved.h);
      expect(await pressKeys(moved.h, '#'), 'the lines sent').toEqual([
        SOLO_RECEIVED,
        itemLineOf(moved.h, 'opened', COFFEE),
      ]);
      placeFailureLogged(c.h);
      placeFailureLogged(moved.h);
    });

    it(`[T12][F06][F08] staffed call, ${fault.how}: the review total is said without its sentence about hearing it again, and a refused Ready without its sentence about the status`, async () => {
      const ready = await callWith('staffed', fault);
      ready.h.fakes.register.setState('READY');
      ready.h.fakes.pairing.deliver({
        kind: 'announcement',
        announcement: { kind: 'basketReady' },
      });
      expect(await saidWithin(ready.h, 0), 'the review total').toEqual([
        reviewTotalWords(ready.h.fakes.query.view(), false),
      ]);
      placeFailureLogged(ready.h);

      const blocked = await sentWith('staffed', fault);
      blocked.h.fakes.pairing.deliver({
        kind: 'announcement',
        announcement: {
          kind: 'closeBlocked',
          requestId: openNow(blocked.h).requestId,
          action: 'ready',
        },
      });
      expect(await saidWithin(blocked.h, 0), 'why Ready was refused').toEqual([
        closeBlockedWords(
          'ready',
          blocked.h.fakes.query.view(),
          lineOf(blocked.h, COFFEE).item,
          false,
        ),
      ]);
      placeFailureLogged(blocked.h);
    });

    it(`[T12][F06][F08] solo call, ${fault.how}: 6 says the receipt, which names no key, then the offer to withdraw`, async () => {
      const c = await sentWith('solo', fault);
      receive(c.h);
      expect(await saidWithin(c.h, 0), 'the receipt').toEqual([SOLO_RECEIVED]);
      c.h.tracker.finish();
      expect(await pressKey(c.h, '6'), 'what 6 says').toEqual([
        SOLO_RECEIVED,
        withdrawOffer(lineOf(c.h, COFFEE).item),
      ]);
      placeFailureLogged(c.h);
    });
  }
});

/** Facade calls that send or withdraw a request, since `mark`. */
function sendsAndWithdrawals(h: ConversationHarness, mark: number): string[] {
  return h.fakes.calls
    .slice(mark)
    .map((made) => made.method)
    .filter((method) => method === 'request.submit' || method === 'request.withdraw');
}

/** The call's draft dialog, whose request facade fails every withdrawal. */
function withdrawalFails(real: ConversationParts, deps: DialogDeps): ConversationParts {
  const request: RequestFacade = {
    ...deps.facades.request,
    withdraw: () => Promise.reject(new Error('The request facade failed.')),
  };
  return {
    ...real,
    draft: createDraftDialog({ ...deps, facades: { ...deps.facades, request } }),
  };
}

/** How often a step of the draft dialog was reached since `mark` of the trace. */
function reached(
  h: ConversationHarness,
  mark: number,
  step: 'consented' | 'confirmationEnded',
): number {
  return h.trace.slice(mark).filter((entry) => entry === `draft.${step}`).length;
}

/** The pause dialog's own key places, with the place of its message failing one way. */
interface PauseFault {
  /** As the test names say it. */
  readonly how: string;
  readonly message: () => () => boolean;
}

const PAUSE_FAULTS: readonly PauseFault[] = [
  {
    how: 'the place of the pause message cannot be taken',
    message: () => {
      throw new Error(FAILED);
    },
  },
  {
    how: 'the check of the pause message fails as it is sent',
    message: () => () => {
      throw new Error(FAILED);
    },
  },
];

/** The call's pause dialog, whose key places fail so as it asks for the place of its message. */
function pauseWith(
  fault: PauseFault,
): (real: ConversationParts, deps: DialogDeps) => ConversationParts {
  return (real, deps) => {
    if (real.keyPlaces === undefined) throw new Error('expected the key places of the call');
    const keys: PauseKeys = { ...real.keyPlaces.pause, message: fault.message };
    return { ...real, pause: createPauseDialog(deps, keys) };
  };
}

describe('[T12][F03] the pause message is said without its sentence that names star when its place cannot be taken or checked', () => {
  for (const fault of PAUSE_FAULTS) {
    for (const mode of ['solo', 'staffed'] as const) {
      it(`[T12][F03] ${mode} call, ${fault.how}: star pauses speech, and the message is said without "Press star to resume."; said again by 7, it is without it too; star then resumes speech`, async () => {
        const { h } = await callWith(mode, null, pauseWith(fault));
        expect(await pressKey(h, '*'), 'what star says').toEqual([PAUSE_NOTICE]);
        expect(h.callSession.paused(), 'speech is paused').toBe(true);
        expect(await pressKey(h, '7'), 'what 7 says').toEqual([PAUSE_NOTICE]);
        expect(await pressKey(h, '*'), 'what star says then').toEqual([SPEECH_RESUMED]);
        expect(h.callSession.paused(), 'speech is paused').toBe(false);
      });
    }
  }
});

describe('[T06][F08] a consent and the end of a confirmation reach the draft dialog when the session cannot be wrapped for it', () => {
  for (const fault of VIEW_FAULTS) {
    it(`[T06][F08] staffed call, ${fault.how}: a fresh 1 after the readback sends the request once, and its status is said; a second 1 sends nothing`, async () => {
      const c = await callWith('staffed', fault);
      c.resolver.next = coffeeRemoval(c.h);
      isReadback(c.h, await sayWords(c.h, 'Remove the coffee.'));
      coffeeRemovalWaits(c.h);
      await hearToTheEnd(c.h);
      const calls = c.h.fakes.calls.length;
      const traced = c.h.trace.length;
      expect(await pressKey(c.h, '1'), 'what the 1 says').toEqual([statusNow(c.h)]);
      expect(statusNow(c.h), 'the status').toBe('Sending your request.');
      expect(reached(c.h, traced, 'consented'), 'consents that reached the draft dialog').toBe(1);
      expect(sendsAndWithdrawals(c.h, calls), 'sent or withdrawn').toEqual(['request.submit']);
      expect(c.h.fakes.requests.sent(), 'the requests').toHaveLength(1);
      expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      c.h.press('1');
      await saidWithin(c.h, AFTER_MS);
      expect(sendsAndWithdrawals(c.h, calls), 'sent or withdrawn').toEqual(['request.submit']);
      placeFailureLogged(c.h);
    });

    it(`[T06][F06][F08] staffed call, ${fault.how}: a fresh 1 after the offer to withdraw withdraws the request once, which is said`, async () => {
      const c = await sentWith('staffed', fault);
      expect(await pressKey(c.h, '6'), 'the status, then the offer').toEqual([
        statusNow(c.h),
        withdrawOffer(lineOf(c.h, COFFEE).item),
      ]);
      await hearToTheEnd(c.h);
      const calls = c.h.fakes.calls.length;
      const traced = c.h.trace.length;
      expect(await pressKey(c.h, '1'), 'what the 1 says').toEqual([statusNow(c.h)]);
      expect(c.h.fakes.request.latest()?.status, 'the request').toBe('WITHDRAWN');
      expect(reached(c.h, traced, 'consented'), 'consents that reached the draft dialog').toBe(1);
      expect(sendsAndWithdrawals(c.h, calls), 'sent or withdrawn').toEqual(['request.withdraw']);
      placeFailureLogged(c.h);
    });

    it(`[T06][F08] staffed call, ${fault.how}: 2 while the readback is read ends the confirmation, which reaches the draft dialog: the draft is discarded, its line is said and nothing is sent`, async () => {
      const c = await callWith('staffed', fault);
      c.resolver.next = coffeeRemoval(c.h);
      isReadback(c.h, await sayWords(c.h, 'Remove the coffee.'));
      const calls = c.h.fakes.calls.length;
      const traced = c.h.trace.length;
      expect(await pressKey(c.h, '2'), 'what the 2 says').toEqual([
        draftEndedText('cancelled', lineOf(c.h, COFFEE).item),
      ]);
      expect(reached(c.h, traced, 'confirmationEnded'), 'ends that reached the draft dialog').toBe(
        1,
      );
      expect(c.h.fakes.draft.current(), 'the draft').toBeNull();
      expect(sendsAndWithdrawals(c.h, calls), 'sent or withdrawn').toEqual([]);
      expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      placeFailureLogged(c.h);
    });

    it(`[T06][F05][F08] staffed call, ${fault.how}: a fresh 1 after the offer to withdraw, whose withdrawal fails: the refusal is said without "Press 6 for its status.", and 6 gives the status and the offer again`, async () => {
      const c = await sentWith('staffed', fault, withdrawalFails);
      await offerWithdrawal(c.h);
      await hearToTheEnd(c.h);
      const traced = c.h.trace.length;
      expect(await pressKey(c.h, '1'), 'what the 1 says').toEqual([
        'Your request was not withdrawn.',
      ]);
      expect(reached(c.h, traced, 'consented'), 'consents that reached the draft dialog').toBe(1);
      expect(openNow(c.h).status, 'the request').toBe('QUEUED');
      await offerWithdrawal(c.h);
      placeFailureLogged(c.h);
    });

    it(`[T06][F06][F08] staffed call, ${fault.how}: the cashier declines the request while the offer to withdraw it is read, which ends the offer and reaches the draft dialog: that the status changed is said without "Press 6 for its status.", then the decline, and nothing is withdrawn`, async () => {
      const c = await sentWith('staffed', fault);
      expect(await pressKey(c.h, '6'), 'the status, then the offer').toHaveLength(2);
      const calls = c.h.fakes.calls.length;
      const traced = c.h.trace.length;
      const declined = decline(c.h);
      const said = await saidWithin(c.h, AFTER_MS);
      expect([...said].sort(), 'the lines sent').toEqual(
        [STATUS_CHANGED_ENDED, statusOf(c.h, declined)].sort(),
      );
      expect(reached(c.h, traced, 'confirmationEnded'), 'ends that reached the draft dialog').toBe(
        1,
      );
      expect(sendsAndWithdrawals(c.h, calls), 'sent or withdrawn').toEqual([]);
      placeFailureLogged(c.h);
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * A step of the keypad menu whose line the speech queue gives no id for
 * ------------------------------------------------------------------------------------------ */

/** What the speech queue does with the line of the step, as the test names say it. */
interface QueueCase {
  readonly how: string;
  readonly lost: LostLine | null;
}

const LOST_LINES: readonly QueueCase[] = [
  {
    how: 'the speech queue throws and does not take its line, which the step passes by',
    lost: { taken: false, throws: true },
  },
  {
    how: 'the speech queue takes its line and throws, which the step passes by',
    lost: { taken: true, throws: true },
  },
  {
    how: 'the speech queue gives back no id and does not take its line',
    lost: { taken: false, throws: false },
  },
  {
    how: 'the speech queue takes its line and gives back no id',
    lost: { taken: true, throws: false },
  },
];

const NO_FAULT: QueueCase = { how: 'the speech queue takes its line as ever', lost: null };

/**
 * The real keypad menu, whose steps pass by a speech queue that throws and stay open. The real menu
 * on its own closes when its line cannot be queued, as the test below of that case shows.
 */
function passingThrows(real: GuidedMenu): GuidedMenu {
  const tolerant = (session: FlowSession): FlowSession => ({
    ...session,
    speech: {
      ...session.speech,
      say: (utterance: Utterance): UtteranceId => {
        try {
          return session.speech.say(utterance);
        } catch {
          return undefined as unknown as UtteranceId;
        }
      },
    },
  });
  return {
    ...real,
    open: (session) => real.open(tolerant(session)),
    act: (action, session) => real.act(action, tolerant(session)),
    quantity: (entry, session) => real.quantity(entry, tolerant(session)),
  };
}

interface QueueCall extends HarnessCall {
  readonly queue: QueueFault;
}

/** A linked call whose speech queue loses the next line the test says, with a menu from `menu`. */
async function callWithQueue(
  mode: CallMode,
  menu: (real: GuidedMenu) => GuidedMenu = passingThrows,
): Promise<QueueCall> {
  const queue: QueueFault = { next: null };
  const resolver = wordsResolver();
  const options: Parameters<typeof soloCall>[0] = {
    flow: (deps) => {
      const real = partsWithoutReading(deps);
      const parts: ConversationParts = { ...real, resolver, guided: menu(real.guided) };
      return queueLosing(createConversationFlow(deps, parts), queue);
    },
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode, queue };
}

/** The lines of the step: its own when the queue took it, and none when it did not. */
function stepLine(queued: QueueCase, words: string): string[] {
  return queued.lost === null || queued.lost.taken ? [words] : [];
}

describe("[T12][F04][F08] a step of the open keypad menu whose line got no id still withdraws the menu's earlier lines and counts as a move", () => {
  for (const queued of [...LOST_LINES, NO_FAULT]) {
    it(`[T12][F04] staffed call, the item list: 2 for the next item, then 1 to choose it before its line is sent, when ${queued.how}: the item line is not said; the menu has moved to the actions for rice, where 0 leaves`, async () => {
      const c = await callWithQueue('staffed');
      await openMenu(c.h);
      c.h.press('2');
      c.queue.next = queued.lost;
      c.h.press('1');
      expect(c.queue.next, 'the fault was met').toBeNull();
      expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual(
        stepLine(queued, actionLine(lineOf(c.h, RICE).item)),
      );
      expect(c.h.inputMode(), 'the input mode: the menu stays open').toBe('menu');
      // 2 in the action menu drafts the removal of the item chosen, which is rice.
      isReadback(c.h, await pressKey(c.h, '2'));
      const drafted = c.h.fakes.draft.current();
      expect(drafted && lineChange(drafted.draft).lineId, 'the line of the draft').toBe(
        lineOf(c.h, RICE).lineId,
      );
    });

    it(`[T12][F04] staffed call, the hash key, then 2 for the next item before the first item line is sent, when ${queued.how}: the first item line is not said; the menu is at rice`, async () => {
      const c = await callWithQueue('staffed');
      c.h.press('#');
      c.queue.next = queued.lost;
      c.h.press('2');
      expect(c.queue.next, 'the fault was met').toBeNull();
      expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual(
        stepLine(queued, itemLineOf(c.h, 'plain', RICE)),
      );
      expect(c.h.inputMode(), 'the input mode: the menu stays open').toBe('menu');
      expect(await pressKey(c.h, '1'), 'the item chosen').toEqual([
        actionLine(lineOf(c.h, RICE).item),
      ]);
    });

    it(`[T12][F06][F08] solo call, the receipt of a request queued while the keypad menu is open, then 2 for the next item before it is sent, when ${queued.how}: the receipt is said whole, as it names no key`, async () => {
      const c = await callWithQueue('solo');
      await sendFromMenu(c, REMOVAL);
      await openMenu(c.h);
      receive(c.h);
      c.queue.next = queued.lost;
      c.h.press('2');
      expect(c.queue.next, 'the fault was met').toBeNull();
      expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([
        SOLO_RECEIVED,
        ...stepLine(queued, itemLineOf(c.h, 'plain', RICE)),
      ]);
      expect(c.h.inputMode(), 'the input mode: the menu stays open').toBe('menu');
    });
  }
});

it('[T12][F04][F08] staffed call, the real keypad menu, the item list: 2 for the next item, then 1 to choose it before its line is sent, when the speech queue throws and does not take its line: the menu closes, so the item line is not said and nothing else is; 0 gives help in the linked call', async () => {
  const c = await callWithQueue('staffed', (real) => real);
  await openMenu(c.h);
  c.h.press('2');
  c.queue.next = { taken: false, throws: true };
  c.h.press('1');
  expect(c.queue.next, 'the fault was met').toBeNull();
  expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([]);
  expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
  expect(await pressKey(c.h, '0'), 'what 0 says').toEqual([
    helpWords(keypad.table('linked', 'staffed'), false),
  ]);
});

it('[T12][F06] solo call, the receipt of a request queued while the keypad menu is open, with no move of the menu: the receipt is said whole', async () => {
  const c = await callWithQueue('solo');
  await sendFromMenu(c, REMOVAL);
  await openMenu(c.h);
  receive(c.h);
  expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([SOLO_RECEIVED]);
});

/* ------------------------------------------------------------------------------------------ *
 * The same key places with no fault
 * ------------------------------------------------------------------------------------------ */

/** Fails when a failure of the key places was logged. */
function noPlaceFailureLogged(h: ConversationHarness): void {
  expect(
    h.capture.records().filter((record) => record.event === 'conversationPlaceFailed'),
    'failures of the key places logged',
  ).toEqual([]);
}

for (const mode of ['solo', 'staffed'] as const) {
  it(`[T12][F03][F08] ${mode} call, the key places as they are: the first line of the call and the pause message are said whole, and no failure is logged`, async () => {
    const { h } = await callWith(mode, null);
    expect(h.said().at(-1), 'the first line of the call').toBe(firstLine(mode));
    expect(await pressKey(h, '*'), 'what star says').toEqual([SPEECH_PAUSED]);
    noPlaceFailureLogged(h);
  });
}

it('[T12][F06][F08] solo call, the key places as they are: the receipt, 7 after it and 6 say the same words, which name no key, 6 before the offer to withdraw, and no failure is logged', async () => {
  const c = await sentWith('solo', null);
  receive(c.h);
  expect(await saidWithin(c.h, 0), 'the receipt').toEqual([SOLO_RECEIVED]);
  c.h.tracker.finish();
  expect(await BY_SEVEN.ask(c), 'what 7 says').toEqual([SOLO_RECEIVED]);
  expect(await pressKey(c.h, '6'), 'what 6 says').toEqual([
    SOLO_RECEIVED,
    withdrawOffer(lineOf(c.h, COFFEE).item),
  ]);
  noPlaceFailureLogged(c.h);
});

it('[T12][F06][F08] staffed call, the key places as they are: the review total, a refused Ready, a refused withdrawal and the end of an offer are said whole, and no failure is logged', async () => {
  const ready = await callWith('staffed', null);
  ready.h.fakes.register.setState('READY');
  ready.h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
  // The review total is the call's own line: it says what to say to hear it again.
  expect(await saidWithin(ready.h, 0), 'the review total').toEqual([
    reviewTotalWords(ready.h.fakes.query.view(), true, true),
  ]);
  noPlaceFailureLogged(ready.h);

  const c = await sentWith('staffed', null, withdrawalFails);
  // What the call says by itself has the sentence in words; the answer to a key names the key.
  expect(await readyRefused(c.h), 'why Ready was refused').toContain(STATUS_WORDS_SENTENCE);
  await offerWithdrawal(c.h);
  await hearToTheEnd(c.h);
  expect(await pressKey(c.h, '1'), 'what the 1 says').toEqual([
    `Your request was not withdrawn. ${STATUS_KEY_SENTENCE}`,
  ]);
  await offerWithdrawal(c.h);
  const declined = decline(c.h);
  expect((await saidWithin(c.h, AFTER_MS)).sort(), 'the lines sent').toEqual(
    [`${STATUS_CHANGED_ENDED} ${STATUS_WORDS_SENTENCE}`, statusOf(c.h, declined)].sort(),
  );
  noPlaceFailureLogged(c.h);
});

it('[T12][F08] solo call, the key places as they are: the receipt is said whole, naming no key, when the hash key opened the keypad menu before it is sent, and no failure is logged', async () => {
  const c = await sentWith('solo', null);
  receive(c.h);
  expect(await pressKeys(c.h, '#'), 'the lines sent').toEqual([
    SOLO_RECEIVED,
    itemLineOf(c.h, 'opened', COFFEE),
  ]);
  noPlaceFailureLogged(c.h);
});
