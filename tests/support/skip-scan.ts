import fs from 'node:fs/promises';
import path from 'node:path';

/*
 * A scan of test sources for tests that are skipped, focused or deferred. Neither runner fails a
 * run for these by itself, so the suite checks for them. Framework neutral.
 */

/** Words that, after a test or suite function, skip, focus or defer it. */
export const MODIFIERS = [
  'skip',
  'only',
  'todo',
  'fixme',
  'skipIf',
  'runIf',
  'fails',
  'fail',
] as const;
/** The functions that declare a test or a suite. */
export const DECLARATIONS = ['it', 'test', 'describe', 'suite'] as const;
/** The prefixed forms that mean the same as a skip. */
const DISABLED_PREFIXED = ['xit', 'xtest', 'xdescribe'] as const;

const MODIFIED = new RegExp(
  `(?<![\\w$])(?:${DECLARATIONS.join('|')})(?:\\.\\w+)*\\.(?:${MODIFIERS.join('|')})(?![\\w$])`,
);
const PREFIXED = new RegExp(`(?<![\\w$.])(?:${DISABLED_PREFIXED.join('|')})\\s*\\(`);
/** A call of a function named `skip`, bare or on any receiver, as a test context offers. */
const CONTEXT_CALL = new RegExp(`(?<![\\w$])${MODIFIERS[0]}\\s*\\(`);

export interface SkipFinding {
  /** Line number, from 1. */
  readonly line: number;
  readonly text: string;
}

/** Every line of `source` that skips, focuses or defers a test. */
export function findSkips(source: string): SkipFinding[] {
  const findings: SkipFinding[] = [];
  source.split(/\r?\n/).forEach((text, index) => {
    if (MODIFIED.test(text) || PREFIXED.test(text) || CONTEXT_CALL.test(text)) {
      findings.push({ line: index + 1, text: text.trim() });
    }
  });
  return findings;
}

const IGNORED_FOLDERS = new Set([
  'node_modules',
  'dist',
  'test-results',
  'playwright-report',
  'blob-report',
  'coverage',
]);
const TEST_FILE = /\.(?:test\.tsx?|spec\.ts)$/;

/** Every test source file below `folders` (relative to `root`), as absolute paths, sorted. */
export async function listTestFiles(root: string, folders: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const visit = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_FOLDERS.has(entry.name)) await visit(full);
      } else if (entry.isFile() && TEST_FILE.test(entry.name)) {
        found.push(full);
      }
    }
  };
  for (const folder of folders) await visit(path.join(root, folder));
  return found.sort();
}
