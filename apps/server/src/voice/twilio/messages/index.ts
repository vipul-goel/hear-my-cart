import type { RelayMessageCodec } from '../types.js';
import { parseInbound } from './inbound.js';
import { outboundBuilders, serializeOutbound } from './outbound.js';

export { setupMismatchOf, type SetupMismatch } from './inbound.js';
export {
  MAX_INFO_NAME_LENGTH,
  logViewOf,
  traceViewOf,
  type RelayLogView,
  type RelayTraceView,
} from './log-view.js';
export { observedShapeOf } from './observed.js';
export {
  SPEECH_EVENT_NAMES,
  speakingWordOf,
  speechEventNameOf,
  speechEventOf,
  type SpeakingState,
  type SpeakingWord,
  type SpeechEvent,
  type SpeechEventName,
  type UnreadableEvent,
} from './speech-events.js';

/**
 * The relay message schemas: strict parsing of every inbound frame, strict builders for every
 * outbound message and a serialiser that checks a message again before it is written. Stateless,
 * so one instance serves every call.
 */
export const relayMessages: RelayMessageCodec = Object.freeze({
  parseInbound,
  outbound: outboundBuilders,
  serializeOutbound,
});
