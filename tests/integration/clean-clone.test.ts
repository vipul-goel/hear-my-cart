import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/*
 * The clean clone (docs/TEST_PLAN.md, T18), run on a tiny made-up repository whose npm scripts
 * are stubs. It has no dependency, so npm has nothing to download and no network is used.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/clean-clone.mjs', import.meta.url));
const SECONDS = 60_000;

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

async function makeFolder(): Promise<string> {
  const folder = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'clone-test-')));
  folders.push(folder);
  return folder;
}

/** The variables that would point git at another repository. */
const GIT_PLACES = ['DIR', 'WORK_TREE', 'INDEX_FILE', 'OBJECT_DIRECTORY', 'COMMON_DIR', 'PREFIX'];

/** The arguments of `env` that remove those variables and set these. */
const environment = (variables: Readonly<Record<string, string>>): string[] => [
  ...GIT_PLACES.flatMap((name) => ['-u', `GIT_${name}`]),
  ...Object.entries(variables).map(([name, value]) => `${name}=${value}`),
];

function git(root: string, args: readonly string[]): Promise<void> {
  const variables = environment({
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Someone',
    GIT_AUTHOR_EMAIL: 'someone@example.com',
    GIT_COMMITTER_NAME: 'Someone',
    GIT_COMMITTER_EMAIL: 'someone@example.com',
  });
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/env', [...variables, 'git', ...args], { cwd: root }, (error) => {
      if (error === null) resolve();
      else reject(new Error(`git could not run: ${error.message}`));
    });
  });
}

/**
 * The stub of every npm script. It notes the step, its folder and its environment, and fails when
 * it is told to. As mock mode it starts a helper process, then two servers, unless it is mute.
 */
const STUB = `
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const [step] = process.argv.slice(2);
const { notes, fail, mute, health } = JSON.parse(fs.readFileSync('stub.json', 'utf8'));
if (step === 'idle') {
  process.on('SIGTERM', () => { if (!mute) process.exit(0); });
  setInterval(() => {}, 1000);
  return;
}
const starts = (name) => spawnSync(name, ['--version']).error === undefined;
const programs = ['node', 'npm', 'npx', 'git', 'global-tool'].filter(starts);
const note = { cwd: process.cwd(), env: process.env, files: fs.readdirSync('.'), programs };
fs.writeFileSync(path.join(notes, step + '.json'), JSON.stringify(note));
if (step === fail) {
  console.log('the reason it failed');
  process.exit(3);
}
if (step !== 'mock') return;
const helper = spawn(process.execPath, [__filename, 'idle'], { stdio: 'ignore' });
fs.writeFileSync(path.join(notes, 'pids.tmp'), JSON.stringify([process.pid, helper.pid]));
fs.renameSync(path.join(notes, 'pids.tmp'), path.join(notes, 'pids.json'));
if (mute) return;
const server = http.createServer((request, response) => {
  response.statusCode = request.url === '/healthz' ? health : 404;
  response.end('{"ok":true}');
});
const page = http.createServer((request, response) => {
  response.setHeader('content-type', 'text/html');
  response.end('<!doctype html><title>Register</title>');
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => {
  const line = { msg: 'server started', mode: 'local', aiProvider: 'fake' };
  console.log('[server] ' + JSON.stringify(line));
});
page.listen(0, '127.0.0.1', () => {
  console.log('[web]   \\u001b[32m➜\\u001b[39m  Local:   http://127.0.0.1:' + page.address().port + '/');
});
`;

interface Stub {
  /** The step that fails. */
  readonly fail?: string;
  /** Mock mode starts and says nothing, and its helper does not end when it is asked to. */
  readonly mute?: boolean;
  /** The status /healthz answers with. */
  readonly health?: number;
  readonly manifest?: Readonly<Record<string, unknown>>;
}

interface Tree {
  readonly root: string;
  readonly notes: string;
  /** Where the script makes its temporary folder. */
  readonly temporary: string;
  /** A folder of the caller's search path that holds npm and a program installed beside it. */
  readonly global: string;
}

async function makeTree({
  fail,
  mute = false,
  health = 200,
  manifest = {},
}: Stub = {}): Promise<Tree> {
  const base = await makeFolder();
  const tree = {
    root: path.join(base, 'source'),
    notes: path.join(base, 'notes'),
    temporary: path.join(base, 'temporary'),
    global: path.join(base, 'global'),
  };
  for (const folder of Object.values(tree)) await fs.mkdir(folder);
  await fs.writeFile(path.join(tree.global, 'global-tool'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const steps = { lint: 'lint', typecheck: 'types', test: 'test', build: 'build' };
  const scripts = {
    ...Object.fromEntries(
      Object.entries(steps).map(([name, step]) => [name, `node stub.cjs ${step}`]),
    ),
    'test:e2e': 'node stub.cjs browser',
    'dev:mock': 'node stub.cjs mock',
  };
  const project = { name: 'stub', version: '1.0.0', license: 'MIT', scripts, ...manifest };
  const files = {
    'package.json': JSON.stringify(project),
    'package-lock.json': JSON.stringify({
      name: 'stub',
      version: '1.0.0',
      lockfileVersion: 3,
      packages: { '': { name: 'stub', version: '1.0.0' } },
    }),
    '.npmrc': 'audit=false\nfund=false\n',
    'stub.cjs': STUB,
    'stub.json': JSON.stringify({ notes: tree.notes, fail, mute, health }),
    'scripts/check-links.mjs': "console.log('no links');\n",
    // The script itself, so that it can be started without a source.
    'scripts/clean-clone.mjs': await fs.readFile(SCRIPT, 'utf8'),
  };
  await fs.mkdir(path.join(tree.root, 'scripts'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(tree.root, name), content);
  }
  await git(tree.root, ['init', '-q', '-b', 'main']);
  await git(tree.root, ['add', '--', ...Object.keys(files)]);
  await git(tree.root, ['commit', '-q', '-m', 'stub']);
  await fs.writeFile(path.join(tree.root, 'uncommitted.txt'), 'local\n');
  return tree;
}

interface RunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

interface Run {
  readonly stop: (signal: NodeJS.Signals) => void;
  readonly ended: Promise<RunResult>;
}

function startScript(
  tree: Tree,
  args: readonly string[],
  variables: Readonly<Record<string, string>> = {},
  script = SCRIPT,
): Run {
  // The folder with npm and a global program comes first on the search path. Each program takes
  // the place of the one before, so a signal reaches the script.
  const link = 'ln -sf "$(command -v npm)" "$0/npm"';
  const shell = ['/bin/sh', '-c', `${link}; PATH="$0:$PATH" exec "$@"`, tree.global];
  const child = spawn(
    '/usr/bin/env',
    [
      ...environment({ TMPDIR: tree.temporary, ...variables }),
      ...shell,
      ...[process.execPath, script, ...args],
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data: Buffer) => (stdout += data.toString()));
  child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
  return {
    stop: (signal) => child.kill(signal),
    ended: new Promise((resolve) => {
      child.on('close', (code) => {
        resolve({ code, stdout, stderr });
      });
    }),
  };
}

const readNote = async (tree: Tree, name: string): Promise<unknown> =>
  JSON.parse(await fs.readFile(path.join(tree.notes, `${name}.json`), 'utf8')) as unknown;

const stepsRun = async (tree: Tree): Promise<string[]> =>
  (await fs.readdir(tree.notes)).map((name) => name.replace('.json', '')).sort();

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Expects that neither a folder nor a process of mock mode is left. */
async function expectNothingLeft(tree: Tree): Promise<void> {
  const left = await fs.readdir(tree.temporary);
  expect(left.filter((name) => name.startsWith('clean-clone-'))).toEqual([]);
  if (!(await stepsRun(tree)).includes('pids')) return;
  expect(((await readNote(tree, 'pids')) as number[]).filter(isRunning)).toEqual([]);
}

describe('[T18] the clean clone', () => {
  it(
    '[T18] installs, checks and starts mock mode from what is committed, with a clean environment',
    async () => {
      const tree = await makeTree({ manifest: { engines: { node: '>=20.1 <1000' } } });
      const result = await startScript(tree, [tree.root], {
        AI_PROVIDER: 'other',
        PORT: '3000',
        npm_config_loglevel: 'silent',
      }).ended;
      expect(result.stderr).toBe('');
      expect(result.code).toBe(0);
      const passed = [...result.stdout.matchAll(/^passed {2}(.+) \(\d+\.\d s\)$/gm)];
      expect(passed.map(([, name]) => name)).toEqual([
        ...['clone', 'npm ci', 'lint', 'type check', 'tests', 'build', 'link check', 'mock mode'],
      ]);
      expect(result.stdout).toMatch(
        /A clean clone of commit [0-9a-f]{12} passed 8 steps\. The browser tests were not run/,
      );
      expect(await stepsRun(tree)).toEqual(['build', 'lint', 'mock', 'pids', 'test', 'types']);

      const note = (await readNote(tree, 'mock')) as {
        cwd: string;
        env: Record<string, string>;
        files: string[];
        programs: string[];
      };
      expect(note.cwd.startsWith(path.join(tree.temporary, 'clean-clone-'))).toBe(true);
      expect(note.files).toContain('stub.cjs');
      expect(note.files).not.toContain('uncommitted.txt');
      expect(note.env.AI_PROVIDER).toBeUndefined();
      expect(note.env.npm_config_loglevel).not.toBe('silent');
      expect(note.env.PORT).not.toBe('3000');
      expect(note.env.HOME?.startsWith(tree.temporary)).toBe(true);
      // A program that is installed beside npm on this machine is not there for the clone.
      expect(note.programs).toEqual(['node', 'npm', 'npx', 'git']);
      await expectNothingLeft(tree);
    },
    SECONDS,
  );

  it(
    '[T18] --e2e runs the browser tests too, and --keep keeps the folder',
    async () => {
      const tree = await makeTree();
      const result = await startScript(tree, [tree.root, '--e2e', '--keep']).ended;
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain('passed  browser tests');
      expect(result.stdout).not.toContain('were not run');
      expect(await stepsRun(tree)).toContain('browser');
      const kept = /^The folder is kept: (.+)$/m.exec(result.stdout)?.[1] ?? '';
      expect(await fs.readdir(kept)).toContain('clone');
    },
    SECONDS,
  );

  it(
    '[T18] a failing step stops the run with its last lines and exit code 1',
    async () => {
      const tree = await makeTree({ fail: 'types' });
      const result = await startScript(tree, [tree.root]).ended;
      expect(result.code).toBe(1);
      expect(result.stdout).toContain('passed  lint');
      expect(result.stdout).toMatch(/^FAILED {2}type check \(\d+\.\d s\)$/m);
      expect(result.stdout).not.toContain('A clean clone of commit');
      expect(result.stderr).toContain('the reason it failed');
      expect(result.stderr).toContain('Stopped: exit code 3.');
      expect(await stepsRun(tree)).toEqual(['lint', 'types']);
      await expectNothingLeft(tree);
    },
    SECONDS,
  );

  it(
    '[T18] a mock mode that never answers fails, and nothing of it is left',
    async () => {
      const tree = await makeTree({ mute: true });
      const result = await startScript(tree, [tree.root, '--start-seconds', '2']).ended;
      expect(result.code).toBe(1);
      expect(result.stdout).toContain('FAILED  mock mode');
      expect(result.stderr).toContain('no start line within 2 s');
      expect(await stepsRun(tree)).toContain('pids');
      await expectNothingLeft(tree);
    },
    SECONDS,
  );

  it(
    '[T18] a server that is not healthy fails, and nothing of it is left',
    async () => {
      const tree = await makeTree({ health: 500 });
      const result = await startScript(tree, [tree.root]).ended;
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('/healthz answered 500');
      await expectNothingLeft(tree);
    },
    SECONDS,
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    '[T18] %s while mock mode starts ends it and removes the folder',
    async (signal) => {
      const tree = await makeTree({ mute: true });
      const run = startScript(tree, [tree.root]);
      while (!(await stepsRun(tree)).includes('pids')) await sleep(50);
      run.stop(signal);
      expect((await run.ended).code).toBe(signal === 'SIGINT' ? 130 : 143);
      await expectNothingLeft(tree);
    },
    SECONDS,
  );

  it(
    '[T18] a version of Node the project does not accept is refused before anything is installed',
    async () => {
      for (const [range, message] of [
        ['>=999', 'does not fit'],
        ['^24', 'unknown form'],
      ] as const) {
        const tree = await makeTree({ manifest: { engines: { node: range } } });
        const result = await startScript(tree, [tree.root]).ended;
        expect(result.code).toBe(2);
        expect(result.stderr).toContain(message);
        expect(result.stdout).not.toContain('npm ci');
        await expectNothingLeft(tree);
      }
    },
    SECONDS,
  );

  it(
    '[T18] without a source it takes the address in package.json, or else its own repository',
    async () => {
      const own = await makeTree({ fail: 'lint' });
      const script = 'scripts/clean-clone.mjs';
      const first = await startScript(own, [], {}, path.join(own.root, script)).ended;
      expect(first.stdout).toContain('Cloning this repository.');
      expect(await stepsRun(own)).toEqual(['lint']);

      const repository = { type: 'git', url: `git+file://${own.root}` };
      const other = await makeTree({ manifest: { repository } });
      await fs.rm(path.join(own.notes, 'lint.json'));
      const second = await startScript(other, [], {}, path.join(other.root, script)).ended;
      expect(second.stdout).toContain('Cloning the address in package.json.');
      expect(await stepsRun(own)).toEqual(['lint']);
      expect(await stepsRun(other)).toEqual([]);
    },
    SECONDS,
  );

  it(
    '[T18] a source that cannot be cloned fails, and a wrong argument is refused',
    async () => {
      const tree = await makeTree();
      const missing = await startScript(tree, [path.join(tree.root, 'missing')]).ended;
      expect(missing.code).toBe(1);
      expect(missing.stdout).toContain('FAILED  clone');
      for (const args of [['--other'], [tree.root, tree.root], ['--start-seconds', 'soon']]) {
        const result = await startScript(tree, args).ended;
        expect(result.code).toBe(2);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('Usage: node scripts/clean-clone.mjs');
      }
      await expectNothingLeft(tree);
    },
    SECONDS,
  );
});
