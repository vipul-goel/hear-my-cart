import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * What keeps the solo module apart from the staffed side, by what it imports.
 *
 * - No source file of this folder imports anything of the register plugin or of the voice side, or
 *   the parts of the composition root that join them to the app's services, or the server's own
 *   index, which exports all of these. None names the services of the app's register, or what
 *   builds them. So no code here can reach a staffed basket, the simulated cashier's least of all.
 * - None names what wires a staffed call to its facades (`VoiceWiring`, `wireCall`, `CallWiring`),
 *   so that no staffed call's facades are built or held here. The types of `services/facade.ts`,
 *   which a demo gives facades of its own to, are allowed.
 * - No source file outside this folder imports it but the composition root (`wiring/compose.ts`)
 *   and the server's own index. That voice code may not is also tested in
 *   `wiring/import-rules.test.ts`, with the reasons.
 * - No product file of the voice side names `SoloDemo` or `SoloMode`. Both types are in
 *   `services/facade.ts`, which voice code may import, for the composition root and this module
 *   alone. Their names are searched for in the whole text, so no alias, namespace or re-export hides
 *   one. That voice code is never given either object is shown in `wiring/solo.test.ts`.
 * - Tests and their support files (`*.test.ts`, `test-support.ts` and `*-support.ts`) are held to
 *   none of these rules.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..');
const SERVER_PACKAGE = '@hear-my-cart/server';

/** The files the server package's own names stand for, by name, such as `./services`. */
const serverExports = (
  JSON.parse(readFileSync(resolve(serverSource, '..', 'package.json'), 'utf8')) as {
    exports: Record<string, string>;
  }
).exports;

/** White space and comments, which may stand between the words of an import and its specifier. */
const GAP = String.raw`(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*`;
/** Every specifier of an import or export, static or dynamic, of `require()` and `vi.mock()`. */
const SPECIFIER = new RegExp(
  String.raw`\b(?:from|import|(?:import|require)${GAP}\()${GAP}['"\`]([^'"\`\n]+)['"\`]`,
  'g',
);
/** An `import()` or `require()` whose specifier is not one fixed string, so that none can be read. */
const COMPUTED = new RegExp(
  String.raw`\b(?:import|require)${GAP}\((?!${GAP}(?:'[^'\n]*'|"[^"\n]*"|\`[^\`$\n]*\`)${GAP}[),])`,
);
/** What builds the register's services of an app, and the name the app shares them under. */
const APP_SERVICES = /\b(?:REGISTER_SERVICES|createRegisterServices)\b|['"`]registerServices['"`]/;
/** What wires a staffed call to its facades, and what holds that wiring. */
const STAFFED_WIRING = /\b(?:VoiceWiring|wireCall|CallWiring)\b/;

/** The types of the demos themselves, which voice code never names. */
const DEMO_TYPES = /\b(?:SoloDemo|SoloMode)\b/g;
const demoTypesIn = (source: string): string[] =>
  [...source.matchAll(DEMO_TYPES)].map(([name]) => name);

/** The source files below a folder, in every extension that code can have. */
function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((name) => /\.[cm]?[jt]sx?$/.test(name))
    .map((name) => join(folder, name));
}
const isTestOrSupport = (file: string): boolean => /(?:\.test|-support)\.ts$/.test(file);
const named = (file: string): string => relative(serverSource, file).split(sep).join('/');

/**
 * The path a specifier in a file leads to, from the server's source folder and without its
 * extension, such as `register/plugin`, or null when it names another package. The index of a
 * folder is the folder itself, and the server's own index is the empty path.
 */
function targetOf(file: string, specifier: string): string | null {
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
    .replace(/\.[cm]?[jt]sx?$/, '')
    .replace(/(?:^|\/)index$/, '');
}

/** The specifiers in a source text whose target a rule refuses. */
function refusedIn(file: string, source: string, refused: (target: string) => boolean): string[] {
  return [...source.matchAll(SPECIFIER)].flatMap((match) => {
    const specifier = match[1] ?? '';
    const target = targetOf(file, specifier);
    return target !== null && refused(target) ? [specifier] : [];
  });
}

/** What solo code may not import. */
const refusedToSolo = (target: string): boolean =>
  target === '' || /^(?:register|voice)(?:\/|$)|^wiring(?:\/(?:compose|calls))?$/.test(target);
/** What only the composition root and the server's index may import. */
const isSolo = (target: string): boolean => /^solo(?:\/|$)/.test(target);

/** Everything in a source text of the solo module that breaks its rule. */
function brokenBySolo(file: string, source: string): string[] {
  const broken = refusedIn(file, source, refusedToSolo);
  if (COMPUTED.test(source)) broken.push('a specifier that is not a fixed string');
  for (const names of [APP_SERVICES, STAFFED_WIRING]) {
    const name = names.exec(source);
    if (name !== null) broken.push(name[0]);
  }
  return broken;
}

describe('[F01] what the solo module may reach', () => {
  const soloCode = sourceFiles(here).filter((file) => !isTestOrSupport(file));

  it('[F01] no file of it imports the register plugin, the voice side or the composition root, or names the app’s register services or the wiring of a staffed call', () => {
    expect(
      soloCode.flatMap((file) =>
        brokenBySolo(file, readFileSync(file, 'utf8')).map((found) => `${named(file)}: ${found}`),
      ),
    ).toEqual([]);
  });

  it('[F01] the check reads all of its code, and finds the imports that are there', () => {
    expect(soloCode.map(named)).toEqual(
      expect.arrayContaining([
        'solo/actor/index.ts',
        'solo/authority.ts',
        'solo/index.ts',
        'solo/register.ts',
        'solo/session/index.ts',
        'solo/types.ts',
      ]),
    );
    // The solo register is built from the services' own factories, in this way alone.
    const register = join(here, 'register.ts');
    const services = refusedIn(register, readFileSync(register, 'utf8'), (target) =>
      target.startsWith('services/'),
    );
    expect(services).toEqual(
      expect.arrayContaining(['../services/bus/index.js', '../services/cashier/index.js']),
    );
  });
});

describe('[F01] who may reach the solo module', () => {
  const ALLOWED = ['index.ts', 'wiring/compose.ts'];
  const outside = sourceFiles(serverSource).filter(
    (file) => !isTestOrSupport(file) && !isSolo(named(file)),
  );
  const importers = outside.filter(
    (file) => refusedIn(file, readFileSync(file, 'utf8'), isSolo).length > 0,
  );

  it('[F01] only the composition root and the server’s own index import it', () => {
    expect(importers.map(named).sort()).toEqual(ALLOWED);
  });

  it('[F01] no source file outside it names a module of it in a way the check cannot read', () => {
    expect(outside.filter((file) => COMPUTED.test(readFileSync(file, 'utf8'))).map(named)).toEqual(
      [],
    );
    // The walk covers every part of the server.
    const parts = new Set(outside.map((file) => named(file).split('/')[0]));
    expect([...parts]).toEqual(
      expect.arrayContaining(['app.ts', 'dev', 'register', 'services', 'voice', 'wiring']),
    );
  });
});

describe('[F01] what the voice side may name of the solo demos', () => {
  const voiceCode = sourceFiles(join(serverSource, 'voice')).filter(
    (file) => !isTestOrSupport(file),
  );
  const facade = readFileSync(join(serverSource, 'services', 'facade.ts'), 'utf8');

  it('[F01] no product file of the voice side names the type of a demo or of the solo mode', () => {
    expect(
      voiceCode.flatMap((file) =>
        demoTypesIn(readFileSync(file, 'utf8')).map((name) => `${named(file)}: ${name}`),
      ),
    ).toEqual([]);
    expect(voiceCode.length).toBeGreaterThan(80);
    // The types are where voice code could import them, under these names.
    for (const name of ['SoloDemo', 'SoloMode']) {
      expect(facade).toMatch(new RegExp(String.raw`^export interface ${name}\b`, 'm'));
    }
  });

  const NAMINGS: readonly (readonly [string, (name: string) => string])[] = [
    ['an import', (name) => `import type { ${name} } from '../services/facade.js';`],
    ['an import under another name', (name) => `import type { ${name} as Own } from './a.js';`],
    ['an inline import among others', (name) => `import { a, type ${name}, b } from './a.js';`],
    ['an import over several lines', (name) => `import type {\n  A,\n  ${name} as B,\n} from 'a';`],
    ['a re-export', (name) => `export type { ${name} } from '../services/facade.js';`],
    ['a re-export under another name', (name) => `export type { ${name} as Own } from './a.js';`],
    [
      'an access through a namespace',
      (name) => `import type * as facade from '../services/facade.js';\nlet a: facade.${name};`,
    ],
    ['an import type', (name) => `let a: import('../services/facade.js').${name} | null;`],
  ];

  it.each(NAMINGS)(
    '[F01] finds %s of either type, put into a real file of the voice side',
    (_, form) => {
      const plugin = readFileSync(join(serverSource, 'voice', 'plugin.ts'), 'utf8');
      for (const name of ['SoloDemo', 'SoloMode']) {
        expect(demoTypesIn(`${plugin}\n${form(name)}\n`)).toEqual([name]);
      }
    },
  );

  it('[F01] passes what voice code does use of a solo call', () => {
    const source = `import type { SoloSignal, SoloStartRefusal, VoiceFacades } from '../services/facade.js';
      facades.session.startSolo(); facades.session.soloSignal('advance'); const solo = 'a solo demo';`;
    expect(demoTypesIn(source)).toEqual([]);
  });
});

describe('[F01] the check itself', () => {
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
  const soloFile = join(here, 'actor', 'sample.ts');
  const outsideFile = join(serverSource, 'services', 'cashier', 'sample.ts');

  const REFUSED_TO_SOLO = [
    '../../register/plugin.js',
    '../../register/index.js',
    '../../register/http/labels.js',
    '../../register',
    '../../voice/plugin.js',
    '../../voice/session/lifecycle/index.js',
    '../../wiring/compose.js',
    '../../wiring/compose',
    '../../wiring/calls.js',
    '../../wiring/index.js',
    '../../wiring',
    '../../index.js',
    '../../../src/register/types.js',
    '../session/../../register/types.js',
    SERVER_PACKAGE,
    `${SERVER_PACKAGE}/register`,
    `${SERVER_PACKAGE}/voice/session`,
    `${SERVER_PACKAGE}/voice/twilio`,
    `${SERVER_PACKAGE}/wiring`,
  ];
  const ALLOWED_TO_SOLO = [
    '../types.js',
    '../register.js',
    '../index.js',
    '../../services/facade.js',
    '../../services/cashier/index.js',
    '../../logging/index.js',
    '@hear-my-cart/contracts',
    '@hear-my-cart/domain/effects',
    `${SERVER_PACKAGE}/services`,
  ];
  const SOLO = [
    '../../solo/index.js',
    '../../solo/register.js',
    '../../solo/authority',
    '../../solo',
    '../../../src/solo/types.js',
    `${SERVER_PACKAGE}/solo`,
  ];
  const NOT_SOLO = ['../ports.js', './solo/index.js', '../../solo-notes.js', 'solo', 'fastify'];

  it.each(FORMS)('[F01] finds %s of each refused path, and passes the allowed ones', (_, form) => {
    for (const name of REFUSED_TO_SOLO) {
      expect(brokenBySolo(soloFile, form(name)), name).toEqual([name]);
    }
    for (const name of ALLOWED_TO_SOLO) {
      expect(brokenBySolo(soloFile, form(name)), name).toEqual([]);
      // It was read, and passed for where it leads.
      expect(form(name).match(SPECIFIER), name).toHaveLength(1);
    }
    for (const name of SOLO) expect(refusedIn(outsideFile, form(name), isSolo)).toEqual([name]);
    for (const name of NOT_SOLO) expect(refusedIn(outsideFile, form(name), isSolo)).toEqual([]);
  });

  it('[F01] finds each refused import put into a real file of the solo module', () => {
    const file = join(here, 'register.ts');
    const source = readFileSync(file, 'utf8');
    for (const name of ['../register/plugin.js', '../voice/plugin.js', '../wiring/calls.js']) {
      // The file that is named is there, so the rule is about files that exist.
      expect(existsSync(resolve(here, name.replace(/\.js$/, '.ts')))).toBe(true);
      expect(brokenBySolo(file, `${source}\nimport type { A } from '${name}';\n`)).toEqual([name]);
    }
  });

  it.each([
    ['createRegisterServices', `import { createRegisterServices } from '../services/index.js';`],
    ['createRegisterServices', `const a = services.createRegisterServices(deps);`],
    ['REGISTER_SERVICES', `fastify.getDecorator(REGISTER_SERVICES);`],
    [`'registerServices'`, `fastify.getDecorator('registerServices');`],
    ['VoiceWiring', `let wiring: VoiceWiring | null = null;`],
    ['wireCall', `const { facades } = wireCall(deps);`],
    ['CallWiring', `interface Held { readonly staffed: CallWiring }`],
  ])('[F01] finds the name %s in %s', (name, source) => {
    expect(brokenBySolo(soloFile, source)).toEqual([name]);
  });

  it('[F01] passes the names of the parts a demo’s own register is built from', () => {
    const source = `const a = createRegisterCore(deps); let b: RegisterCore; // the register services`;
    expect(brokenBySolo(soloFile, source)).toEqual([]);
  });

  it('[F01] passes the types a demo’s own facades have', () => {
    const source = `import type { CallMessage, QueryFacade, SoloDemo, VoiceFacades } from '../../services/facade.js';
      let facades: Pick<VoiceFacades, 'query' | 'draft' | 'request'>; // each call is wired elsewhere`;
    expect(brokenBySolo(soloFile, source)).toEqual([]);
  });

  it.each([
    'const a = await import(name);',
    "const a = await import('../../regi' + 'ster/plugin.js');",
    'const a = await import(`../../${part}/plugin.js`);',
    'const a = require(name);',
    'const a = import(/* late */ name);',
  ])('[F01] finds a specifier no check can read: %s', (source) => {
    expect(brokenBySolo(soloFile, source)).toContain('a specifier that is not a fixed string');
  });
});
