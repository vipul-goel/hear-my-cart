// Searches every tracked file for secrets and phone numbers.
//
// Usage: node scripts/scan-source.mjs [root] [--published-number <number>]
//
// The root defaults to the repository root, found from this script's own location. The files are
// the ones git tracks below it, read as they are on disk; a file git does not track yet is not
// read. A tracked environment file other than .env.example, and a tracked key file, are findings
// by their names and are not opened.
//
// Allowed numbers are the reserved test numbers and one published number, given by the option or
// by the environment variable PUBLISHED_DEMO_NUMBER. Digits that could be a pairing code are not
// looked for here, since source holds many numbers that are none; scan-logs.mjs looks for them.
//
// Nothing that is found is printed, only its file, line and kind. Exit code: 0 when nothing was
// found, 1 when something was, 2 when the scan was started wrongly or could not read its files.

import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { UsageError, run, scan } from './scan-shared.mjs';

const USAGE = 'node scripts/scan-source.mjs [root] [--published-number <number>]';

/** The files git tracks below `root`. */
function trackedFiles(root) {
  // Inside a git hook these variables would point git at another repository than the root's.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
  );
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      ['ls-files', '-z'],
      { cwd: root, env, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) reject(new UsageError('The root is not a folder git can list.'));
        else resolve(stdout.split('\0').filter((name) => name !== ''));
      },
    );
  });
}

await run(USAGE, async ({ paths, published }) => {
  if (paths.length > 1) throw new UsageError('Only one root can be given.');
  const root = path.resolve(
    paths[0] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
  );
  const files = (await trackedFiles(root)).map((name) => path.join(root, name));
  await scan({ root, files, published });
});
