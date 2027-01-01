/*
 * What keeps the call from reading the bill out now. The shopper comes first, and so does everything
 * else the call has to say (docs/FEATURES.md, F03). It is one function over what is known of the call
 * in one moment, so that no reason is looked at in one place and forgotten in another. The speech
 * queue has a hold of its own beside it for a confirmation that is pending (`SpeechPriority`).
 */

/** What the reading looks at, in this order: the first that holds is the one that counts. */
export const HOLD_REASONS = [
  'ended',
  'billUnknown',
  'confirmation',
  'menu',
  'workingOut',
  'ahead',
  'question',
  'caller',
  'speaking',
] as const;
/**
 * - `ended`: the call or its basket is over;
 * - `billUnknown`: the bill cannot be told now, as while the register's updates are lost;
 * - `confirmation`: a question of the consent gate waits for its yes or no, or the gate cannot say
 *   that none does. It holds for as long as it is pending;
 * - `menu`: the keypad menu is open, its quantity entry included;
 * - `workingOut`: words of the caller are being worked out, or may still come after a sound;
 * - `ahead`: something else waits to be said. It may tell what the reading was about to;
 * - `question`: the call asked the caller something, and the wait for the answer has not run out;
 * - `caller`: the caller is speaking, or spoke, pressed something or cut a line off, and the quiet
 *   window after that, and after what the call said to it, has not passed;
 * - `speaking`: a line of the call is still being said.
 */
export type HoldReason = (typeof HOLD_REASONS)[number];

/** What is known of the call in one moment. The times are those of the call's clock. */
export interface CallNow {
  readonly now: number;
  readonly ended: boolean;
  readonly billKnown: boolean;
  readonly confirmation: boolean;
  readonly menu: boolean;
  readonly workingOut: boolean;
  readonly ahead: boolean;
  /** Until when a question to the caller is waited for; null when none waits. */
  readonly questionUntil: number | null;
  /** When the caller is done and the quiet window after that ends; null when nothing began one. */
  readonly quietFrom: number | null;
  /** When the lines that were sent are over; null when none was sent. */
  readonly silentFrom: number | null;
}

export interface Hold {
  readonly reason: HoldReason;
  /** When it is over by itself, or null when something has to happen first. */
  readonly until: number | null;
}

const event = (reason: HoldReason, holds: boolean): Hold | null =>
  holds ? { reason, until: null } : null;

const time = (reason: HoldReason, until: number | null, now: number): Hold | null =>
  until !== null && until > now ? { reason, until } : null;

/** What holds the reading now, or null when a line of it may be said. */
export function holdOf(call: CallNow): Hold | null {
  const { now } = call;
  return (
    event('ended', call.ended) ??
    event('billUnknown', !call.billKnown) ??
    event('confirmation', call.confirmation) ??
    event('menu', call.menu) ??
    event('workingOut', call.workingOut) ??
    event('ahead', call.ahead) ??
    time('question', call.questionUntil, now) ??
    time('caller', call.quietFrom, now) ??
    time('speaking', call.silentFrom, now)
  );
}
