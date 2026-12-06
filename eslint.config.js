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
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: TIME_MESSAGE,
        },
        { selector: "CallExpression[callee.name='Date']", message: TIME_MESSAGE },
      ],
    },
  },

  // The web app: hooks rules and accessibility rules.
  {
    files: [`apps/web/**/*.{ts,tsx}`],
    extends: [reactHooks.configs.flat.recommended, jsxA11y.flatConfigs.recommended],
    languageOptions: { globals: globals.browser },
  },
);
