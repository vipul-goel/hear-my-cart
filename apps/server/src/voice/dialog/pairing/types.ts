import type { CallMessage } from '../../../services/facade.js';
import type { FlowSession, YesNoAnswer } from '../../session/types.js';
import type { SpokenDigits } from '../spoken/types.js';
import type { DialogDeps, KeyAction } from '../types.js';

/*
 * The contract between the conversation (`controller/conversation.ts`) and the pairing dialog: the
 * staffed path from 2 at the welcome to the linked call (docs/FEATURES.md, F01; docs/TRD.md,
 * section 6.7). The conversation routes the inputs of that path listed below here, and takes the
 * call where each step leads; the dialog decides the steps, says its own lines, and reaches the
 * pairing only through the session facade. In the readback and the wait every other key gets the
 * conversation's prompt for a key with no action, but 8 and 9, which a staffed call ignores
 * silently.
 *
 * What the conversation routes here:
 * - 2 at the welcome (`start`);
 * - a full code, as the code entry hands it over on its last digit, in the code entry (`code`);
 * - the end of a partial code that the code entry cleared after its idle time, in the code entry
 *   (`cleared`);
 * - 1 and 2 at the store and lane readback, as ordinary menu keys (`act`);
 * - caller speech in the code entry, the readback and the wait for the cashier, which is never sent
 *   to the model (`speech`);
 * - the two pairing announcements, `pairingLinked` and `pairingNotCompleted` (`heard`). No other
 *   module says anything for them.
 *
 * What the conversation does with each step (`PairingStep`): see the step kinds. The lines the
 * dialog queued while it took a step hold for the context the step leads to: each one still
 * waiting is withdrawn once the call leaves that context. The lines of a step to the `readback` hold
 * longer, since the caller must hear the store and the lane before the call is connected: they stay
 * through the wait and into the linked call, and are withdrawn once the call is back at the welcome
 * or in the code entry. So the dialog words such a line as it is sent, and names 1 and 2 in it only
 * while the call is still at the readback. A step that throws, or that is not one of the step kinds,
 * is a failed step: the call stays where it is, and its lines hold for that context.
 */

/** An announcement queued for one call, as its session facade delivers it. */
type CallAnnouncement = Extract<CallMessage, { readonly kind: 'announcement' }>['announcement'];

/** The announcements the pairing dialog alone answers. */
export type PairingAnnouncement = Extract<
  CallAnnouncement,
  { readonly kind: 'pairingLinked' | 'pairingNotCompleted' }
>;

/** The keys of the store and lane readback: 1 connects, 2 rejects. */
export type PairingKeyAction = Extract<KeyAction, { readonly kind: 'connect' | 'reject' }>;

/**
 * Where the call goes after a step of the pairing dialog.
 * - `stay`: where the call stands does not change.
 * - `code`: the code entry (`pairingCode`). Its digit entry takes the digits, and star, which
 *   clears it; the hash key is left to the call. It hands over a full code; once in it, the next
 *   entry starts by itself after each one.
 * - `readback`: the store and lane readback (`pairingReadback`): 1 and 2 are menu keys.
 * - `wait`: the shopper connected and the cashier has not accepted (`pairingWait`).
 * - `linked`: the link is live. The conversation enters the linked call of a staffed checkout and
 *   says its first line: "Connected. Ask about your bill or press 0 for help.", whose last sentence
 *   is said only while the call is still in the linked call.
 * - `welcome`: back to the welcome menu, before the call was ever linked. The welcome menu says
 *   `reason` as it was queued, then the choices, and waits for a choice again. A step that leads
 *   here queues no line of its own: what it has to say goes in `reason`, because the welcome menu
 *   times its silence before the choices are said again from its own lines alone.
 */
export type PairingStep =
  | { readonly kind: 'stay' }
  | { readonly kind: 'code' }
  | { readonly kind: 'readback' }
  | { readonly kind: 'wait' }
  | { readonly kind: 'linked' }
  | { readonly kind: 'welcome'; readonly reason: string };

/** The pairing dialog of one call. No method throws. */
export interface PairingDialog {
  /** 2 at the welcome: the staffed path begins. */
  start(session: FlowSession): PairingStep;
  /** A full code from the code entry. The digits are caller input: never logged. */
  code(digits: string, session: FlowSession): PairingStep;
  /**
   * The code entry cleared a partial code because no digit came within its idle time
   * (docs/FEATURES.md, F01 acceptance criterion 16): the prompt is said again, and no attempt is
   * counted. Nothing was handed over, so nothing reaches the pairing.
   */
  cleared(session: FlowSession): PairingStep;
  /** 1 or 2 at the store and lane readback. */
  act(action: PairingKeyAction, session: FlowSession): PairingStep;
  /** Caller speech in the code entry, the readback or the wait: a fixed answer, never the model. */
  speech(session: FlowSession): PairingStep;
  /**
   * Optional. The digits application code read in caller speech in the code entry: caller input,
   * never logged. Nothing calls it yet: a code is only typed.
   */
  spokenCode?(said: SpokenDigits, session: FlowSession): PairingStep;
  /**
   * Optional. A spoken answer to the store and lane readback, as application code read it from a
   * closed list. It is no consent to a request: the consent gate has no part in it. Nothing calls it
   * yet: only 1 and 2 answer.
   */
  spokenAnswer?(answer: YesNoAnswer, session: FlowSession): PairingStep;
  /**
   * A pairing announcement for this call. It arrives inside a delivery of the bus, where the
   * register may still be in the step that caused it: the dialog only reads there, and puts off
   * any pairing step with a timer of delay zero on the call's scheduler (`services/facade.ts`).
   */
  heard(announcement: PairingAnnouncement, session: FlowSession): PairingStep;
  /** The call is over: nothing more is said, and any timer of the dialog stops. */
  stop(): void;
}

/** Builds the pairing dialog of one call. */
export type CreatePairingDialog = (deps: DialogDeps) => PairingDialog;
