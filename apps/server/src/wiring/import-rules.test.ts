import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * Who may import what around the composition root.
 *
 * - `compose.ts` is the only file of this folder that imports the voice side.
 * - Every other source file of this folder imports only the services side (the services and the
 *   register plugin), the contracts, the domain and the files of this folder. Its tests may also
 *   import the configuration loader, the plugin types, the test runner, fastify's types and the
 *   shared test support, but never the voice side.
 * - The call lifecycle on the voice side imports nothing of the services but the types of their
 *   facades, and its production file not even those: it reaches the services' steps through a
 *   port of its own, which `compose.ts` fills.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..');
const lifecycleFolder = join(serverSource, 'voice', 'session', 'lifecycle');

/** Every import and export specifier of a source file. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
/** Every specifier of a type-only import or export. */
const TYPE_ONLY = /\b(?:import|export)\s+type\s+[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g;

interface ImportOf {
  readonly file: string;
  readonly specifier: string;
  /** The folder of the server's source it names, such as `voice`, or null when outside it. */
  readonly area: string | null;
  readonly typeOnly: boolean;
}

function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => name.endsWith('.ts'))
    .map((name) => join(folder, name));
}

function importsOf(file: string): ImportOf[] {
  const source = readFileSync(file, 'utf8');
  const typeOnly = new Map<string, number>();
  for (const match of source.matchAll(TYPE_ONLY)) {
    const specifier = match[1] ?? '';
    typeOnly.set(specifier, (typeOnly.get(specifier) ?? 0) + 1);
  }
  const all = new Map<string, number>();
  for (const match of source.matchAll(SPECIFIER)) {
    const specifier = match[1] ?? '';
    all.set(specifier, (all.get(specifier) ?? 0) + 1);
  }
  return [...all].map(([specifier, count]) => {
    let area: string | null = null;
    if (specifier.startsWith('.')) {
      const target = relative(serverSource, resolve(dirname(file), specifier));
      area = target.startsWith('..') ? null : (target.split(sep)[0] ?? null);
    } else if (specifier.startsWith('@hear-my-cart/server/')) {
      area = specifier.slice('@hear-my-cart/server/'.length).split('/')[0] ?? null;
    }
    return { file, specifier, area, typeOnly: typeOnly.get(specifier) === count };
  });
}

const isTest = (file: string): boolean =>
  file.endsWith('.test.ts') || file.endsWith('test-support.ts');
const named = (entry: ImportOf): string =>
  `${relative(serverSource, entry.file)}: ${entry.specifier}`;
const SERVICES_SIDE = new Set(['services', 'register']);

describe('[F10] the import rules of the composition root', () => {
  const wiringImports = sourceFiles(here).flatMap(importsOf);

  it('[F10] compose.ts is the only file of the wiring that imports the voice side', () => {
    const composed = join(here, 'compose.ts');
    const voice = wiringImports.filter((entry) => entry.area === 'voice');
    expect(voice.length).toBeGreaterThan(0);
    expect(voice.filter((entry) => entry.file !== composed).map(named)).toEqual([]);
    expect(
      wiringImports.some((entry) => entry.file === composed && SERVICES_SIDE.has(entry.area ?? '')),
    ).toBe(true);
  });

  it('[F10] every other source file of the wiring imports only the services side, the contracts, the domain and the wiring', () => {
    const refused = wiringImports.filter((entry) => {
      if (entry.file === join(here, 'compose.ts') || isTest(entry.file)) return false;
      if (entry.specifier.startsWith('./')) return false;
      if (SERVICES_SIDE.has(entry.area ?? '')) return false;
      return !/^@hear-my-cart\/(?:contracts|domain)(?:\/|$)/.test(entry.specifier);
    });
    expect(refused.map(named)).toEqual([]);
  });

  it('[F10] the call lifecycle imports nothing of the services but the types of their facades, and its code not even those', () => {
    const imports = sourceFiles(lifecycleFolder).flatMap(importsOf);
    expect(imports.length).toBeGreaterThan(0);
    const services = imports.filter((entry) => SERVICES_SIDE.has(entry.area ?? ''));
    expect(
      services
        .filter((entry) => !(entry.typeOnly && entry.specifier.endsWith('/services/facade.js')))
        .map(named),
    ).toEqual([]);
    expect(services.filter((entry) => !isTest(entry.file)).map(named)).toEqual([]);
  });
});
