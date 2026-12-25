// Searches the built web app, which every browser can read, for secrets and phone numbers.
//
// Usage: node scripts/scan-bundle.mjs [folder] [--published-number <number>]
//
// The folder defaults to apps/web/dist of this repository; build the app first. Every file below
// it is read, source maps included. A folder without a page and a script is not a built app, so
// it is a wrong start and never a pass.
//
// Allowed numbers are the reserved test numbers and one published number, given by the option or
// by the environment variable PUBLISHED_DEMO_NUMBER.
//
// Nothing that is found is printed, only its file, line and kind. Exit code: 0 when nothing was
// found, 1 when something was, 2 when the scan was started wrongly or could not read its files.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { UsageError, filesBelow, run, scan } from './scan-shared.mjs';

const USAGE = 'node scripts/scan-bundle.mjs [folder] [--published-number <number>]';

await run(USAGE, async ({ paths, published }) => {
  if (paths.length > 1) throw new UsageError('Only one folder can be given.');
  const root = path.resolve(
    paths[0] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'apps/web/dist'),
  );
  let below;
  try {
    below = await filesBelow(root);
  } catch {
    throw new UsageError('There is no built app to scan: the folder cannot be read.');
  }
  const has = (ending) => below.files.some((file) => ending.test(file));
  if (!has(/\.html$/i) || !has(/\.m?js$/i)) {
    throw new UsageError('There is no built app to scan: the folder has no page and script.');
  }
  await scan({ root, files: below.files, unread: below.others, published });
});
