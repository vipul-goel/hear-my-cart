import type { LoadSampleOffered, ReduceLane, StartLane } from './api.js';
import { reduce, sampleOffered, start } from './reducer.js';

export * from './api.js';

export const startLane: StartLane = start;
export const reduceLane: ReduceLane = reduce;
export const loadSampleOffered: LoadSampleOffered = sampleOffered;
