// CommonJS: the repository root has no module type, so this file is a CommonJS module.
const { builtinModules } = require('node:module');

const js = require('@eslint/js');
const { defineConfig } = require('eslint/config');
const jsxA11y = require('eslint-plugin-jsx-a11y');
const reactHooks = require('eslint-plugin-react-hooks');
const globals = require('globals');
const { configs: tsConfigs } = require('typescript-eslint');

// The lint script passes the paths to check explicitly; nothing here walks the whole tree.

const TS_FILES = '**/*.{ts,tsx,mts,cts}';
const JS_FILES = '**/*.{js,mjs,cjs}';
const SOURCE = '{ts,tsx,mts,cts,js,mjs,cjs}';
const ROOT_CONFIG_FILES = [`*.config.${SOURCE}`];
// JavaScript files outside any package with a module type: Node runs them as CommonJS.
const COMMONJS_FILES = ['eslint.config.js', 'scripts/**/*.js'];
// Test files and test helpers. They may use the domain's test support; production code may not.
const TEST_FILES = [`**/*.test.${SOURCE}`, `**/test-support.${SOURCE}`];

// Folder depth for which exact relative-import rules are generated. Deeper files may not use
// parent-relative imports at all.
const MAX_DEPTH = 12;

const ENV_MESSAGE =
  'Only the server configuration module reads the environment; pass a typed configuration object instead.';
const TIME_MESSAGE = 'Domain code takes the current time from the injected clock.';
const RANDOM_MESSAGE = 'Domain code takes randomness from the injected seeded source.';
const IO_MESSAGE =
  'Domain code is pure: no Node modules, timers, network, sockets or process access.';
const VOICE_MESSAGE =
  'Voice code may use only the query, draft, request and session service facades; it never reaches the cashier service, the solo module, or the domain commands and executor.';
const TEST_SUPPORT_MESSAGE = 'Test support is for tests only; production code never imports it.';
const COMPUTED_SPECIFIER_MESSAGE =
  'Production code names each module it imports in a fixed string, so that lint can check it.';

// Test support, by specifier, as regular expression sources: the domain's test support entry
// point and any path below it; a relative path through a folder named `testing`, the name of the
// domain's test support folder; a relative path through a folder named `test` or `tests`, the
// names of the folders that hold tests and their harnesses outside the source folders; a test
// helper, that is any path, relative or into a package, whose last segment is `test-support`; and
// a test file, that is any path, relative or into a package, whose last segment ends in `.test`.
// The last two match with or without a JavaScript or TypeScript extension. A relative path starts
// with `./` or `../`, and the folder may follow any segments, empty ones included, as in
// `..//testing/`. A folder matches by its whole name and a test file by its `.test` ending, so
// folders named `contest`, `latest` or `testing-notes` do not match, and neither do files named
// `tests.js`, `test-utils.js` or `attest.js`.
const TEST_SUPPORT_PACKAGE = '^@hear-my-cart\\/domain\\/testing(?:\\/|$)';
const TEST_SUPPORT_RELATIVE = '^\\.{1,2}\\/(?:[^/]*\\/)*testing(?:\\/|$)';
const TEST_SUPPORT_TEST_FOLDER = '^\\.{1,2}\\/(?:[^/]*\\/)*tests?(?:\\/|$)';
const TEST_SUPPORT_HELPER = '(?:^|\\/)test-support(?:\\.[cm]?[jt]sx?)?$';
const TEST_SUPPORT_TEST_FILE = '\\.test(?:\\.[cm]?[jt]sx?)?$';
const TEST_SUPPORT = [
  TEST_SUPPORT_PACKAGE,
  TEST_SUPPORT_RELATIVE,
  TEST_SUPPORT_TEST_FOLDER,
  TEST_SUPPORT_HELPER,
  TEST_SUPPORT_TEST_FILE,
].join('|');

/** Workspace packages each workspace may not import, as a regular expression on the specifier. */
const FORBIDDEN_PACKAGES = {
  contracts: {
    regex: '^@hear-my-cart/',
    message: 'The contracts package imports no workspace package.',
  },
  domain: {
    regex: '^@hear-my-cart/(?!contracts(?:/|$))',
    message: 'The domain package imports only the contracts package.',
  },
  server: {
    regex: '^@hear-my-cart/(?!(?:contracts|domain)(?:/|$))',
    message: 'The server imports only the contracts and domain packages.',
  },
  web: {
    regex: '^@hear-my-cart/(?!contracts(?:/|$))',
    message: 'The web app imports only the contracts package.',
  },
};

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const parents = (count) => `^(?:\\./)?(?:\\.\\./){${count}}`;

const nodeBuiltinPattern = `^(?:node:.*|(?:${builtinModules
  .filter((name) => !name.startsWith('node:'))
  .map(escapeRegex)
  .join('|')})(?:/.*)?)$`;

/**
 * The full `no-restricted-imports` options for one file. In flat config a later block's options
 * replace an earlier block's for the same rule, so every block carries everything that applies.
 *
 * `depth` is the number of folders between the workspace root and the file, or `null` for files
 * nested deeper than MAX_DEPTH. `voice` marks files below `voice/`; `voiceDepth` is the number of
 * folders between `voice/` and the file, or `undefined` for files nested deeper than MAX_DEPTH.
 */
function importRestrictions({
  workspace,
  depth,
  nodeBuiltins = false,
  allowEnv = false,
  voice = false,
  voiceDepth,
}) {
  const paths = [];
  const patterns = [FORBIDDEN_PACKAGES[workspace]];

  if (depth === null) {
    patterns.push({
      regex: '^(?:\\./)?\\.\\./',
      message: 'Files nested this deeply may not use parent-relative imports.',
    });
  } else {
    // depth + 1 parents lands next to the workspace; depth + 2 lands at the repository root,
    // where only the workspace folders are off limits; depth + 3 leaves the repository.
    patterns.push({
      regex: `${parents(depth + 1)}(?:(?!\\.\\./)|\\.\\./(?:packages|apps)(?:/|$)|\\.\\./\\.\\./)`,
      message:
        'A relative import may not reach into another workspace; import its package instead.',
    });
  }

  if (nodeBuiltins) patterns.push({ regex: nodeBuiltinPattern, message: IO_MESSAGE });

  if (!allowEnv) {
    for (const name of ['process', 'node:process']) {
      paths.push({ name, importNames: ['env'], message: ENV_MESSAGE });
    }
  }

  if (voice) {
    if (voiceDepth !== undefined) {
      patterns.push({
        regex: `${parents(voiceDepth + 1)}(?:\\.\\./src/)?(?:solo(?:/|\\.[cm]?[jt]sx?$|$)|services/cashier)`,
        message: VOICE_MESSAGE,
      });
    }
    patterns.push({
      regex: '^@hear-my-cart/domain/(?:commands|executor)(?:/|$)',
      message: VOICE_MESSAGE,
    });
    paths.push({
      name: '@hear-my-cart/domain',
      importNames: ['commands', 'executor'],
      message: VOICE_MESSAGE,
    });
  }

  return ['error', { paths, patterns }];
}

/**
 * Generates the import blocks for every file below `folder`. `baseDepth` is the depth of `folder`
 * below its workspace root. A catch-all block comes first so that the exact blocks override it.
 */
function importZone(folder, baseDepth, options) {
  const blocks = [
    {
      files: [`${folder}/**/*.${SOURCE}`],
      rules: { 'no-restricted-imports': importRestrictions({ ...options, depth: null }) },
    },
  ];
  for (let level = 0; level <= MAX_DEPTH; level += 1) {
    blocks.push({
      files: [`${folder}/${'*/'.repeat(level)}*.${SOURCE}`],
      rules: {
        'no-restricted-imports': importRestrictions({
          ...options,
          depth: baseDepth + level,
          voiceDepth: options.voice ? level : undefined,
        }),
      },
    });
  }
  return blocks;
}

// Each import form, as a selector, and the property that holds its specifier. In a declaration
// and in `import x = require()` the parsers accept only a string literal there.
const LITERAL_ONLY_FORMS = [
  ['ImportDeclaration', 'source'],
  ['ExportAllDeclaration', 'source'],
  ['ExportNamedDeclaration', 'source'],
  ['TSExternalModuleReference', 'expression'],
];
// In `import()` and `require()` they accept any expression, and in an `import()` type any type. A
// template literal with no `${}` stays a template literal there; it is not turned into a string.
const EXPRESSION_FORMS = [
  ['ImportExpression', 'source'],
  ['TSImportType', 'source'],
  ["CallExpression[callee.name='require']", 'arguments.0'],
];

/** A selector test: the specifier at `at` is a template literal with no `${}`. */
const fixedTemplate = (at) => `[${at}.type='TemplateLiteral'][${at}.expressions.length=0]`;

/**
 * `no-restricted-syntax` entries that refuse an import of a module whose specifier matches
 * `pattern`, a regular expression source, in these forms only: import and export declarations,
 * type-only ones included; `import()` and `import()` types; `import x = require()`; and
 * `require()` called by the bare name `require`. A template literal with no `${}` is matched as
 * the string it spells. The import rules above check only the declarations.
 */
function moduleSyntax(pattern, message) {
  const regex = `/${pattern}/`;
  const literal = ([form, at]) => `${form}[${at}.value=${regex}]`;
  const template = ([form, at]) =>
    `${form}${fixedTemplate(at)}[${at}.quasis.0.value.cooked=${regex}]`;
  return [
    ...[...LITERAL_ONLY_FORMS, ...EXPRESSION_FORMS].map(literal),
    ...EXPRESSION_FORMS.map(template),
  ].map((selector) => ({ selector, message }));
}

/**
 * `no-restricted-syntax` entries that refuse a specifier no pattern can read: in `import()`, an
 * `import()` type or `require()`, anything but a string literal or a template literal with no
 * `${}`, such as a variable, a joined string or a template literal with `${}`.
 */
const COMPUTED_SPECIFIER_SYNTAX = EXPRESSION_FORMS.map(([form, at]) => ({
  selector: `${form}:not([${at}.type='Literal'], ${fixedTemplate(at)})`,
  message: COMPUTED_SPECIFIER_MESSAGE,
}));

/**
 * What production code may not import, for the last three blocks. Refused in each form that
 * moduleSyntax lists: test support (TEST_SUPPORT above), written as a string literal or as a
 * template literal with no `${}`. Refused in `import()`, `import()` types and `require()`: any
 * other specifier; a declaration and `import x = require()` cannot hold one. Not refused: code
 * reached without an import, such as a bundler's `import.meta.glob`, a worker or a file read; a
 * module loaded by any other call, such as a call of `module.require`, or of a function that
 * `createRequire` makes unless it is called by the bare name `require`; and a specifier that
 * names test support otherwise, such as an alias, since the rule reads the specifier as written,
 * not the file it resolves to.
 */
const TEST_SUPPORT_SYNTAX = [
  ...moduleSyntax(TEST_SUPPORT, TEST_SUPPORT_MESSAGE),
  ...COMPUTED_SPECIFIER_SYNTAX,
];

const domainIoGlobals = [
  'process',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'clearTimeout',
  'clearInterval',
  'clearImmediate',
  'fetch',
  'WebSocket',
  'XMLHttpRequest',
  'EventSource',
  'Buffer',
  'require',
  'global',
  '__dirname',
  '__filename',
];

/** Syntax the domain may not use: it takes the current time from the injected clock. */
const DOMAIN_SYNTAX = [
  { selector: "NewExpression[callee.name='Date'][arguments.length=0]", message: TIME_MESSAGE },
  { selector: "CallExpression[callee.name='Date']", message: TIME_MESSAGE },
];

module.exports = defineConfig(
  {
    ignores: ['**/dist/**', '**/node_modules/**'],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: [TS_FILES, JS_FILES],
    extends: [js.configs.recommended],
  },
  {
    files: [TS_FILES],
    extends: [tsConfigs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: __dirname,
      },
    },
  },
  {
    files: [JS_FILES],
    languageOptions: { globals: globals.node },
  },
  // The Vitest configuration is CommonJS too (see the comment in that file); it imports with
  // TypeScript's `import x = require()` form. Bare `require()` calls stay forbidden.
  {
    files: ['vitest.config.ts'],
    rules: { '@typescript-eslint/no-require-imports': ['error', { allowAsImport: true }] },
  },
  {
    files: COMMONJS_FILES,
    languageOptions: { sourceType: 'commonjs', globals: { ...globals.node, ...globals.commonjs } },
  },

  // The environment is read only by the server configuration module, the tool configuration and
  // standalone scripts, which have no configuration object to receive.
  {
    files: [TS_FILES, JS_FILES],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: ENV_MESSAGE },
      ],
      'no-restricted-imports': [
        'error',
        {
          paths: ['process', 'node:process'].map((name) => ({
            name,
            importNames: ['env'],
            message: ENV_MESSAGE,
          })),
        },
      ],
    },
  },
  {
    files: [
      ...ROOT_CONFIG_FILES,
      `apps/server/src/config/**/*.${SOURCE}`,
      `scripts/**/*.${SOURCE}`,
    ],
    rules: { 'no-restricted-properties': 'off', 'no-restricted-imports': 'off' },
  },

  // Workspace boundaries.
  ...importZone('packages/contracts', 0, { workspace: 'contracts' }),
  ...importZone('packages/domain', 0, { workspace: 'domain' }),
  ...importZone('packages/domain/src', 1, { workspace: 'domain', nodeBuiltins: true }),
  ...importZone('apps/server', 0, { workspace: 'server' }),
  ...importZone('apps/server/src/config', 2, { workspace: 'server', allowEnv: true }),
  ...importZone('apps/server/src/voice', 2, { workspace: 'server', voice: true }),
  ...importZone('apps/web', 0, { workspace: 'web' }),

  // The domain is pure: time, randomness and I/O arrive as arguments.
  {
    files: [`packages/domain/src/**/*.${SOURCE}`],
    rules: {
      'no-restricted-globals': [
        'error',
        ...domainIoGlobals.map((name) => ({ name, message: IO_MESSAGE })),
        { name: 'performance', message: TIME_MESSAGE },
        { name: 'crypto', message: RANDOM_MESSAGE },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: ENV_MESSAGE },
        { object: 'Date', property: 'now', message: TIME_MESSAGE },
        { object: 'Math', property: 'random', message: RANDOM_MESSAGE },
        ...domainIoGlobals.map((property) => ({
          object: 'globalThis',
          property,
          message: IO_MESSAGE,
        })),
        { object: 'globalThis', property: 'performance', message: TIME_MESSAGE },
        { object: 'globalThis', property: 'crypto', message: RANDOM_MESSAGE },
      ],
      'no-restricted-syntax': ['error', ...DOMAIN_SYNTAX],
    },
  },

  // The web app: hooks rules and accessibility rules.
  {
    files: [`apps/web/**/*.{ts,tsx}`],
    extends: [reactHooks.configs.flat.recommended, jsxA11y.flatConfigs.recommended],
    languageOptions: { globals: globals.browser },
  },

  // Test support stays out of production code in the forms that TEST_SUPPORT_SYNTAX refuses:
  // every file under apps/*/src, packages/domain/src and packages/contracts/src gets
  // TEST_SUPPORT_SYNTAX, except test files, test helpers and the domain's testing folder, which
  // may import test support. Files outside those folders, such as apps/*/test and tests, are not
  // in its scope. No other block sets `no-restricted-syntax` for the apps or the contracts
  // package; for the domain these options replace the purity block's, so they carry them first.
  {
    files: [`apps/*/src/**/*.${SOURCE}`],
    ignores: TEST_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...TEST_SUPPORT_SYNTAX],
    },
  },
  {
    files: [`packages/domain/src/**/*.${SOURCE}`],
    ignores: [...TEST_FILES, 'packages/domain/src/testing/**'],
    rules: {
      'no-restricted-syntax': ['error', ...DOMAIN_SYNTAX, ...TEST_SUPPORT_SYNTAX],
    },
  },
  {
    files: [`packages/contracts/src/**/*.${SOURCE}`],
    ignores: TEST_FILES,
    rules: {
      'no-restricted-syntax': ['error', ...TEST_SUPPORT_SYNTAX],
    },
  },
);
