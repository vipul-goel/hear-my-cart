import type { ActionId, CommandResult } from '@hear-my-cart/contracts';

import type {
  CommandDraft,
  CommandRefusal,
  RefusalKind,
  RefusalsView,
  RegisterView,
} from './view.js';

/*
 * The refused scans, quantities, removals, discounts and card commands, one of each kind at most.
 * Each command of these kinds waits for its answer with the line or card it names, as the screen
 * showed it when it was sent, so that a refusal can still name an item that has left the screen.
 *
 * Sending a command takes its kind's refusal away, as in the pairing and checkout sections. When
 * more than one of a kind are on their way together, each refusal is shown when its answer arrives
 * and replaces the one that stands, whichever command was sent first. An acceptance takes away the
 * refusal of a command sent before the accepted one, and not that of one sent later.
 *
 * A new basket generation takes away the refusals that stand for the commands on the basket itself:
 * they belong to a basket that is gone. A card command's refusal stays, because Reset leaves the
 * cards on the screen. Of the commands that still wait for their answer then, a quantity, a removal
 * and a discount show no refusal any more: they name a line of the basket that is gone. A scan and a
 * card command still do: a scan names an item of the catalog, which the cashier can scan again.
 */

/** A command that has no answer yet. */
export type AwaitedCommand = Omit<CommandRefusal, 'reason'> & { readonly kind: RefusalKind };

export const NO_AWAITED: readonly AwaitedCommand[] = Object.freeze([]);

/** The kinds of command that act on the basket itself, and not on a request card. */
const BASKET_KINDS: readonly RefusalKind[] = ['scan', 'quantity', 'removal', 'discount'];

/** The kinds of command that name a line of the basket. */
const LINE_KINDS: readonly RefusalKind[] = ['quantity', 'removal', 'discount'];

/** Which refusal a command can get, or null when its refusal is said elsewhere or not at all. */
export function refusalKindOf(command: CommandDraft): RefusalKind | null {
  switch (command.type) {
    case 'Scan':
      return 'scan';
    case 'SetQuantity':
      return command.absoluteQuantity === 0 ? 'removal' : 'quantity';
    case 'ApplyRiceOffer':
      return 'discount';
    case 'ApplyRequest':
    case 'Discuss':
    case 'Decline':
    case 'CloseReview':
      return 'card';
    default:
      return null;
  }
}

/** The command as it waits for its answer, with the line or card of `view` that it names. */
export function awaitedCommand(
  view: RegisterView,
  kind: RefusalKind,
  sent: { readonly order: number; readonly actionId: ActionId; readonly command: CommandDraft },
): AwaitedCommand {
  const { command } = sent;
  const line =
    'lineId' in command
      ? view.basket?.lines.find((candidate) => candidate.lineId === command.lineId)
      : undefined;
  const card =
    'requestId' in command
      ? view.cards.find((candidate) => candidate.requestId === command.requestId)
      : undefined;
  return { ...sent, kind, line: line ?? null, card: card ?? null };
}

/** The refusals without the one of this kind: the same object when there is none. */
export function withoutRefusal(refusals: RefusalsView, kind: RefusalKind): RefusalsView {
  if (refusals[kind] === undefined) return refusals;
  const rest: { -readonly [K in keyof RefusalsView]: RefusalsView[K] } = { ...refusals };
  delete rest[kind];
  return rest;
}

/** The refusals that stay when a new basket generation begins: the same object when all do. */
export function refusalsOnNewBasket(refusals: RefusalsView): RefusalsView {
  return BASKET_KINDS.reduce(withoutRefusal, refusals);
}

/**
 * The commands whose answer can still be shown as a refusal once a new basket generation began: the
 * scans and the card commands.
 */
export function awaitedOnNewBasket(awaited: readonly AwaitedCommand[]): readonly AwaitedCommand[] {
  return awaited.filter(({ kind }) => !LINE_KINDS.includes(kind));
}

/**
 * The refusals after a command was answered. Answers can come in another order than the commands were
 * sent. A refusal replaces the one that stands, whichever command was sent first, so that each is
 * shown when it arrives. An acceptance does not take away the refusal of a command sent later than
 * its own. An answer that is not known changes none.
 */
export function refusalsAfter(
  refusals: RefusalsView,
  { kind, ...sent }: AwaitedCommand,
  result: CommandResult,
): RefusalsView {
  switch (result.outcome) {
    case 'rejected':
      return { ...refusals, [kind]: { ...sent, reason: result.reason } };
    case 'applied': {
      const held = refusals[kind];
      return held !== undefined && held.order < sent.order
        ? withoutRefusal(refusals, kind)
        : refusals;
    }
    case 'unknown':
      return refusals;
  }
}
