// Writes docs/third-party-notices.md, the list of the npm packages this project is built with.
//
// Usage: node scripts/third-party-notices.mjs [root] [--check]
//
// The root defaults to the repository root, found from this script's own location. Names, versions
// and licences come from package-lock.json; a copyright line comes from the licence file of the
// installed package, or from its readme when it has none, so run `npm ci` first. With --check
// nothing is written: the file is compared with what would be written.
//
// The text is the same on every platform. The lockfile names the packages of all platforms, and a
// copyright line is read only for run-time packages that npm installs everywhere, never for one
// that is optional or bound to a system or a processor.
//
// Run-time packages are those the lockfile does not mark as development packages, and the module
// loader that the start script names after --import, with everything the loader depends on.
//
// Exit code: 0 when the file was written or is up to date, 1 when --check finds it out of date or
// missing, 2 when the script was started wrongly or could not read what it needs.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const USAGE = 'node scripts/third-party-notices.mjs [root] [--check]';
const OUTPUT = 'docs/third-party-notices.md';
const FOLDER = 'node_modules/';

/** Thrown for anything that stops the script; the message is printed. */
class NoticesError extends Error {}

async function readJson(root, name) {
  try {
    return JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
  } catch {
    throw new NoticesError(`${name} could not be read.`);
  }
}

/** The path in the lockfile of the package that `name` means for the package at `from`. */
function resolve(packages, from, name) {
  for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf(FOLDER) - 1))) {
    const candidate = `${base === '' ? '' : `${base}/`}${FOLDER}${name}`;
    if (packages[candidate] !== undefined) return candidate;
    if (base === '') return null;
    // A workspace folder has no node_modules above it but the root's.
    if (!base.includes(FOLDER)) base = '';
  }
}

/** The paths of the loader the start script names and of everything it depends on. */
function loaderPackages(packages, startScript) {
  const reached = new Set();
  const visit = (from, name, required) => {
    const at = resolve(packages, from, name);
    if (at === null) {
      if (required) throw new NoticesError(`The lockfile does not hold ${name}.`);
      return;
    }
    if (reached.has(at)) return;
    reached.add(at);
    const entry = packages[at];
    for (const next of Object.keys(entry.dependencies ?? {})) visit(at, next, true);
    for (const next of Object.keys(entry.optionalDependencies ?? {})) visit(at, next, false);
  };
  for (const [, specifier] of startScript.matchAll(/--import[= ]([^\s"'./][^\s"']*)/g)) {
    // The package of a specifier such as `loader/register` or `@scope/loader/register`.
    visit('', /^(?:@[^/]+\/)?[^/]+/.exec(specifier)[0], true);
  }
  return reached;
}

/** Shows that a line names a holder or a year, not that it speaks of copyright in the terms. */
const COPYRIGHT =
  /(?:^Copyright\b(?: \([Cc]\)| ©|:)* (?=\w)|\b[Cc]opyright\b(?: \([Cc]\)| ©|:)* (?=\d{4}|["A-Z]))(?!(?:and|holder|in|law|licen[cs]e|notice|owner|statement)s?\b)(?!(?:Holder|Law|License|Notice|Owner|Statement)s?\b)/;

/** The copyright lines of a text, each once, without addresses and ready for markdown. */
function copyrightLines(text) {
  const lines = new Set();
  const raw = text.split(/\r\n|\n|\r/);
  raw.forEach((first, index) => {
    // A list of holders may go on in the next line.
    const line = `${first} ${/,\s*$/.test(first) ? (raw[index + 1] ?? '') : ''}`
      .replace(/(?:&lt;|[<(])?[^\s<>()&;]+@[^\s<>()&;]+(?:&gt;|[>)])?/g, '')
      // A whole commit hash looks like a key; a link with its first characters works as well.
      .replace(/(?<=\/commit\/[0-9a-f]{12})[0-9a-f]{28}\b/g, '')
      .replace(/^[\s*#/>-]+/, '')
      .replace(/\s+/g, ' ')
      .replace(/ (?=[,.;]|"? ?$)/g, '')
      .replace(/[\s,;]+$/, '');
    if (COPYRIGHT.test(line)) lines.add(line.replace(/[\\`*_[\]<>]/g, '\\$&'));
  });
  return [...lines];
}

/** The copyright lines the installed package gives in its licence files, or else in its readme. */
async function copyrightOf(root, at, entry) {
  const folder = path.join(root, at);
  let names;
  try {
    const { version } = JSON.parse(await fs.readFile(path.join(folder, 'package.json'), 'utf8'));
    if (version !== entry.version) throw new Error('another version');
    names = (await fs.readdir(folder)).sort();
  } catch {
    throw new NoticesError(`${at} is not installed as the lockfile says. Run npm ci first.`);
  }
  const licences = names.filter((name) => /^(?:licen[cs]e|copying|notice)(?:[.-]|$)/i.test(name));
  const files = licences.length > 0 ? licences : names.filter((name) => /^readme\b/i.test(name));
  const lines = new Set();
  for (const file of files) {
    const text = await fs.readFile(path.join(folder, file), 'utf8');
    for (const line of copyrightLines(text)) lines.add(line);
  }
  if (lines.size > 0) return [...lines].join('; ');
  if (licences.length > 0) return 'No copyright line found in its licence file.';
  return files.length > 0
    ? 'It has no licence file, and no copyright line was found in its readme.'
    : 'It has no licence file and no readme.';
}

/** Every package and version once, sorted by name and version. */
async function collect(root) {
  const { packages } = await readJson(root, 'package-lock.json');
  if (typeof packages !== 'object' || packages === null) {
    throw new NoticesError('package-lock.json has no list of packages.');
  }
  const manifest = await readJson(root, 'package.json');
  const loader = loaderPackages(packages, manifest.scripts?.start ?? '');

  const found = new Map();
  for (const [at, entry] of Object.entries(packages)) {
    // The root, the workspaces and the links to them are this project itself.
    if (!at.includes(FOLDER) || entry.link === true) continue;
    // An alias carries the name of the real package.
    const name = entry.name ?? at.slice(at.lastIndexOf(FOLDER) + FOLDER.length);
    const key = `${name} ${entry.version}`;
    const item = found.get(key) ?? { name, entry, runtime: false, readAt: null };
    const runtime = entry.dev !== true || loader.has(at);
    const bound = [entry.os, entry.cpu, entry.libc].some((list) => list !== undefined);
    const everywhere = !bound && entry.optional !== true && entry.devOptional !== true;
    item.runtime ||= runtime;
    // The copyright line is read from a copy that is both, never from a copy that may be missing.
    if (runtime && everywhere) item.readAt ??= at;
    found.set(key, item);
  }
  if (found.size === 0) throw new NoticesError('package-lock.json names no package.');
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, item]) => item);
}

async function render(root) {
  const items = await collect(root);
  const row = async ({ name, entry, readAt }) => {
    const licence = entry.license ?? 'licence not stated in the lockfile';
    const page = `https://www.npmjs.com/package/${name}`;
    const base = `- \`${name}\` ${entry.version}, ${licence}, ${page}`;
    return readAt === null ? base : `${base} - ${await copyrightOf(root, readAt, entry)}`;
  };
  const section = async (runtime) => {
    const rows = [];
    for (const item of items) if (item.runtime === runtime) rows.push(await row(item));
    return rows.length === 0 ? ['None.'] : rows;
  };
  return [
    '# Third-party notices',
    '',
    'This list is generated from `package-lock.json` by `node scripts/third-party-notices.mjs`; do not edit it by hand. It names each npm package and version the lockfile holds, with the licence stated there. The text of a licence is not repeated here: it comes with the package, where the package ships one, in its folder below `node_modules` after `npm ci`. The list is a help for readers, not legal advice, and it does not claim to be complete in a legal sense.',
    '',
    '## Used when the server or the page runs',
    '',
    'The copyright lines are taken from the licence file of the installed package, or from its readme when it has no such file. Email addresses are left out, and the hash in a link to a commit is shortened. A package that npm installs only on some systems, or only as an option, is listed without one, so that this file is the same wherever it is generated.',
    '',
    ...(await section(true)),
    '',
    '## Used only to develop, build and test',
    '',
    ...(await section(false)),
    '',
  ].join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  const paths = argv.filter((argument) => argument !== '--check');
  if (paths.length > 1 || paths.some((argument) => argument.startsWith('-'))) {
    throw new NoticesError(`Usage: ${USAGE}`);
  }
  const root = path.resolve(
    paths[0] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
  );
  const text = await render(root);
  const file = path.join(root, OUTPUT);
  const count = `${text.split('\n').filter((line) => line.startsWith('- ')).length} packages`;
  if (!check) {
    await fs.writeFile(file, text);
    console.log(`Wrote ${OUTPUT}: ${count}.`);
    return;
  }
  const current = await fs.readFile(file, 'utf8').catch(() => null);
  if (current === text) {
    console.log(`${OUTPUT} is up to date: ${count}.`);
    return;
  }
  console.error(
    `${OUTPUT} is ${current === null ? 'missing' : 'out of date'}. Run node scripts/third-party-notices.mjs.`,
  );
  process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(
    error instanceof NoticesError ? error.message : 'The notices could not be made or written.',
  );
  process.exitCode = 2;
}
