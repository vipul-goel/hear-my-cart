import type { RelayMessageCodec } from '../types.js';
import { parseInbound } from './inbound.js';
import { outboundBuilders, serializeOutbound } from './outbound.js';

export { logViewOf, type RelayLogView } from './log-view.js';
export { observedShapeOf } from './observed.js';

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
