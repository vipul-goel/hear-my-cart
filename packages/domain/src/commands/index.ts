import type { ApplyCommand, ClassifyRejection } from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`commands.${name} is not built yet.`);
  };
}

export const applyCommand: ApplyCommand = notBuilt('applyCommand');
export const classifyRejection: ClassifyRejection = notBuilt('classifyRejection');
