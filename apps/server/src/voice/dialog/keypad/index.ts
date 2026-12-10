import type { Keypad } from '../types.js';

/**
 * The key table of every keypad context and the lookup the controller uses (docs/FEATURES.md,
 * section 6.2). Not built yet: every call throws.
 */
export const keypad: Keypad = {
  table() {
    throw new Error('The key tables are not built yet.');
  },
  resolve() {
    throw new Error('The key tables are not built yet.');
  },
};
