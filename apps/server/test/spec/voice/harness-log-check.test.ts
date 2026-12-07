import { describe, expect, it } from 'vitest';

import { createLogger } from '../../../src/logging/index.js';
import {
  capturesAwaitingCheck,
  checkHarnessLogs,
  expectNoKeypadCharacterLogged,
  scriptedHarness,
} from './consent-harness.js';

/*
 * The log check that runs after each test of these specification tests: a key written to a log
 * line fails it under any field name, except as a number in one of the logger's own top-level
 * fields (level, time, durationMs, statusCode, port).
 */

describe('[T15] the log check after each specification test', () => {
  it('[T15] a line that holds one key, such as { pressed: "4" }, fails the check and the routine that runs after each test', () => {
    const h = scriptedHarness();
    expect(capturesAwaitingCheck()).toContain(h.log);
    const logger = createLogger({ level: 'debug', destination: h.log.destination });

    logger.info({ pressed: '4' }, 'key');

    expect(() => {
      expectNoKeypadCharacterLogged(h.log);
    }).toThrow(/keypad character/);
    expect(() => {
      checkHarnessLogs();
    }).toThrow(/keypad character/);
    // The routine took the planted capture off the list before it searched it.
    expect(capturesAwaitingCheck()).toEqual([]);
    h.log.clear();
    expect(() => {
      expectNoKeypadCharacterLogged(h.log);
    }).not.toThrow();
  });
});
