import process from 'node:process';

import { startServer, type FatalKind } from './app.js';
import { readProcessEnv } from './config/index.js';

/*
 * Entry point (`npm start`). The start sequence lives in `startServer`; this file only connects it
 * to the process: the environment, standard error, the exit code, the signals and the two
 * process-level failure events. It is also the one place that lets the server prepare the language
 * model before the first question, so nothing else that starts the app sends that request.
 */

const server = await startServer({
  env: readProcessEnv(),
  stderr: process.stderr,
  prepareModel: true,
});
process.exitCode = server.exitCode;

if (server.exitCode === 0) {
  const stop = (): void => {
    void server.stop();
  };
  const fail =
    (kind: FatalKind) =>
    (error: unknown): void => {
      process.exitCode = 1;
      void server.fail(kind, error);
    };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.on('uncaughtException', fail('uncaught exception'));
  process.on('unhandledRejection', fail('unhandled rejection'));
}
