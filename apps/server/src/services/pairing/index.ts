import type { CreatePairingService, PairingService } from '../ports.js';

function missing(): never {
  throw new Error('The pairing service is not built yet.');
}

/** Stand-in for the pairing service: it can be created, and every method throws. */
export const createPairingService: CreatePairingService = () => {
  const pairing: PairingService = {
    laneOpened: missing,
    basketClosed: missing,
    laneReset: missing,
    laneClosed: missing,
    issueCode: missing,
    cashierAccept: missing,
    cashierReject: missing,
    laneView: missing,
    callerKey: missing,
    enterCode: missing,
    shopperConfirm: missing,
    shopperReject: missing,
    callEnded: missing,
    callPairing: missing,
    linkOf: missing,
  };
  return Object.freeze(pairing);
};
