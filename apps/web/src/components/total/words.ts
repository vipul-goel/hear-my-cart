import type { BasketState, SourceHealth } from '@hear-my-cart/contracts';

/** The basket's state in words. */
export const BASKET_STATE_WORDS: Readonly<Record<BasketState, string>> = {
  SCANNING: 'Scanning',
  READY: 'Ready for review',
  CLOSED: 'Closed',
};

/** The register feed's health in words, as the server last judged it. */
export const SOURCE_HEALTH_WORDS: Readonly<Record<SourceHealth, string>> = {
  live: 'Live',
  stale: 'Stale: no recent heartbeat from the register',
};
