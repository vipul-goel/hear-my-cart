import type {
  AppendEvents,
  CreateEventLog,
  CreateProjection,
  CreateSourceHealth,
  ProjectEvent,
  ReduceSourceHealth,
  Resync,
} from './api.js';

export * from './api.js';

/*
 * Placeholders: each export below has the name and type its implementation must keep. Replace
 * each one with the implementation, keeping the type annotation. Calling a placeholder throws.
 */
function notBuilt(name: string): () => never {
  return () => {
    throw new Error(`events.${name} is not built yet.`);
  };
}

export const createEventLog: CreateEventLog = notBuilt('createEventLog');
export const appendEvents: AppendEvents = notBuilt('appendEvents');
export const createProjection: CreateProjection = notBuilt('createProjection');
export const projectEvent: ProjectEvent = notBuilt('projectEvent');
export const resync: Resync = notBuilt('resync');
export const createSourceHealth: CreateSourceHealth = notBuilt('createSourceHealth');
export const reduceSourceHealth: ReduceSourceHealth = notBuilt('reduceSourceHealth');
