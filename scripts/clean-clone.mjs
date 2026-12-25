// Proves that a fresh clone installs, passes its checks and starts mock mode.
//
// Usage: node scripts/clean-clone.mjs [source] [--e2e] [--keep] [--start-seconds <number>]
//
// The source is an address or a folder that git can clone. Without one it is the repository
// address in package.json, or, when there is none, the repository this script is in. Only what is
// committed is cloned, on the branch the source has checked out.
//
// In a new temporary folder it clones, then runs npm ci, lint, type check, tests, build and the
// link check, then starts mock mode, waits for the server's start line, its health answer and the
// page from the development server, and stops it all again. The browser tests are left out unless
// --e2e is given; they use the browsers already installed on this machine.
//
// The steps see nothing of the caller's environment but the language, the temporary folder and the
// proxy and certificate settings. Their home folder is a new, empty one, so no user configuration
// and no package cache takes part, and packages are downloaded again. Their search path holds
// node, npm, npx and git by themselves, not the folders these are in, and the folders of the
// operating system. So a program that is installed globally beside npm cannot stand in for one the
// manifest lacks. One in a folder of the operating system could: that is not ruled out here.
//
// The server gets a free port. The development server starts at its usual port and takes the next
// free one when that is in use, so a server that is already running is left alone.
//
// The temporary folder is removed at the end, also after a failure or an interruption; --keep
// keeps it and says where it is. Exit code: 0 when every step passed, 1 when one failed, 2 when
// the script was started wrongly or this version of Node is not one the project accepts.

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

const USAGE = 'node scripts/clean-clone.mjs [source] [--e2e] [--keep] [--start-seconds <number>]';
const HERE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const STEP_MINUTES = 20;
const ANSWER_SECONDS = 10;
const STOP_SECONDS = 10;
const LAST_LINES = 40;

/** Thrown for a wrong start. */
class UsageError extends Error {}
/** Thrown when a step fails, with the output it had written. */
class StepError extends Error {
  constructor(message, output = '') {
    super(message);
    this.output = output;
  }
}

function readOptions(argv) {
  const options = { source: null, e2e: false, keep: false, startSeconds: 60 };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--e2e') options.e2e = true;
    else if (argument === '--keep') options.keep = true;
    else if (argument === '--start-seconds') {
      index += 1;
      options.startSeconds = Number(argv[index]);
      if (!(options.startSeconds > 0)) throw new UsageError('The seconds must be a number.');
    } else if (argument.startsWith('-') || options.source !== null) {
      throw new UsageError('An argument is not known.');
    } else options.source = argument;
  }
  return options;
}

const readManifest = (folder) =>
  JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'));

/** What to clone, and how to call it: an address may hold a name or a password. */
function sourceOf(given) {
  if (given !== null) {
    return [fs.existsSync(given) ? path.resolve(given) : given, 'the given source'];
  }
  const { repository } = readManifest(HERE);
  const address = typeof repository === 'string' ? repository : repository?.url;
  if (address) return [address.replace(/^git\+/, ''), 'the address in package.json'];
  return [path.resolve(HERE), 'this repository'];
}

/** True when a version fits a range of comparators such as `>=24.21 <25`. */
function fits(version, range) {
  const numbers = (text) => {
    const [major = 0, minor = 0, patch = 0] = text.split('.').map(Number);
    return major * 1e8 + minor * 1e4 + patch;
  };
  const actual = numbers(version);
  return range
    .trim()
    .split(/\s+/)
    .every((part) => {
      const [, operator, wanted] = /^(>=|<=|>|<)(\d+(?:\.\d+){0,2})$/.exec(part) ?? [];
      if (operator === '>=') return actual >= numbers(wanted);
      if (operator === '<=') return actual <= numbers(wanted);
      if (operator === '>') return actual > numbers(wanted);
      if (operator === '<') return actual < numbers(wanted);
      throw new UsageError('The Node versions in package.json are written in an unknown form.');
    });
}

const PASSED_ON = [
  ...['LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_DIR'],
  ...['SSL_CERT_FILE', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY'],
  ...['http_proxy', 'https_proxy', 'no_proxy'],
];

const SYSTEM_FOLDERS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];

/** A search path of the system folders and, before them, a new folder with only these programs. */
function searchPath(programs) {
  fs.mkdirSync(programs);
  // The Node that runs this script, so that its version is the one that was checked.
  fs.symlinkSync(process.execPath, path.join(programs, 'node'));
  const folders = (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute);
  for (const name of ['npm', 'npx', 'git']) {
    const folder = folders.find((candidate) => fs.existsSync(path.join(candidate, name)));
    if (folder === undefined) throw new UsageError(`${name} is not on the search path.`);
    if (!SYSTEM_FOLDERS.includes(folder)) {
      fs.symlinkSync(path.join(folder, name), path.join(programs, name));
    }
  }
  return [programs, ...SYSTEM_FOLDERS].join(path.delimiter);
}

function cleanEnvironment(work, e2e) {
  const kept = PASSED_ON.filter((name) => process.env[name] !== undefined);
  const environment = Object.fromEntries(kept.map((name) => [name, process.env[name]]));
  environment.PATH = searchPath(path.join(work, 'programs'));
  environment.HOME = path.join(work, 'home');
  fs.mkdirSync(environment.HOME);
  // With a new home folder npm would look for a newer version of itself at every step.
  environment.npm_config_update_notifier = 'false';
  if (e2e) {
    const cache = process.platform === 'darwin' ? 'Library/Caches' : '.cache';
    environment.PLAYWRIGHT_BROWSERS_PATH =
      process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), cache, 'ms-playwright');
  }
  return environment;
}

/*
 * Processes. Each step is a process group of its own, so that a signal reaches all of it.
 */

/** The group that runs now, or null. */
let running = null;

const send = (group, signal) => {
  try {
    process.kill(-group, signal);
    return true;
  } catch {
    return false;
  }
};

async function until(seconds, done) {
  for (const end = Date.now() + seconds * 1000; !done(); await sleep(50)) {
    if (Date.now() >= end) return false;
  }
  return true;
}

function start(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const state = { group: child.pid ?? null, output: '', ended: null, closed: false };
  running = state.group;
  const read = (text) => {
    state.output = (state.output + text).slice(-200_000);
  };
  child.stdout.setEncoding('utf8').on('data', read);
  child.stderr.setEncoding('utf8').on('data', read);
  child.on('error', () => {
    state.ended = 'could not be started';
    state.closed = true;
  });
  child.on('exit', (code, signal) => {
    state.ended = signal === null ? `exit code ${code}` : `ended by ${signal}`;
  });
  child.on('close', () => {
    state.closed = true;
  });
  return state;
}

/** Ends what is left of a group. True when nothing is. */
async function finish(state) {
  if (state.group !== null) {
    send(state.group, 'SIGKILL');
    if (!(await until(5, () => !send(state.group, 0)))) return false;
  }
  await until(5, () => state.closed);
  running = null;
  return true;
}

async function runCommand([command, ...args], cwd, env) {
  const state = start(command, args, cwd, env);
  const inTime = await until(STEP_MINUTES * 60, () => state.ended !== null);
  const problem = inTime ? state.ended : `no end within ${STEP_MINUTES} minutes`;
  // The rest of the output; a process left behind may hold it open and is ended then.
  if (inTime) await until(5, () => state.closed);
  await finish(state);
  if (problem !== 'exit code 0') throw new StepError(problem, state.output);
  return state.output;
}

/*
 * Mock mode
 */

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

/** The start line of the server, and the address the development server prints. */
function readStart(output) {
  // The last line may not be complete yet.
  const lines = stripVTControlCharacters(output).split('\n').slice(0, -1);
  const found = { server: null, page: null };
  for (const line of lines) {
    const address = /Local:\s+(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):\d+\/)/.exec(line);
    if (address !== null) found.page = address[1];
    try {
      const record = JSON.parse(line.slice(line.indexOf('{')));
      if (record.msg === 'server started') found.server = record;
    } catch {
      // Another line.
    }
  }
  return found;
}

async function ask(address, what) {
  try {
    const signal = AbortSignal.timeout(ANSWER_SECONDS * 1000);
    const response = await fetch(address, { redirect: 'manual', signal });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, type, body: await response.text() };
  } catch {
    throw new StepError(`${what} gave no answer`);
  }
}

/** True when something still listens at an address. */
function listens(address) {
  const { hostname, port } = new URL(address);
  return new Promise((resolve) => {
    const socket = net.connect({ host: hostname.replace(/[[\]]/g, ''), port: Number(port) });
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function mockMode(cwd, env, startSeconds) {
  const port = await freePort();
  const state = start('npm', ['run', 'dev:mock'], cwd, { ...env, PORT: String(port) });
  const server = `http://127.0.0.1:${port}/`;
  try {
    let found = readStart('');
    await until(startSeconds, () => {
      found = readStart(state.output);
      return state.ended !== null || (found.server !== null && found.page !== null);
    });
    if (state.ended !== null) throw new StepError(`it ended early: ${state.ended}`);
    if (found.server === null) throw new StepError(`no start line within ${startSeconds} s`);
    if (found.page === null) throw new StepError(`no page address within ${startSeconds} s`);
    if (found.server.mode !== 'local' || found.server.aiProvider !== 'fake') {
      throw new StepError('the server did not start in local mode with the fake provider');
    }
    const health = await ask(`${server}healthz`, '/healthz');
    if (health.status !== 200 || health.body !== '{"ok":true}') {
      throw new StepError(`/healthz answered ${health.status}, or not as expected`);
    }
    const page = await ask(found.page, 'the page');
    if (page.status !== 200 || !/^text\/html\b/i.test(page.type) || page.body === '') {
      throw new StepError(`the page answered ${page.status}, or not with a page`);
    }
    send(state.group, 'SIGTERM');
    if (!(await until(STOP_SECONDS, () => !send(state.group, 0)))) {
      throw new StepError(`it did not end within ${STOP_SECONDS} s of being told to`);
    }
    // A process that had left the group would still hold its port.
    if ((await listens(server)) || (await listens(found.page))) {
      throw new StepError('a server was still there after the end');
    }
  } catch (error) {
    if (error instanceof StepError) error.output = state.output;
    throw error;
  } finally {
    await finish(state);
  }
}

/*
 * The steps
 */

let work = null;
let keep = false;

/** Ends what runs and removes the folder. Synchronous, so that it also works on the way out. */
function cleanUp() {
  if (running !== null) send(running, 'SIGKILL');
  running = null;
  if (work === null) return;
  if (keep) console.log(`The folder is kept: ${work}`);
  else fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  work = null;
}

process.on('exit', cleanUp);
for (const [signal, number] of Object.entries({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })) {
  process.on(signal, () => process.exit(128 + number));
}

async function step(name, action) {
  const from = Date.now();
  const seconds = () => ((Date.now() - from) / 1000).toFixed(1);
  try {
    const result = await action();
    console.log(`passed  ${name} (${seconds()} s)`);
    return result;
  } catch (error) {
    if (error instanceof StepError) console.log(`FAILED  ${name} (${seconds()} s)`);
    throw error;
  }
}

async function main() {
  const options = readOptions(process.argv.slice(2));
  keep = options.keep;
  const [source, sourceName] = sourceOf(options.source);

  work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'clean-clone-')));
  const clone = path.join(work, 'clone');
  const env = cleanEnvironment(work, options.e2e);
  // Git reads no configuration of this machine and never asks for a password.
  const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };

  console.log(`Cloning ${sourceName}. Files that are not committed there are not part of it.`);
  const cloning = ['git', 'clone', '--no-hardlinks', '--', source, clone];
  await step('clone', () => runCommand(cloning, work, gitEnv));
  const commit = await runCommand(['git', 'rev-parse', '--short=12', 'HEAD'], clone, gitEnv);

  const wanted = readManifest(clone).engines?.node;
  if (wanted !== undefined && !fits(process.versions.node, wanted)) {
    throw new UsageError(`Node ${process.versions.node} does not fit "${wanted}" in package.json.`);
  }

  const commands = [
    ['npm ci', 'npm', 'ci'],
    ['lint', 'npm', 'run', 'lint'],
    ['type check', 'npm', 'run', 'typecheck'],
    ['tests', 'npm', 'test'],
    ['build', 'npm', 'run', 'build'],
    ['link check', 'node', 'scripts/check-links.mjs'],
    ...(options.e2e ? [['browser tests', 'npm', 'run', 'test:e2e']] : []),
  ];
  for (const [name, ...command] of commands) {
    await step(name, () => runCommand(command, clone, env));
  }
  await step('mock mode', () => mockMode(clone, env, options.startSeconds));

  const e2e = options.e2e ? '' : ' The browser tests were not run; --e2e runs them.';
  console.log(
    `A clean clone of commit ${commit.trim()} passed ${commands.length + 2} steps.${e2e}`,
  );
}

try {
  await main();
} catch (error) {
  if (error instanceof StepError) {
    const lines = stripVTControlCharacters(error.output).trimEnd().split('\n');
    console.error(lines.slice(-LAST_LINES).join('\n'));
    console.error(`Stopped: ${error.message}.`);
    process.exitCode = 1;
  } else {
    console.error(error instanceof UsageError ? error.message : 'The clean clone could not run.');
    if (error instanceof UsageError) console.error(`Usage: ${USAGE}`);
    process.exitCode = 2;
  }
} finally {
  cleanUp();
}
