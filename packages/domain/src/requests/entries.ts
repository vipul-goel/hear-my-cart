/**
 * Which member of the entry unions an entry is. A draft or a request is bound to a line, to an
 * item of the store, or to nothing on the bill, and only the first has a `line`. A reader of the
 * bound line uses these guards, so it has to say what it does for an entry without one.
 */
import { isAddition, isLineChange, isLineTopic, isPlainTopic } from '@hear-my-cart/contracts';
import type {
  AddItemDraftEntry,
  AddItemEntry,
  DraftEntry,
  LineDraftEntry,
  LineRequestEntry,
  LineTopicDraftEntry,
  LineTopicEntry,
  PlainTopicDraftEntry,
  PlainTopicEntry,
  RequestEntry,
} from './api.js';

/** True for a request of one of the four kinds that change or review a line. */
export function isLineRequestEntry(entry: RequestEntry): entry is LineRequestEntry {
  return isLineChange(entry.request);
}

/** True for a topic about an item that is on the bill. */
export function isLineTopicEntry(entry: RequestEntry): entry is LineTopicEntry {
  return isLineTopic(entry.request);
}

/** True for a request that is bound to a line: one of the four line kinds, or a topic about a line. */
export function isLineBoundEntry(entry: RequestEntry): entry is LineRequestEntry | LineTopicEntry {
  return isLineChange(entry.request) || isLineTopic(entry.request);
}

/** True for a request to add an item of the store. */
export function isAddItemEntry(entry: RequestEntry): entry is AddItemEntry {
  return isAddition(entry.request);
}

/** True for a topic alone, which names nothing on the bill. */
export function isPlainTopicEntry(entry: RequestEntry): entry is PlainTopicEntry {
  return isPlainTopic(entry.request);
}

/** True for a draft of one of the four kinds that change or review a line. */
export function isLineDraftEntry(entry: DraftEntry): entry is LineDraftEntry {
  return isLineChange(entry.draft);
}

/** True for a draft of a topic about an item that is on the bill. */
export function isLineTopicDraftEntry(entry: DraftEntry): entry is LineTopicDraftEntry {
  return isLineTopic(entry.draft);
}

/** True for a draft that is bound to a line: one of the four line kinds, or a topic about a line. */
export function isLineBoundDraftEntry(
  entry: DraftEntry,
): entry is LineDraftEntry | LineTopicDraftEntry {
  return isLineChange(entry.draft) || isLineTopic(entry.draft);
}

/** True for a draft of an addition. */
export function isAddItemDraftEntry(entry: DraftEntry): entry is AddItemDraftEntry {
  return isAddition(entry.draft);
}

/** True for a draft of a topic alone. */
export function isPlainTopicDraftEntry(entry: DraftEntry): entry is PlainTopicDraftEntry {
  return isPlainTopic(entry.draft);
}
