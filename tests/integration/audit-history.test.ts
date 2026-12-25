import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

/*
 * The scan of the published history (docs/TEST_PLAN.md, T15). Each test makes a small repository
 * in the system's temporary folder and runs the script in it. Every value it must find is made
 * here at run time, so that this file holds none, and no output may repeat one.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/audit-history.mjs', import.meta.url));
const LICENCE = fileURLToPath(new URL('../../LICENSE', import.meta.url));

// A test starts git up to some 25 times, which takes long on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

function runProgram(
  program: string,
  args: readonly string[],
  cwd: string,
  variables: Readonly<Record<string, string>> = {},
): Promise<RunResult> {
  const places = ['DIR', 'WORK_TREE', 'INDEX_FILE', 'OBJECT_DIRECTORY', 'COMMON_DIR', 'PREFIX'];
  const unset = [...places.map((name) => `GIT_${name}`), 'PUBLISHED_DEMO_NUMBER'];
  const environment = [
    ...unset.flatMap((name) => ['-u', name]),
    ...Object.entries(variables).map(([name, value]) => `${name}=${value}`),
  ];
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/env',
      [...environment, program, ...args],
      { cwd },
      (error, stdout, stderr) => {
        if (error === null) resolve({ code: 0, stdout, stderr });
        else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
        else reject(new Error(`A program could not run: ${error.message}`));
      },
    );
  });
}

const audit = (root: string, args: readonly string[] = []): Promise<RunResult> =>
  runProgram(process.execPath, [SCRIPT, ...args], root);

type Files = Readonly<Record<string, string | Buffer | null>>;

/** A small repository of its own. */
class Repository {
  constructor(readonly root: string) {}

  async git(args: readonly string[], email = 'someone@example.com'): Promise<string> {
    const result = await runProgram('git', args, this.root, {
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Someone',
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: 'Someone',
      GIT_COMMITTER_EMAIL: 'someone@example.com',
    });
    expect(result.code, result.stderr).toBe(0);
    return result.stdout.trim();
  }

  /** Writes the files, removes those that are null, and commits. Returns the short commit. */
  async commit(files: Files, message = 'change', email?: string): Promise<string> {
    for (const [name, content] of Object.entries(files)) {
      const file = path.join(this.root, name);
      if (content === null) await fs.rm(file);
      else {
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, content);
      }
    }
    if (Object.keys(files).length > 0) await this.git(['add', '--', ...Object.keys(files)]);
    await this.git(['commit', '-q', '--allow-empty', '-m', message], email);
    return this.head();
  }

  async head(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).slice(0, 12);
  }
}

async function makeFolder(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'audit-'));
  folders.push(root);
  return root;
}

/** A repository with one commit that holds nothing it should not. */
async function makeRepository(): Promise<Repository> {
  const repository = new Repository(await makeFolder());
  await repository.git(['init', '-q', '-b', 'main']);
  await repository.commit({
    LICENSE: await fs.readFile(LICENCE, 'utf8'),
    'package.json': '{ "license": "MIT" }\n',
    'note.txt': 'first line\n',
  });
  return repository;
}

/** The numbers of the last line. A run without it can never look like a pass. */
function summaryOf(result: RunResult): {
  refs: string;
  commits: number;
  files: number;
  found: number;
} {
  const line =
    /^Scanned (\d+ given refs?|\d+ remote refs?, \d+ tags?), (\d+) commits?, (\d+) files?, \d+ lines?(?:, \d+ items? not read)?: (\d+) found\.$/m;
  const [, refs, commits, files, found] = line.exec(result.stdout) ?? [];
  if (refs === undefined) throw new Error('The summary line is missing.');
  return { refs, commits: Number(commits), files: Number(files), found: Number(found) };
}

/** Expects exactly these findings, and that the value stands nowhere in the output. */
function expectFindings(result: RunResult, findings: readonly string[], value: string): void {
  const lines = result.stdout.trimEnd().split('\n');
  expect((result.stdout + result.stderr).includes(value), 'the output repeats the value').toBe(
    false,
  );
  expect(lines.filter((line) => !/^(?:LICENSE at HEAD is|Scanned) /.test(line))).toEqual(findings);
  expect(summaryOf(result).found).toBe(findings.length);
  expect(result.code).toBe(1);
}

const random = (seed: string, length: number): string =>
  createHash('sha512')
    .update(seed)
    .digest('base64')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, length);

const SECRET = random('secret', 24);
const SETTING = `SERVICE_AUTH_TOKEN=${SECRET}\n`;
const PHONE = ['+44', '20', '7946', '0' + '958'].join('');
const EMAIL = ['pat', 'mail-host.org'].join('@');
const LOG_LINE = '{"level":30,"time":1766650000000,"msg":"server started"}\n';

describe('[T15] the history scan finds what was published once', () => {
  it('[T15] a clean history passes and says how much was read', async () => {
    const repository = await makeRepository();
    await repository.commit({ 'note.txt': 'second line\n' });
    const result = await audit(repository.root);
    expect(result.stdout).toContain('LICENSE at HEAD is the text of the licence');
    expect(summaryOf(result)).toEqual({
      refs: '0 remote refs, 0 tags',
      ...{ commits: 2, files: 4, found: 0 },
    });
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
  });

  it('[T15] a secret that was added and later deleted is found where it was added', async () => {
    const repository = await makeRepository();
    const added = await repository.commit({ 'config/set.txt': `one\n${SETTING}` });
    await repository.commit({ 'config/set.txt': null });
    expectFindings(
      await audit(repository.root),
      [`${added}:config/set.txt:2: value of a secret`],
      SECRET,
    );
  });

  it('[T15] a secret that only a merge commit brought in is found', async () => {
    const repository = await makeRepository();
    await repository.git(['switch', '-q', '-c', 'side']);
    await repository.commit({ 'side.txt': 'side\n' });
    await repository.git(['switch', '-q', 'main']);
    await repository.commit({ 'main.txt': 'main\n' });
    await repository.git(['merge', '-q', '--no-ff', '--no-commit', 'side']);
    const merge = await repository.commit({ 'merged.txt': SETTING }, 'merge');
    await repository.commit({ 'merged.txt': null });
    expectFindings(
      await audit(repository.root),
      [`${merge}:merged.txt:1: value of a secret`],
      SECRET,
    );
  });

  it('[T15] a secret that is only in a commit message is found', async () => {
    const repository = await makeRepository();
    const commit = await repository.commit({}, `a summary\n\nset ${SETTING}`);
    expectFindings(
      await audit(repository.root),
      [`${commit} message:3: value of a secret`],
      SECRET,
    );
  });

  it('[T15] a remote-tracking branch, a tag and the message of a tag are read; a local branch is not', async () => {
    const repository = await makeRepository();
    const places: string[] = [];
    for (const name of ['remote', 'tagged', 'local']) {
      await repository.git(['switch', '-q', '-c', name, 'main']);
      const commit = await repository.commit({ [`${name}.txt`]: SETTING + name });
      if (name !== 'local') places.push(`${commit}:${name}.txt:1: value of a secret`);
    }
    await repository.git(['switch', '-q', 'main']);
    await repository.git(['update-ref', 'refs/remotes/origin/topic', 'remote']);
    // The default branch of a remote points to another ref and is not counted beside it.
    const topic = 'refs/remotes/origin/topic';
    await repository.git(['symbolic-ref', 'refs/remotes/origin/HEAD', topic]);
    await repository.git(['tag', 'v1', 'tagged']);
    await repository.git(['tag', '-a', 'v2', '-m', SETTING.trim(), 'main']);
    const tag = (await repository.git(['rev-parse', 'refs/tags/v2'])).slice(0, 12);

    const result = await audit(repository.root);
    const sorted = {
      ...result,
      stdout: result.stdout.split('\n').filter(Boolean).sort().join('\n'),
    };
    expectFindings(sorted, [...places, `${tag} message:1: value of a secret`].sort(), SECRET);

    expect(summaryOf(result).refs).toBe('1 remote ref, 2 tags');

    // A ref given as an argument is read instead.
    const given = await audit(repository.root, ['main']);
    expect(given.code).toBe(0);
    expect(summaryOf(given).refs).toBe('1 given ref');
    expect((await audit(repository.root, ['local'])).code).toBe(1);
    expect(summaryOf(await audit(repository.root, ['main..local'])).commits).toBe(1);
  });

  it('[T15] environment and key files and a value in a name are found, also after they were removed', async () => {
    const repository = await makeRepository();
    const files = {
      '.env.local': 'nothing\n',
      [`calls/${PHONE}/a.txt`]: 'call\n',
      'keys/server.pem': 'none\n',
    };
    const added = await repository.commit(files);
    await repository.commit(Object.fromEntries(Object.keys(files).map((name) => [name, null])));
    expectFindings(
      await audit(repository.root),
      [
        `${added}:.env.local: environment file`,
        `${added}:calls/[withheld]/a.txt: phone number in the name`,
        `${added}:keys/server.pem: key file`,
      ],
      PHONE,
    );
  });

  it('[T15] an address of a person in author data is found; an example and a no-reply address are not', async () => {
    const repository = await makeRepository();
    const commit = await repository.commit({}, 'personal', EMAIL);
    await repository.commit({}, 'hidden', ['1+pat', 'users.noreply.github.com'].join('@'));
    expectFindings(await audit(repository.root), [`${commit} author: email address`], EMAIL);
  });

  it('[T15] a log file is found by its name, and by its lines when it has another name', async () => {
    const repository = await makeRepository();
    const commit = await repository.commit({
      'docs/example.md': LOG_LINE,
      'out/server.log': 'quiet\n',
      'out/server.txt': LOG_LINE.repeat(3),
      'src/logging.ts': 'export {};\n',
    });
    expectFindings(
      await audit(repository.root),
      [`${commit}:out/server.log: log file`, `${commit}:out/server.txt: log lines`],
      'server started',
    );
  });

  it('[T15] a log is known by its lines also after a date, a time or the name of a service', async () => {
    const repository = await makeRepository();
    const prefixes = {
      'bar.txt': 'server-1  | ',
      'brackets.txt': '[server] ',
      'date.txt': '2026-12-25 10:11:12 ',
      'host.txt': 'Dec 25 10:11:12 host app[123]: ',
      'time.txt': '2026-12-25T10:11:12.123Z ',
    };
    const files = Object.entries(prefixes).map(
      ([name, prefix]) => [name, (prefix + LOG_LINE).repeat(3)] as const,
    );
    const commit = await repository.commit({
      ...Object.fromEntries(files),
      // Lines in a program, two lines only, and a line that begins too late are no log.
      'strings.ts': `  '${LOG_LINE.trim()}',\n`.repeat(4),
      'two.txt': `web | ${LOG_LINE}`.repeat(2),
      'words.txt': `${'word '.repeat(40)}${LOG_LINE}`.repeat(3),
    });
    expectFindings(
      await audit(repository.root),
      files.map(([name]) => `${commit}:${name}: log lines`),
      'server started',
    );
  });

  it('[T15] the home folder of a person in the path of a file is found, and a page folder is not', async () => {
    const repository = await makeRepository();
    const [always, common] = ['Us' + 'ers', 'ho' + 'me'];
    const commit = await repository.commit({
      [`${always}/quincy/a.txt`]: 'a\n',
      [`backup/${always}/quincy/b.txt`]: 'b\n',
      [`backup/${common}/quincy/.profile`]: 'c\n',
      [`backup/${common}/quincy/Documents/d.txt`]: 'd\n',
      [`${common}/quincy/e.txt`]: 'e\n',
      // Folders of a service, of the first page of a site, and files beside them.
      [`${always}/shared/f.txt`]: 'f\n',
      [`${common}/index.html`]: 'g\n',
      [`${common}/node/h.txt`]: 'h\n',
      [`src/(app)/${common}/parts/i.ts`]: 'i\n',
      [`src/pages/${common}/parts/j.ts`]: 'j\n',
    });
    const result = await audit(repository.root);
    const sorted = {
      ...result,
      stdout: result.stdout.split('\n').filter(Boolean).sort().join('\n'),
    };
    const kind = 'home folder of a person in the name';
    expectFindings(
      sorted,
      [
        `${commit}:${always}/[withheld]/a.txt: ${kind}`,
        `${commit}:backup/${always}/[withheld]/b.txt: ${kind}`,
        `${commit}:backup/${common}/[withheld]/.profile: ${kind}`,
        `${commit}:backup/${common}/[withheld]/Documents/d.txt: ${kind}`,
        `${commit}:${common}/[withheld]/e.txt: ${kind}`,
      ].sort(),
      'quincy',
    );
  });

  it('[T15] the home folder of the made-up user demo is no finding, and one of a person still is', async () => {
    const repository = await makeRepository();
    const [always, common] = ['Us' + 'ers', 'ho' + 'me'];
    const filesOf = (name: string): Files => ({
      [`${always}/${name}/a.txt`]: `cd /${always}/${name}/work\n`,
      [`${common}/${name}/b.txt`]: `cd /${common}/${name}/work\n`,
    });
    await repository.commit(filesOf('demo'));
    const nobody = await audit(repository.root);
    expect(summaryOf(nobody), nobody.stdout).toMatchObject({ found: 0 });
    expect(nobody.code).toBe(0);

    const before = await repository.head();
    // The second name only begins with the made-up one.
    for (const person of ['quincy', 'demolina']) {
      await repository.git(['reset', '-q', '--hard', before]);
      const commit = await repository.commit(filesOf(person));
      const kind = 'home folder of a person';
      expectFindings(
        await audit(repository.root),
        [
          `${commit}:${always}/[withheld]/a.txt: ${kind} in the name`,
          `${commit}:${common}/[withheld]/b.txt: ${kind} in the name`,
          `${commit}:${always}/[withheld]/a.txt:1: ${kind}`,
          `${commit}:${common}/[withheld]/b.txt:1: ${kind}`,
        ],
        person,
      );
    }
  });
});

describe('[T15] the personal details the history scan looks for', () => {
  const home = (...parts: readonly string[]): string => ['', ...parts].join('/');
  const PLANTS: readonly (readonly [kind: string, text: string, value: string])[] = [
    ['email address', `write to <${EMAIL}>`, EMAIL],
    ['email address', `mailto:${EMAIL.replace('@', '%40')}`, 'mail-host'],
    ['home folder of a person', `cd ${home('Us' + 'ers', 'pat', 'work')}`, 'pat'],
    ['home folder of a person', `"line\\n${home('ho' + 'me', 'pat')}"`, 'pat'],
    ['home folder of a person', ['C:', 'Us' + 'ers', 'pat'].join('\\'), 'pat'],
    ['tunnel host', `https://quiet-river.${'ngrok'}-free.app/voice`, 'quiet-river'],
    ['tunnel host', `wss://quiet-river.${'try' + 'cloudflare'}.com`, 'quiet-river'],
    [
      'signed link',
      `https://files.example.com/a?X-Amz-${'Signature'}=${'ab'.repeat(10)}`,
      'ab'.repeat(10),
    ],
  ];

  it.each(PLANTS)('[T15] %s, case %#', async (kind, text, value) => {
    const repository = await makeRepository();
    const commit = await repository.commit({ 'a.txt': `${text}\n` });
    expectFindings(await audit(repository.root), [`${commit}:a.txt:1: ${kind}`], value);
  });

  it('[T15] what only looks like one is no finding', async () => {
    const repository = await makeRepository();
    await repository.commit({
      'a.txt': [
        'someone@example.com, a@shop.test',
        ['git', 'github.com:owner/name.git'].join('@'),
        'npm install @scope/name@1.2.3 name@4.5.6',
        `https://example.com${home('ho' + 'me', 'page')} and ${home('ho' + 'me', 'node', 'app')}`,
        'https://ngrok.com/docs and results.net',
        'https://example.com/list?sig=1&page=2',
      ].join('\n'),
    });
    const result = await audit(repository.root);
    expect(summaryOf(result), result.stdout).toMatchObject({ found: 0 });
    expect(result.code).toBe(0);
  });
});

describe('[T15] a history that was not read whole is no pass', () => {
  it('[T15] a version of a file that is missing is named, and the scan exits 2', async () => {
    const repository = await makeRepository();
    const commit = await repository.commit({ 'gone.txt': 'lost\n' });
    const blob = await repository.git(['rev-parse', 'HEAD:gone.txt']);
    const object = path.join(repository.root, '.git/objects', blob.slice(0, 2), blob.slice(2));
    await fs.rm(object);
    const missing = await audit(repository.root);
    expect(missing.stderr).toBe(`${commit}:gone.txt: could not be read\n`);
    expect(missing.stdout).toContain(', 1 item not read: 0 found.\n');
    expect(missing.code).toBe(2);

    // The same when it is there and damaged; the other files are read all the same.
    await fs.writeFile(object, 'damaged');
    const damaged = await audit(repository.root);
    expect(damaged.stderr).toBe(missing.stderr);
    expect(summaryOf(damaged).files).toBe(3);
    expect(damaged.code).toBe(2);
  });

  it('[T15] a compressed and a binary file are named; what can be read of them is searched', async () => {
    const repository = await makeRepository();
    const commit = await repository.commit({
      'a.gz': gzipSync(Buffer.from(SETTING)),
      'b.bin': Buffer.from([0, 1, 2, 3]),
    });
    const unread = `${commit}:a.gz: could not be read\n${commit}:b.bin: could not be read\n`;
    const result = await audit(repository.root);
    expect(result.stderr).toBe(unread);
    expect(result.code).toBe(2);

    const next = await repository.commit({ 'c.bin': Buffer.from(`\0\n${SETTING}`) });
    const both = await audit(repository.root);
    expect(both.stderr).toBe(`${unread}${next}:c.bin: could not be read\n`);
    expectFindings(both, [`${next}:c.bin:2: value of a secret`], SECRET);
  });

  it('[T15] a shallow clone is refused', async () => {
    const repository = await makeRepository();
    await repository.commit({ 'note.txt': 'second line\n' });
    const clone = path.join(await makeFolder(), 'clone');
    await repository.git(['clone', '-q', '--depth', '1', `file://${repository.root}`, clone]);
    const result = await audit(clone);
    expect(result.stderr).toContain('shallow');
    expect(result.stdout).toBe('');
    expect(result.code).toBe(2);
  });

  it('[T15] an empty range, a ref that is not there, an unknown option and no repository exit 2', async () => {
    const repository = await makeRepository();
    const outside = await makeFolder();
    for (const [root, args] of [
      [repository.root, ['main..main']],
      [repository.root, [SECRET]],
      [repository.root, [`--${SECRET}`]],
      [outside, []],
    ] as const) {
      const result = await audit(root, args);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Usage: node scripts/audit-history.mjs');
      expect(result.stderr).not.toContain(SECRET);
    }
  });
});

describe('[T15] the licence file', () => {
  it('[T15] a missing and a changed licence are findings, and an unknown one is no pass', async () => {
    const repository = await makeRepository();
    const text = await fs.readFile(LICENCE, 'utf8');
    await repository.commit({ LICENSE: text.replace('free of charge, ', '') });
    const changed = await audit(repository.root);
    expect(changed.stdout).toContain('HEAD:LICENSE: not the text of the licence');
    expect(changed.code).toBe(1);

    await repository.commit({ LICENSE: null });
    const missing = await audit(repository.root);
    expect(missing.stdout).toContain('HEAD:LICENSE: no licence file at the root');
    expect(missing.code).toBe(1);

    await repository.commit({ LICENSE: text, 'package.json': '{ "license": "ISC" }\n' });
    const unknown = await audit(repository.root);
    expect(unknown.stderr).toContain('could not be read');
    expect(unknown.code).toBe(2);
  });
});
