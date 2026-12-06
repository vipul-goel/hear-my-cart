import type { CreateSignatureValidator } from '../types.js';

/**
 * Placeholder for the signature validator. It fails closed: every webhook and every handshake is
 * refused, and no account is the expected one.
 */
export const createSignatureValidator: CreateSignatureValidator = () => ({
  validateWebhook: () => ({ ok: false, reason: 'not-configured' }),
  validateHandshake: () => ({ ok: false, reason: 'not-configured' }),
  isExpectedAccount: () => false,
});
