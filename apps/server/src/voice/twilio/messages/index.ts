import type { RelayMessageCodec } from '../types.js';

function notBuilt(): never {
  throw new Error('The relay message builders are not built yet.');
}

/**
 * Placeholder for the relay message schemas. It reads every frame as an observed event with no
 * fields and builds no outbound message.
 */
export const relayMessages: RelayMessageCodec = {
  parseInbound: () => ({ type: 'observed', shape: { reportedType: null, fieldNames: [] } }),
  outbound: {
    text: notBuilt,
    play: notBuilt,
    sendDigits: notBuilt,
    language: notBuilt,
    config: notBuilt,
    hints: notBuilt,
    end: notBuilt,
  },
  serializeOutbound: notBuilt,
};
