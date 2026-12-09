import type { RegisterCatalogItem } from '@hear-my-cart/contracts';

import type { CommandDraft, RegisterView } from '../../state/view.js';
import { editableBasket } from '../basket/access.js';

export type ScanDraft = Extract<CommandDraft, { type: 'Scan' }>;

/**
 * What an item's Scan button sends: one more of the item, on the basket's current generation. Null
 * while scanning is off: the lane is not live, or the basket is CLOSED.
 */
export function scanCommand(view: RegisterView, item: RegisterCatalogItem): ScanDraft | null {
  const basket = editableBasket(view);
  return basket === null ? null : { type: 'Scan', generation: basket.generation, sku: item.sku };
}
