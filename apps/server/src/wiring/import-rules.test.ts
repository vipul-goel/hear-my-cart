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
 * - The whole voice side reaches the services only through `services/facade.ts`, and imports
 *   nothing of the register plugin, this folder or the solo module, types included. Its tests and
 *   their support files (`*.test.ts`, `test-support.ts` and `*-support.ts`) are not held to this.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..');
const lifecycleFolder = join(serverSource, 'voice', 'session', 'lifecycle');

/** Every import and export specifier of a source file. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)['"]([^'"]+)['"]/g;
/** Every specifier of a type-only import or export. */
const TYPE_ONLY = /\b(?:import|export)\s+type\s+[^'";]*?\bfrom\s*['"]([^'"]+)['"]/g;
/**
 * Every specifier SPECIFIER finds, and those of `require()`, of a template literal, and of an
 * import with a comment, or with no space, before its specifier.
 */
const ANY_SPECIFIER =
  /\b(?:from|import|(?:import|require)(?:\s|\/\*[\s\S]*?\*\/)*\()(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*['"`]([^'"`\n]+)['"`]/g;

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
  return importsIn(file, readFileSync(file, 'utf8'));
}

function importsIn(file: string, source: string, specifiers = SPECIFIER): ImportOf[] {
  const typeOnly = new Map<string, number>();
  for (const match of source.matchAll(TYPE_ONLY)) {
    const specifier = match[1] ?? '';
    typeOnly.set(specifier, (typeOnly.get(specifier) ?? 0) + 1);
  }
  const all = new Map<string, number>();
  for (const match of source.matchAll(specifiers)) {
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

const voiceFolder = join(serverSource, 'voice');
const SERVER_PACKAGE = '@hear-my-cart/server';
/** The files the server package's own names stand for, by name, such as `./services`. */
const serverExports = (
  JSON.parse(readFileSync(resolve(serverSource, '..', 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
  }
).exports;

/** A test of the voice side, or a file that only its tests use, by the end of its name. */
const isTestOrSupport = (file: string): boolean => /(?:\.test|-support)\.ts$/.test(file);

/**
 * The path an import leads to, from the server's source folder and without its extension, such as
 * `services/facade`, or null when it names another package.
 */
function targetOf({ file, specifier }: ImportOf): string | null {
  let path: string;
  if (specifier.startsWith('.')) {
    path = resolve(dirname(file), specifier);
  } else if (specifier === SERVER_PACKAGE || specifier.startsWith(`${SERVER_PACKAGE}/`)) {
    const name = `.${specifier.slice(SERVER_PACKAGE.length)}`;
    const exported = serverExports[name];
    path = exported ? resolve(serverSource, '..', exported) : resolve(serverSource, name);
  } else {
    return null;
  }
  return relative(serverSource, path)
    .split(sep)
    .join('/')
    .replace(/\.[cm]?[jt]sx?$/, '');
}

/**
 * Whether voice code may not import it: anything of the services but their facade, anything of
 * the register plugin, the wiring or the solo module, and the server's own index, which exports
 * all of them.
 */
function refusedToVoice(entry: ImportOf): boolean {
  const target = targetOf(entry);
  if (target === null) return false;
  if (target === '' || target === 'index') return true;
  if (target === 'services/facade') return !entry.specifier.endsWith('/facade.js');
  return /^(?:services|register|wiring|solo)(?:\/|$)/.test(target);
}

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

describe('[F10] the import rules of the voice side', () => {
  const voiceFiles = sourceFiles(voiceFolder);
  const voiceCode = voiceFiles.filter((file) => !isTestOrSupport(file));
  const readAll = (file: string): ImportOf[] =>
    importsIn(file, readFileSync(file, 'utf8'), ANY_SPECIFIER);

  it('[F10] voice code imports only the facade of the services, and nothing of the register plugin, the wiring or the solo module', () => {
    const imports = voiceCode.flatMap(readAll);
    expect(imports.filter(refusedToVoice).map(named)).toEqual([]);
    expect(imports.some((entry) => targetOf(entry) === 'services/facade')).toBe(true);
  });

  it('[F10] the check of the voice side reads all of its code', () => {
    // Far fewer files than the voice side has means that the walk no longer finds them.
    expect(voiceCode.length).toBeGreaterThan(80);
    const parts = new Set(voiceCode.map((file) => relative(voiceFolder, file).split(sep)[0]));
    expect([...parts]).toEqual(
      expect.arrayContaining(['plugin.ts', 'dialog', 'session', 'templates', 'twilio']),
    );
    // The walk reads `.ts` files only, so code under any other extension would go unread.
    const otherCode = readdirSync(voiceFolder, { recursive: true, encoding: 'utf8' }).filter(
      (name) => /\.(?:[cm][jt]s|[jt]sx|js)$/.test(name),
    );
    expect(otherCode).toEqual([]);
  });

  it('[F10] no code of the server imports a voice file that the check leaves out', () => {
    const leftOut = new Set(
      voiceFiles
        .filter(isTestOrSupport)
        .map((file) => relative(serverSource, file).split(sep).join('/').replace(/\.ts$/, '')),
    );
    expect(leftOut).toContain('voice/dialog/controller/test-support');
    const importsLeftOut = (entry: ImportOf): boolean => leftOut.has(targetOf(entry) ?? '');
    const serverCode = sourceFiles(serverSource).filter((file) => !isTestOrSupport(file));
    expect(serverCode.flatMap(readAll).filter(importsLeftOut).map(named)).toEqual([]);
    // The same search does find the tests' own imports of these files.
    expect(voiceFiles.filter(isTestOrSupport).flatMap(readAll).some(importsLeftOut)).toBe(true);
  });

  describe('[F10] the check itself', () => {
    const voiceFile = join(voiceFolder, 'dialog', 'controller', 'sample.ts');
    const refusedIn = (source: string): string[] =>
      importsIn(voiceFile, source, ANY_SPECIFIER)
        .filter(refusedToVoice)
        .map((entry) => entry.specifier);

    const FORMS: readonly (readonly [string, (specifier: string) => string])[] = [
      ['a static import', (name) => `import { a } from '${name}';`],
      ['an import over several lines', (name) => `import {\n  a,\n  b,\n} from "${name}";`],
      ['a namespace import', (name) => `import * as a from '${name}';`],
      ['a side-effect import', (name) => `import '${name}';`],
      ['a side-effect import with no space', (name) => `import'${name}';`],
      ['a type-only import', (name) => `import type { A } from '${name}';`],
      ['an inline type import', (name) => `import { type A } from '${name}';`],
      ['a re-export', (name) => `export { a } from '${name}';`],
      ['a re-export of everything', (name) => `export * from '${name}';`],
      ['a type-only re-export', (name) => `export type { A } from '${name}';`],
      ['a dynamic import', (name) => `const a = await import('${name}');`],
      ['a dynamic import of a template literal', (name) => `const a = await import(\`${name}\`);`],
      ['a dynamic import with a comment', (name) => `const a = import(/* late */ '${name}');`],
      ['an import type', (name) => `let a: import('${name}').A;`],
      ['a require call', (name) => `const a = require('${name}');`],
      ['an import by require', (name) => `import a = require('${name}');`],
    ];
    const REFUSED = [
      '../../../services/ports.js',
      '../../../services/index.js',
      '../../../services/store/index.js',
      '../../../services/cashier/index.js',
      '../../../services/facade/index.js',
      '../../../services/facade-extra.js',
      '../../../services/facade.ts',
      '../../../services/facade',
      '../../../services',
      '../../../register/index.js',
      '../../../register/ws/index.js',
      '../../../register',
      '../../../wiring/index.js',
      '../../../wiring/compose.js',
      '../../../wiring',
      '../../../solo/index.js',
      '../../../solo',
      '../../../index.js',
      '../../../../src/services/store/index.js',
      '../../../../../../apps/server/src/register/types.js',
      './../../dialog/../../services/ports.js',
      '../../../services/facade.js/../ports.js',
      SERVER_PACKAGE,
      `${SERVER_PACKAGE}/services`,
      `${SERVER_PACKAGE}/services/ports.js`,
      `${SERVER_PACKAGE}/register`,
      `${SERVER_PACKAGE}/wiring`,
      `${SERVER_PACKAGE}/solo`,
    ];
    const ALLOWED = [
      '../../../services/facade.js',
      '../../../../src/services/facade.js',
      '../../../ai/index.js',
      '../../../plugins.js',
      '../index.js',
      './services/store.js',
      '../register/index.js',
      '@hear-my-cart/domain',
      '@hear-my-cart/contracts',
      `${SERVER_PACKAGE}/voice/session`,
      'fastify',
      'node:path',
    ];

    it.each(FORMS)(
      '[F10] finds %s of each refused path, and passes the allowed ones',
      (_, form) => {
        for (const specifier of REFUSED) expect(refusedIn(form(specifier))).toEqual([specifier]);
        for (const specifier of ALLOWED) {
          expect(importsIn(voiceFile, form(specifier), ANY_SPECIFIER)).toHaveLength(1);
          expect(refusedIn(form(specifier))).toEqual([]);
        }
      },
    );

    it('[F10] finds the one refused import among allowed ones', () => {
      const allowed = ALLOWED.map((specifier) => `import { a } from '${specifier}';`);
      expect(refusedIn(allowed.join('\n'))).toEqual([]);
      const refused = `import type { A } from '../../../services/ports.js';`;
      expect(refusedIn([...allowed, refused, ...allowed].join('\n'))).toEqual([
        '../../../services/ports.js',
      ]);
    });

    it('[F10] leaves out tests and support files by the end of their names only', () => {
      const names = ['a.test.ts', 'test-support.ts', 'key-lines-support.ts'];
      expect(names.map((name) => join(voiceFolder, name)).every(isTestOrSupport)).toBe(true);
      const code = ['support.ts', 'test.ts', 'latest.ts', 'a-support/index.ts', 'a.test/index.ts'];
      expect(code.map((name) => join(voiceFolder, name)).some(isTestOrSupport)).toBe(false);
    });
  });
});
