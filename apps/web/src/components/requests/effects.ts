import type { RequestCard } from '@hear-my-cart/contracts';
import { useEffect, useState } from 'react';

import type { RegisterActions } from '../../state/view.js';
import { createNewRequestChime, webAudioChime, type ChimePlayer } from './chime.js';
import { browserFrames, createCardReceipts, type FrameScheduler } from './receipts.js';

/**
 * What the register does after it paints its cards: render receipts for newly painted QUEUED cards,
 * then the chime for request IDs the page has not seen before. The chime runs after the receipts
 * and catches every failure of its own, so a chime that fails never stops a receipt.
 */
export interface RequestPanelEffects {
  /** After a commit that shows `cards`. */
  show(
    cards: readonly RequestCard[],
    chimeOn: boolean,
    actions: Pick<RegisterActions, 'send'>,
  ): void;
  /** When the register's screen unmounts: cancels the receipts still waiting for paint. */
  stop(): void;
}

export function createRequestPanelEffects(
  frames: FrameScheduler,
  chime: ChimePlayer,
): RequestPanelEffects {
  const receipts = createCardReceipts(frames);
  const newRequests = createNewRequestChime(chime);
  return {
    show(cards, chimeOn, actions) {
      receipts.show(cards, actions);
      newRequests.show(cards, chimeOn);
    },
    stop() {
      receipts.stop();
    },
  };
}

/**
 * Runs these effects with the browser's animation frames and the Web Audio chime: a thin wrapper that
 * calls `show` after each commit that changes the cards or the chime setting, and `stop` on unmount.
 * The screen that shows the cards calls it once. It never moves focus.
 */
export function useRequestPanelEffects(
  cards: readonly RequestCard[],
  chimeOn: boolean,
  actions: Pick<RegisterActions, 'send'>,
): void {
  const [effects] = useState(() => createRequestPanelEffects(browserFrames(), webAudioChime()));
  useEffect(() => {
    effects.show(cards, chimeOn, actions);
  }, [effects, cards, chimeOn, actions]);
  useEffect(() => () => effects.stop(), [effects]);
}
