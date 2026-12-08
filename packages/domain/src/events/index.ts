import type {
  AppendEvents,
  CreateEventLog,
  CreateProjection,
  CreateSourceHealth,
  ProjectEvent,
  ReduceSourceHealth,
  Resync,
} from './api.js';
import { append, newLog } from './log.js';
import { emptyProjection, project, resyncTo } from './projection.js';
import { newSourceHealth, reduceHealth } from './source-health.js';

export * from './api.js';

export const createEventLog: CreateEventLog = newLog;
export const appendEvents: AppendEvents = append;
export const createProjection: CreateProjection = emptyProjection;
export const projectEvent: ProjectEvent = project;
export const resync: Resync = resyncTo;
export const createSourceHealth: CreateSourceHealth = newSourceHealth;
export const reduceSourceHealth: ReduceSourceHealth = reduceHealth;
