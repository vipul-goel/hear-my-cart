import type { LoadSampleOffered, ReduceLane, StartLane } from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`lane.${name} is not built yet.`);
  };
}

export const startLane: StartLane = notBuilt('startLane');
export const reduceLane: ReduceLane = notBuilt('reduceLane');
export const loadSampleOffered: LoadSampleOffered = notBuilt('loadSampleOffered');
