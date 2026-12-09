import type { CreateEventBus, EventBus } from '../ports.js';

function missing(): never {
  throw new Error('The event bus is not built yet.');
}

/** Stand-in for the event bus: it can be created, and every method throws. */
export const createEventBus: CreateEventBus = () => {
  const bus: EventBus = {
    publish: missing,
    card: missing,
    pairingScreen: missing,
    sessionWarning: missing,
    announce: missing,
    link: missing,
    closeLane: missing,
    subscribeLane: missing,
    subscribeBasket: missing,
    subscribeCall: missing,
  };
  return Object.freeze(bus);
};
