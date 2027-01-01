import type { CallHandle } from '@hear-my-cart/contracts';

import {
  conversationParts,
  createConversationFlow,
} from '../../../src/voice/dialog/controller/index.js';
import { createCallFlow } from '../../../src/voice/dialog/probe/index.js';
import type { ReadingLevel } from '../../../src/voice/dialog/reading/index.js';
import type { ChooseCallFlow, DialogDeps } from '../../../src/voice/dialog/types.js';
import type { CallFlow, FlowSession } from '../../../src/voice/session/index.js';

/*
 * What the whole calls of these tests, and of the integration tests, share about the reading of the
 * bill (docs/FEATURES.md, F03): what a call reads of the sample bill by itself once it has it, and
 * call flows whose reading a test can turn down. While every item is read an alert adds nothing, so a
 * test of an alert needs a shopper who has done that.
 */

/** Every item in the order of the bill, then the total, with the one offer of the store. */
export const BILL_READ: readonly string[] = [
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
  'Tea, one box, one hundred sixty rupees.',
  'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
  'You can ask me anything about it, or say only totals, or stop reading.',
];

/** By then a call has read it out, also one that has to go by the time that its lines take. */
export const BILL_READ_MS = 60_000;

/** What a shopper hears who has turned the reading off. */
export const READS_NOTHING =
  'From now on I will read the bill only when you ask. To hear every item again, say read every item.';

export interface FlowThatReads {
  /** The flow that a call with its facades has. */
  readonly flow: CallFlow;
  /** From now on so much of the bill is read by itself. The call says so, as an answer. */
  readonly reads: (level: ReadingLevel) => void;
}

export function flowThatReads(deps: DialogDeps): FlowThatReads {
  const parts = conversationParts(deps);
  const { reading } = parts;
  if (reading === undefined) throw new Error('The call does not read its bill.');
  const flow = createConversationFlow(deps, parts);
  let view: FlowSession | null = null;
  return {
    flow: {
      ...flow,
      started(session) {
        view = session;
        flow.started(session);
      },
    },
    reads(level) {
      if (view === null) throw new Error('The call has not started.');
      reading.setLevel(level, view);
    },
  };
}

/** The flows of all calls of one app, for an app that asks the test for them. */
export interface CallsThatRead {
  /** The flow that the app would build itself, with the reading of its bill in the test's reach. */
  readonly flow: ChooseCallFlow;
  /** From now on this call reads so much of its bill by itself. It says so, as an answer. */
  reads(call: CallHandle, level: ReadingLevel): void;
}

export function callsThatRead(): CallsThatRead {
  const calls = new Map<CallHandle, FlowThatReads>();
  return {
    flow(deps) {
      const { facades } = deps;
      if (deps.config.voiceFlow === 'probe' || facades === undefined) return createCallFlow(deps);
      const made = flowThatReads({ ...deps, facades });
      calls.set(deps.call, made);
      return made.flow;
    },
    reads(call, level) {
      const made = calls.get(call);
      if (made === undefined) throw new Error('This call has no conversation.');
      made.reads(level);
    },
  };
}
