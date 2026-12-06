// Checks that the relative links in README.md and in every markdown file under docs/ resolve.
//
// Usage: node scripts/check-links.mjs [root]
//
// The root defaults to the repository root, found from this script's own location. Only
// README.md and the markdown files below docs/ are read. Inline links and images
// `[text](target)` and reference definitions `[id]: target` are checked. Targets with a scheme
// (http:, https:, mailto:, tel: and the like), pure #fragment links, fenced code blocks and inline
// code are ignored. A fragment or query is stripped and the rest is percent-decoded and resolved
// against the document that holds the link; it must exist inside the root. Nothing is fetched.
//
// Exit code: 0 when every link resolves, 1 when a link is broken or a required document is
// missing.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const FENCE = /^\s*(`{3,}|~{3,})/;
const DEFINITION = /^ {0,3}\[[^\]]+\]:\s*(<[^>]*>|\S+)/;

/** Replaces inline code spans with spaces of the same length, so columns and brackets stay put. */
function blankInlineCode(line) {
  let result = '';
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      result += line[index];
      index += 1;
      continue;
    }
    let runEnd = index;
    while (line[runEnd] === '`') runEnd += 1;
    const run = line.slice(index, runEnd);
    const close = line.indexOf(run, runEnd);
    if (close === -1) {
      result += run;
      index = runEnd;
      continue;
    }
    result += ' '.repeat(close + run.length - index);
    index = close + run.length;
  }
  return result;
}

/** Reads the destination that follows `](` at `start`; returns null when there is none. */
function readDestination(line, start) {
  let index = start;
  while (line[index] === ' ' || line[index] === '\t') index += 1;
  if (line[index] === '<') {
    const end = line.indexOf('>', index + 1);
    return end === -1 ? null : line.slice(index + 1, end);
  }
  let depth = 0;
  let destination = '';
  for (; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\' && index + 1 < line.length) {
      destination += line[index + 1];
      index += 1;
    } else if (char === '(') {
      depth += 1;
      destination += char;
    } else if (char === ')') {
      if (depth === 0) break;
      depth -= 1;
      destination += char;
    } else if (/\s/.test(char)) {
      break;
    } else {
      destination += char;
    }
  }
  return destination;
}

/** Every link target of a markdown text, with its line number (from 1). */
function extractLinks(text) {
  const links = [];
  let fence = null;
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const lineNumber = index + 1;
    const opening = FENCE.exec(rawLine);
    if (fence === null) {
      if (opening !== null) {
        fence = opening[1];
        return;
      }
    } else {
      if (opening !== null && opening[1][0] === fence[0] && opening[1].length >= fence.length) {
        fence = null;
      }
      return;
    }

    const line = blankInlineCode(rawLine);
    const definition = DEFINITION.exec(line);
    if (definition !== null) {
      const target = definition[1];
      links.push({
        line: lineNumber,
        target: target.startsWith('<') ? target.slice(1, -1) : target,
      });
    }
    let from = 0;
    for (;;) {
      const at = line.indexOf('](', from);
      if (at === -1) break;
      from = at + 2;
      if (line[at - 1] === '\\') continue;
      const target = readDestination(line, at + 2);
      if (target !== null) links.push({ line: lineNumber, target });
    }
  });
  return links;
}

/** The part of a target that names a file: no fragment, no query, percent-decoded. */
function pathPart(target) {
  const cut = target.search(/[#?]/);
  const bare = cut === -1 ? target : target.slice(0, cut);
  try {
    return decodeURIComponent(bare);
  } catch {
    return bare;
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** Markdown files below `directory`, recursively, sorted. */
async function markdownBelow(directory) {
  const found = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...(await markdownBelow(full)));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(full);
  }
  return found.sort();
}

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * True when every path segment between `root` and `target` matches a directory entry name
 * exactly. A case-insensitive file system finds a file under the wrong letter case; the
 * repository host does not, so such a link counts as broken.
 */
async function hasExactCase(root, target) {
  const segments = path.relative(root, target).split(path.sep).filter(Boolean);
  let parent = root;
  for (const segment of segments) {
    const names = await fs.readdir(parent);
    if (!names.includes(segment)) return false;
    parent = path.join(parent, segment);
  }
  return true;
}

/** Why a target is broken, or null when it resolves. */
async function checkTarget(realRoot, root, document, target) {
  const trimmed = target.trim();
  if (
    trimmed === '' ||
    trimmed.startsWith('#') ||
    SCHEME.test(trimmed) ||
    trimmed.startsWith('//')
  ) {
    return null;
  }
  const name = pathPart(trimmed);
  if (name === '') return null;
  const resolved = name.startsWith('/')
    ? path.join(root, name)
    : path.resolve(path.dirname(document), name);
  if (!isInside(root, resolved)) return 'outside';
  if (!(await exists(resolved))) return 'missing';
  if (!(await hasExactCase(root, resolved))) return 'case';
  const real = await fs.realpath(resolved);
  return isInside(realRoot, real) ? null : 'outside';
}

async function main() {
  const argument = process.argv[2];
  const root = path.resolve(
    argument ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'),
  );
  const documents = [];

  const readme = path.join(root, 'README.md');
  if (!(await exists(readme))) {
    console.error(`Cannot check links: README.md is missing from ${root}`);
    process.exitCode = 1;
    return;
  }
  documents.push(readme);

  const docsFolder = path.join(root, 'docs');
  let docsFolderFound = false;
  try {
    docsFolderFound = (await fs.stat(docsFolder)).isDirectory();
  } catch {
    docsFolderFound = false;
  }
  if (!docsFolderFound) {
    console.error(`Cannot check links: the docs folder is missing from ${root}`);
    process.exitCode = 1;
    return;
  }
  documents.push(...(await markdownBelow(docsFolder)));

  const realRoot = await fs.realpath(root);
  let checked = 0;
  let broken = 0;
  for (const document of documents) {
    const text = await fs.readFile(document, 'utf8');
    const label = path.relative(root, document).split(path.sep).join('/');
    for (const { line, target } of extractLinks(text)) {
      const problem = await checkTarget(realRoot, root, document, target);
      checked += 1;
      if (problem !== null) {
        broken += 1;
        console.log(`${label}:${line}: ${target}`);
      }
    }
  }

  const noun = documents.length === 1 ? 'document' : 'documents';
  console.log(`Checked ${checked} links in ${documents.length} ${noun}: ${broken} broken.`);
  if (broken > 0) process.exitCode = 1;
}

await main();
