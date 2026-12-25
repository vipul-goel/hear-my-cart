import { useEffect, useRef, useState } from 'react';

import '../components/controls/register-controls.css';
import type { Panel } from '../state/view.js';
import { createAnnouncements } from './announcements.js';

/** The ID of the register's live region. */
export const ANNOUNCER_ID = 'register-announcements';

/**
 * The register's polite live region (role "status"), present in every phase and visually hidden:
 * the cards themselves are the visual signal. After each change of the cards, of the requests that
 * closed while the register was disconnected or of the pending caller it puts the new announcement in
 * the region, which a screen reader reads without moving focus. A card that arrives is also shown in
 * the request panel and marked as new there; nothing here moves focus, scrolls or shows a toast.
 */
export const Announcer: Panel = ({ view }) => {
  const { cards, closedWhileDisconnected, pairingOffer, serverClockOffsetMs } = view;
  const region = useRef<HTMLDivElement>(null);
  const [announcements] = useState(createAnnouncements);
  useEffect(() => {
    const text = announcements.next({
      cards,
      closedWhileDisconnected,
      pairingOffer,
      serverClockOffsetMs,
    });
    if (text !== null && region.current !== null) region.current.textContent = text;
  }, [announcements, cards, closedWhileDisconnected, pairingOffer, serverClockOffsetMs]);
  return <div ref={region} id={ANNOUNCER_ID} role="status" className="visually-hidden" />;
};
