import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * What keeps the typed call apart from the rest of the server, read from the source files.
 *
 * - No source file outside the development folder imports anything of this folder. Inside it,
 *   `dev/plugin.ts` is the only one that does, and the terminal (`dev/caller`) imports the
 *   contract, `protocol.ts`, and nothing else.
 * - Nothing in this folder imports the terminal.
 * - No product file outside this folder names the factory of the scripted playback tracker, but the
 *   file that defines it, its type and the barrels that pass it on; and in this folder `playback.ts`
 *   alone builds one. With that tracker a program says when a readback was presented to its end, so
 *   whoever builds one can open the consent gate. The name is searched for in the whole text, so
 *   no alias, namespace or comment hides one. The files that may hold it hold it, and the alias one
 *   of them gives it, in the statements written down here and nowhere else, so none of them builds
 *   one or gives it a further name. A name put together while the program runs is not seen.
 *
 * Product files are all source files but tests and their support files (`*.test.ts`,
 * `test-support.ts` and `*-support.ts`).
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..', '..');
const SERVER_PACKAGE = '@hear-my-cart/server';

/** The files the server package's own names stand for, by name, such as `./dev/caller`. */
const serverExports = (
  JSON.parse(readFileSync(resolve(serverSource, '..', 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
  }
).exports;

/** White space and comments, which may stand between the words of an import and its specifier. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
/** Every specifier of an import or export, static or dynamic, of `require()` and `vi.mock()`. */
const SPECIFIER = new RegExp(
  String.raw`\b(?:from|import|(?:import|require|mock)${GAP}\()${GAP}['"\`]([^'"\`\n]+)['"\`]`,
  'g',
);

const named = (file: string): string => relative(serverSource, file).split(sep).join('/');
const isTestOrSupport = (file: string): boolean => /(?:\.test|-support)\.ts$/.test(file);

/** Every source file of the server, by its path from the source folder, with its text. */
const sources: ReadonlyMap<string, string> = new Map(
  readdirSync(serverSource, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name))
    .map((name) => join(serverSource, name))
    .map((file) => [named(file), readFileSync(file, 'utf8')]),
);
const productFiles = [...sources].filter(([name]) => !isTestOrSupport(name));

/**
 * The path a specifier in a file leads to, from the server's source folder and without its
 * extension, or null when it names another package. The index of a folder is the folder itself.
 */
function targetOf(name: string, specifier: string): string | null {
  let path: string;
  if (specifier.startsWith('.')) {
    path = resolve(serverSource, dirname(name), specifier);
  } else if (specifier === SERVER_PACKAGE || specifier.startsWith(`${SERVER_PACKAGE}/`)) {
    const own = `.${specifier.slice(SERVER_PACKAGE.length)}`;
    const exported = serverExports[own];
    path = exported ? resolve(serverSource, '..', exported) : resolve(serverSource, own);
  } else {
    return null;
  }
  return named(path)
    .replace(/\.[cm]?[jt]sx?$/, '')
    .replace(/(?:^|\/)index$/, '');
}

/** Where the imports of a source text lead, each as a path from the server's source folder. */
function targetsIn(name: string, source: string): string[] {
  return [...source.matchAll(SPECIFIER)].flatMap((match) => targetOf(name, match[1] ?? '') ?? []);
}

const inFolder = (folder: string) => (target: string) =>
  target === folder || target.startsWith(`${folder}/`);
const isTypedCall = inFolder('dev/typed-call');
const isTerminal = inFolder('dev/caller');

/** Every import of this folder from outside it, as "file -> target". */
function importsOfTypedCall(files: Iterable<readonly [string, string]>): string[] {
  return [...files].flatMap(([name, source]) =>
    isTypedCall(name)
      ? []
      : targetsIn(name, source)
          .filter(isTypedCall)
          .map((target) => `${name} -> ${target}`),
  );
}

describe('[T15] who may reach the typed call', () => {
  const imports = importsOfTypedCall(sources);

  it('[T15] no source file outside the development folder imports it, tests included', () => {
    expect(imports.filter((found) => !found.startsWith('dev/'))).toEqual([]);
  });

  it('[T15] the development plugin is the only file that imports its route; the terminal imports the contract alone', () => {
    const ofRoute = imports.filter((found) => !found.endsWith(' -> dev/typed-call/protocol'));
    expect(ofRoute).toEqual(['dev/plugin.ts -> dev/typed-call']);
    for (const found of imports) expect(found).toMatch(/^dev\/(?:plugin\.ts|caller\/)/);
  });

  it('[T15] nothing of it imports the terminal, tests included', () => {
    const found = [...sources]
      .filter(([name]) => isTypedCall(name))
      .flatMap(([name, source]) =>
        targetsIn(name, source)
          .filter(isTerminal)
          .map((target) => `${name} -> ${target}`),
      );
    expect(found).toEqual([]);
  });

  it('[T15] no name of the server package leads to it', () => {
    const names = Object.keys(serverExports).map((name) => SERVER_PACKAGE + name.slice(1));
    expect(names.filter((name) => isTypedCall(targetOf('index.ts', name) ?? ''))).toEqual([]);
    expect(names.length).toBeGreaterThan(3);
  });

  it.each([
    [`import { registerTypedCalls } from './dev/typed-call/index.js';`],
    [`export * from './dev/typed-call/playback.js';`],
    [`import type { TypedCalls } from './dev/typed-call/calls';`],
    [`const a = await import(/* late */ './dev/typed-call');`],
    [`const a = require('./register/../dev/typed-call/port.js');`],
    [`import '${SERVER_PACKAGE}/dev/typed-call';`],
  ])('[T15] the check finds %s put into a real file', (line) => {
    const app = sources.get('app.ts') ?? '';
    expect(app.length).toBeGreaterThan(0);
    expect(importsOfTypedCall([['app.ts', app]])).toEqual([]);
    expect(importsOfTypedCall([['app.ts', `${app}\n${line}\n`]])).toHaveLength(1);
  });
});

describe('[T15] who may build the tracker that says a readback was presented to its end', () => {
  /** The factory's name, or the alias it has in one file, as a whole word. Its type is another. */
  const FACTORY = /\b(?:create|build)ScriptedPlaybackTracker\b/;
  /** A call of it, under its own name. */
  const BUILT = /\bcreateScriptedPlaybackTracker\s*\(/;

  /** Every product file outside this folder that may hold the name, and the statements that do. */
  const ALLOWED: ReadonlyMap<string, readonly string[]> = new Map([
    // Defines it.
    [
      'voice/session/playback/scripted.ts',
      [
        'export const createScriptedPlaybackTracker: CreateScriptedPlaybackTracker = (): ScriptedPlaybackTracker => {',
      ],
    ],
    // Passes it on.
    [
      'voice/session/playback/index.ts',
      [`export { createScriptedPlaybackTracker } from './scripted.js';`],
    ],
    // Passes it on under its contract's type, with an alias in between.
    [
      'voice/session/index.ts',
      [
        'createScriptedPlaybackTracker as buildScriptedPlaybackTracker,',
        'export const createScriptedPlaybackTracker: CreateScriptedPlaybackTracker = buildScriptedPlaybackTracker;',
      ],
    ],
  ]);

  /**
   * What is wrong in a file that may hold the name: a statement of its list that is not there once,
   * and every mention outside them, whatever it does with the name.
   */
  function otherUses(name: string, source: string): string[] {
    let rest = source.replace(/\s+/g, ' ');
    const found: string[] = [];
    for (const statement of ALLOWED.get(name) ?? []) {
      const parts = rest.split(statement);
      if (parts.length !== 2) found.push(`${name} does not have once: ${statement}`);
      rest = parts.join(' ; ');
    }
    const mentions = rest.matchAll(new RegExp(`.{0,30}${FACTORY.source}.{0,10}`, 'g'));
    for (const [mention] of mentions) found.push(`${name} also has: ${mention.trim()}`);
    return found;
  }

  /** The product files outside this folder that hold the name and may not, each with the reason. */
  function strayBuilders(files: Iterable<readonly [string, string]>): string[] {
    return [...files]
      .filter(([name, source]) => !isTypedCall(name) && !ALLOWED.has(name) && FACTORY.test(source))
      .map(([name]) => `${name} names the factory of the scripted playback tracker`);
  }

  it('[T15] no product file of the server outside this folder names its factory, but the one that defines it and the two that pass it on', () => {
    expect(strayBuilders(productFiles)).toEqual([]);
  });

  it('[T15] each file that may name it is there and does, and none of them builds one under any name', () => {
    for (const [name] of ALLOWED) {
      const source = sources.get(name) ?? '';
      expect(source, name).toMatch(FACTORY);
      expect(source, name).not.toMatch(BUILT);
      expect(otherUses(name, source)).toEqual([]);
    }
    // The type's own file spells the factory's type, which is another word and builds nothing.
    const types = sources.get('voice/session/types.ts') ?? '';
    expect(types).toContain('CreateScriptedPlaybackTracker');
    expect(types).not.toMatch(FACTORY);
  });

  it('[T15] in this folder `playback.ts` alone names it, and builds one', () => {
    const holders = productFiles.filter(
      ([name, source]) => isTypedCall(name) && FACTORY.test(source),
    );
    expect(holders.map(([name]) => name)).toEqual(['dev/typed-call/playback.ts']);
    expect(holders[0]?.[1].match(new RegExp(BUILT, 'g'))).toHaveLength(1);
  });

  it('[T15] the check reads every part of the server, and every product file of this folder', () => {
    const names = productFiles.map(([name]) => name);
    const parts = new Set(names.map((name) => name.split('/')[0]));
    expect([...parts]).toEqual(
      expect.arrayContaining(['app.ts', 'dev', 'register', 'services', 'solo', 'voice', 'wiring']),
    );
    expect(names.filter(isTypedCall).sort()).toEqual([
      'dev/typed-call/calls.ts',
      'dev/typed-call/connection.ts',
      'dev/typed-call/handshake.ts',
      'dev/typed-call/index.ts',
      'dev/typed-call/input.ts',
      'dev/typed-call/playback.ts',
      'dev/typed-call/port.ts',
      'dev/typed-call/protocol.ts',
    ]);
    expect(names).toContain('voice/plugin.ts');
    expect(names.some(isTestOrSupport)).toBe(false);
  });

  it.each([
    [`import { createScriptedPlaybackTracker } from './session/index.js';`],
    [`import { createScriptedPlaybackTracker as own } from './session/index.js';`],
    [`const tracker = session.createScriptedPlaybackTracker();`],
    [`export { createScriptedPlaybackTracker } from './session/index.js';`],
  ])('[T15] the check finds %s put into the voice plugin', (line) => {
    const plugin = sources.get('voice/plugin.ts') ?? '';
    expect(plugin.length).toBeGreaterThan(0);
    expect(strayBuilders([['voice/plugin.ts', plugin]])).toEqual([]);
    expect(strayBuilders([['voice/plugin.ts', `${plugin}\n${line}\n`]])).toHaveLength(1);
  });

  it.each([
    ['voice/session/index.ts', `buildScriptedPlaybackTracker();`],
    ['voice/session/index.ts', `export const shared = buildScriptedPlaybackTracker\n  ();`],
    ['voice/session/index.ts', `const own = buildScriptedPlaybackTracker;\nown();`],
    ['voice/session/index.ts', `export const shared = made(createScriptedPlaybackTracker);`],
    ['voice/session/index.ts', `export { buildScriptedPlaybackTracker };`],
    [
      'voice/session/playback/index.ts',
      `import { createScriptedPlaybackTracker as own } from './x';`,
    ],
    [
      'voice/session/playback/scripted.ts',
      `export const shared = createScriptedPlaybackTracker();`,
    ],
  ])('[T15] the check finds in %s, which may hold the name, one more line: %s', (name, line) => {
    const source = sources.get(name) ?? '';
    expect(source.length).toBeGreaterThan(0);
    expect(otherUses(name, source)).toEqual([]);
    expect(otherUses(name, `${source}\n${line}\n`)).toHaveLength(1);
  });

  it('[T15] the check finds the alias called where it is passed on', () => {
    const name = 'voice/session/index.ts';
    const source = sources.get(name) ?? '';
    const called = source.replace(/(=\s*buildScriptedPlaybackTracker);/, '$1();');
    expect(called).not.toBe(source);
    expect(otherUses(name, called)).not.toEqual([]);
  });
});
