import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

/*
 * The third-party notices (docs/TEST_PLAN.md, T18): the file in docs/ fits the lockfile, and the
 * script that writes it does what it says, shown on small made-up lockfiles.
 */

const SCRIPT = fileURLToPath(new URL('../../scripts/third-party-notices.mjs', import.meta.url));
const OUTPUT = 'docs/third-party-notices.md';

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runScript(args: readonly string[]): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [SCRIPT, ...args], (error, stdout, stderr) => {
      if (error === null) resolve({ code: 0, stdout, stderr });
      else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
      else reject(new Error(`The script could not run: ${error.message}`));
    });
  });
}

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

async function writeFiles(root: string, files: Readonly<Record<string, string>>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
}

type Entry = Readonly<Record<string, unknown>>;

const PACKAGES: Readonly<Record<string, Entry>> = {
  '': { name: 'made-up', workspaces: ['apps/*'] },
  'apps/server': { name: '@made-up/server', license: 'MIT', dependencies: { beta: '1' } },
  'node_modules/@made-up/server': { resolved: 'apps/server', link: true },
  'node_modules/beta': { version: '1.2.0', license: 'MIT', dependencies: { '@scope/alpha': '2' } },
  'node_modules/@scope/alpha': { version: '2.0.0', license: 'ISC' },
  'node_modules/tool': { version: '3.0.0', dev: true, license: 'MIT' },
  'node_modules/tool/node_modules/@scope/alpha': { version: '1.0.0', dev: true, license: 'ISC' },
  'node_modules/other': { version: '5.0.0', dev: true },
  'node_modules/loader': {
    version: '4.0.0',
    dev: true,
    license: 'MIT',
    dependencies: { inner: '1' },
    optionalDependencies: { 'inner-linux': '1', 'not-there': '1' },
  },
  'node_modules/loader/node_modules/inner': { version: '1.0.0', dev: true, license: 'Apache-2.0' },
  'node_modules/inner-linux': {
    version: '1.0.0',
    dev: true,
    optional: true,
    os: ['linux'],
    license: 'MIT',
  },
};

const ADDRESS = ['pat', 'mail-host.org'].join('@');

/** The installed packages as files: what the script reads of each. */
const INSTALLED = {
  'node_modules/beta/package.json': '{ "version": "1.2.0" }',
  'node_modules/beta/LICENSE.md': [
    `Copyright (c) 2020 Pat Example <${ADDRESS}>`,
    'Copyright 2021 The *Beta* team,',
    'and others',
    'The above copyright notice shall be included in all copies.',
    'IN NO EVENT SHALL THE COPYRIGHT HOLDERS BE LIABLE.',
  ].join('\n'),
  'node_modules/@scope/alpha/package.json': '{ "version": "2.0.0" }',
  'node_modules/@scope/alpha/README.md': `# Alpha\n\nCopyright (c) Pat &lt;${ADDRESS}&gt;\n`,
  'node_modules/loader/package.json': '{ "version": "4.0.0" }',
  'node_modules/loader/LICENSE': 'Copyright (c) loader authors\n',
  'node_modules/loader/node_modules/inner/package.json': '{ "version": "1.0.0" }',
  'node_modules/loader/node_modules/inner/LICENSE': 'Copyright [yyyy] [name of copyright owner]\n',
} as const;

async function makeTree(packages: Readonly<Record<string, Entry>> = PACKAGES): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'notices-'));
  folders.push(root);
  await writeFiles(root, {
    'package.json': '{ "scripts": { "start": "node --import loader/register main.ts" } }',
    'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages }),
    'docs/GUIDE.md': 'text\n',
    ...INSTALLED,
  });
  return root;
}

const read = (root: string): Promise<string> => fs.readFile(path.join(root, OUTPUT), 'utf8');

describe('[T18] the third-party notices', () => {
  it('[T18] the notices of this repository fit its lockfile', async () => {
    const result = await runScript(['--check']);
    expect(result.stderr).toBe('');
    expect(result.stdout).toMatch(/is up to date: [1-9]\d* packages\.\n$/);
    expect(result.code).toBe(0);
  });

  it('[T18] every package and version has one line, and what runs is apart from the tools', async () => {
    const root = await makeTree();
    const result = await runScript([root]);
    expect(result.stdout).toBe(`Wrote ${OUTPUT}: 8 packages.\n`);
    expect(result.code).toBe(0);
    const text = await read(root);
    const page = 'https://www.npmjs.com/package';
    const [running, tools] = text
      .split('\n## ')
      .slice(1)
      .map((section) => section.split('\n').filter((line) => line.startsWith('- ')));
    expect(running).toEqual([
      `- \`@scope/alpha\` 2.0.0, ISC, ${page}/@scope/alpha - Copyright (c) Pat`,
      `- \`beta\` 1.2.0, MIT, ${page}/beta - Copyright (c) 2020 Pat Example; Copyright 2021 The \\*Beta\\* team, and others`,
      `- \`inner\` 1.0.0, Apache-2.0, ${page}/inner - No copyright line found in its licence file.`,
      `- \`inner-linux\` 1.0.0, MIT, ${page}/inner-linux`,
      `- \`loader\` 4.0.0, MIT, ${page}/loader - Copyright (c) loader authors`,
    ]);
    expect(tools).toEqual([
      `- \`@scope/alpha\` 1.0.0, ISC, ${page}/@scope/alpha`,
      `- \`other\` 5.0.0, licence not stated in the lockfile, ${page}/other`,
      `- \`tool\` 3.0.0, MIT, ${page}/tool`,
    ]);
    expect(text).not.toContain(ADDRESS);
  });

  it('[T18] a package that is installed on one platform only does not change the text', async () => {
    const root = await makeTree();
    await runScript([root]);
    await writeFiles(root, {
      'node_modules/inner-linux/package.json': '{ "version": "1.0.0" }',
      'node_modules/inner-linux/LICENSE': 'Copyright (c) 2022 Linux only\n',
    });
    expect((await runScript([root, '--check'])).code).toBe(0);
  });

  it('[T18] a copy that is optional at run time gives no copyright line, whatever another copy is', async () => {
    const root = await makeTree({
      '': { name: 'made-up' },
      'node_modules/twice': { version: '1.0.0', optional: true, license: 'MIT' },
      'node_modules/loader': { version: '4.0.0', dev: true, license: 'MIT' },
      'node_modules/loader/node_modules/twice': { version: '1.0.0', dev: true, license: 'MIT' },
    });
    // Neither copy is installed here: reading one would stop the script.
    const manifest = '{ "scripts": { "start": "node main.js" } }';
    await writeFiles(root, { 'package.json': manifest });
    const result = await runScript([root]);
    expect(result.stderr).toBe('');
    const row = '- `twice` 1.0.0, MIT, https://www.npmjs.com/package/twice';
    expect((await read(root)).split('\n')).toContain(row);
  });

  it('[T18] a missing copyright line is said with the file that was read, and a commit hash is shortened', async () => {
    const root = await makeTree({
      'node_modules/bare': { version: '1.0.0', license: 'MIT' },
      'node_modules/linked': { version: '1.0.0', license: 'MIT' },
      'node_modules/told': { version: '1.0.0', license: 'MIT' },
    });
    const hash = 'ab12'.repeat(10);
    await writeFiles(root, {
      'package.json': '{}',
      'node_modules/bare/package.json': '{ "version": "1.0.0" }',
      'node_modules/linked/package.json': '{ "version": "1.0.0" }',
      'node_modules/linked/LICENSE': `Copyright 2020 Pat until https://example.com/commit/${hash}\n`,
      'node_modules/told/package.json': '{ "version": "1.0.0" }',
      'node_modules/told/README.md': 'Licensed under MIT.\n',
    });
    expect((await runScript([root])).code).toBe(0);
    const text = await read(root);
    expect(text).toContain('/bare - It has no licence file and no readme.\n');
    expect(text).toContain(
      '/linked - Copyright 2020 Pat until https://example.com/commit/ab12ab12ab12\n',
    );
    expect(text).toContain(
      '/told - It has no licence file, and no copyright line was found in its readme.\n',
    );
  });

  it('[T18] --check exits 1 for a missing file and for a changed lockfile, and writes nothing', async () => {
    const root = await makeTree();
    const missing = await runScript([root, '--check']);
    expect(missing.stderr).toContain('is missing');
    expect(missing.code).toBe(1);
    await expect(read(root)).rejects.toThrow();

    await runScript([root]);
    const before = await read(root);
    expect((await runScript(['--check', root])).code).toBe(0);
    const packages = { ...PACKAGES, 'node_modules/tool': { version: '3.0.1', dev: true } };
    await writeFiles(root, { 'package-lock.json': JSON.stringify({ packages }) });
    const changed = await runScript([root, '--check']);
    expect(changed.stderr).toContain('is out of date');
    expect(changed.code).toBe(1);
    expect(await read(root)).toBe(before);
  });

  it('[T18] a package that is not installed as the lockfile says stops the script', async () => {
    const root = await makeTree();
    await writeFiles(root, { 'node_modules/beta/package.json': '{ "version": "1.1.0" }' });
    const other = await runScript([root]);
    expect(other.stderr).toContain('node_modules/beta is not installed as the lockfile says');
    expect(other.code).toBe(2);
    await expect(read(root)).rejects.toThrow();
  });

  it('[T18] a lockfile without a package, no lockfile and a wrong argument exit 2', async () => {
    const root = await makeTree({ '': { name: 'made-up' } });
    expect((await runScript([root, '--check'])).code).toBe(2);
    await fs.rm(path.join(root, 'package-lock.json'));
    expect((await runScript([root, '--check'])).code).toBe(2);
    expect((await runScript([root, '--other'])).stderr).toContain('Usage:');
    expect((await runScript([root, root])).code).toBe(2);
  });
});
