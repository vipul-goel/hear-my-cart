import process from 'node:process';
import { createInterface } from 'node:readline';

import { createSystemServices } from '../../app.js';
import { readProcessEnv } from '../../config/index.js';
import { isEntryScript } from './entry.js';
import { printLabelled } from './label.js';
import { runTypedCaller } from './run.js';

/*
 * The typed caller: a person types speech and keys, on their own machine, into the server's own
 * call session. With the default voice flow it runs the shopper's conversation, over a demo basket
 * that exists only in this process; with VOICE_FLOW=probe it runs the short test call. There is no
 * phone, no telephony account and no real speech, and every line it prints says so. It is for
 * local development only: it refuses production mode, and nothing in the server imports it.
 *
 * `npm run dev:caller` runs this file. Imported, it only exports its parts: the console loop runs
 * only when this file is the script the process was started with.
 */

export {
  MOCK_CALL_HANDLE,
  SETTLE_GRACE_MS,
  SETTLE_POLL_MS,
  SETTLE_QUIET_MS,
  createTypedCall,
} from './call.js';
export type { TypedCall, TypedCallDeps } from './call.js';
export { isEntryScript } from './entry.js';
export { createDemoFacades } from './facades.js';
export type { DemoFacadesDeps } from './facades.js';
export {
  HANG_UP_COMMAND,
  HELP_COMMAND,
  INPUT_SCHEME,
  KEY_MARKER,
  TYPED_LANGUAGE,
  readTypedLine,
  relayMessagesFor,
} from './input.js';
export type { TypedLine } from './input.js';
export { MOCK_CALL_LABEL, labelLines, printLabelled } from './label.js';
export type { TextSink } from './label.js';
export { createConsolePort } from './port.js';
export type { ConsolePort, ConsolePortDeps } from './port.js';
export { PRODUCTION_REFUSAL, bannerLines, runTypedCaller } from './run.js';
export type { TypedCallerOptions, TypedCallerServices } from './run.js';

if (isEntryScript(process.argv[1], import.meta.url)) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
  try {
    process.exitCode = await runTypedCaller({
      env: readProcessEnv(),
      lines,
      out: process.stdout,
      err: process.stderr,
      services: createSystemServices(),
    });
  } catch {
    printLabelled(process.stderr, 'The mocked call stopped on an unexpected error.');
    process.exitCode = 1;
  } finally {
    try {
      lines.close();
    } catch {
      // Already closed when the input ended.
    }
  }
}
