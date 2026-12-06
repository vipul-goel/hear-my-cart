import type { RegisterRelaySocket } from '../types.js';

/** Placeholder for the relay WebSocket. It registers no route, so no call can connect. */
export const registerRelaySocket: RegisterRelaySocket = () => Promise.resolve();
