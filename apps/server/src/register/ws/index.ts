import type { RegisterRoutePlugin } from '../types.js';

/** `/register/events`: the register's WebSocket. Stand-in: no route yet. */
export const registerEventSocket: RegisterRoutePlugin = () => Promise.resolve();
