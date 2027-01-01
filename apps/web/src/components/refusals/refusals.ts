import {
  isAddition,
  isTopic,
  type Basket,
  type CommandRejectReason,
  type RegisterCatalogItem,
} from '@hear-my-cart/contracts';

import { refusalKindOf } from '../../state/refusals.js';
import type { CommandRefusal, RefusalKind } from '../../state/view.js';
import { itemLabel, lineLabel } from '../catalog/items.js';
import { REASON_WORDS } from '../controls/checkout.js';
import { cardControls, controlName } from '../requests/cards.js';

/*
 * A refused scan, quantity, removal, discount or card command in words: the command, named as its
 * button is, and the register's reason, in the words the checkout section uses where they are true of
 * the command, and in its own where they are not. One reason is said as another: see `saidReason`.
 */

type ReasonWords = Readonly<Record<CommandRejectReason, string>>;

/** For a scan, a removal and, but for the reasons below, a quantity and a discount. */
const LINE_REASON_WORDS: ReasonWords = {
  ...REASON_WORDS,
  requestOpen: 'a request is still open',
  // The register gives this reason to a line command that changes nothing, not to a repeated one.
  alreadyApplied: 'it would change nothing',
};

const REASON_WORDS_OF: Readonly<Record<RefusalKind, ReasonWords>> = {
  scan: LINE_REASON_WORDS,
  quantity: { ...LINE_REASON_WORDS, alreadyApplied: 'the line already has that quantity' },
  removal: LINE_REASON_WORDS,
  // A discount changes no quantity.
  discount: { ...LINE_REASON_WORDS, outOfRange: 'an amount would be outside the allowed range' },
  card: {
    ...LINE_REASON_WORDS,
    staleVersion: 'the request or its line changed before the register received it',
    // Check with shopper, on a request that is already being checked with the shopper.
    alreadyApplied: 'it was already done',
  },
};

/** The item with this SKU as its Scan button names it, or its SKU when the catalog has none. */
function scannedItem(catalog: readonly RegisterCatalogItem[], sku: string): string {
  const item = catalog.find((candidate) => candidate.sku === sku);
  return item === undefined ? sku : itemLabel(item.name, item.size);
}

/** What was refused, for example "Remove Bread, 400 g". */
function commandWords(catalog: readonly RegisterCatalogItem[], refusal: CommandRefusal): string {
  const { command, line, card } = refusal;
  const item = line === null ? 'a line' : lineLabel(catalog, line);
  switch (command.type) {
    case 'Scan':
      return `Scan ${scannedItem(catalog, command.sku)}`;
    case 'SetQuantity':
      return command.absoluteQuantity === 0
        ? `Remove ${item}`
        : `Set quantity of ${item} to ${command.absoluteQuantity}`;
    case 'ApplyRiceOffer':
      return `Apply discount to ${item}`;
    default: {
      const control =
        card === null
          ? undefined
          : cardControls(card, 'live').find(({ action }) => action === command.type);
      return control === undefined ? 'The request command' : controlName(control);
    }
  }
}

/**
 * The reason whose words are said: the register's own, but for one case. A scan that waited behind a
 * Reset is refused because the basket it named is closed, and the page already holds the new one.
 * The words for a closed basket would then be read as being about the new basket.
 */
function saidReason(
  { command, reason }: CommandRefusal,
  basket: Basket | null,
): CommandRejectReason {
  const ofEarlierBasket =
    command.type === 'Scan' && basket !== null && command.generation < basket.generation;
  return ofEarlierBasket && reason === 'basketClosed' ? 'staleGeneration' : reason;
}

/**
 * The reason in words. A card command refused as stale says what can have changed: the request or
 * its line, or the bill for an addition, whose item has no line. A topic does not follow the bill,
 * so for a topic only the request can have changed.
 */
function reasonWords({ command, card }: CommandRefusal, reason: CommandRejectReason): string {
  const kind = refusalKindOf(command);
  if (kind === 'card' && reason === 'staleVersion' && card !== null) {
    if (isAddition(card)) return 'the request or the bill changed before the register received it';
    if (isTopic(card)) return 'the request changed before the register received it';
  }
  return (kind === null ? LINE_REASON_WORDS : REASON_WORDS_OF[kind])[reason];
}

/**
 * A refusal in words, for example "Scan Tea, 250 g was refused: the session has expired." `basket`
 * is the one the page holds.
 */
export function commandRefusalText(
  catalog: readonly RegisterCatalogItem[],
  refusal: CommandRefusal,
  basket: Basket | null,
): string {
  const reason = reasonWords(refusal, saidReason(refusal, basket));
  return `${commandWords(catalog, refusal)} was refused: ${reason}.`;
}
