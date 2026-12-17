import { requestStatusAnswer } from '../../templates/query/index.js';
import { APPROVED_WAITING } from '../controller/words.js';
import { lineChangeKey } from '../types.js';
import type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomeWords,
  OutcomesDialog,
} from './types.js';

export type {
  CreateOutcomesDialog,
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomePlace,
  OutcomeWords,
  OutcomesDialog,
} from './types.js';

/*
 * The outcomes dialog (docs/FEATURES.md, F06 and section 7.4), as built now. It gives words for two
 * announcements:
 * - every request status, with the status template (`requestStatusAnswer`), at the `outcome`
 *   priority, whether alerts are on or off. A request that carries the line it observed (verified,
 *   or closed as stale) is said under the coalescing key of that write. The receipt of a request in
 *   a solo demo ends with "Press 9 to have them review it.", a sentence queued for the `status`
 *   place. APPROVED_PENDING is not said as a status: an approval is said only by the notice two
 *   seconds later, and not at all when the register confirms within those two seconds (EC-APPR-01
 *   in docs/EDGE_CASES.md); the domain never announces it as a status;
 * - `approvedWaiting`: "Approved. I’m waiting for the register.", at the `outcome` priority.
 * It gives no words for the receipt notice, a blocked Ready or End, Ready, an edit after Ready,
 * End, or the end of the lane, and never ends the call. The request is read from the announcement
 * as the words are given, so a request that cannot be read is thrown on.
 */

const NOTHING: OutcomeWords = Object.freeze({ lines: Object.freeze([]), then: 'stay' });

const APPROVED_NOTICE: OutcomeWords = Object.freeze({
  lines: Object.freeze([
    Object.freeze({ priority: 'outcome', render: (): string => APPROVED_WAITING } as const),
  ]),
  then: 'stay',
});

export const createOutcomesDialog: CreateOutcomesDialog = () => {
  const dialog: OutcomesDialog = {
    heard(announcement: OutcomeAnnouncement): OutcomeWords {
      switch (announcement.kind) {
        case 'requestStatus': {
          const { request } = announcement;
          if (request.status === 'APPROVED_PENDING') return NOTHING;
          const { observed } = request;
          const line: OutcomeLine = {
            priority: 'outcome',
            ...(observed === null
              ? {}
              : { coalesceKey: lineChangeKey(request.lineId, observed.lineVersion) }),
            place: 'status',
            render: (keyed, view) => requestStatusAnswer(request, view(), keyed),
          };
          return Object.freeze({ lines: Object.freeze([Object.freeze(line)]), then: 'stay' });
        }
        case 'approvedWaiting':
          return APPROVED_NOTICE;
        default:
          return NOTHING;
      }
    },
  };
  return Object.freeze(dialog);
};
