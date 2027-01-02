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
//   --show-refusal             Fake only. Shows what a run does when the provider refuses a request
//                              as malformed: a made-up refusal goes through the live provider's own
//                              code, and nothing is sent. Ends with exit code 3, as a real one does.
//   --json                     Print the report as JSON instead of text.
//   --help                     Print this usage and exit.
//
// The live run needs a key in the process environment as AI_API_KEY. It is read only from there,
// handed only to the server's own configuration loader and never printed. The script refuses a
// live run, with nothing sent, unless --confirm-spend is given and the key is present, and it
// prints how many requests it will send before the first one. Requests go one at a time, never in
// parallel, so that response times are comparable. The live provider is used as the server uses
// it, unchanged: the script only reads the status, the stop reason and the number of output tokens
// of each reply as it passes.
//
// How an answer is judged: every entry goes through the server's context builder, so the provider
// sees references and labels, as on a call, and never a SKU: the entry's candidates as the items on
// the bill (r1, r2, ...) and every other item of the catalog as one that the store sells (s1, s2,
// ...). A reply is correct when its intent, with each reference mapped back to its SKU, equals the
// entry's expected intent or one of its alsoAccepted intents, which are there for sentences with more
// than one right answer that tells the caller the same facts. The order of the requests in a sentence
// counts, since the first is the one taken up. The order of the questions does not, but which of them
// are among the first few does, since a call answers no more than those.
//
// What went wrong is told apart. A wrong answer is an intent that is not the expected one. A request
// without an answer is counted by its reason: a timeout, an invalid reply, a reply cut off at the
// token limit, one that the model declined, or a provider that could not be reached or answered with
// an error. A request that the provider refuses as malformed is none of these: every question would
// be refused in the same way, so the run stops at once and judges nothing.
//
// Response time is wall-clock milliseconds from the call to `propose` until it settles, rounded
// to whole milliseconds, for every request including failed ones. The first request to a model is
// shown apart and is not among the others, because the provider compiles the reply format on it.
// Percentiles use the nearest-rank method: for n sorted times, the p-th percentile is the value at
// rank ceil(p / 100 * n), counting from 1. The slowest time is the largest.
//
// The report prints entry IDs, SKUs, the closed words of the intents and numbers only: never a key
// and never a reply's text.
//
// The fake run also checks the harness itself: that each accepted alternative counts as right, that
// another answer counts as wrong, and, with made-up replies that go through the live provider's own
// code, that a cut-off reply is told apart and a refused request stops the run.
//
// Exit codes: 0 when the run completed (for the fake provider: and every check passed); 1 when the
// utterance set is invalid, the harness fails, or a check fails under the fake provider; 2 for bad
// usage or a live run that was not started; 3 when the provider refused a request as malformed.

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
  'list-question',
  'what-if',
  'off-bill',
  'no-data',
  'several-tasks',
  'report-or-negation',
  'watch-and-alerts',
  'change-request',
  'review-request',
  'add-request',
  'cashier-topic',
  'control',
  'follow-up',
  'ambiguous',
  'nonsense',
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
const REHEARSAL_NOTE =
  'This is a rehearsal with a made-up refusal. Nothing was sent, and it says nothing about any language model.';

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_REQUEST_REFUSED = 3;

const USAGE = `Usage: node scripts/model-compare.mjs --provider fake|anthropic [options]

Options:
  --provider fake|anthropic  Required. The fake provider contacts nothing and tests the harness.
  --models <id,id,...>       Live only. Model IDs to compare. Default: ${DEFAULT_MODELS.join(', ')}.
  --utterances <path>        The utterance set. Default: fixtures/utterances.json.
  --timeout-ms <n>           The model timeout, ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}. Default ${DEFAULT_TIMEOUT_MS}.
  --confirm-spend            Required for the live provider: it sends billable requests.
  --show-refusal             Fake only. Shows what happens when the provider refuses a request
                             as malformed. Sends nothing and ends with exit code ${EXIT_REQUEST_REFUSED}.
  --json                     Print the report as JSON.
  --help                     Print this text.

The live provider also needs a key in the AI_API_KEY environment variable.

Exit codes:
  0  The run completed. A live run also ends with 0 when some answers were wrong: read the report.
  ${EXIT_FAILED}  The utterance set is invalid, the harness failed, or a check failed under the fake provider.
  ${EXIT_USAGE}  Wrong usage, or a live run without --confirm-spend or without the key. Nothing was sent.
  ${EXIT_REQUEST_REFUSED}  The provider refused a request as malformed. The run stopped at once.
`;

class UsageError extends Error {}
class FixtureError extends Error {
  constructor(problems) {
    super('The utterance set is invalid.');
    this.problems = problems;
  }
}

const VALUE_OPTIONS = ['--provider', '--models', '--utterances', '--timeout-ms'];
const FLAG_OPTIONS = ['--confirm-spend', '--show-refusal', '--json', '--help'];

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
  if (live && flags.has('--show-refusal')) {
    throw new UsageError('--show-refusal applies to the fake provider only.');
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
    showRefusal: flags.has('--show-refusal'),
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
  const live = await load('../apps/server/src/ai/live/index.ts');
  const proposal = await load('../apps/server/src/ai/proposal/index.ts');
  const config = await load('../apps/server/src/config/index.ts');
  const logging = await load('../apps/server/src/logging/index.ts');
  return {
    IntentSchema: contracts.IntentSchema,
    MAX_QUESTIONS: contracts.MAX_QUESTIONS,
    buildIntentContext: ai.buildIntentContext,
    createFakeIntentProvider: ai.createFakeIntentProvider,
    createLiveIntentProvider: ai.createLiveIntentProvider,
    MAX_REPLY_TOKENS: live.MAX_REPLY_TOKENS,
    MAX_CANDIDATES: ai.MAX_CANDIDATES,
    MAX_STORE_ITEMS: ai.MAX_STORE_ITEMS,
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

/** The labels of the demo catalog by SKU, worded as a call sends them: the name and the size. */
async function readCatalog() {
  const parsed = JSON.parse(await fs.readFile(CATALOG_FILE, 'utf8'));
  return new Map(parsed.catalog.map(({ sku, name, size }) => [sku, `${name} ${size}`]));
}

/**
 * A copy of an intent with `rename` applied to every item it names: its own, and those of the
 * questions and the requests it lists.
 */
function withItems(intent, rename) {
  const mapped = { ...intent };
  if ('ref' in mapped) mapped.ref = rename(mapped.ref);
  if (Array.isArray(mapped.refs)) mapped.refs = mapped.refs.map(rename);
  for (const list of ['questions', 'requests']) {
    if (Array.isArray(mapped[list])) {
      mapped[list] = mapped[list].map((one) => (isRecord(one) ? withItems(one, rename) : one));
    }
  }
  return mapped;
}

const sortedJson = (value) =>
  JSON.stringify(
    Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  );

/**
 * One text for all forms of an intent that count as the same. The order of the items in a question
 * and the order of the questions are left out, except for which questions are among the first
 * `maxQuestions`: a call answers only those. The order of the requests stays.
 */
function canonical(intent, maxQuestions) {
  const plain = { ...intent };
  if (Array.isArray(plain.questions)) {
    const asked = plain.questions.map((question) =>
      sortedJson({ ...question, refs: [...question.refs].sort() }),
    );
    plain.questions = [asked.slice(0, maxQuestions).sort(), asked.slice(maxQuestions).sort()];
  }
  if (Array.isArray(plain.requests)) plain.requests = plain.requests.map(sortedJson);
  return sortedJson(plain);
}

/** Why a SKU-form intent is not a valid one for the items of this entry, or null when it is. */
function intentProblem(intent, built, skuToRef, catalog, server) {
  if (!isRecord(intent)) return 'is not an object';
  const unknown = [];
  const mapped = withItems(intent, (sku) => {
    const ref = skuToRef.get(sku);
    if (ref === undefined) unknown.push(String(sku));
    return ref ?? '?';
  });
  const [sku] = unknown;
  if (sku !== undefined) {
    return catalog.has(sku)
      ? `names sku "${sku}", which was not sent`
      : `names the unknown sku "${sku}"`;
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
      // A question can offer items on the bill and items of the store: the rest of the catalog.
      if (
        !Array.isArray(value.candidates) ||
        value.candidates.length === 0 ||
        value.candidates.some((sku) => !catalog.has(sku))
      ) {
        add('pendingClarification.candidates must be a non-empty list of SKUs of the catalog');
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

  // The context the provider will see, built the way the server builds it. What is not on the bill
  // of the entry is an item that the store sells.
  const listed = (skus) => skus.map((sku) => ({ key: sku, label: catalog.get(sku) }));
  const offBill = [...catalog.keys()].filter((sku) => !candidates.includes(sku));
  const buildFor = () =>
    server.buildIntentContext({
      utterance: entry.utterance,
      candidates: listed(candidates),
      storeItems: listed(offBill),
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
  const skuToRef = new Map(
    [...context.candidates, ...context.storeItems].map(({ ref }) => [built.keyFor(ref), ref]),
  );

  const expected = entry.expected;
  const formOf = (intent) => canonical(intent, server.MAX_QUESTIONS);
  const accepted = [];
  const expectedProblem = intentProblem(expected, built, skuToRef, catalog, server);
  if (expectedProblem !== null) add(`expected ${expectedProblem}`);
  else accepted.push(formOf(expected));

  const alternatives = [];
  if ('alsoAccepted' in entry) {
    if (!isText(entry.note)) add('has alsoAccepted, so its note must say why both are right');
    if (!Array.isArray(entry.alsoAccepted) || entry.alsoAccepted.length === 0) {
      add('alsoAccepted must be a non-empty list of intents');
    } else {
      entry.alsoAccepted.forEach((intent, number) => {
        const problem = intentProblem(intent, built, skuToRef, catalog, server);
        if (problem !== null) add(`alsoAccepted[${number}] ${problem}`);
        else if (accepted.includes(formOf(intent))) {
          add(`alsoAccepted[${number}] repeats an intent that already counts`);
        } else {
          accepted.push(formOf(intent));
          alternatives.push(intent);
        }
      });
    }
  }

  if (entry.category === 'ambiguous' && expected?.kind !== 'clarify') {
    add('is in category ambiguous, so its expected intent must be clarify');
  }
  if (entry.category === 'nonsense' && expected?.kind !== 'nonsense') {
    add('is in category nonsense, so its expected intent must be nonsense');
  }
  if (entry.category === 'unsupported' && expected?.kind !== 'unsupported') {
    add('is in category unsupported, so its expected intent must be unsupported');
  }

  if (!finish()) return null;
  return {
    id: entry.id,
    category: entry.category,
    expected,
    alternatives,
    accepts: (intent) => accepted.includes(formOf(intent)),
    /** An intent of this entry with the references that were sent in place of its SKUs. */
    toSent: (intent) => withItems(intent, (sku) => skuToRef.get(sku)),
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

const STOP_REASONS = ['end_turn', 'max_tokens', 'refusal'];

/**
 * A transport that sees each reply of the live provider on its way through and changes none. It keeps
 * the status, the stop reason when it is one of the known words, and the number of output tokens.
 */
function watchReplies(transport) {
  let latest = null;
  const readBody = async (response, seen) => {
    try {
      const body = await response.json();
      if (!isRecord(body)) return;
      seen.stopReason = STOP_REASONS.find((reason) => reason === body.stop_reason) ?? null;
      const tokens = body.usage?.output_tokens;
      if (Number.isInteger(tokens)) seen.outputTokens = tokens;
    } catch {
      // The request was given up, or the body is not JSON: nothing more is known of the reply.
    }
  };
  return {
    async fetch(input, init) {
      const request = {
        seen: { status: null, stopReason: null, outputTokens: null },
        read: Promise.resolve(),
      };
      latest = request;
      const response = await transport(input, init);
      request.seen.status = response.status;
      if (response.ok) request.read = readBody(response.clone(), request.seen);
      return response;
    },
    /** Forgets the reply seen last, before the next request. */
    start() {
      latest = null;
    },
    /** What was seen of the latest reply, or null when no request went out. */
    async last() {
      await latest?.read;
      return latest?.seen ?? null;
    },
  };
}

/**
 * Asks one question after the other. A scripted source gives the `answer` that stands beside each.
 * Stops at once when the provider refuses a request as malformed, and tells of it in `refused`.
 */
async function runEntries(asked, source) {
  const results = [];
  for (const { entry, answer } of asked) {
    const built = entry.buildFor();
    if (source.fake !== null) {
      source.fake.clearScript();
      source.fake.script(built.context.utterance, { kind: 'intent', intent: entry.toSent(answer) });
    }
    source.replies?.start();
    const signal = new AbortController().signal;
    const started = performance.now();
    const proposal = await source.provider.propose(built.context, signal);
    const ms = Math.round(performance.now() - started);
    const [refused] = source.refusals;
    if (refused !== undefined) return { results, refused };
    const seen = (await source.replies?.last()) ?? null;
    const returned = proposal.ok ? withItems(proposal.intent, (ref) => built.keyFor(ref)) : null;
    const correct = returned !== null && entry.accepts(returned);
    results.push({ entry, proposal, returned, seen, ms, correct });
  }
  source.fake?.clearScript();
  return { results, refused: null };
}

const asExpected = (entries) => entries.map((entry) => ({ entry, answer: entry.expected }));

/** Why a request has no answer, by the word the report counts it under. */
const NO_ANSWER = {
  timeout: 'timeout',
  invalid: 'invalid reply',
  cutOff: 'cut off at the token limit',
  declined: 'declined by the model',
  cutOffOrDeclined: 'cut off or declined, not known which',
  unavailable: 'provider not reached or in error',
};

function noAnswerReason({ proposal, seen }) {
  if (proposal.failure !== 'refused') return proposal.failure;
  if (seen?.stopReason === 'max_tokens') return 'cutOff';
  return seen?.stopReason === 'refusal' ? 'declined' : 'cutOffOrDeclined';
}

/** The reason in words, with the provider's status when it answered with an error. */
function describeNoAnswer(result) {
  const reason = noAnswerReason(result);
  const status = result.seen?.status ?? null;
  return reason === 'unavailable' && status !== null
    ? `${NO_ANSWER[reason]} (status ${status})`
    : NO_ANSWER[reason];
}

const VALUE_ORDER = [
  'field',
  'level',
  'change',
  'topic',
  'ref',
  'quantity',
  'absoluteQuantity',
  'delta',
  'subject',
  'repeats',
  'discounts',
];

function describeQuestion({ ask, of, refs, number }) {
  const about = of !== 'named' ? of : refs.length === 0 ? 'no item given' : refs.join(' ');
  return `${ask}(${about}${number === 0 ? '' : `, ${number}`})`;
}

/** An intent in its closed words, its SKUs and its numbers. */
function describeIntent(intent) {
  if (Array.isArray(intent.questions) || Array.isArray(intent.requests)) {
    const tasks = [
      ...(intent.questions ?? []).map(describeQuestion),
      ...(intent.requests ?? []).map(describeIntent),
    ];
    return `${intent.kind}: ${tasks.join(' + ')}`;
  }
  const values = VALUE_ORDER.filter((name) => intent[name] !== undefined).map((name) =>
    typeof intent[name] === 'boolean' ? `${name} ${intent[name] ? 'on' : 'off'}` : intent[name],
  );
  return values.length === 0 ? intent.kind : `${intent.kind}(${values.join(', ')})`;
}

const describeExpected = ({ expected, alternatives }) =>
  [expected, ...alternatives].map(describeIntent).join(', or ');

/** A request that cannot be read back yet, by what is wrong with it. */
const UNREADY_REQUESTS = {
  item: 'request without a single item',
  count: 'request without a count',
  range: 'request with a count out of range',
};

/** The word of a request that an intent makes, or null when it makes none. */
function requestWord(intent) {
  switch (intent.kind) {
    case 'quantityDraft':
      return 'setQuantity';
    case 'relativeQuantityDraft':
      return 'changeQuantity';
    case 'removeDraft':
      return 'remove';
    case 'reviewDraft':
      return intent.subject === 'price' ? 'checkPrice' : 'checkDiscount';
    case 'addDraft':
      return 'add';
    case 'topicDraft':
      return 'callCashier';
    case 'clarify':
      return intent.change === undefined ? null : UNREADY_REQUESTS[intent.change];
    default:
      return null;
  }
}

/** What a sentence asks and wants, by the closed words of its expected intent. */
function tasksOf(intent) {
  const request = requestWord(intent);
  if (request !== null) return { questions: [], requests: [request], other: [] };
  switch (intent.kind) {
    case 'query': {
      const { field, ref } = intent;
      const question =
        field === 'repeats'
          ? { ask: 'quantity', of: 'several' }
          : { ask: field, of: ref === undefined ? 'all' : 'named' };
      return { questions: [question], requests: [], other: [] };
    }
    case 'questions':
      return { questions: intent.questions, requests: [], other: [] };
    case 'several':
      return {
        questions: intent.questions,
        requests: intent.requests.map(requestWord),
        other: [],
      };
    default:
      return { questions: [], requests: [], other: [intent.kind] };
  }
}

/** The topics a sentence calls the cashier for. */
const topicsOf = (intent) =>
  (intent.requests ?? [intent]).flatMap(({ topic }) => (topic === undefined ? [] : [topic]));

/** How the tasks of a sentence stand together. */
function togetherOf({ questions, requests }) {
  if (questions.length + requests.length < 2) return [];
  if (questions.length > 0 && requests.length > 0) return ['questions beside a request'];
  if (requests.length > 0) return ['two or more requests'];
  return [questions.length === 2 ? 'two questions' : 'three or more questions'];
}

/** The parts of the report that count right answers by what a sentence holds. */
const GROUPS = [
  { name: 'categories', title: 'category', of: ({ entry }) => [entry.category] },
  {
    name: 'questions',
    title: 'kind of question',
    of: ({ tasks }) => tasks.questions.map(({ ask }) => ask),
  },
  {
    name: 'scopes',
    title: 'items a question is about',
    of: ({ tasks }) => tasks.questions.map(({ of }) => of),
  },
  { name: 'requests', title: 'kind of request', of: ({ tasks }) => tasks.requests },
  {
    name: 'topics',
    title: 'topic for the cashier',
    of: ({ entry }) => topicsOf(entry.expected),
  },
  { name: 'together', title: 'tasks in one sentence', of: ({ tasks }) => togetherOf(tasks) },
  { name: 'others', title: 'any other intent', of: ({ tasks }) => tasks.other },
];

const percentage = (part, whole) => (whole === 0 ? 0 : Math.round((part / whole) * 1000) / 10);

/** The sentences that hold each word, and how many of them were answered right. */
function countBy(results, wordsOf) {
  const counts = new Map();
  for (const result of results) {
    const words = wordsOf({ entry: result.entry, tasks: tasksOf(result.entry.expected) });
    for (const word of new Set(words)) {
      const count = counts.get(word) ?? { entries: 0, correct: 0 };
      count.entries += 1;
      if (result.correct) count.correct += 1;
      counts.set(word, count);
    }
  }
  return [...counts].map(([word, { entries, correct }]) => ({
    word,
    entries,
    correct,
    accuracyPercent: percentage(correct, entries),
  }));
}

function nearestRank(sorted, percent) {
  const rank = Math.max(1, Math.ceil((percent * sorted.length) / 100));
  return sorted[rank - 1];
}

/** The times of the requests after the first, or null when there was only one. */
function timesOf(results) {
  const times = results.map(({ ms }) => ms).sort((a, b) => a - b);
  if (times.length === 0) return null;
  return {
    p50: nearestRank(times, 50),
    p90: nearestRank(times, 90),
    p95: nearestRank(times, 95),
    slowest: times[times.length - 1],
  };
}

/** The reply with the most output tokens, or null when no reply told its number. */
function longestReply(results, server) {
  const told = results.filter(({ seen }) => (seen?.outputTokens ?? null) !== null);
  if (told.length === 0) return null;
  const longest = told.reduce((a, b) => (b.seen.outputTokens > a.seen.outputTokens ? b : a));
  return {
    largest: longest.seen.outputTokens,
    limit: server.MAX_REPLY_TOKENS,
    id: longest.entry.id,
  };
}

function summarise(model, results, server) {
  const noAnswer = Object.fromEntries(Object.keys(NO_ANSWER).map((reason) => [reason, 0]));
  const unanswered = results.filter(({ proposal }) => !proposal.ok);
  for (const result of unanswered) noAnswer[noAnswerReason(result)] += 1;
  const wrong = results.filter(({ proposal, correct }) => proposal.ok && !correct);
  const correct = results.length - unanswered.length - wrong.length;
  const [first, ...others] = results;
  return {
    model,
    entries: results.length,
    correct,
    accuracyPercent: percentage(correct, results.length),
    noAnswer,
    ...Object.fromEntries(GROUPS.map(({ name, of }) => [name, countBy(results, of)])),
    firstRequest: {
      ms: first.ms,
      outcome: first.proposal.ok ? 'answered' : describeNoAnswer(first),
    },
    responseMs: timesOf(others),
    outputTokens: longestReply(results, server),
    wrong: wrong.map(({ entry, returned }) => ({
      id: entry.id,
      expected: describeExpected(entry),
      returned: describeIntent(returned),
    })),
    unanswered: unanswered.map((result) => ({
      id: result.entry.id,
      expected: describeExpected(result.entry),
      reason: describeNoAnswer(result),
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Output.

function renderModel(model) {
  const reasons = Object.entries(model.noAnswer)
    .filter(([reason, count]) => count > 0 || reason !== 'cutOffOrDeclined')
    .map(([reason, count]) => `${NO_ANSWER[reason]} ${count}`)
    .join(', ');
  const times = model.responseMs;
  const tokens = model.outputTokens;
  const lines = [
    `Model: ${model.model}`,
    `  Entries: ${model.entries}  Right: ${model.correct}  Accuracy: ${model.accuracyPercent.toFixed(1)}%`,
    `  Wrong answers: ${model.wrong.length}  No answer: ${model.unanswered.length} (${reasons})`,
    `  First request (ms): ${model.firstRequest.ms}, ${model.firstRequest.outcome}. Shown apart: a provider may compile the reply format on it.`,
  ];
  if (times !== null) {
    lines.push(
      `  Response time of the others (ms): p50 ${times.p50}  p90 ${times.p90}  p95 ${times.p95}  slowest ${times.slowest}`,
    );
  }
  if (tokens !== null) {
    lines.push(
      `  Output tokens: at most ${tokens.largest} in one reply (${tokens.id}); the limit is ${tokens.limit}`,
    );
  }
  if (model.unanswered.length === model.entries) {
    lines.push('  No request was answered, so nothing is known about how well this model reads.');
  }
  for (const { name, title } of GROUPS) {
    if (model[name].length === 0) continue;
    lines.push(`  Right by ${title}:`);
    for (const { word, entries, correct, accuracyPercent } of model[name]) {
      lines.push(`    ${word}: ${correct} of ${entries} (${accuracyPercent.toFixed(1)}%)`);
    }
  }
  lines.push(model.wrong.length === 0 ? '  Wrong answers: none' : '  Wrong answers:');
  for (const { id, expected, returned } of model.wrong) {
    lines.push(`    ${id}`, `      expected ${expected}`, `      came     ${returned}`);
  }
  if (model.unanswered.length > 0) lines.push('  Without an answer:');
  for (const { id, expected, reason } of model.unanswered) {
    lines.push(`    ${id}: ${reason}; expected ${expected}`);
  }
  return lines;
}

function renderText(report) {
  const lines = [];
  if (report.note !== null) lines.push(report.note, '');
  lines.push(
    `Utterance set: ${report.entries} ${report.entries === 1 ? 'entry' : 'entries'}. ` +
      `Providers compared: ${report.models.length}. Percentiles: nearest rank.`,
  );
  for (const model of report.models) lines.push('', ...renderModel(model));
  if (report.checks.length > 0) lines.push('', 'Checks of the harness itself:');
  for (const { check, passed, of } of report.checks) lines.push(`  ${check}: ${passed} of ${of}`);
  return `${lines.join('\n')}\n`;
}

/** What to tell when the provider refused a request as malformed. */
function renderRefusal({ model, status, type, answeredBefore, sent, planned }) {
  const meaning =
    answeredBefore === 0
      ? [
          'Every question sends the same reply format and the same settings, so every question of ' +
            'every call with this model would fail like this.',
          'No answer of this model was judged. This is neither a wrong answer nor an outage, and it ' +
            'says nothing about how well the model reads.',
        ]
      : [
          'The provider answered earlier requests of this model with the same reply format and ' +
            `settings (${answeredBefore} of them), so not every question fails like this.`,
          'No answer of this model was judged, those earlier ones included.',
        ];
  return [
    'THE PROVIDER REFUSED THE REQUEST ITSELF, as malformed.',
    `Model: ${model}. Status: ${status}. Error type: ${type ?? 'not given'}.`,
    ...meaning,
    `The run stopped at once: request ${sent} of ${planned} was the last one sent.`,
    '',
  ].join('\n');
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

/** The scripted provider, which contacts nothing. */
function fakeSource(options, server, logger) {
  const fake = server.createFakeIntentProvider({
    clock,
    scheduler,
    logger,
    timeoutMs: options.timeoutMs,
  });
  return { label: 'fake', provider: fake, fake, replies: null, refusals: [] };
}

/** The live provider as the server builds it, over the given transport. */
function liveSource({ label, model, key, transport }, options, server, logger) {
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
  const replies = watchReplies(transport);
  const refusals = [];
  const provider = server.createLiveIntentProvider(
    { config: loaded.config, clock, scheduler, logger },
    { fetch: replies.fetch, onRefusedRequest: (refused) => refusals.push(refused) },
  );
  return { label, provider, fake: null, replies, refusals };
}

/**
 * The live provider's own code over a transport that gives one made-up reply to every request, so
 * that nothing leaves this machine. The model and the key are made up as well.
 */
function rehearsedSource(status, body, options, server, logger) {
  const transport = () =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    );
  const madeUp = { label: 'fake', model: 'made-up', key: 'x'.repeat(40), transport };
  return liveSource(madeUp, options, server, logger);
}

const REFUSED_REPLY = {
  type: 'error',
  error: { type: 'invalid_request_error', message: 'A made-up refusal.' },
};
const cutReply = (tokens) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'text', text: '{"intent":' }],
  stop_reason: 'max_tokens',
  usage: { input_tokens: 1, output_tokens: tokens },
});

/** What the fake run checks of the harness itself. Each check says how many of its cases passed. */
async function checkHarness(entries, source, options, server, logger) {
  const checks = [];
  const add = (check, passed) =>
    checks.push({ check, passed: passed.filter(Boolean).length, of: passed.length });

  const alternatives = entries.flatMap((entry) =>
    entry.alternatives.map((answer) => ({ entry, answer })),
  );
  const accepted = await runEntries(alternatives, source);
  add(
    'An accepted alternative counts as right',
    accepted.results.map(({ correct }) => correct),
  );

  const other = (entry) =>
    [{ kind: 'repeat' }, { kind: 'stopWatch' }].find((intent) => !entry.accepts(intent));
  const mistaken = await runEntries(
    entries.map((entry) => ({ entry, answer: other(entry) })),
    source,
  );
  add(
    'Another answer counts as wrong',
    mistaken.results.map(({ proposal, correct }) => proposal.ok && !correct),
  );

  const limit = server.MAX_REPLY_TOKENS;
  const cutting = rehearsedSource(200, cutReply(limit), options, server, logger);
  const cut = await runEntries(asExpected(entries.slice(0, 1)), cutting);
  add(
    'A reply cut off at the token limit is told apart',
    cut.results.map(
      (result) => noAnswerReason(result) === 'cutOff' && result.seen.outputTokens === limit,
    ),
  );

  const refusing = rehearsedSource(400, REFUSED_REPLY, options, server, logger);
  const stopped = await runEntries(asExpected(entries), refusing);
  add('A refused request stops the run (see --show-refusal)', [
    stopped.refused?.status === 400 &&
      stopped.results.length === 0 &&
      refusing.refusals.length === 1,
  ]);
  return checks;
}

/** What to compare: the scripted fake, a rehearsed refusal, or one live provider per model. */
function buildSources(options, key, server, logger) {
  if (options.showRefusal) return [rehearsedSource(400, REFUSED_REPLY, options, server, logger)];
  if (!options.live) return [fakeSource(options, server, logger)];
  const transport = (input, init) => globalThis.fetch(input, init);
  return options.models.map((model) =>
    liveSource({ label: model, model, key, transport }, options, server, logger),
  );
}

/** Loads and checks everything, runs every provider over every entry, and prints the report. */
async function execute(options, key) {
  const server = await loadServerModules();
  const catalog = await readCatalog();
  if (catalog.size > server.MAX_STORE_ITEMS) {
    throw new Error('The catalog holds more items than one request sends.');
  }
  const entries = await loadEntries(options.utterancesFile, catalog, server);
  const logger = server.createLogger({ level: 'silent', destination: { write() {} } });
  const sources = buildSources(options, key, server, logger);
  const planned = entries.length * sources.length;

  if (options.live) {
    process.stderr.write(
      `Sending ${planned} billable requests to the live provider ` +
        `(${entries.length} entries x ${sources.length} models), one at a time.\n`,
    );
  }

  const models = [];
  let refused = null;
  for (const source of sources) {
    const run = await runEntries(asExpected(entries), source);
    if (run.refused !== null) {
      const { status, type } = run.refused;
      const { length: answeredBefore } = run.results.filter(({ proposal }) => proposal.ok);
      const sent = models.length * entries.length + run.results.length + 1;
      refused = { model: source.label, status, type, answeredBefore, sent, planned };
      break;
    }
    models.push(summarise(source.label, run.results, server));
  }
  const checks =
    options.live || options.showRefusal
      ? []
      : await checkHarness(entries, sources[0], options, server, logger);

  const report = {
    mode: options.live ? 'live' : 'fake',
    note: options.live ? null : options.showRefusal ? REHEARSAL_NOTE : FAKE_NOTE,
    entries: entries.length,
    models,
    checks,
    refused,
  };
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : renderText(report));

  if (refused !== null) {
    process.stderr.write(`\n${renderRefusal(refused)}`);
    return EXIT_REQUEST_REFUSED;
  }
  const missed = models.reduce((count, model) => count + model.entries - model.correct, 0);
  if (!options.live && (missed > 0 || checks.some(({ passed, of }) => passed < of))) {
    process.stderr.write(
      `${missed} entries were not answered right under the fake provider, or a check of the harness ` +
        'failed: the utterance set or the harness is at fault.\n',
    );
    return EXIT_FAILED;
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
    return EXIT_USAGE;
  }

  let key;
  if (options.live) {
    if (!options.confirmSpend) {
      process.stderr.write(
        'Refused: a live run sends billable requests. Nothing was sent. ' +
          'It needs --confirm-spend, to approve the spend, and the key in the AI_API_KEY ' +
          'environment variable.\n',
      );
      return EXIT_USAGE;
    }
    key = process.env.AI_API_KEY;
    if (key === undefined || key.trim() === '') {
      process.stderr.write(
        'Refused: a live run needs the key in the AI_API_KEY environment variable. ' +
          'Nothing was sent.\n',
      );
      return EXIT_USAGE;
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
      return EXIT_FAILED;
    }
    const message = error instanceof Error ? error.message : 'unknown error';
    process.stderr.write(`Harness error: ${scrub(message)}\n`);
    return EXIT_FAILED;
  }
}

process.exitCode = await main(process.argv.slice(2));
