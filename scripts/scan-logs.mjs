// Searches log files for secrets, phone numbers and the digits of a pairing code.
//
// Usage: node scripts/scan-logs.mjs <file or folder>... [--published-number <number>]
//
// Every file below a folder is read, whatever its name. The server's logger removes any group of
// four or more digits, so in a log such a group could be a code and is a finding, also when the
// digits are apart ("4", "8", "1", "5") or in words. These numbers are no finding: `time`,
// `durationMs` and `port`, which the logger writes itself, a date and time as a host puts before
// each line, and the process number in a warning of the runtime. A single key counts when it
// stands under its own name, such as `digit`.
//
// Allowed numbers are the reserved test numbers and one published number, given by the option or
// by the environment variable PUBLISHED_DEMO_NUMBER.
//
// Nothing that is found is printed, only its file, line and kind. Exit code: 0 when nothing was
// found, 1 when something was, 2 when the scan was started wrongly or could not read its files.

import fs from 'node:fs/promises';
import path from 'node:path';

import { UsageError, filesBelow, run, scan } from './scan-shared.mjs';

const USAGE = 'node scripts/scan-logs.mjs <file or folder>... [--published-number <number>]';

await run(USAGE, async ({ paths, published }) => {
  if (paths.length === 0) throw new UsageError('Name at least one log file or folder.');
  const files = new Set();
  const unread = new Set();
  for (const name of paths) {
    const full = path.resolve(name);
    try {
      if ((await fs.stat(full)).isDirectory()) {
        const below = await filesBelow(full);
        for (const file of below.files) files.add(file);
        for (const other of below.others) unread.add(other);
      } else {
        files.add(full);
      }
    } catch {
      unread.add(full);
    }
  }
  await scan({
    root: process.cwd(),
    files: [...files],
    unread: [...unread],
    published,
    logs: true,
  });
});
