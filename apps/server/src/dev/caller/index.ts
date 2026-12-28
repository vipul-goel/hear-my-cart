import process from 'node:process';

import { readProcessEnv } from '../../config/index.js';
import { isEntryScript } from './entry.js';
import { printLabelled } from './label.js';
import { PIPED_SENTENCE_MS, runTypedCaller } from './run.js';
import { keyboardTerminal, plainTerminal } from './terminal.js';
import { createTerminalClock, createTerminalScheduler } from './time.js';

/*
 * The typed caller's terminal: it stands in for the phone. A person types speech and keys, on
 * their own machine, and reads what the agent says. The call runs in the local development server,
 * which must already be running; this is only its client. There is no phone, no telephony account
 * and no real speech, and every line it prints says so. It is for local development only: it
 * refuses production mode, and nothing in the server imports it.
 *
 * `npm run dev:caller` runs this file. Imported, it only exports its parts: a call starts only
 * when this file is the script the process was started with.
 */

export { CLOSE_TIMEOUT_MS, HANDSHAKE_TIMEOUT_MS, dialTypedCall } from './connection.js';
export type { Dial, DialEvents, DialFailure, TypedCallConnection } from './connection.js';
export { isEntryScript } from './entry.js';
export { HANG_UP_COMMAND, HELP_COMMAND, INPUT_SCHEME, KEY_MARKER, readTypedLine } from './input.js';
export type { TypedLine } from './input.js';
export { MOCK_CALL_LABEL, labelLines, printLabelled } from './label.js';
export type { TextSink } from './label.js';
export {
  MIN_SENTENCE_MS,
  MORE_MARK,
  READING_MS_PER_WORD,
  readingTimeMs,
  splitSentences,
} from './pace.js';
export {
  ANSWER_GRACE_MS,
  MIN_QUIET_MS,
  NOT_FINISHED_NOTE,
  PIPED_SENTENCE_MS,
  PRODUCTION_REFUSAL,
  QUIET_MARGIN_MS,
  QUIET_POLL_MS,
  bannerLines,
  dialFailureLine,
  runTypedCaller,
} from './run.js';
export type { TypedCallerOptions, TypedCallerServices } from './run.js';
export { PROMPT, keyboardTerminal, plainTerminal } from './terminal.js';
export type { CallerTerminal, KeyboardTerminal } from './terminal.js';

/**
 * How long after the call an interrupt still does nothing, in milliseconds. `npm run` may pass a
 * Ctrl-C on to this process, which also gets it from the terminal: one press can come twice, and
 * the second must not end a process that is about to exit with its own code.
 */
const LATE_INTERRUPT_MS = 500;

/** Ctrl-C hangs up while a call is on. Before it, and well after it, it ends the process. */
function onInterrupt(hangUp: () => void): () => void {
  process.on('SIGINT', hangUp);
  return () => {
    // Does not keep the process alive.
    setTimeout(() => process.off('SIGINT', hangUp), LATE_INTERRUPT_MS).unref();
  };
}

if (isEntryScript(process.argv[1], import.meta.url)) {
  const { stdin, stdout, stderr } = process;
  // Without a screen to draw on there is no prompt, even when the lines come from a keyboard.
  const keyboard = stdin.isTTY && stdout.isTTY ? keyboardTerminal(stdin, stdout) : null;
  const terminal = keyboard ?? plainTerminal(stdin, stdout);
  try {
    process.exitCode = await runTypedCaller({
      env: readProcessEnv(),
      lines: terminal.lines,
      out: terminal.out,
      err: stderr,
      atKeyboard: Boolean(stdin.isTTY),
      ...(keyboard === null ? {} : { onTyping: keyboard.onTyping }),
      sentenceTakesMs: PIPED_SENTENCE_MS,
      services: { clock: createTerminalClock(), scheduler: createTerminalScheduler() },
      onInterrupt,
    });
  } catch {
    terminal.close();
    printLabelled(stderr, 'The mocked call stopped on an unexpected error.');
    process.exitCode = 1;
  } finally {
    terminal.close();
  }
  // Runs once nothing is left to do, so everything printed has been written. While a process ends
  // by itself, SIGINT gets its default action back before the process is gone, and a second Ctrl-C
  // would kill it. An explicit exit leaves no such gap.
  process.once('beforeExit', () => {
    process.exit();
  });
}
