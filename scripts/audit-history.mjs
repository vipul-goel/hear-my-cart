// Searches everything a repository has published for secrets, phone numbers, logs and personal
// details: not only the files of today, but every version in its history.
//
// Usage: node scripts/audit-history.mjs [ref ...] [--published-number <number>]
//
// It reads the repository of the current folder: every commit reachable from HEAD, from the
// remote-tracking branches and from the tags. Local branches that were never pushed and the stash
// are not read, since nobody else can see them; what a code host keeps outside branches and tags
// is not read either. Refs or ranges given as arguments are read instead. A range reads what its
// commits added.
//
// It knows only what was fetched. A branch or a tag that is published but was not fetched, or has
// moved since, is not read, and the scan cannot tell; nor can it tell a clone of a single branch
// from a full one. So run it in a full clone, right after `git fetch --tags`, and compare the
// numbers of remote refs and tags in the last line with the branches and tags the code host
// shows. A lower number here means that something was not fetched.
//
// Of each commit it reads the message, the author and the committer, the names of the files it
// added or changed, and each distinct version of a file once, named with the first commit and
// path that hold it. Of an annotated tag it reads the message and the tagger. It looks for all
// that scan-source.mjs looks for, and for email addresses, home folders, tunnel hosts, signed
// links and log files. Addresses on example domains and the no-reply addresses of code hosts are
// allowed. Names of people are not looked for: an author's name is meant to be public.
//
// It also checks that LICENSE at the root of HEAD is the text of the licence package.json names.
// Whether a code host recognises it is for a person to see.
//
// Nothing that is found is printed, only its place and kind. A file that is compressed, or is not
// plain text, is reported as one that could not be read. Exit code: 0 when all was read and
// nothing found, 1 when something was found, 2 when the scan was started wrongly, had nothing to
// read, or could not read a part. A shallow clone is refused, since its history is cut off.

import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';

import {
  UsageError,
  WITHHELD,
  count,
  createFinder,
  forbiddenFile,
  linesOf,
  run,
  safeLabel,
} from './scan-shared.mjs';

const USAGE = 'node scripts/audit-history.mjs [ref ...] [--published-number <number>]';

/*
 * The shapes only this scan looks for
 */

const EXAMPLE_DOMAIN = /(?:^|\.)(?:example(?:\.(?:com|net|org))?|test|invalid|localhost)$/i;
const NO_REPLY = /^(?:[^@]+@(?:[\w-]+\.)*noreply\.[\w.-]+|no-?reply@[\w.-]+)$/i;

/** A home folder of one of these names belongs to a service or to nobody. */
const NOBODY = /^(?:demo|node|runner|shared|ubuntu|user|username|you)$/i;

// Written in parts, so that this file does not hold what it looks for.
const HOME_FOLDERS = ['Us' + 'ers', 'ho' + 'me'];
const HOME_KIND = 'home folder of a person';
/** What lies in a home folder and hardly in a page folder: a hidden file or one of these. */
const HOME_CONTENT = /^(?:\..+|Desktop|Documents|Downloads|Library)$/;
const TUNNELS = [
  ['ngrok', '(?:io|app|dev|pizza)'],
  ['ngrok-free', '(?:app|dev|pizza)'],
  ['trycloudflare', 'com'],
  ['loca', 'lt'],
  ['localtunnel', 'me'],
  ['serveo', 'net'],
  ['localhost', 'run'],
  ['lhr', '(?:life|rocks)'],
  ['devtunnels', 'ms'],
  ['tunnelmole', 'net'],
  ['tunnelto', 'dev'],
  ['pinggy', '(?:link|online|io)'],
  ['pagekite', 'me'],
  ['zrok', 'io'],
  ['ts', 'net'],
].map((parts) => parts.join('\\.'));

const PERSONAL = [
  {
    kind: 'email address',
    pattern:
      /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}(?![A-Za-z0-9-])/g,
    // git@host is how a repository is addressed, not a person.
    accepts: (value) =>
      !EXAMPLE_DOMAIN.test(value.split('@')[1]) && !NO_REPLY.test(value) && !/^git@/.test(value),
  },
  {
    // The second folder is also a common word: after a letter it is a part of a longer path or
    // address, unless that letter belongs to an escape such as a line break.
    kind: HOME_KIND,
    pattern: new RegExp(
      `(?:[\\\\/]{1,4}${HOME_FOLDERS[0]}|(?<!(?<!\\\\)[\\w.~%-])/${HOME_FOLDERS[1]})[\\\\/]{1,4}([\\w.-]{1,64})`,
      'g',
    ),
    accepts: (value) => !NOBODY.test(value),
  },
  {
    kind: 'tunnel host',
    pattern: new RegExp(`[a-z0-9]\\.(?:${TUNNELS.join('|')})(?![\\w-])`, 'gi'),
  },
  {
    kind: 'signed link',
    pattern:
      /[?&;](?:X-(?:Amz|Goog)-(?:Signature|Credential|Security-Token)|Signature|sig|Policy|Key-Pair-Id)=[\w%+/=.~-]{12,}/gi,
  },
];

/**
 * The parts of a path in the repository that name a person's home folder, by their positions. A
 * path has no separator before its first part, so the shape above does not fit it. The first kind
 * of folder counts wherever it stands. The second is also what a web project calls the folder of
 * its first page: it counts at the root of the repository, and deeper only when the folder below
 * it holds what a home folder holds.
 */
function personsIn(parts) {
  const [always, common] = HOME_FOLDERS;
  const persons = new Set();
  // The person's part is a folder: something must follow it.
  for (let index = 1; index < parts.length - 1; index += 1) {
    const above = parts[index - 1];
    const counts =
      above === always ||
      (above === common && (index === 1 || HOME_CONTENT.test(parts[index + 1])));
    if (counts && !NOBODY.test(parts[index])) persons.add(index);
  }
  return persons;
}

const LOG_FILE = /\.log(?:$|[.-]\d|\.(?:bak|bz2|gz|json|old|txt|xz|zip|zst)$)/i;

/**
 * A line the server's logger wrote, also after what a host or a tool puts before it, such as a
 * date and a time or the name of a service. A quote before it makes it a string in a program.
 */
const LOG_LINE = /^[^"'`{]{0,120}\{"level":(?:\d+|"\w+"),"time":/;
/** One such line may be an example in a document; this many are a log under another name. */
const LOG_LINES = 3;

/*
 * What git holds
 */

/** The environment without the variables that point git at another repository than this one. */
const ENVIRONMENT = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))),
  // The commits as they were published, and nothing fetched while reading.
  GIT_NO_REPLACE_OBJECTS: '1',
  GIT_NO_LAZY_FETCH: '1',
};

/** Runs git with this input. Resolves to its output, or to null when it failed. */
function git(args, input = '') {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      args,
      { env: ENVIRONMENT, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 },
      (error, stdout) => resolve(error === null ? stdout : null),
    );
    // Git may end before it has read everything; its exit code tells.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** The content of each object, in order; null for one that is missing, damaged or too large. */
async function readObjects(names) {
  const output = await git(['cat-file', '--batch'], names.map((name) => `${name}\n`).join(''));
  if (output === null) {
    if (names.length <= 1) return names.map(() => null);
    const middle = Math.ceil(names.length / 2);
    const first = await readObjects(names.slice(0, middle));
    return [...first, ...(await readObjects(names.slice(middle)))];
  }
  let at = 0;
  return names.map(() => {
    const end = output.indexOf('\n', at);
    const header = /^([0-9a-f]+) (\w+) (\d+)$/.exec(output.toString('utf8', at, end));
    at = end + 1;
    if (header === null) return null;
    const [, id, type, size] = header;
    const bytes = output.subarray(at, at + Number(size));
    at += bytes.length + 1;
    return { id, type, bytes };
  });
}

/** Reads the objects in groups, so that a long history does not fill the memory. */
async function* objectsOf(names) {
  for (let start = 0; start < names.length; start += 200) {
    const group = names.slice(start, start + 200);
    const objects = await readObjects(group);
    for (const [index, object] of objects.entries()) yield [group[index], object];
  }
}

/** The commits to read, oldest first. */
async function commitsOf(refs) {
  const shallow = await git(['rev-parse', '--is-shallow-repository']);
  if (shallow === null) throw new UsageError('The current folder is not in a git repository.');
  if (shallow.toString().trim() !== 'false') {
    throw new UsageError('The clone is shallow: its history is cut off. Make a full clone.');
  }
  const wanted = refs.length > 0 ? ['--end-of-options', ...refs] : ['--remotes', '--tags', 'HEAD'];
  const listed = await git(['rev-list', '--reverse', '--topo-order', ...wanted, '--']);
  if (listed === null) throw new UsageError('A ref is not known, or the history is damaged.');
  return listed.toString().split('\n').filter(Boolean);
}

/** The refs others see, or those given, as { name, object }, and how many there are in words. */
async function publishedRefs(refs) {
  if (refs.length > 0) {
    const given = refs.map((ref) => ({ name: 'a given ref', object: ref }));
    return { list: given, size: count(refs.length, 'given ref') };
  }
  const format = '--format=%(objectname) %(refname) %(symref)';
  const listed = await git(['for-each-ref', format, 'refs/remotes', 'refs/tags']);
  if (listed === null) throw new UsageError('The refs could not be listed.');
  const lines = listed.toString().split('\n').filter(Boolean);
  // One that only points to another, as the default branch of a remote does, is that other one.
  const list = lines
    .map((line) => line.split(' '))
    .filter(([, , target]) => target === '')
    .map(([object, name]) => ({ name, object }));
  const tags = list.filter(({ name }) => name.startsWith('refs/tags/')).length;
  return { list, size: `${count(list.length - tags, 'remote ref')}, ${count(tags, 'tag')}` };
}

/**
 * What the commits added or changed against each of their parents: the first place of every path
 * and of every version of a file, as { commit, name }, and the submodules, which hold no file here.
 */
async function filesOf(commits) {
  const options = ['--stdin', '-r', '-m', '--root', '-z', '--raw', '--no-renames'];
  const output = await git(
    ['diff-tree', ...options, '--ignore-submodules=none'],
    commits.map((commit) => `${commit}\n`).join(''),
  );
  if (output === null) throw new UsageError('The history is damaged: a commit cannot be read.');
  const paths = new Map();
  const blobs = new Map();
  const submodules = new Map();
  let commit = '';
  const fields = output.toString('utf8').split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index].trim();
    if (!field.startsWith(':')) {
      if (field !== '') commit = field;
      continue;
    }
    index += 1;
    const place = { commit, name: fields[index] };
    const [, mode, , object] = field.split(' ');
    // A deleted file: its content was read where it was added.
    if (/^0+$/.test(object)) continue;
    if (!paths.has(place.name)) paths.set(place.name, place);
    const content = mode === '160000' ? submodules : blobs;
    if (!content.has(object)) content.set(object, place);
  }
  return { paths, blobs, submodules };
}

/*
 * The licence
 */

const MIT_TERMS = `Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions: The above copyright notice and
this permission notice shall be included in all copies or substantial portions of the Software. THE
SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT
LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

const oneLine = (text) => text.replace(/\s+/g, ' ').trim();

/** What is wrong with the licence at HEAD, as { found } or { unread }; empty when nothing is. */
async function licenceProblem() {
  const [manifest, licence] = await readObjects(['HEAD:package.json', 'HEAD:LICENSE']);
  let named;
  try {
    named = JSON.parse(manifest.bytes.toString('utf8')).license;
  } catch {
    return { unread: 'HEAD:package.json' };
  }
  if (licence === null) return { found: 'HEAD:LICENSE: no licence file at the root' };
  // The only licence whose text this script knows.
  if (named !== 'MIT') return { unread: 'HEAD:LICENSE, for the licence that package.json names,' };
  const text = oneLine(licence.bytes.toString('utf8'));
  const terms = /^(?:The )?MIT License(?: \(MIT\))? Copyright .{1,200}? (Permission .*)$/.exec(
    text,
  );
  if (terms?.[1] === oneLine(MIT_TERMS)) return {};
  return { found: 'HEAD:LICENSE: not the text of the licence that package.json names' };
}

/*
 * The scan
 */

await run(USAGE, async ({ paths: refs, published }) => {
  const find = createFinder({ published, others: PERSONAL });
  // For names, which have a rule of their own for home folders.
  const findName = createFinder({
    published,
    others: PERSONAL.filter(({ kind }) => kind !== HOME_KIND),
  });
  const commits = await commitsOf(refs);
  if (commits.length === 0) throw new UsageError('Nothing to scan: there is no commit.');

  let lineCount = 0;
  let fileCount = 0;
  let found = 0;
  let notRead = 0;
  const short = (object) => object.slice(0, 12);
  const labelOf = (name) => {
    const parts = name.split('/');
    const persons = personsIn(parts);
    // One part may hold a whole path, with its separators written another way.
    for (const [index, part] of parts.entries()) if (find(part).has(HOME_KIND)) persons.add(index);
    const shown = parts.map((part, index) => (persons.has(index) ? WITHHELD : part));
    const { label, kinds } = safeLabel(shown, findName);
    return { label, kinds: persons.size > 0 ? new Set([HOME_KIND, ...kinds]) : kinds };
  };
  const placeOf = ({ commit, name }) => `${short(commit)}:${labelOf(name).label}`;
  const report = (place, kind) => {
    found += 1;
    console.log(`${place}: ${kind}`);
  };
  const skip = (place) => {
    notRead += 1;
    console.error(`${place}: could not be read`);
  };

  // Versions of a file share most of their lines: a line without a finding is searched once.
  const clean = new Set();
  const search = (place, line) => {
    if (line === '') return;
    lineCount += 1;
    if (clean.has(line)) return;
    const kinds = find(line);
    if (kinds.size === 0) clean.add(line);
    for (const kind of kinds) report(place, kind);
  };

  /** Reads a commit or a tag: its header, line by line, and its message. */
  const readText = ({ id, bytes }) => {
    const text = bytes.toString('utf8');
    const end = text.indexOf('\n\n');
    const header = end === -1 ? text : text.slice(0, end);
    for (const line of header.split('\n')) {
      const [, field, value] = /^(\S*) ?(.*)$/.exec(line);
      if (['tree', 'parent', 'object', 'type'].includes(field)) continue;
      const person = ['author', 'committer', 'tagger'].includes(field);
      // The time after a person's address is no phone number.
      search(
        `${short(id)} ${person ? field : 'header'}`,
        person ? value.replace(/ \d+ [+-]\d{4}$/, '') : value,
      );
    }
    if (end === -1) return;
    const message = text.slice(end + 2).split(/\r\n|\n|\r/);
    for (const [index, line] of message.entries()) {
      search(`${short(id)} message:${index + 1}`, line);
    }
  };

  const { list, size } = await publishedRefs(refs);
  for (const { name, object } of list) {
    const { label, kinds } = labelOf(name);
    for (const kind of kinds) report(label, `${kind} in the name`);
    let [current] = await readObjects([object]);
    while (current?.type === 'tag') {
      readText(current);
      const target = /^object ([0-9a-f]+)$/m.exec(current.bytes.toString('utf8'));
      [current] = await readObjects([target?.[1] ?? '']);
    }
    // The commit list has proved that a given range exists; it is no object of its own.
    if (current?.type !== 'commit' && (current || refs.length === 0)) skip(label);
  }

  for await (const [commit, object] of objectsOf(commits)) {
    if (object === null) skip(short(commit));
    else readText(object);
  }

  const { paths, blobs, submodules } = await filesOf(commits);
  for (const place of paths.values()) {
    const base = place.name.slice(place.name.lastIndexOf('/') + 1);
    for (const kind of labelOf(place.name).kinds) report(placeOf(place), `${kind} in the name`);
    const forbidden = forbiddenFile(base);
    if (forbidden !== null) report(placeOf(place), forbidden);
    if (LOG_FILE.test(base)) report(placeOf(place), 'log file');
  }
  for (const place of submodules.values()) skip(placeOf(place));

  for await (const [blob, object] of objectsOf([...blobs.keys()])) {
    const place = placeOf(blobs.get(blob));
    const lines = object?.type === 'blob' ? linesOf(object.bytes) : null;
    if (lines === null) {
      skip(place);
      continue;
    }
    // What can be read of a binary file is searched, but that is not all of it.
    const { bytes } = object;
    if (bytes.includes(0) || !isUtf8(bytes) || bytes.subarray(0, 5).toString() === '%PDF-') {
      skip(place);
    } else fileCount += 1;
    lines.forEach((line, index) => search(`${place}:${index + 1}`, line));
    if (lines.filter((line) => LOG_LINE.test(line)).length >= LOG_LINES) {
      report(place, 'log lines');
    }
  }

  const licence = await licenceProblem();
  if (licence.found !== undefined) {
    found += 1;
    console.log(licence.found);
  } else if (licence.unread !== undefined) skip(licence.unread);
  else console.log('LICENSE at HEAD is the text of the licence that package.json names.');

  const rest = notRead === 0 ? '' : `, ${count(notRead, 'item')} not read`;
  console.log(
    `Scanned ${size}, ${count(commits.length, 'commit')}, ${count(fileCount, 'file')}, ${count(lineCount, 'line')}${rest}: ${found} found.`,
  );
  if (found > 0) process.exitCode = 1;
  else if (notRead > 0) process.exitCode = 2;
});
