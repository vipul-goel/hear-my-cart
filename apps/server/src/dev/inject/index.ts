import type { DevRoutePlugin } from '../types.js';

/**
 * The test seam: creates a confirmed request and sets the fault switch's commit and receipt
 * faults. Stand-in: no route yet.
 */
export const registerTestSeam: DevRoutePlugin = () => Promise.resolve();
