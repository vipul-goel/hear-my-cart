import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-links.mjs', import.meta.url));
const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runScript(root: string, script: string = SCRIPT): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [script, root], (error, stdout, stderr) => {
      if (error === null) {
        resolve({ code: 0, stdout, stderr });
      } else if (typeof error.code === 'number') {
        resolve({ code: error.code, stdout, stderr });
      } else {
        reject(new Error(`The link check could not run: ${error.message}`));
      }
    });
  });
}

const folders: string[] = [];

afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => fs.rm(folder, { recursive: true, force: true })),
  );
});

/**
 * The number of links the run reports having checked. Fails when the summary line is absent, so a
 * run that checked nothing can never look like a pass.
 */
function checkedLinks(result: RunResult): number {
  const match = /^Checked (\d+) links? in (\d+) documents?: (\d+) broken\.$/m.exec(result.stdout);
  expect(match, `summary line missing from: ${result.stdout}`).not.toBeNull();
  return Number(match?.[1]);
}

/** Builds a small tree under the operating system's temporary directory; returns its root. */
async function makeTree(files: Readonly<Record<string, string>>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'check-links-'));
  folders.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
  }
  return root;
}

describe('[T18] the link check', () => {
  it('[T18] a tree whose links resolve exits 0', async () => {
    const root = await makeTree({
      'README.md': [
        '# Title',
        '[guide](docs/GUIDE.md) and [folder](docs/) and [section](docs/GUIDE.md#setup)',
        '![picture](docs/media/picture.svg "A title")',
        '[spaced](docs/with%20space.md?plain=1)',
        '[root relative](/docs/GUIDE.md)',
        '[wrapped](<docs/with space.md>)',
        '',
        '[reference]: docs/GUIDE.md',
      ].join('\n'),
      'docs/GUIDE.md': '[up](../README.md) and [sibling](nested/OTHER.md)\n',
      'docs/nested/OTHER.md': '[back](../GUIDE.md)\n',
      'docs/with space.md': 'text\n',
      'docs/media/picture.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    });
    const result = await runScript(root);
    expect(result.stdout).toContain('0 broken');
    expect(checkedLinks(result)).toBeGreaterThanOrEqual(10);
    expect(result.code).toBe(0);
  });

  it('[T18] a missing file is named with its file and line, and exits 1', async () => {
    const root = await makeTree({
      'README.md': '# Title\n\nSee [the guide](docs/MISSING.md) here.\n',
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('README.md:3: docs/MISSING.md');
    expect(result.stdout).toContain('1 broken');
  });

  it('[T18] a link that escapes the root is named with its file and line, and exits 1', async () => {
    const root = await makeTree({
      'README.md': '# Title\n',
      'docs/GUIDE.md': 'one\ntwo\n[outside](../../elsewhere.md)\n',
    });
    const result = await runScript(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('docs/GUIDE.md:3: ../../elsewhere.md');
  });

  it('[T18] a broken image is named with its file and line, and exits 1', async () => {
    const root = await makeTree({
      'README.md': '# Title\n\n\n![a picture](docs/media/missing.svg)\n',
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('README.md:4: docs/media/missing.svg');
  });

  it('[T18] a broken reference definition is named, and exits 1', async () => {
    const root = await makeTree({
      'README.md': '# Title\n\n[guide]: docs/MISSING.md\n',
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('README.md:3: docs/MISSING.md');
  });

  it('[T18] external links, fragments and links inside code are ignored', async () => {
    const fence = '`'.repeat(3);
    const root = await makeTree({
      'README.md': [
        '# Title',
        '[web](https://example.com/page) [plain](http://example.com) [mail](mailto:someone@example.com)',
        '[call](tel:+15005550006) [top](#title) [protocol relative](//example.com/x)',
        'Inline code `[x](docs/NOPE.md)` and ``[y](docs/NOPE.md)`` stay ignored.',
        fence,
        '[inside a block](docs/NOPE.md)',
        fence,
        '~~~',
        '[inside a tilde block](docs/NOPE.md)',
        '~~~',
        '[a real one](docs/GUIDE.md)',
      ].join('\n'),
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root);
    expect(result.stdout).toContain('0 broken');
    expect(checkedLinks(result)).toBeGreaterThanOrEqual(5);
    expect(result.code).toBe(0);
  });

  it('[T18] only the README and the documents folder are read', async () => {
    const root = await makeTree({
      'README.md': '# Title\n',
      'docs/GUIDE.md': 'text\n',
      'notes/IDEAS.md': '[broken](nowhere.md)\n',
      'CHANGES.md': '[broken](nowhere.md)\n',
    });
    const result = await runScript(root);
    expect(result.stdout).toContain('2 documents');
    expect(checkedLinks(result)).toBe(0);
    expect(result.code).toBe(0);
  });

  it('[T18] a missing README or documents folder exits 1 with a message', async () => {
    const noReadme = await makeTree({ 'docs/GUIDE.md': 'text\n' });
    const first = await runScript(noReadme);
    expect(first.code).toBe(1);
    expect(first.stderr).toContain('README.md');

    const noDocs = await makeTree({ 'README.md': '# Title\n' });
    const second = await runScript(noDocs);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('docs');
  });

  it('[T18] the relative links in the README and the documents of this repository resolve', async () => {
    const result = await runScript(REPOSITORY);
    expect(result.stdout).toContain('0 broken');
    expect(checkedLinks(result)).toBeGreaterThan(0);
    expect(result.code).toBe(0);
  });

  it('[T18] a link whose letter case differs from the file name is broken', async () => {
    const root = await makeTree({
      'README.md': '# Title\n\n[guide](docs/guide.md)\n[folder](Docs/GUIDE.md)\n',
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('README.md:3: docs/guide.md');
    expect(result.stdout).toContain('README.md:4: Docs/GUIDE.md');
    expect(result.stdout).toContain('2 broken');
  });

  it('[T18] the link check runs when it is started through a symbolic link to its folder', async () => {
    const holder = await fs.mkdtemp(path.join(os.tmpdir(), 'check-links-link-'));
    folders.push(holder);
    const link = path.join(holder, 'scripts-link');
    await fs.symlink(path.dirname(SCRIPT), link, 'dir');
    const root = await makeTree({
      'README.md': '# Title\n\n[gone](docs/MISSING.md)\n',
      'docs/GUIDE.md': 'text\n',
    });
    const result = await runScript(root, path.join(link, path.basename(SCRIPT)));
    expect(result.code).toBe(1);
    expect(result.stdout).toContain('README.md:3: docs/MISSING.md');
    expect(checkedLinks(result)).toBe(1);
  });
});
