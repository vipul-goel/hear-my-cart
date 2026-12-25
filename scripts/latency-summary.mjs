// Turns the latency lines of the server's log into figures: for each of the two measurements, the
// sample size, the median and the slowest, in milliseconds.
//
// Usage: node scripts/latency-summary.mjs [file ...]
//
// HELP below says what is read and what the exit code means. Nothing of a log is ever printed:
// only the figures, a count, and the name of a file that cannot be read.

import { readFile } from 'node:fs/promises';

const HELP = `Usage: node scripts/latency-summary.mjs [file ...]

Reads server log lines from the files given, or from standard input when none is given, and
reports for each of the two latency measurements the sample size, the median and the slowest, in
milliseconds. With an even sample size the median is the mean of the two middle values.

A latency line is a JSON object with "msg" (or "message") equal to "latency", "measure" equal to
"reply" or "correction", and "durationMs", a whole number that is not negative. These forms are
read, one measurement to a line of input:
  - the object alone on the line, as the server writes it;
  - the object after other text, such as a log host's time stamp, or between two pieces of text
    of which the second holds no closing brace;
  - the object inside another JSON object, as a field or as a string that holds it.
Other lines are passed over. A line that names a "measure" field or the message "latency" but
gives no measurement (cut off, broken over two lines, fields taken apart, or holding more than
one) is counted as one that could not be read. A line cut off before either name cannot be told
from any other line. Every line read counts: the same line given twice is two measurements. The
number of latency lines that are the same as an earlier one (the same measure, duration and time,
over all inputs, whatever text is around them) is printed too: they may be one measurement read
twice, so give each file and each period once.

Exit code: 0 when at least one measure has a sample, 1 when neither has one, 2 for wrong use or a
file that cannot be read.`;

const MEASURES = [
  {
    name: 'reply',
    meaning: `from the final caller prompt to the first text the server sends in answer. Every
final prompt outside a pause is included, those with a fixed answer too, so its median is not the
time of the language model. A prompt that gets no answer of its own, such as one that a newer
prompt overtakes, gives no time.`,
  },
  {
    name: 'correction',
    meaning: `from the register's verified change to the text that tells of it. It holds the
window in which register updates are gathered (750 ms by default). The time starts when the server
settles the request as verified, so if the register's update is late to reach the server, that
wait is not in the figure.`,
  },
];

const LIMITS = `Both are taken in the server and are not what is heard on the phone. Calls typed at a
terminal are not measured. The sample size counts measurements, not calls.`;

/** How deep an object is searched for a latency line held inside it. */
const MOST_DEPTH = 4;
/** How many opening braces of one text are tried as the start of its object. */
const MOST_STARTS = 32;

/** A line that was meant to be a latency line: a `measure` field, or the message `latency`. */
const NAMES_A_LATENCY =
  /\bmeasure\\*["']?\s*[:=]|\b(?:msg|message)\\*["']?\s*[:=]\s*\\*["']?latency\b/;

/**
 * The JSON object in a text, alone or with other text around it; null when there is none, and when
 * the text around it names a latency too: then the line holds more than the object, and taking the
 * object would lose the rest without a word.
 */
function objectIn(text) {
  const end = text.lastIndexOf('}');
  let start = text.indexOf('{');
  for (let tries = 0; tries < MOST_STARTS && start !== -1 && start < end; tries += 1) {
    try {
      const value = JSON.parse(text.slice(start, end + 1));
      const rest = `${text.slice(0, start)}\n${text.slice(end + 1)}`;
      return NAMES_A_LATENCY.test(rest) ? null : value;
    } catch {
      start = text.indexOf('{', start + 1);
    }
  }
  return null;
}

function isLatencyRecord(value) {
  return (
    (value.msg === 'latency' || value.message === 'latency') &&
    MEASURES.some(({ name }) => name === value.measure) &&
    Number.isSafeInteger(value.durationMs) &&
    value.durationMs >= 0
  );
}

/** Adds to `found` every latency record in a value: itself, a field, or a string that holds one. */
function collect(value, depth, found) {
  if (depth > MOST_DEPTH) return;
  if (typeof value === 'string') {
    const inner = objectIn(value);
    if (inner !== null) collect(inner, depth + 1, found);
    return;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  if (isLatencyRecord(value)) {
    found.push(value);
    return;
  }
  for (const child of Object.values(value)) collect(child, depth + 1, found);
}

/**
 * The one measurement of a line of input, or null. A host may give a line's object twice, as text
 * and as fields: copies that agree are one measurement, and ones that differ are none.
 */
function measurementOf(line) {
  const found = [];
  collect(line, 0, found);
  const [first] = found;
  if (first === undefined) return null;
  const agree = found.every(
    (other) => other.measure === first.measure && other.durationMs === first.durationMs,
  );
  return agree ? (found.find((copy) => copy.time !== undefined) ?? first) : null;
}

/** What tells one measurement from another: its own fields, not the text a host puts around it. */
function identityOf({ measure, durationMs, time }) {
  return JSON.stringify([measure, durationMs, time ?? null]);
}

function median(sorted) {
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

async function readStandardInput() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

/** The text of every input, or null when one cannot be read; then what was wrong has been said. */
async function readInputs(files) {
  const texts = [];
  for (const file of files.length === 0 ? [null] : files) {
    try {
      texts.push(file === null ? await readStandardInput() : await readFile(file, 'utf8'));
    } catch (error) {
      const name = file ?? 'standard input';
      console.error(`Cannot read ${name} (${error.code ?? 'unknown error'}).`);
      return null;
    }
  }
  return texts;
}

async function main() {
  const given = process.argv.slice(2);
  if (given.includes('--help') || given.includes('-h')) {
    console.log(HELP);
    return;
  }
  if (given.some((argument) => argument.startsWith('-'))) {
    console.error('Unknown option.\n');
    console.error(HELP);
    process.exitCode = 2;
    return;
  }

  const texts = await readInputs(given);
  if (texts === null) {
    process.exitCode = 2;
    return;
  }

  const samples = new Map(MEASURES.map(({ name }) => [name, []]));
  const seen = new Set();
  let repeated = 0;
  let unread = 0;
  for (const text of texts) {
    for (const line of text.split('\n')) {
      const measurement = measurementOf(line);
      if (measurement !== null) {
        samples.get(measurement.measure).push(measurement.durationMs);
        const identity = identityOf(measurement);
        if (seen.has(identity)) repeated += 1;
        else seen.add(identity);
      } else if (NAMES_A_LATENCY.test(line)) unread += 1;
    }
  }

  console.log('Latency measured in the server, in milliseconds.');
  let total = 0;
  for (const { name, meaning } of MEASURES) {
    const sorted = samples.get(name).sort((first, second) => first - second);
    total += sorted.length;
    console.log(`\n${name}: ${meaning}`);
    console.log(`  sample size: ${sorted.length}`);
    if (sorted.length === 0) {
      console.log('  no sample, so no median and no slowest');
    } else {
      console.log(`  median: ${median(sorted)} ms`);
      console.log(`  slowest: ${sorted[sorted.length - 1]} ms`);
    }
  }
  console.log(`\nLatency lines that are the same as an earlier one: ${repeated}`);
  if (repeated > 0) {
    console.log('These may be one measurement read twice: give each file and each period once.');
  }
  console.log(`\n${LIMITS}`);
  console.log(`\nLines that named a latency but could not be read: ${unread}`);
  if (total === 0) process.exitCode = 1;
}

await main();
