import { useState } from 'react';

import type { Panel } from '../../state/view.js';
import { RequestPanelContent } from './content.js';
import { useRequestPanelEffects } from './effects.js';

/**
 * The persistent request panel (docs/FEATURES.md sections 7.1 to 7.4): an unresolved marker while
 * a request is open, one card per request with the controls of the card table, and the chime
 * setting, on at first. After a QUEUED card is painted it sends the card's render receipt, and a
 * request ID new to the page sounds the chime when it is on. Nothing here moves focus; the
 * register's live region announces the cards.
 */
export const RequestPanel: Panel = ({ view, actions }) => {
  const [chimeOn, setChimeOn] = useState(true);
  useRequestPanelEffects(view.cards, chimeOn, actions);
  return (
    <RequestPanelContent
      view={view}
      actions={actions}
      chimeOn={chimeOn}
      onChimeChange={setChimeOn}
    />
  );
};
