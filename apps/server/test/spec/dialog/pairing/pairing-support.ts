import { expect } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import {
  conversationParts,
  createConversationFlow,
} from '../../../../src/voice/dialog/controller/index.js';
import {
  conversationHarness,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import type { QueryFacade, VoiceFacades } from '../../../../src/services/facade.js';
import { laneReadback } from '../../../../src/voice/templates/pairing/index.js';

/*
 * One staffed call before the link, for the specifications of the pairing dialog
 * (docs/FEATURES.md, F01 and section 8; docs/TEST_PLAN.md, T01; docs/EDGE_CASES.md, EC-PAIR-01 to
 * EC-PAIR-38). The call is the controller's test call: a real call session, the real conversation
 * and its real dialog modules, a fake clock and the fake intent provider. Its facades are fakes of
 * this module's own, which accept one six-digit code for one lane, so that a correct code can be
 * tried. The fakes stand in for the pairing service: `fakes.pairing.accept()` is the cashier's
 * accept, and `fakes.pairing.notCompleted()` is the end of a pairing that the cashier rejected or
 * never accepted.
 *
 * The query facade the call is given counts its reads, so a test can see that a digit of the code
 * reads nothing about the basket.
 */

/** The code the cashier's register shows. It holds 1, 2 and 0, and 3 as its second digit. */
export const CODE = '231201';

/** Six digits that match no open code. They hold 1 and 2, the keys of the readback. */
export const WRONG_CODE = '121122';

/** The lane the code is for. */
export const LANE = 'Lane K';

/** Long enough for anything a line or a timer of the call would say by itself. */
export const LONG_MS = 60_000;

/** What the caller says at each step: words about the basket, which must never reach the model. */
export const COFFEE_QUESTION = 'How many coffees are on my bill?';
export const LANE_FOUR = "It's lane four.";
export const TOTAL_QUESTION = 'What is my total?';

/** The fixed prompt for a key with no action at the welcome: 0 says the choices again there. */
export const WELCOME_NO_ACTION = 'That key does nothing here. Press 0 to hear the choices again.';

/** The fixed prompt for a key with no action where 0 does nothing: the readback and the wait. */
export const NO_ACTION_HERE = 'That key does nothing here.';

/** The lines of the code entry, word for word. From the second failure on they also offer typing. */
export const CODE_PROMPT = 'Please say the six-digit code from the cashier.';
export const CODE_PROMPT_OR_TYPE =
  'Please say the six-digit code from the cashier, or type it on the keypad.';
export const CODE_NOT_ACCEPTED = `That code was not accepted. ${CODE_PROMPT}`;
export const CODE_NOT_ACCEPTED_OR_TYPE = `That code was not accepted. ${CODE_PROMPT_OR_TYPE}`;
/** What speech that holds no code gets there the first time. */
export const NO_CODE_HEARD = `I did not catch that. ${CODE_PROMPT}`;

export interface PairingCall {
  readonly h: ConversationHarness;
  /** The call's own facades: the fakes that accept `CODE` for `LANE`. */
  readonly fakes: FakeFacades;
  /** How many times the call read the basket view so far. */
  views(): number;
  /** The readback of `CODE`, word for word. */
  readonly readback: string;
}

/**
 * A new staffed call, before anything is said: unpaired fakes that accept `CODE` and reserve
 * `LANE`, over the sample basket.
 */
export function pairingCall(): PairingCall {
  let own: FakeFacades | null = null;
  let views = 0;
  const h = conversationHarness({
    flow: (deps) => {
      const fakes = createFakeFacades({
        clock: deps.clock,
        call: deps.call,
        start: 'unpaired',
        lines: SAMPLE_LINES,
        pairing: { code: CODE, lane: LANE },
      });
      own = fakes;
      const query: QueryFacade = {
        view: () => {
          views += 1;
          return fakes.query.view();
        },
        onNotice: (listener) => fakes.query.onNotice(listener),
        close: () => {
          fakes.query.close();
        },
      };
      const facades: VoiceFacades = {
        query,
        draft: fakes.draft,
        request: fakes.request,
        session: fakes.session,
      };
      const built = { ...deps, facades };
      return createConversationFlow(built, conversationParts(built));
    },
  });
  if (own === null) throw new Error('The call flow was not built.');
  const fakes: FakeFacades = own;
  return {
    h,
    fakes,
    views: () => views,
    readback: laneReadback({ lane: LANE, store: fakes.catalog.store.name }),
  };
}

/** A new staffed call whose welcome has been sent and forgotten. */
export async function atWelcome(): Promise<PairingCall> {
  const call = pairingCall();
  await call.h.settle();
  call.h.fresh();
  return call;
}

/** The welcome, then 2: the call is in the code entry, and every line so far is forgotten. */
export async function inCodeEntry(): Promise<PairingCall> {
  const call = await atWelcome();
  call.h.press('2');
  await call.h.settle();
  call.h.fresh();
  return call;
}

/** The code entry, then the correct code: the readback was sent, and every line is forgotten. */
export async function atReadback(): Promise<PairingCall> {
  const call = await inCodeEntry();
  call.h.press(CODE);
  await call.h.settle();
  call.h.fresh();
  return call;
}

/** The readback, then 1: the call waits for the cashier, and every line is forgotten. */
export async function inWait(): Promise<PairingCall> {
  const call = await atReadback();
  call.h.press('1');
  await call.h.settle();
  call.h.fresh();
  return call;
}

/** Each recorded call into the fakes, in order, as `method` or `method code`, with its outcome. */
export function callsOf(fakes: FakeFacades): string[] {
  return fakes.calls.map((call) => {
    switch (call.method) {
      case 'session.enterCode':
        return `${call.method} ${call.code} -> ${call.result.ok ? 'ok' : call.result.error}`;
      case 'session.confirmLane':
      case 'session.rejectLane':
      case 'session.startSolo':
      case 'session.soloSignal':
      case 'request.submit':
      case 'draft.create':
        return `${call.method} -> ${call.result.ok ? 'ok' : call.result.error}`;
      default:
        return call.method;
    }
  });
}

/** The recorded lookup of a code, as `callsOf` writes it. */
export function lookup(code: string, outcome: 'ok' | 'codeNotAccepted'): string {
  return `session.enterCode ${code} -> ${outcome}`;
}

export const CONFIRMED = 'session.confirmLane -> ok';
export const REJECTED = 'session.rejectLane -> ok';

/** A pattern that finds a phrase as whole words, ignoring case. */
function wholeWords(phrase: string): RegExp {
  const escaped = phrase.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![\\p{L}\\p{N}])${escaped.replace(/\s+/g, '\\s+')}(?![\\p{L}\\p{N}])`,
    'iu',
  );
}

/** Words that state an amount or a total in any line. */
const AMOUNT_WORDS =
  /(?:₹|\brupees?\b|\bpaise\b|\btotal\b|\bprices?\b|\bamounts?\b|\bdiscounts?\b)/iu;

/**
 * Fails unless no line names an item of the catalog, its unit, an amount or a total, and unless the
 * lane and the store appear only in the readback of the call's own code.
 */
export function expectNothingAboutBasket(call: PairingCall, lines: readonly string[]): void {
  const words = new Set<string>();
  for (const item of call.fakes.catalog.items) {
    for (const word of [item.name, item.spokenName, item.unit, item.unitPlural]) {
      if (word.trim() !== '') words.add(word);
    }
  }
  for (const line of lines) {
    for (const word of words) {
      expect.soft(line, `a line names "${word}"`).not.toMatch(wholeWords(word));
    }
    expect.soft(line, 'a line states an amount or a total').not.toMatch(AMOUNT_WORDS);
    if (line === call.readback) continue;
    expect
      .soft(line, 'a line other than the readback names the lane')
      .not.toMatch(wholeWords(LANE));
    expect
      .soft(line, 'a line other than the readback names the store')
      .not.toMatch(wholeWords(call.fakes.catalog.store.name));
  }
}
