import type { RequestCard } from '@hear-my-cart/contracts';

import type { RegisterActions } from '../../state/view.js';
import { cardRenderedCommand } from './cards.js';

/** Animation frames, as `requestAnimationFrame` gives them in a browser. */
export interface FrameScheduler {
  /** Calls `callback` before the next repaint, and returns a handle that cancels it. */
  request(callback: () => void): number;
  cancel(handle: number): void;
}

/** The browser's animation frames. Each reads `window` only when it is called. */
export function browserFrames(): FrameScheduler {
  return {
    request: (callback) => window.requestAnimationFrame(() => callback()),
    cancel: (handle) => {
      window.cancelAnimationFrame(handle);
    },
  };
}

/**
 * Render receipts (docs/TRD.md section 12, docs/FEATURES.md F06). The shopper hears "Your request
 * is on the cashier's screen" on the strength of a receipt, so the register sends `CardRendered`
 * only after a QUEUED card has been painted:
 * - a card object not seen before is a newly painted Card or CardUpdate, since the register's state
 *   gives each one it accepts a new object and keeps every other card object as it was;
 * - the receipt waits two animation frames, the second of which runs after the paint that showed
 *   the card, and is sent only if that object is still the one the panel shows;
 * - a card re-sent after a reconnect is a new object and gets a receipt again, as the register
 *   protocol asks; a card in any other status gets none;
 * - `stop` cancels every receipt still waiting, and `show` after it waits for paint again, so that
 *   a mount, unmount and mount, as StrictMode does in development, gives one receipt per card.
 */
export interface CardReceipts {
  /** After a commit that shows `cards`: waits for paint, then sends the receipts due. */
  show(cards: readonly RequestCard[], actions: Pick<RegisterActions, 'send'>): void;
  /** Cancels every receipt still waiting for paint. */
  stop(): void;
}

export function createCardReceipts(frames: FrameScheduler): CardReceipts {
  /** The cards of the latest commit. */
  let shown: readonly RequestCard[] = [];
  let target: Pick<RegisterActions, 'send'> | null = null;
  /** Card objects whose receipt was sent, or was no longer due when its frames ran. */
  const settled = new WeakSet<RequestCard>();
  /** Card objects waiting for paint, each with the frame that looks at it next. */
  const waiting = new Map<RequestCard, number>();

  function afterPaint(card: RequestCard): void {
    const first = frames.request(() => {
      const second = frames.request(() => {
        waiting.delete(card);
        settled.add(card);
        if (shown.includes(card)) target?.send(cardRenderedCommand(card));
      });
      waiting.set(card, second);
    });
    waiting.set(card, first);
  }

  return {
    show(cards, actions) {
      shown = cards;
      target = actions;
      for (const [card, handle] of waiting) {
        if (cards.includes(card)) continue;
        // Replaced or cleared before it was painted: no receipt.
        frames.cancel(handle);
        waiting.delete(card);
      }
      for (const card of cards) {
        if (card.status !== 'QUEUED' || settled.has(card) || waiting.has(card)) continue;
        afterPaint(card);
      }
    },
    stop() {
      for (const handle of waiting.values()) frames.cancel(handle);
      waiting.clear();
    },
  };
}
