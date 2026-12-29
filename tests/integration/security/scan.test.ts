import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../support/harness.js';
import { waitToSpeakMs } from '../../support/mock-relay-caller/index.js';
import {
  LOCAL_VALUES,
  callerFor,
  checkWatchedLogs,
  closeCallers,
  flush,
  localVoiceEnv,
  voiceTestApp,
} from '../voice/voice-call.js';

/*
 * The scans of the tracked source, the built app and log files (docs/TEST_PLAN.md, T15). Each runs
 * as a program on a small tree in the system's temporary folder. Every value it must find is made
 * here at run time, so that this file holds none, and no output may repeat one.
 */

const SCRIPTS = fileURLToPath(new URL('../../../scripts/', import.meta.url));
type Scan = 'source' | 'bundle' | 'logs';

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const folders: string[] = [];

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

/** Runs a program in a folder, without the variables that point git at a repository, or name a number. */
function runProgram(
  program: readonly string[],
  cwd: string,
  variables: readonly string[] = [],
): Promise<RunResult> {
  const unset = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'PUBLISHED_DEMO_NUMBER'];
  const environment = [...unset.flatMap((name) => ['-u', name]), ...variables];
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/env', [...environment, ...program], { cwd }, (error, stdout, stderr) => {
      if (error === null) resolve({ code: 0, stdout, stderr });
      else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
      else reject(new Error(`A program could not run: ${error.message}`));
    });
  });
}

function runScan(
  scan: Scan,
  root: string,
  args: readonly string[] = ['.'],
  variables: readonly string[] = [],
): Promise<RunResult> {
  const script = path.join(SCRIPTS, `scan-${scan}.mjs`);
  return runProgram([process.execPath, script, ...args], root, variables);
}

async function makeFolder(files: Readonly<Record<string, string | Buffer>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-'));
  folders.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return root;
}

/** Makes the folder a repository of its own that tracks everything in it but `untracked`. */
async function track(root: string, untracked: readonly string[] = []): Promise<void> {
  const settings = ['GIT_CONFIG_GLOBAL=/dev/null', 'GIT_CONFIG_NOSYSTEM=1'];
  const made = await runProgram(['git', 'init', '-q'], root, settings);
  expect(made.code, made.stderr).toBe(0);
  const names = (await fs.readdir(root)).filter(
    (name) => name !== '.git' && !untracked.includes(name),
  );
  if (names.length === 0) return;
  const added = await runProgram(['git', 'add', '--', ...names], root, settings);
  expect(added.code, added.stderr).toBe(0);
}

/** The files of a small built app that holds nothing it should not. */
const PAGE = {
  'index.html': '<!doctype html><script type="module" src="/assets/index-aMKypCbt.js"></script>',
  'assets/index-aMKypCbt.js': 'const total=4294967295,part=e=>e+16777216;export{total,part};',
} as const;

/** A tree with these files that the scan can be started on. */
async function treeFor(scan: Scan, files: Readonly<Record<string, string>>): Promise<string> {
  const root = await makeFolder(scan === 'bundle' ? { ...PAGE, ...files } : files);
  if (scan === 'source') await track(root);
  return root;
}

interface Summary {
  readonly files: number;
  readonly found: number;
}

/** What the last line says. A run without it can never look like a pass. */
function summaryOf(result: RunResult): Summary {
  const line = /^Scanned (\d+) files?, \d+ lines?(?:, \d+ files? not read)?: (\d+) found\.$/m;
  const match = line.exec(result.stdout);
  if (match === null) throw new Error('The summary line is missing.');
  return { files: Number(match[1]), found: Number(match[2]) };
}

/* ------------------------------------------------------------------------------------------ *
 * What is planted
 * ------------------------------------------------------------------------------------------ */

const hash = (seed: string) => createHash('sha512').update(seed);
const hex = (seed: string, length: number): string => hash(seed).digest('hex').slice(0, length);
/** Letters and digits as a key generator gives them. */
const random = (seed: string, length: number): string =>
  hash(seed)
    .digest('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, length);

/** Numbers that are neither reserved for tests here nor published. */
const LONDON = ['+44', '20', '7946', '0' + '958'];
const AMERICAN = ['202', '555', '0' + '143'];
const INDIAN = ['9'.repeat(5), '1' + '2'.repeat(4)];

interface Plant {
  readonly name: string;
  readonly kind: string;
  /** The text of the third line of the file. */
  readonly text: string;
  /** What no output may hold. */
  readonly value: string;
}

const plant = (name: string, kind: string, value: string, text = value): Plant => ({
  name,
  kind,
  value,
  text,
});

const signed = [`{"alg":"none"}`, `{"sub":"someone"}`, 'a signature of some length']
  .map((part) => Buffer.from(part).toString('base64url'))
  .join('.');
const phone = (digits: readonly string[], separator: string): string => digits.join(separator);

const PLANTS: readonly Plant[] = [
  plant('key-block', 'private key', ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ')),
  plant('account', 'platform identifier', 'AC' + hex('account', 32)),
  plant('call', 'platform identifier', 'CA' + hex('call', 32)),
  plant('model-key', 'API key', ['sk', 'x', random('model', 40)].join('-')),
  plant('cloud-key', 'API key', 'AK' + 'IA' + hex('cloud', 16).toUpperCase()),
  plant('host-key', 'API key', 'gh' + 'p_' + random('host', 36)),
  plant('signed', 'signed token', signed),
  plant(
    'address',
    'credentials in an address',
    random('address', 12),
    `const at = 'https://service:${random('address', 12)}@db.example.com/';`,
  ),
  plant(
    'authorization',
    'authorization value',
    random('bearer', 30),
    `Authorization: Bearer ${random('bearer', 30)}`,
  ),
  plant(
    'named',
    'value of a secret',
    random('named', 20),
    `const sessionSecret = '${random('named', 20)}';`,
  ),
  plant(
    'environment',
    'value of a secret',
    random('environment', 24),
    `SERVICE_AUTH_TOKEN=${random('environment', 24)}`,
  ),
  plant('json', 'value of a secret', random('json', 20), `{"api_key":"${random('json', 20)}"}`),
  plant('hexadecimal', 'hexadecimal key', hex('plain', 32), `value ${hex('plain', 32)} here`),
  plant(
    'quoted',
    'random value in quotes',
    random('quoted', 44),
    `call("${random('quoted', 44)}")`,
  ),
  plant('phone', 'phone number', phone(LONDON, '')),
  plant('phone-spaced', 'phone number', phone(LONDON, ' '), `Call ${phone(LONDON, ' ')} now`),
  plant(
    'phone-query',
    'phone number',
    phone(LONDON, '').slice(1),
    encodeURIComponent(LONDON[0] ?? '') + phone(LONDON.slice(1), ''),
  ),
  plant(
    'phone-escaped',
    'phone number',
    phone(LONDON, '').slice(1),
    `"\\u002b${phone(LONDON, '').slice(1)}"`,
  ),
  plant('phone-link', 'phone number', phone(AMERICAN, ''), `<a href="tel:${phone(AMERICAN, '')}">`),
  plant('phone-local', 'phone number', phone(AMERICAN, '-'), `ring ${phone(AMERICAN, '-')} today`),
  plant('phone-mobile', 'phone number', phone(INDIAN, ''), `{"n":"${phone(INDIAN, '')}"}`),
  plant('phone-halves', 'phone number', phone(INDIAN, ' ')),
  // The digits of a number kept for fiction are another country's number after a plus.
  plant('phone-other-country', 'phone number', '+' + '4155550' + '123'),
  plant('phone-longer', 'phone number', '+' + '14155550' + '12345'),
];

const CODE = '48' + '15' + '16';
const CODE_KIND = 'digits that could be a pairing code';
const NAMED_KIND = 'keypad digits under their own name';

const LOG_PLANTS: readonly Plant[] = [
  plant('code', CODE_KIND, CODE, `{"level":30,"time":1766650000000,"msg":"code ${CODE}"}`),
  plant('code-plain', CODE_KIND, CODE, `2026-12-25T10:11:12.345Z the code is ${CODE}`),
  plant(
    'code-apart',
    CODE_KIND,
    [...CODE].join('","'),
    `{"level":30,"keys":["${[...CODE].join('","')}"]}`,
  ),
  plant('code-numbers', CODE_KIND, [...CODE].join(','), `{"keys":[${[...CODE].join(',')}]}`),
  plant('code-dots', CODE_KIND, [...CODE].join('.'), `heard ${[...CODE].join('.')}`),
  plant('code-words', CODE_KIND, 'four eight one five', '{"msg":"four eight one five one six"}'),
  plant('one-key', NAMED_KIND, '"7"', '{"level":30,"digit":"7"}'),
  plant('token', 'opaque token', random('opaque', 24), `{"msg":"with ${random('opaque', 24)}"}`),
];

/** The lines a planted file has around the value. */
const planted = (text: string): string => `first line\n\n${text}\nlast line\n`;

const SCANS: readonly Scan[] = ['source', 'bundle', 'logs'];

describe('[T15] the scans find what is planted and never print it', () => {
  it.each(SCANS)(
    '[T15] %s: a secret or a phone number of every kind is named by file, line and kind only, and the scan exits 1',
    async (scan) => {
      const plants = scan === 'logs' ? [...PLANTS, ...LOG_PLANTS] : PLANTS;
      const root = await treeFor(
        scan,
        Object.fromEntries(plants.map(({ name, text }) => [`${name}.txt`, planted(text)])),
      );
      const result = await runScan(scan, root);
      const output = result.stdout + result.stderr;
      for (const { name, kind, value } of plants) {
        expect(result.stdout.split('\n'), name).toContain(`${name}.txt:3: ${kind}`);
        expect(output.includes(value), `the output repeats the value of ${name}`).toBe(false);
      }
      // Nothing but findings on the third line of a planted file, and the summary.
      const lines = result.stdout.trimEnd().split('\n');
      const names = new Set(plants.map(({ name }) => name));
      for (const line of lines.slice(0, -1)) {
        const read = /^([a-z-]+)\.txt:3: [A-Za-z ]+$/.exec(line);
        expect(names.has(read?.[1] ?? ''), line).toBe(true);
      }
      expect(summaryOf(result).found).toBe(lines.length - 1);
      expect(result.stderr).toBe('');
      expect(result.code).toBe(1);
    },
  );

  it.each(SCANS)(
    '[T15] %s: an environment file and a key file are found by name, and what is in them is not said',
    async (scan) => {
      const value = random('in the file', 30);
      const root = await treeFor(scan, {
        '.env': value,
        'config/.env.production': value,
        'config/server.pem': value,
        '.env.example': 'SERVICE_AUTH_TOKEN=\n',
      });
      const result = await runScan(scan, root);
      expect(result.stdout.split('\n').slice(0, 3).sort()).toEqual([
        '.env: environment file',
        'config/.env.production: environment file',
        'config/server.pem: key file',
      ]);
      expect(summaryOf(result).found).toBe(3);
      expect(result.stdout + result.stderr).not.toContain(value);
      expect(result.code).toBe(1);
    },
  );

  it.each(SCANS)('[T15] %s: a value in the name of a file is found and withheld', async (scan) => {
    const number = phone(LONDON, '');
    const root = await treeFor(scan, { [`calls/${number}/note.txt`]: 'nothing here\n' });
    const result = await runScan(scan, root);
    expect(result.stdout).toContain('calls/[withheld]/note.txt: phone number in the name\n');
    expect(result.stdout + result.stderr).not.toContain(number);
    expect(result.code).toBe(1);
  });
});

describe('[T15] what the scans allow', () => {
  const PUBLISHED = phone(LONDON, ' ');

  it.each(SCANS)(
    '[T15] %s: the reserved test numbers, names and public hashes are no finding',
    async (scan) => {
      const root = await treeFor(scan, {
        'numbers.txt': [
          '+15005550006',
          'from +1 415 555 0123 to (415) 555-0199',
          '"%2B14155550101"',
          `the range ${phone(['+1', '415', '555', '01xx'], ' ')}`,
        ].join('\n'),
        'text.txt': [
          "const token = readToken('session-cookie-name');",
          'https://user:pass@example.com/',
          `"integrity": "sha512-${hash('package').digest('base64')}"`,
          `      - uses: actions/checkout@${hex('commit', 40)} # v7`,
        ].join('\n'),
      });
      const result = await runScan(scan, root);
      expect(summaryOf(result), result.stdout).toEqual({
        files: scan === 'bundle' ? 4 : 2,
        found: 0,
      });
      expect(result.code).toBe(0);
    },
  );

  it('[T15] what looks like a public hash anywhere else is a finding', async () => {
    const value = `sha512-${random('hash', 80)}`;
    const root = await treeFor('source', {
      'note.txt': [
        `commit ${hex('commit', 40)}`,
        `const sessionSecret = '${value}';`,
        `call("${value}")`,
        `"integrity": "${value} and more", "api_key": "${value}"`,
      ].join('\n'),
    });
    const result = await runScan('source', root);
    const lines = result.stdout.split('\n');
    expect(lines).toContain('note.txt:1: hexadecimal key');
    expect(lines).toContain('note.txt:2: value of a secret');
    expect(lines).toContain('note.txt:3: random value in quotes');
    expect(lines).toContain('note.txt:4: value of a secret');
    expect(result.stdout + result.stderr).not.toContain(value);
    expect(result.code).toBe(1);
  });

  it.each(SCANS)(
    '[T15] %s: the published number is a finding until it is given, and no other number is allowed with it',
    async (scan) => {
      const forms = [phone(LONDON, ''), PUBLISHED, encodeURIComponent(phone(LONDON, ''))];
      const root = await treeFor(scan, { 'note.txt': forms.join('\n') });
      expect(summaryOf(await runScan(scan, root)).found).toBeGreaterThanOrEqual(3);

      const byOption = await runScan(scan, root, ['.', '--published-number', PUBLISHED]);
      expect(byOption.code, byOption.stdout).toBe(0);
      expect(summaryOf(byOption).found).toBe(0);
      const joined = await runScan(scan, root, [`--published-number=${PUBLISHED}`, '.']);
      expect(joined.code).toBe(0);
      const byVariable = await runScan(scan, root, ['.'], [`PUBLISHED_DEMO_NUMBER=${PUBLISHED}`]);
      expect(byVariable.code).toBe(0);
      expect(byOption.stdout + byVariable.stdout).not.toContain(PUBLISHED);

      const other = await treeFor(scan, { 'note.txt': phone(LONDON, '').slice(0, -1) + '9' });
      const refused = await runScan(scan, other, ['.', '--published-number', PUBLISHED]);
      expect(refused.stdout).toContain('note.txt:1: phone number\n');
      expect(refused.code).toBe(1);
    },
  );

  it('[T15] logs: the time, a duration, the port and the time a host puts before a line are no finding', async () => {
    const root = await makeFolder({
      'server.log': [
        '{"level":30,"time":1766650000000,"port":18080,"msg":"server started"}',
        '2026-12-25T10:11:12.123456789Z {"level":30,"time":1766650000000,"res":{"statusCode":200},"durationMs":12345,"msg":"request completed"}',
        '{"level":40,"time":1766650000000,"msg":"[redacted]","path":"/voice/incoming"}',
        '(node:12345) Warning: something is old',
      ].join('\n'),
    });
    const result = await runScan('logs', root);
    expect(result.stdout).toBe('Scanned 1 file, 4 lines: 0 found.\n');
    expect(result.code).toBe(0);
  });
});

describe('[T15] a scan that read nothing is no pass', () => {
  it.each(SCANS)('[T15] %s: an empty folder and empty files exit 2', async (scan) => {
    const empty = await makeFolder({});
    if (scan === 'source') await track(empty);
    const blank = await makeFolder({ 'index.html': '', 'index.js': '', 'server.log': '\n\n' });
    if (scan === 'source') await track(blank);
    for (const root of [empty, blank]) {
      const result = await runScan(scan, root);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).not.toBe('');
    }
  });

  it.each(SCANS)('[T15] %s: a folder that is not there exits 2', async (scan) => {
    const root = await makeFolder({});
    const result = await runScan(scan, root, [path.join(root, 'missing')]);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
  });

  it('[T15] source: a folder that is no repository exits 2, and a file git does not track is not read', async () => {
    const plain = await makeFolder({ 'note.txt': 'some text\n' });
    expect((await runScan('source', plain)).code).toBe(2);

    const root = await makeFolder({ 'note.txt': 'some text\n', 'local.txt': phone(LONDON, '') });
    await track(root, ['local.txt']);
    const result = await runScan('source', root);
    expect(result.stdout).toBe('Scanned 1 file, 1 line: 0 found.\n');
    expect(result.code).toBe(0);
  });

  it('[T15] bundle: a folder without a page and a script is no built app', async () => {
    const root = await makeFolder({ 'index.html': '<!doctype html><title>Register</title>' });
    const result = await runScan('bundle', root);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
  });

  it.each(SCANS)('[T15] %s: a file that cannot be searched is named and exits 2', async (scan) => {
    const root = await makeFolder({
      ...(scan === 'bundle' ? PAGE : { 'note.txt': 'some text\n' }),
      'old.gz': gzipSync(Buffer.from(phone(LONDON, ''))),
    });
    if (scan === 'source') await track(root);
    const result = await runScan(scan, root);
    expect(result.stderr).toBe('old.gz: could not be read\n');
    expect(result.stdout).toMatch(/, 1 file not read: 0 found\.\n$/);
    expect(result.code).toBe(2);
  });

  it.each(SCANS)(
    '[T15] %s: a wrong start exits 2 and does not repeat what was given',
    async (scan) => {
      const root = await treeFor(scan, { 'note.txt': 'some text\n' });
      const value = random('argument', 24);
      const number = phone(LONDON, '');
      const wrong = [
        ['.', `--${value}`],
        ['.', '--published-number'],
        ['.', '--published-number', value],
        ['.', '--published-number', number.slice(1)],
        ['.', '--published-number', number, '--published-number', number],
        ...(scan === 'logs' ? [[]] : [['.', value]]),
      ];
      for (const [index, args] of wrong.entries()) {
        const result = await runScan(scan, root, args);
        expect(result.code, `wrong start ${String(index)}`).toBe(2);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain('Usage: node scripts/scan-');
        expect(result.stderr).not.toContain(value);
        expect(result.stderr).not.toContain(number.slice(1));
      }
    },
  );
});

describe('[T15] the log of a call', () => {
  it('[T15] a call with keys, words and a caller’s number leaves a log the scan passes; one code in it is found', async () => {
    const testApp = await voiceTestApp({ env: localVoiceEnv('full') });
    const caller = callerFor(testApp.origin, LOCAL_VALUES);
    await caller.dial();
    const call = await caller.connect();
    await flush(call, testApp.scheduler);
    for (const key of `1${CODE}#`) call.press(key);
    // As on a phone, and begun after the demo has started, so that the call works the words out.
    const pass = (ms: number) => flush(call, testApp.scheduler, ms);
    const words = `my code is ${[...CODE].join(' ')}`;
    await pass(waitToSpeakMs(words));
    const linesBefore = call.utterances().length;
    await call.speak(words, { pass });
    await flush(call, testApp.scheduler, 1_000);
    expect(call.utterances().length, 'the words were answered').toBeGreaterThan(linesBefore);
    expect(call.heard('I did not catch that. Please say it again.'), 'they were used').toBe(0);
    expect(testApp.capture.lines.length).toBeGreaterThan(5);

    const root = await makeFolder({ 'server.log': testApp.capture.lines.join('') });
    const result = await runScan('logs', root);
    expect(result.stdout).toMatch(/^Scanned 1 file, \d+ lines: 0 found\.\n$/);
    expect(result.code).toBe(0);

    const file = path.join(root, 'server.log');
    await fs.appendFile(file, `{"level":30,"msg":"pairing with ${CODE}"}\n`);
    const line = testApp.capture.lines.length + 1;
    const found = await runScan('logs', root, ['server.log']);
    expect(found.stdout).toContain(`server.log:${String(line)}: ${CODE_KIND}\n`);
    expect(found.stdout).not.toContain(CODE);
    expect(found.code).toBe(1);
  });
});
