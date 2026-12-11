import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * True when `scriptPath`, the script the process was started with, is the module at
 * `moduleUrl`. A module imported from anywhere else, a module that is not a file, and a path that
 * does not exist all give false.
 */
export function isEntryScript(scriptPath: string | undefined, moduleUrl: string): boolean {
  if (scriptPath === undefined || scriptPath.length === 0) return false;
  try {
    const url = new URL(moduleUrl);
    if (url.protocol !== 'file:') return false;
    url.search = '';
    url.hash = '';
    return realpathSync(resolve(scriptPath)) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}
