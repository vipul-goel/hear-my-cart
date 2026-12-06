// Compares intent providers on a fixed set of scripted caller utterances: how often each returns
// the intent that is right, and how long each reply takes. The result is a report per model.
//
// Usage: node scripts/model-compare.mjs --provider fake|anthropic [options]
//
// Options:
//   --provider fake|anthropic  Required. `fake` scripts every utterance with its expected intent
//                              and contacts nothing: it proves the harness (fixture, context
//                              building, reference mapping, comparison, percentile arithmetic),
//                              not a language model. `anthropic` is the live provider.
//   --models <id,id,...>       Live only. The model IDs to compare. Default: the three candidates
//                              of the technical specification, claude-haiku-5-5, claude-sonnet-5-5
//                              and claude-opus-5-5.
//   --utterances <path>        The utterance set. Default: fixtures/utterances.json, found from
//                              this script's own location.
//   --timeout-ms <n>           The model timeout, 100 to 60000. Default 3000.
//   --confirm-spend            Required for the live provider. A live run sends one billable
//                              request per utterance per model.
//   --json                     Print the report as JSON instead of text.
//   --help                     Print this usage and exit.
//
// The live run needs a key in the process environment as AI_API_KEY. It is read only from there,
// handed only to the server's own configuration loader and never printed. The script refuses a
// live run, with nothing sent, unless --confirm-spend is given and the key is present, and it
// prints how many requests it will send before the first one. Requests go one at a time, never in
// parallel, so that response times are comparable. The live provider is used as the server uses
// it, unchanged.
//
// How an answer is judged: every entry goes through the server's context builder, so the provider
// sees candidate references (r1, r2, ...) and never a SKU. A reply is correct when its intent,
// with each reference mapped back to its SKU, equals the entry's expected intent or one of its
// alsoAccepted intents. A typed failure (timeout, invalid, refused, unavailable) is counted under
// its class and is never correct.
//
// Response time is wall-clock milliseconds from the call to `propose` until it settles, rounded
// to whole milliseconds, for every request including failed ones. Percentiles use the nearest-rank
// method: for n sorted times, the p-th percentile is the value at rank ceil(p / 100 * n), counting
// from 1. The slowest time is the largest.
//
// The report prints entry IDs, intent kinds and numbers only: never a key and never a reply's text.
//
// Exit codes: 0 when the run completed (for the fake provider: and every entry was correct); 1 when
// the utterance set is invalid, the harness fails, or an entry is wrong under the fake provider;
// 2 for bad usage or a refused live run.

import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { tsImport } from 'tsx/esm/api';

const SCRIPT_URL = import.meta.url;
const ROOT = path.resolve(path.dirname(fileURLToPath(SCRIPT_URL)), '..');
const DEFAULT_UTTERANCES = path.join(ROOT, 'fixtures', 'utterances.json');
const CATALOG_FILE = path.join(ROOT, 'fixtures', 'basket.json');

const PROVIDERS = ['fake', 'anthropic'];
const DEFAULT_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
// The same shape the server's configuration accepts for a model ID.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const AT_SIGN = String.fromCharCode(64);
const DEFAULT_TIMEOUT_MS = 3000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;

const FIXTURE_VERSION = 1;
const CATEGORIES = [
  'item-question',
  'bill-question',
  'watch-and-alerts',
  'change-request',
  'review-request',
  'control',
  'follow-up',
  'ambiguous',
  'unsupported',
];
const ENTRY_KEYS = [
  'id',
  'category',
  'utterance',
  'candidates',
  'recentTurns',
  'pendingClarification',
  'expected',
  'alsoAccepted',
  'note',
];
const SPEAKERS = ['caller', 'service'];
const PENDING_KINDS = ['whichItem', 'howManyRemain'];
const ID_PATTERN = /^[a-z]+(?:-[a-z]+)*$/;
const LONG_DIGIT_RUN = /\d{4,}/;
const MAX_NOTE_LENGTH = 200;

const FAKE_NOTE =
  'This run uses the scripted fake provider, so it tests the harness and says nothing about any language model.';

const USAGE = `Usage: node scripts/model-compare.mjs --provider fake|anthropic [options]

Options:
  --provider fake|anthropic  Required. The fake provider contacts nothing and tests the harness.
  --models <id,id,...>       Live only. Model IDs to compare. Default: ${DEFAULT_MODELS.join(', ')}.
  --utterances <path>        The utterance set. Default: fixtures/utterances.json.
  --timeout-ms <n>           The model timeout, ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}. Default ${DEFAULT_TIMEOUT_MS}.
  --confirm-spend            Required for the live provider: it sends billable requests.
  --json                     Print the report as JSON.
  --help                     Print this text.

The live provider also needs a key in the AI_API_KEY environment variable.
Exit codes: 0 completed, 1 invalid utterance set or harness error or a wrong fake answer, 2 usage.
`;

class UsageError extends Error {}
class FixtureError extends Error {
  constructor(problems) {
    super('The utterance set is invalid.');
    this.problems = problems;
  }
}

const VALUE_OPTIONS = ['--provider', '--models', '--utterances', '--timeout-ms'];
const FLAG_OPTIONS = ['--confirm-spend', '--json', '--help'];

/** Reads the command line. Throws a UsageError for anything unknown, repeated or missing. */
function parseArguments(argv) {
  const values = new Map();
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const equals = argument.startsWith('--') ? argument.indexOf('=') : -1;
    const name = equals === -1 ? argument : argument.slice(0, equals);
    if (FLAG_OPTIONS.includes(name)) {
      if (equals !== -1) throw new UsageError(`${name} takes no value.`);
      if (flags.has(name)) throw new UsageError(`${name} is given twice.`);
      flags.add(name);
    } else if (VALUE_OPTIONS.includes(name)) {
      if (values.has(name)) throw new UsageError(`${name} is given twice.`);
      let value;
      if (equals !== -1) {
        value = argument.slice(equals + 1);
      } else {
        index += 1;
        value = argv[index];
      }
      if (value === undefined || value === '') throw new UsageError(`${name} needs a value.`);
      values.set(name, value);
    } else {
      throw new UsageError(
        name.startsWith('--') ? `Unknown option ${name}.` : `Unexpected argument ${name}.`,
      );
    }
  }
  return { values, flags };
}

/** The checked options. Throws a UsageError for a bad combination or value. */
function readOptions({ values, flags }) {
  const provider = values.get('--provider');
  if (provider === undefined) throw new UsageError('--provider is required.');
  if (!PROVIDERS.includes(provider)) {
    throw new UsageError(`--provider must be one of ${PROVIDERS.join(', ')}.`);
  }
  const live = provider !== 'fake';
  if (!live && values.has('--models'))
    throw new UsageError('--models applies to the live provider only.');
  if (!live && flags.has('--confirm-spend')) {
    throw new UsageError('--confirm-spend applies to the live provider only.');
  }

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  if (values.has('--timeout-ms')) {
    const text = values.get('--timeout-ms');
    timeoutMs = Number(text);
    if (!/^\d+$/.test(text) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
      throw new UsageError(
        `--timeout-ms must be a whole number from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}.`,
      );
    }
  }

  let models = ['fake'];
  if (live) {
    const listed = values.has('--models')
      ? values
          .get('--models')
          .split(',')
          .map((model) => model.trim())
      : DEFAULT_MODELS;
    models = [...new Set(listed)];
    if (models.length === 0 || models.some((model) => !MODEL_ID.test(model))) {
      throw new UsageError('--models must be a comma-separated list of model IDs.');
    }
  }

  return {
    provider,
    live,
    models,
    timeoutMs,
    confirmSpend: flags.has('--confirm-spend'),
    json: flags.has('--json'),
    utterancesFile: values.has('--utterances')
      ? path.resolve(process.cwd(), values.get('--utterances'))
      : DEFAULT_UTTERANCES,
  };
}

// ---------------------------------------------------------------------------------------------
// The server's own modules, loaded through the programmatic API of tsx.

async function loadServerModules() {
  const load = (specifier) => tsImport(specifier, SCRIPT_URL);
  const contracts = await load('../packages/contracts/src/index.ts');
  const ai = await load('../apps/server/src/ai/index.ts');
  const proposal = await load('../apps/server/src/ai/proposal/index.ts');
  const config = await load('../apps/server/src/config/index.ts');
  const logging = await load('../apps/server/src/logging/index.ts');
  return {
    IntentSchema: contracts.IntentSchema,
    INTENT_FAILURES: contracts.INTENT_FAILURES,
    buildIntentContext: ai.buildIntentContext,
    createFakeIntentProvider: ai.createFakeIntentProvider,
    createIntentProvider: ai.createIntentProvider,
    MAX_CANDIDATES: ai.MAX_CANDIDATES,
    MAX_RECENT_TURNS: ai.MAX_RECENT_TURNS,
    MAX_TURN_LENGTH: ai.MAX_TURN_LENGTH,
    MAX_UTTERANCE_LENGTH: ai.MAX_UTTERANCE_LENGTH,
    meetsKindRequirements: proposal.meetsKindRequirements,
    validateIntent: proposal.validateIntent,
    loadConfig: config.loadConfig,
    formatConfigIssues: config.formatConfigIssues,
    createLogger: logging.createLogger,
  };
}

// ---------------------------------------------------------------------------------------------
// The utterance set.

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const normalise = (text) => text.trim().replace(/\s+/g, ' ');

/** The catalog's products by SKU, from the demo catalog. */
async function readCatalog() {
  const parsed = JSON.parse(await fs.readFile(CATALOG_FILE, 'utf8'));
  return new Map(parsed.catalog.map((product) => [product.sku, product.name]));
}

function canonical(intent) {
  const sorted = Object.entries(intent).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(sorted));
}

/** Why a SKU-form intent is not a valid one for these candidates, or null when it is. */
function intentProblem(intent, built, skuToRef, catalog, server) {
  if (!isRecord(intent)) return 'is not an object';
  const mapped = { ...intent };
  if ('ref' in mapped) {
    if (typeof mapped.ref !== 'string') return 'has a ref that is not a SKU';
    if (!catalog.has(mapped.ref)) return `names the unknown sku "${mapped.ref}"`;
    const ref = skuToRef.get(mapped.ref);
    if (ref === undefined) return `names sku "${mapped.ref}", which is not one of the candidates`;
    mapped.ref = ref;
  }
  const parsed = server.IntentSchema.safeParse(mapped);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join('.') || 'intent'}: ${issue.message}`,
    );
    return `is not a valid intent (${issues.join('; ')})`;
  }
  if (!server.meetsKindRequirements(parsed.data)) {
    return 'breaks the rules of its kind (an item question needs an item; a total has none)';
  }
  if (!server.validateIntent(mapped, built.context).ok) {
    return 'is refused by the same check that judges a provider reply';
  }
  return null;
}

function checkTurn(turn, number, server, add) {
  const where = `recentTurns[${number}]`;
  if (!isRecord(turn)) return add(`${where} is not an object`);
  for (const key of Object.keys(turn)) {
    if (key !== 'speaker' && key !== 'text') add(`${where} has the unknown key "${key}"`);
  }
  if (!SPEAKERS.includes(turn.speaker)) add(`${where}.speaker must be caller or service`);
  if (!isText(turn.text)) add(`${where}.text must be a non-empty string`);
  else if (turn.text.length > server.MAX_TURN_LENGTH) {
    add(`${where}.text is longer than ${server.MAX_TURN_LENGTH} characters`);
  }
  return undefined;
}

/**
 * Checks one entry and returns it in the form the run uses. Problems are pushed onto `problems`,
 * each naming the entry.
 */
function checkEntry(entry, index, seenIds, catalog, server, problems) {
  const name = isRecord(entry) && typeof entry.id === 'string' ? entry.id : `entry ${index + 1}`;
  const found = [];
  const add = (text) => found.push(text);
  const finish = () => {
    for (const text of found) problems.push(`${name}: ${text}`);
    return found.length === 0;
  };

  if (!isRecord(entry)) {
    add('is not an object');
    finish();
    return null;
  }
  for (const key of Object.keys(entry)) {
    if (!ENTRY_KEYS.includes(key)) add(`has the unknown key "${key}"`);
  }
  for (const key of ['id', 'category', 'utterance', 'candidates', 'expected']) {
    if (!(key in entry)) add(`is missing "${key}"`);
  }

  if ('id' in entry) {
    if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id)) {
      add('id must be lower-case words joined by hyphens');
    } else if (seenIds.has(entry.id)) {
      add('repeats an id used by an earlier entry');
    } else {
      seenIds.add(entry.id);
    }
  }
  if ('category' in entry && !CATEGORIES.includes(entry.category)) {
    add(`category must be one of ${CATEGORIES.join(', ')}`);
  }
  if ('utterance' in entry) {
    if (!isText(entry.utterance)) add('utterance must be a non-empty string');
    else if (entry.utterance.length > server.MAX_UTTERANCE_LENGTH) {
      add(`utterance is longer than ${server.MAX_UTTERANCE_LENGTH} characters`);
    }
  }
  if ('note' in entry && (!isText(entry.note) || entry.note.length > MAX_NOTE_LENGTH)) {
    add(`note must be one plain sentence of at most ${MAX_NOTE_LENGTH} characters`);
  }

  // Candidates, in the order they are offered.
  const candidates = [];
  if ('candidates' in entry) {
    if (!Array.isArray(entry.candidates) || entry.candidates.length === 0) {
      add('candidates must be a non-empty list of SKUs');
    } else if (entry.candidates.length > server.MAX_CANDIDATES) {
      add(`candidates holds more than ${server.MAX_CANDIDATES} SKUs`);
    } else {
      for (const sku of entry.candidates) {
        if (typeof sku !== 'string' || !catalog.has(sku)) {
          add(`candidates names the unknown sku "${String(sku)}"`);
        } else if (candidates.includes(sku)) {
          add(`candidates lists "${sku}" twice`);
        } else {
          candidates.push(sku);
        }
      }
    }
  }

  let recentTurns = [];
  if ('recentTurns' in entry) {
    if (!Array.isArray(entry.recentTurns) || entry.recentTurns.length > server.MAX_RECENT_TURNS) {
      add(`recentTurns must be a list of at most ${server.MAX_RECENT_TURNS} turns`);
    } else {
      entry.recentTurns.forEach((turn, number) => checkTurn(turn, number, server, add));
      recentTurns = entry.recentTurns;
    }
  }

  let pending = null;
  if ('pendingClarification' in entry) {
    const value = entry.pendingClarification;
    if (!isRecord(value)) {
      add('pendingClarification must be an object');
    } else {
      for (const key of Object.keys(value)) {
        if (key !== 'kind' && key !== 'candidates') {
          add(`pendingClarification has the unknown key "${key}"`);
        }
      }
      if (!PENDING_KINDS.includes(value.kind)) {
        add(`pendingClarification.kind must be one of ${PENDING_KINDS.join(', ')}`);
      }
      if (
        !Array.isArray(value.candidates) ||
        value.candidates.length === 0 ||
        value.candidates.some((sku) => !candidates.includes(sku))
      ) {
        add("pendingClarification.candidates must be SKUs from this entry's candidates");
      } else {
        pending = { kind: value.kind, keys: value.candidates };
      }
    }
  }

  // Plain text stays clear of what the redaction would change or the project keeps out.
  const texts = [entry.utterance, entry.note, ...recentTurns.map((turn) => turn?.text)];
  for (const text of texts) {
    if (typeof text === 'string' && (LONG_DIGIT_RUN.test(text) || text.includes(AT_SIGN))) {
      add('holds a run of four or more digits or an at sign');
    }
  }

  if (found.length > 0 || candidates.length === 0) {
    finish();
    return null;
  }

  // The context the provider will see, built the way the server builds it.
  const buildFor = () =>
    server.buildIntentContext({
      utterance: entry.utterance,
      candidates: candidates.map((sku) => ({ key: sku, label: catalog.get(sku) })),
      recentTurns,
      pendingClarification: pending,
    });
  const built = buildFor();
  const { context } = built;
  if (context.utterance !== normalise(entry.utterance)) {
    add('utterance would be changed by the redaction before it reaches the model');
  }
  if (
    context.recentTurns.length !== recentTurns.length ||
    context.recentTurns.some((turn, number) => turn.text !== normalise(recentTurns[number].text))
  ) {
    add('a recent turn would be changed by the redaction before it reaches the model');
  }
  const skuToRef = new Map(candidates.map((sku, number) => [sku, context.candidates[number].ref]));

  const expected = entry.expected;
  const accepted = [];
  const expectedProblem = intentProblem(expected, built, skuToRef, catalog, server);
  if (expectedProblem !== null) add(`expected ${expectedProblem}`);
  else accepted.push(canonical(expected));

  if ('alsoAccepted' in entry) {
    if (!Array.isArray(entry.alsoAccepted) || entry.alsoAccepted.length === 0) {
      add('alsoAccepted must be a non-empty list of intents');
    } else {
      entry.alsoAccepted.forEach((intent, number) => {
        const problem = intentProblem(intent, built, skuToRef, catalog, server);
        if (problem !== null) add(`alsoAccepted[${number}] ${problem}`);
        else if (accepted.includes(canonical(intent))) {
          add(`alsoAccepted[${number}] repeats an intent that already counts`);
        } else accepted.push(canonical(intent));
      });
    }
  }

  if (entry.category === 'ambiguous' && expected?.kind !== 'clarify') {
    add('is in category ambiguous, so its expected intent must be clarify');
  }
  if (entry.category === 'unsupported' && expected?.kind !== 'unsupported') {
    add('is in category unsupported, so its expected intent must be unsupported');
  }

  if (!finish()) return null;
  return {
    id: entry.id,
    category: entry.category,
    expectedKind: expected.kind,
    expected,
    candidates,
    accepted: new Set(accepted),
    buildFor,
  };
}

/** Reads and checks the utterance set. Throws a FixtureError naming every entry at fault. */
async function loadEntries(file, catalog, server) {
  let text;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch {
    throw new FixtureError([`Cannot read the utterance set at ${file}.`]);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new FixtureError([`The utterance set is not valid JSON: ${error.message}`]);
  }

  const problems = [];
  if (!isRecord(parsed)) throw new FixtureError(['The utterance set must be a JSON object.']);
  for (const key of Object.keys(parsed)) {
    if (key !== 'version' && key !== 'utterances')
      problems.push(`The top level has the unknown key "${key}".`);
  }
  if (parsed.version !== FIXTURE_VERSION) problems.push(`"version" must be ${FIXTURE_VERSION}.`);
  if (!Array.isArray(parsed.utterances) || parsed.utterances.length === 0) {
    problems.push('"utterances" must be a non-empty list.');
    throw new FixtureError(problems);
  }

  const seenIds = new Set();
  const entries = [];
  parsed.utterances.forEach((entry, index) => {
    const checked = checkEntry(entry, index, seenIds, catalog, server, problems);
    if (checked !== null) entries.push(checked);
  });
  if (problems.length > 0) throw new FixtureError(problems);
  return entries;
}

// ---------------------------------------------------------------------------------------------
// Running and judging.

/** Rewrites each reference of an intent as a SKU, or returns null when the reference is unknown. */
function toSkuIntent(intent, keyFor) {
  if (!('ref' in intent)) return { ...intent };
  const sku = keyFor(intent.ref);
  return sku === undefined ? null : { ...intent, ref: sku };
}

/** The expected intent with its SKU written as the reference of this request. */
function toRefIntent(entry, context) {
  if (!('ref' in entry.expected)) return { ...entry.expected };
  const position = entry.candidates.indexOf(entry.expected.ref);
  return { ...entry.expected, ref: context.candidates[position].ref };
}

function describeWrong(entry, proposal) {
  if (!proposal.ok) return `failure ${proposal.failure}`;
  return proposal.intent.kind === entry.expectedKind
    ? `${proposal.intent.kind} (different item or value)`
    : proposal.intent.kind;
}

function nearestRank(sorted, percent) {
  const rank = Math.max(1, Math.ceil((percent * sorted.length) / 100));
  return sorted[rank - 1];
}

const percentage = (part, whole) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);

function summarise(model, results, server) {
  const failures = Object.fromEntries(server.INTENT_FAILURES.map((failure) => [failure, 0]));
  const byCategory = new Map(CATEGORIES.map((category) => [category, { entries: 0, correct: 0 }]));
  const wrong = [];
  let correct = 0;
  for (const result of results) {
    const group = byCategory.get(result.entry.category);
    group.entries += 1;
    if (result.correct) {
      correct += 1;
      group.correct += 1;
    } else {
      wrong.push({
        id: result.entry.id,
        expected: result.entry.expectedKind,
        returned: describeWrong(result.entry, result.proposal),
      });
    }
    if (!result.proposal.ok) failures[result.proposal.failure] += 1;
  }
  const times = results.map((result) => result.ms).sort((a, b) => a - b);
  return {
    model,
    entries: results.length,
    correct,
    accuracyPercent: percentage(correct, results.length),
    failures,
    categories: [...byCategory]
      .filter(([, group]) => group.entries > 0)
      .map(([category, group]) => ({
        category,
        entries: group.entries,
        correct: group.correct,
        accuracyPercent: percentage(group.correct, group.entries),
      })),
    responseMs: {
      p50: nearestRank(times, 50),
      p90: nearestRank(times, 90),
      p95: nearestRank(times, 95),
      slowest: times[times.length - 1],
    },
    wrong,
  };
}

/** Runs every entry through one provider, one request at a time. */
async function runEntries(entries, provider, fake) {
  const results = [];
  for (const entry of entries) {
    const built = entry.buildFor();
    if (fake !== null) {
      fake.clearScript();
      fake.script(built.context.utterance, {
        kind: 'intent',
        intent: toRefIntent(entry, built.context),
      });
    }
    const signal = new AbortController().signal;
    const started = performance.now();
    const proposal = await provider.propose(built.context, signal);
    const ms = Math.round(performance.now() - started);
    let correct = false;
    if (proposal.ok) {
      const returned = toSkuIntent(proposal.intent, built.keyFor);
      correct = returned !== null && entry.accepted.has(canonical(returned));
    }
    results.push({ entry, proposal, ms, correct });
  }
  if (fake !== null) fake.clearScript();
  return results;
}

// ---------------------------------------------------------------------------------------------
// Output.

function renderText(report) {
  const lines = [];
  if (report.note !== null) lines.push(report.note, '');
  lines.push(
    `Utterance set: ${report.entries} ${report.entries === 1 ? 'entry' : 'entries'}. ` +
      `Providers compared: ${report.models.length}. Percentiles: nearest rank.`,
  );
  for (const model of report.models) {
    const failureText = Object.entries(model.failures)
      .map(([failure, count]) => `${failure} ${count}`)
      .join(', ');
    lines.push(
      '',
      `Model: ${model.model}`,
      `  Entries: ${model.entries}  Correct: ${model.correct}  Accuracy: ${model.accuracyPercent.toFixed(1)}%`,
      `  Failures: ${failureText}`,
      `  Response time (ms): p50 ${model.responseMs.p50}  p90 ${model.responseMs.p90}  p95 ${model.responseMs.p95}  slowest ${model.responseMs.slowest}`,
      '  Accuracy by category:',
    );
    for (const group of model.categories) {
      lines.push(
        `    ${group.category}: ${group.correct} of ${group.entries} (${group.accuracyPercent.toFixed(1)}%)`,
      );
    }
    if (model.wrong.length === 0) {
      lines.push('  Wrong entries: none');
    } else {
      lines.push('  Wrong entries:');
      for (const item of model.wrong) {
        lines.push(`    ${item.id}: expected ${item.expected}, returned ${item.returned}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------------------------
// The run.

/** Text that must never be printed: the key, when there is one. */
let secretText = null;
const scrub = (text) => (secretText === null ? text : text.split(secretText).join('[key]'));

const clock = { now: () => Date.now() };
const scheduler = {
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return {
      cancel() {
        clearTimeout(timer);
      },
    };
  },
};

/** Builds the providers to compare: the scripted fake, or one live provider per model. */
function buildProviders(options, key, server, logger) {
  const common = { clock, scheduler, logger };
  if (!options.live) {
    const fake = server.createFakeIntentProvider({ ...common, timeoutMs: options.timeoutMs });
    return [{ label: 'fake', provider: fake, fake }];
  }
  return options.models.map((model) => {
    // The key goes only into the server's own configuration loader.
    const loaded = server.loadConfig({
      AI_PROVIDER: 'anthropic',
      AI_MODEL: model,
      AI_API_KEY: key,
      MODEL_TIMEOUT_MS: String(options.timeoutMs),
    });
    if (!loaded.ok) {
      const issues = server.formatConfigIssues(loaded.issues).join('; ');
      throw new Error(`The configuration for ${model} is not valid: ${issues}`);
    }
    const provider = server.createIntentProvider({ config: loaded.config, ...common });
    return { label: model, provider, fake: null };
  });
}

/** Loads and checks everything, runs every provider over every entry, and prints the report. */
async function execute(options, key) {
  const server = await loadServerModules();
  const catalog = await readCatalog();
  const entries = await loadEntries(options.utterancesFile, catalog, server);
  const logger = server.createLogger({ level: 'silent', destination: { write() {} } });
  const providers = buildProviders(options, key, server, logger);

  if (options.live) {
    const total = entries.length * providers.length;
    process.stderr.write(
      `Sending ${total} billable requests to the live provider ` +
        `(${entries.length} entries x ${providers.length} models), one at a time.\n`,
    );
  }

  const models = [];
  for (const { label, provider, fake } of providers) {
    const results = await runEntries(entries, provider, fake);
    models.push(summarise(label, results, server));
  }

  const report = {
    mode: options.live ? 'live' : 'fake',
    note: options.live ? null : FAKE_NOTE,
    entries: entries.length,
    models,
  };
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));

  const wrong = models.reduce((count, model) => count + model.wrong.length, 0);
  if (!options.live && wrong > 0) {
    process.stderr.write(
      `${wrong} entries were wrong under the fake provider: the utterance set or the harness is at fault.\n`,
    );
    return 1;
  }
  return 0;
}

async function main(argv) {
  let options;
  try {
    const parsed = parseArguments(argv);
    if (parsed.flags.has('--help')) {
      process.stdout.write(USAGE);
      return 0;
    }
    options = readOptions(parsed);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    process.stderr.write(`${error.message}\n\n${USAGE}`);
    return 2;
  }

  let key;
  if (options.live) {
    if (!options.confirmSpend) {
      process.stderr.write(
        'Refused: a live run sends billable requests. Nothing was sent. ' +
          'It needs --confirm-spend, to approve the spend, and the key in the AI_API_KEY ' +
          'environment variable.\n',
      );
      return 2;
    }
    key = process.env.AI_API_KEY;
    if (key === undefined || key.trim() === '') {
      process.stderr.write(
        'Refused: a live run needs the key in the AI_API_KEY environment variable. ' +
          'Nothing was sent.\n',
      );
      return 2;
    }
    secretText = key;
  }

  try {
    return await execute(options, key);
  } catch (error) {
    if (error instanceof FixtureError) {
      process.stderr.write(
        `${error.message}\n${error.problems.map((problem) => `  ${scrub(problem)}`).join('\n')}\n`,
      );
      return 1;
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    process.stderr.write(`Harness error: ${scrub(message)}\n`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
