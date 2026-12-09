import { INITIAL_VIEW, type RegisterController } from './view.js';

const IDLE: RegisterController = Object.freeze({
  view: INITIAL_VIEW,
  actions: Object.freeze({
    openLane: () => undefined,
    send: () => null,
  }),
});

/** The register's view and actions. Stand-in: no lane is ever open and nothing is sent. */
export function useRegister(): RegisterController {
  return IDLE;
}
