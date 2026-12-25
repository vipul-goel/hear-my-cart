// What scan-source.mjs, scan-bundle.mjs and scan-logs.mjs share: the shapes they look for, the
// numbers that are allowed, and how a scan reads files, reports and exits. audit-history.mjs uses
// the same shapes on what git has stored.
//
// A scan never prints what it found. A finding is one line, `file:line: kind`; a part of a path
// that itself holds a finding is written as [withheld], and a message about a wrong argument does
// not repeat the argument.
//
// Exit code: 0 when files were read and nothing was found, 1 when something was found, 2 when the
// scan was started wrongly, had nothing to read, or could not read part of what it was given. A
// finding wins over an unread file: the exit code is then 1.

import fs from 'node:fs/promises';
import path from 'node:path';

/** The option, and the environment variable, that give the one published number. */
export const PUBLISHED_OPTION = '--published-number';
export const PUBLISHED_VARIABLE = 'PUBLISHED_DEMO_NUMBER';

const PHONE = 'phone number';
const CODE = 'digits that could be a pairing code';
export const WITHHELD = '[withheld]';

/** Takes the place of text that is allowed. It is neither a digit nor a separator. */
const BLANK = '\u0001';

/** Thrown for a wrong start. Its message is safe to print. */
export class UsageError extends Error {}

/*
 * The shapes
 */

/** Sequences that show a value to be an alphabet or a filler, not a random one. */
const SEQUENCE = /abcdefgh|01234567|12345678/i;

/** Bits for each character: how evenly a value uses the characters it has. */
function entropyOf(value) {
  const counts = new Map();
  for (const character of value) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / value.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

/** True for a value of letters and digits mixed as in a generated key, not as in a name. */
function looksRandom(value, bits) {
  return (
    /[0-9]/.test(value) &&
    /[A-Za-z]/.test(value) &&
    !SEQUENCE.test(value) &&
    entropyOf(value) >= bits
  );
}

/**
 * The secrets looked for everywhere: each a kind, a pattern, and, where the shape alone is not
 * enough, a test of the part in the first group. Every pattern has bounded repeats before its
 * last part, so a script of one long line is read in time linear to its length.
 */
const SECRETS = [
  { kind: 'private key', pattern: /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY/g },
  {
    // Two capitals and 32 hexadecimal characters: a telephony account, key, call or number.
    kind: 'platform identifier',
    pattern: /(?<![A-Za-z0-9])[A-Z]{2}[0-9a-f]{32}(?![A-Za-z0-9])/g,
  },
  {
    kind: 'API key',
    pattern: /(?<![A-Za-z0-9])(?:sk|rk|pk)[-_]([A-Za-z0-9_-]{20,})/g,
    accepts: (value) => looksRandom(value, 3),
  },
  {
    kind: 'API key',
    pattern:
      /(?<![A-Za-z0-9])(?:(?:AKIA|ASIA)[A-Z0-9]{16}|gh[oprsu]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|xox[a-z]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{35}|SG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,})/g,
  },
  {
    kind: 'signed token',
    pattern: /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  },
  {
    kind: 'credentials in an address',
    pattern: /:\/\/[^\s/?#@"'<>`:]{1,256}:([^\s/?#@"'<>`]{1,256})@/g,
    // The word that stands for a password in an example is none.
    accepts: (value) => !/^pass(?:word)?$/i.test(value),
  },
  {
    kind: 'authorization value',
    pattern: /\b(?:bearer|basic|digest)[ \t]{1,8}([A-Za-z0-9+/=._~-]{16,})/gi,
    accepts: (value) => looksRandom(value, 3),
  },
  {
    // A name such as sessionSecret, api_key or SOME_TOKEN, then `:` or `=`, then the value.
    kind: 'value of a secret',
    pattern:
      /(?:token|secret|passwd|password|passphrase|api[_-]?key|private[_-]?key|credential|signature|cookie|session)[A-Za-z0-9_-]{0,32}[\\"'`\]]{0,4}[ \t]{0,3}[:=][ \t]{0,3}[\\"'`]{0,3}([A-Za-z0-9+/=_~-]{16,})/gi,
    accepts: (value) => looksRandom(value, 3),
  },
  {
    kind: 'hexadecimal key',
    pattern: /(?<![A-Za-z0-9])([0-9a-f]{32,})(?![A-Za-z0-9])/gi,
    accepts: (value) => looksRandom(value, 3),
  },
  {
    kind: 'random value in quotes',
    pattern: /["'`]([A-Za-z0-9+/=_-]{32,})["'`]/g,
    accepts: (value) => /[a-z]/.test(value) && /[A-Z]/.test(value) && looksRandom(value, 4.2),
  },
];

/**
 * Hashes that are public and look random, passed over only where they stand in a line: as the
 * whole value of an `integrity` field, which a lock file has for each package, and as the commit
 * after `uses:`, where a workflow names an action. The same hash anywhere else is looked at like
 * any other text.
 */
const PUBLIC_HASHES = [
  /(?<="integrity":\s{0,4}")sha(?:1|256|384|512)-[A-Za-z0-9+/]{27,88}={0,2}(?=")/g,
  /(?<=^[\s-]{0,40}uses:\s{0,4}[\w./-]{1,128}@)[0-9a-f]{40}(?![\w])/g,
];

/** What may stand between two digits of one phone number. */
const GAP = '[ \\u00a0().\\u2010-\\u2015-]{0,3}';

/** The digits of a number, as written with or without separators. */
const spelled = (digits) => [...digits].join(GAP);

const PHONES = [
  // With its country code: a plus and 8 to 15 digits. A plus after a word or a bracket adds.
  new RegExp(`(?<![\\w)\\]])\\+${GAP}\\d(?:${GAP}\\d){7,14}(?!\\d)`, 'g'),
  // In a link that dials.
  /\btel:[+\d][\d ().-]{5,}/gi,
  // Ten digits written 3-3-4.
  /(?<![\w.+-])(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4}(?![\w-]|\.\d)/g,
  // An Indian mobile number: ten digits from 6 to 9 on, alone, as 5-5, or after 0 or 91.
  /(?<![\w.+-])(?:0|91[ -]?)?[6-9]\d{4}[ -]?\d{5}(?![\w-]|\.\d)/g,
];

/** A plus sign, also as an address or a script may write it. */
const PLUS = '(?:\\+|%2[Bb]|\\\\u002[Bb])';

/** The number reserved for tests of a platform, and the ten digits of those kept for fiction. */
const TEST_NUMBER = spelled('15005550006');
const FICTION = `${spelled('41555501')}${GAP}(?:\\d${GAP}\\d|xx)`;

/**
 * The numbers that are no finding: the reserved test numbers this repository uses, and the
 * published one, which is given to the scan. A digit beside one, or before it in the same number,
 * makes it another number.
 */
function allowedNumbers(published) {
  const full = [TEST_NUMBER, `1${GAP}${FICTION}`];
  if (published !== null) full.push(spelled(published));
  return [
    new RegExp(`(?<![\\w+]|\\d[ .-])${PLUS}?${GAP}(?:${full.join('|')})(?!\\d)`, 'g'),
    // Without its country code. After a plus the same digits are a number of another country.
    new RegExp(`(?<![\\w]|\\d[ .-]|\\+${GAP})${FICTION}(?!\\d)`, 'g'),
  ];
}

/** Digits in words, one after the other, as speech recognition may write a code. */
const DIGIT_WORDS =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine)(?:[\s,.-]{1,3}(?:zero|one|two|three|four|five|six|seven|eight|nine)){3,}\b/gi;

/** Four or more digits of any script, also when punctuation or JSON stands between them. */
const DIGIT_GROUP = /\p{Nd}(?:[\s"'\\,:;[\]{}()_/*#-]{0,8}\p{Nd}){3,}/gu;

/** Four or more single digits with dots between them. */
const DOTTED_DIGITS = /(?<![\p{Nd}.])\p{Nd}(?:\.\p{Nd}){3,}(?![\p{Nd}.])/gu;

/** A key or a code under its own name, however short. */
const NAMED_DIGITS =
  /["'](?:digits?|dtmf|keypad|code|pairing_?code|pin|otp)\\{0,3}["']\s{0,3}:\s{0,3}[[\\"']{0,4}[\p{Nd}*#]/giu;

/** A token the server's logger would have removed: 20 characters or more, letters and digits. */
const OPAQUE = /[A-Za-z0-9+=_-]{20,}/g;

/**
 * The numbers a log line may hold: the logger's own time, duration and port, the time a host puts
 * before a line, and the process number in a warning of the runtime itself.
 */
const LOG_NUMBERS = [
  /(?<=["']time\\{0,3}["']\s{0,3}:\s{0,3})1[6-9]\d{11}(?!\d)/g,
  /(?<=["']durationMs\\{0,3}["']\s{0,3}:\s{0,3})\d{1,9}(?!\d)/g,
  /(?<=["']port\\{0,3}["']\s{0,3}:\s{0,3})\d{1,5}(?!\d)/g,
  /(?<!\d)\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2}|(?!\d))/g,
  /(?<=\(node:)\d+(?=\))/g,
];

const blank = (text, pattern) => text.replace(pattern, (match) => BLANK.repeat(match.length));

function character(code) {
  // A control character would move the lines; nothing looked for holds one.
  return code < 0x20 || code > 0x10ffff ? ' ' : String.fromCodePoint(code);
}

/** The text with the escapes of a script, an address and a page written out. */
function decoded(text) {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (_, hex) => character(parseInt(hex, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => character(parseInt(hex, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => character(parseInt(hex, 16)))
    .replace(/%([2-7][0-9a-fA-F])/g, (_, hex) => character(parseInt(hex, 16)))
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_, hex) => character(parseInt(hex, 16)))
    .replace(/&#([0-9]{1,7});/g, (_, number) => character(Number(number)));
}

function holds(text, { pattern, accepts }) {
  for (const match of text.matchAll(pattern)) {
    if (accepts === undefined || accepts(match[1] ?? match[0])) return true;
  }
  return false;
}

/**
 * Makes the function that gives the kinds of what one line of text holds. `others` are shapes that
 * only one scan looks for, written like the secrets above.
 */
export function createFinder({ published, logs = false, others = [] }) {
  const allowed = allowedNumbers(published);

  function look(line, kinds) {
    for (const other of others) if (holds(line, other)) kinds.add(other.kind);
    const text = [...PUBLIC_HASHES, ...allowed].reduce(blank, line);
    for (const secret of SECRETS) if (holds(text, secret)) kinds.add(secret.kind);
    if (PHONES.some((pattern) => holds(text, { pattern }))) kinds.add(PHONE);
    if (!logs) return;
    if (holds(text, { pattern: OPAQUE, accepts: (value) => looksRandom(value, 0) })) {
      kinds.add('opaque token');
    }
    const other = LOG_NUMBERS.reduce(blank, text);
    if ([DIGIT_GROUP, DOTTED_DIGITS, DIGIT_WORDS].some((pattern) => holds(other, { pattern }))) {
      kinds.add(CODE);
    }
    if (holds(other, { pattern: NAMED_DIGITS })) kinds.add('keypad digits under their own name');
  }

  return (line) => {
    const kinds = new Set();
    look(line, kinds);
    const written = decoded(line);
    if (written !== line) look(written, kinds);
    return kinds;
  };
}

/*
 * Files
 */

const ENVIRONMENT_FILE = /^\.env(?:\..+)?$/i;
const KEY_FILE = /^(?:.+\.(?:pem|key|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519))$/i;

/** Why a file may not be there at all, or null. Such a file is a finding and is not opened. */
export function forbiddenFile(name) {
  if (ENVIRONMENT_FILE.test(name) && name.toLowerCase() !== '.env.example') {
    return 'environment file';
  }
  return KEY_FILE.test(name) ? 'key file' : null;
}

/** The first bytes of the compressed formats. What is in such a file cannot be searched. */
const COMPRESSED = ['1f8b', '504b0304', '28b52ffd', '425a68', 'fd377a585a00'];

/** The lines of a file, or null when the file cannot be searched. */
export function linesOf(bytes) {
  const start = bytes.subarray(0, 6).toString('hex');
  if (COMPRESSED.some((magic) => start.startsWith(magic))) return null;
  // Without its zero bytes, text of two bytes for each character reads as plain text.
  const text = bytes.toString('utf8').replaceAll('\0', '');
  return text.split(/\r\n|\n|\r/);
}

/** A path, as its parts, in a form that is safe to print, and the kinds of what it holds. */
export function safeLabel(parts, findName) {
  const kinds = new Set();
  const shown = parts.map((part) => {
    const found = findName(part);
    for (const kind of found) kinds.add(kind);
    return found.size > 0 ? WITHHELD : part.replace(/\p{Cc}/gu, '?');
  });
  const label = shown.join('/');
  // What only the whole path holds cannot be cut out of it.
  if (kinds.size > 0 || findName(label).size === 0) return { label, kinds };
  return { label: WITHHELD, kinds: findName(label) };
}

/** A number with its noun, for a summary. */
export const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

/** Every file below a folder, sorted, and what is neither a file nor a folder. */
export async function filesBelow(folder) {
  const files = [];
  const others = [];
  const entries = await fs.readdir(folder, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const entry of entries) {
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) {
      const below = await filesBelow(full);
      files.push(...below.files);
      others.push(...below.others);
    } else if (entry.isFile()) files.push(full);
    else others.push(full);
  }
  return { files, others };
}

/*
 * Starting and reporting
 */

/** The number as digits, from the form `+` and 8 to 15 digits with or without separators. */
function publishedNumber(value) {
  const text = value.trim();
  const digits = text.replace(/[ ().-]/g, '');
  if (!/^\+[1-9]\d{7,14}$/.test(digits)) {
    throw new UsageError(
      `The published number must be in international form: a plus sign and 8 to 15 digits.`,
    );
  }
  return digits.slice(1);
}

/** Reads the paths and the published number a scan was started with. */
export function readArguments(argv, environment) {
  const paths = [];
  let given = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === PUBLISHED_OPTION || argument.startsWith(`${PUBLISHED_OPTION}=`)) {
      if (given !== null) throw new UsageError('There is only one published number.');
      const inline = argument.slice(PUBLISHED_OPTION.length + 1);
      if (argument === PUBLISHED_OPTION) index += 1;
      given = argument === PUBLISHED_OPTION ? (argv[index] ?? '') : inline;
    } else if (argument.startsWith('-')) {
      throw new UsageError('An option is not known.');
    } else {
      paths.push(argument);
    }
  }
  const variable = environment[PUBLISHED_VARIABLE];
  if (given === null && variable !== undefined && variable !== '') given = variable;
  return { paths, published: given === null ? null : publishedNumber(given) };
}

/** Searches the files, prints each finding and a summary, and sets the exit code. */
export async function scan({ root, files, unread = [], published, logs = false }) {
  const find = createFinder({ published, logs });
  const findName = createFinder({ published, logs: false });

  function labelOf(file) {
    const relative = path.relative(root, file);
    const outside = relative === '' || relative.startsWith('..') || path.isAbsolute(relative);
    return safeLabel((outside ? file : relative).split(path.sep), findName);
  }

  let read = 0;
  let lineCount = 0;
  let characters = 0;
  let found = 0;
  let notRead = 0;
  const report = (label, line, kind) => {
    found += 1;
    console.log(line === null ? `${label}: ${kind}` : `${label}:${line}: ${kind}`);
  };
  const skip = (label) => {
    notRead += 1;
    console.error(`${label}: could not be read`);
  };

  for (const file of unread) skip(labelOf(file).label);
  for (const file of files) {
    const { label, kinds } = labelOf(file);
    for (const kind of kinds) report(label, null, `${kind} in the name`);
    const forbidden = forbiddenFile(path.basename(file));
    if (forbidden !== null) {
      report(label, null, forbidden);
      continue;
    }
    let lines = null;
    try {
      lines = linesOf(await fs.readFile(file));
    } catch {
      // Reported below, without the system's message.
    }
    if (lines === null) {
      skip(label);
      continue;
    }
    read += 1;
    lines.forEach((line, index) => {
      if (line === '') return;
      lineCount += 1;
      characters += line.length;
      for (const kind of find(line)) report(label, index + 1, kind);
    });
  }

  if (found === 0 && characters === 0) {
    console.error('Nothing to scan: no file with any text was read.');
    process.exitCode = 2;
    return;
  }
  const rest = notRead === 0 ? '' : `, ${count(notRead, 'file')} not read`;
  console.log(
    `Scanned ${count(read, 'file')}, ${count(lineCount, 'line')}${rest}: ${found} found.`,
  );
  if (found > 0) process.exitCode = 1;
  else if (notRead > 0) process.exitCode = 2;
}

/** Runs a scan. A wrong start is said in words; any other failure is said without its details. */
export async function run(usage, main) {
  try {
    await main(readArguments(process.argv.slice(2), process.env));
  } catch (error) {
    const known = error instanceof UsageError;
    console.error(known ? error.message : 'The scan failed before it had read everything.');
    if (known) console.error(`Usage: ${usage}`);
    process.exitCode = 2;
  }
}
