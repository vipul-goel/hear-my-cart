import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';

import { relayMessages } from '../../twilio/messages/index.js';
import { COFFEE } from '../controller/key-lines-support.js';
import type { ConversationHarness } from '../controller/test-support.js';
import type { OutcomeAnnouncement } from '../outcomes/types.js';

/*
 * Steps for the tests of the solo dialog: the simulated cashier and the register on a call of the
 * conversation harness, and the lines these calls say. The calls are those of the conversation
 * tests: the sample basket, whose first item is instant coffee (two packets). Nothing here is used
 * by production code.
 */

export const GUIDANCE = "Ask about another item, or say, I'm finished.";
/** The same line while speech is paused. */
export const GUIDANCE_PAUSED = 'Speech is paused. Press star to resume, or 8 for the review total.';
export const FINISHED =
  'The solo demo is finished, so this call will end now. Thank you, and goodbye.';

export const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
export const READY_ALONE = `Your basket is marked ready for checkout. ${TOTAL_1140}`;
/** The review total as the call says it by itself: its last sentence says what to say. */
export const READY_1140 = `${READY_ALONE} Say repeat to hear it again.`;
/** The same while speech is paused as it is sent: the key. */
export const READY_1140_PAUSED = `${READY_ALONE} Press 7 to hear it again.`;
export const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';

/** The closing quiet as the default configuration gives it. */
export const QUIET = 10_000;
/** Long after any quiet that a call of these tests waits for. */
export const HOUR = 3_600_000;

export function announce(h: ConversationHarness, announcement: OutcomeAnnouncement): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
}

export function openRequest(h: ConversationHarness): Request {
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected a request open');
  return open;
}

/** The simulated cashier approves the open request, which alone is not said. */
export function approve(h: ConversationHarness): void {
  const request = openRequest(h);
  const now = h.scheduler.now();
  h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  });
}

/** The register takes the coffee off the bill, and the approved request is verified on that write. */
export function verify(h: ConversationHarness): void {
  const { requestId } = openRequest(h);
  const removed = h.fakes.register.setQuantity(COFFEE, 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  h.fakes.requests.update(requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
  });
}

/** Everything sent so far was heard to the end. */
export function heardAll(h: ConversationHarness): void {
  for (const sent of h.tracker.sent()) h.tracker.finish(sent.id);
}

/** A message of the platform, as the call's socket would hand it over. */
export function fromPlatform(h: ConversationHarness, wire: Record<string, unknown>): void {
  const message = relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
}

export const ended = (h: ConversationHarness): boolean => h.types().includes('end');

/** The log, without the time the logger puts on each line. */
export function logged(h: ConversationHarness): Record<string, unknown>[] {
  return h.capture
    .records()
    .map((record) => Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'time')));
}

export function loggedAs(h: ConversationHarness, event: string): Record<string, unknown>[] {
  return logged(h).filter((record) => record.event === event);
}
