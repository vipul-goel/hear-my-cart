import type { CreateSessionStore, SessionStore } from '../../services/ports.js';

function missing(): never {
  throw new Error('The session store is not built yet.');
}

/** Stand-in for the cashier session store: it can be created, and every method throws. */
export const createSessionStore: CreateSessionStore = () => {
  const sessions: SessionStore = {
    open: missing,
    authenticate: missing,
    touch: missing,
    warning: missing,
  };
  return Object.freeze(sessions);
};
