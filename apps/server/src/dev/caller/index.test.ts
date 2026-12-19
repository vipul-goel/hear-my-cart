import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { describe, expect, it, vi } from 'vitest';

import { isEntryScript } from './entry.js';

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..', '..');
const indexUrl = new URL('./index.ts', import.meta.url).href;
const indexPath = fileURLToPath(indexUrl);

/** Every import and export specifier of a source file. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;

/** True when the specifier, written in `file`, names this folder or a file in it. */
function namesThisFolder(file: string, specifier: string): boolean {
  if (specifier.startsWith('.')) {
    const target = resolve(dirname(file), specifier);
    return target === here || target.startsWith(here + sep);
  }
  return /(?:^|\/)dev\/caller(?:\/|$)/.test(specifier);
}

describe('the typed caller entry point', () => {
  it('[F10] importing the module starts no call and prints nothing', async () => {
    const stdout = vi.spyOn(process.stdout, 'write');
    const stderr = vi.spyOn(process.stderr, 'write');
    try {
      const caller = await import('./index.js');
      expect(typeof caller.runTypedCaller).toBe('function');
      expect(typeof caller.dialTypedCall).toBe('function');
      expect(stdout).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('[F10] runs only when it is the script the process was started with', () => {
    expect(isEntryScript(indexPath, indexUrl)).toBe(true);
    expect(isEntryScript(relative(process.cwd(), indexPath), indexUrl)).toBe(true);
    expect(isEntryScript(indexPath, `${indexUrl}?again=1`)).toBe(true);

    expect(isEntryScript(fileURLToPath(import.meta.url), indexUrl)).toBe(false);
    expect(isEntryScript(undefined, indexUrl)).toBe(false);
    expect(isEntryScript('', indexUrl)).toBe(false);
    expect(isEntryScript(join(here, 'no-such-file.ts'), indexUrl)).toBe(false);
    expect(isEntryScript(indexPath, 'data:text/javascript,0')).toBe(false);
    expect(isEntryScript(indexPath, 'not a url')).toBe(false);
  });

  it('[F10] nothing in the server imports the typed caller', () => {
    const files = readdirSync(serverSource, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.endsWith('.ts'))
      .map((name) => join(serverSource, name))
      .filter((file) => !file.startsWith(here + sep));
    expect(files.length).toBeGreaterThan(20);

    const importers: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      for (const match of source.matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (specifier !== undefined && namesThisFolder(file, specifier)) {
          importers.push(`${relative(serverSource, file)}: ${specifier}`);
        }
      }
    }
    expect(importers).toEqual([]);
  });

  it('[F10] the terminal brings nothing of the call with it: of the server it imports the configuration, the keypad keys and the contract of the typed call', () => {
    const seen = new Set<string>();
    const outside = new Set<string>();
    const visit = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
        const specifier = match[1];
        if (specifier === undefined || !specifier.startsWith('.')) continue;
        const target = resolve(dirname(file), specifier).replace(/\.js$/, '.ts');
        if (target.startsWith(here + sep)) visit(target);
        else outside.add(relative(serverSource, target).split(sep).join('/'));
      }
    };
    visit(indexPath);
    expect(seen.size).toBeGreaterThan(6);
    expect([...outside].sort()).toEqual([
      'config/index.ts',
      'dev/typed-call/protocol.ts',
      'voice/twilio/types.ts',
    ]);
  });
});
