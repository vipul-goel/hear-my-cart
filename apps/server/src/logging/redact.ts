import { EventEmitter } from 'node:events';

/*
 * Log redaction. Fail closed and layered:
 *
 *   (a) by key name, at any depth: the whole value under a sensitive key is replaced;
 *   (b) by pattern, in every string: credential name-value pairs, credentials after an auth
 *       scheme, URL user information, query strings, padded base64, opaque tokens (which covers
 *       SID-shaped values), and phone numbers, codes and other groups of four or more digits;
 *   (c) numbers: a number written with four or more digits is replaced, except under the few
 *       top-level fields of TOP_LEVEL_NUMBER_ALLOWLIST, each with its own range;
 *   (d) arrays: an array whose leaves spell four or more keypad characters is replaced whole.
 *
 * The logger applies these functions twice: to every log call before it is formatted, and again
 * to every finished JSON line before it is written. The second pass is the backstop for anything
 * that reaches a line some other way, such as child-logger bindings.
 *
 * Every pattern runs in time linear in the input: no pattern has nested or adjacent unbounded
 * quantifiers over overlapping classes, token patterns start only at token boundaries, and the
 * digit grouping is a hand-written scanner. Strings are cut to MAX_TEXT_LENGTH and keys to
 * MAX_KEY_LENGTH before any pattern runs.
 *
 * What may appear in a log line, as a contract for later work:
 * - An identifier meant to be logged is letters only (hyphens allowed, as in a SKU such as
 *   `COF-I`) and at most LOGGABLE_IDENTIFIER_MAX_LENGTH characters. A token of 20 or more
 *   characters mixing letters and digits, any token longer than that length, and any group of four
 *   or more digits is removed.
 * - Counts and amounts are small numbers; a number of four or more digits is removed. An array of
 *   numbers or digit strings totalling four or more digits is removed whole, so log a count, not
 *   a list.
 * - A field is named for what it holds; a name on the sensitive-key lists below loses its value.
 */

/** What replaces a removed value. */
export const REDACTED = '[redacted]';

/** Appended to a string or key that was cut to its maximum length. */
export const TRUNCATED = '[truncated]';

/** Written instead of a line that could not be checked. */
export const WITHHELD_LINE = '{"level":50,"msg":"log line withheld"}\n';

/** The route label of a request that matched no route. The path itself is never logged. */
export const UNMATCHED_ROUTE = 'unmatched';

/**
 * The longest string scrubbed, in UTF-16 code units. A longer string is cut, any digits or
 * separators at the cut are dropped so no part of a number is left, and TRUNCATED is appended.
 * This bounds the cost of scrubbing client-controlled input such as a long path.
 */
export const MAX_TEXT_LENGTH = 4096;

/** The longest key written. A longer key is treated as sensitive and its value removed. */
export const MAX_KEY_LENGTH = 256;

/** The longest letters-only identifier that passes unchanged. One more character is removed. */
export const LOGGABLE_IDENTIFIER_MAX_LENGTH = 31;

/**
 * Top-level numeric fields that may carry four or more digits, each with the only values it
 * accepts. Any other value under these names is redacted.
 * - `time`: pino's own epoch-millisecond timestamp, a non-negative integer. A caller can never
 *   supply it (see PINO_OWNED_KEYS).
 * - `durationMs`: the whole-millisecond duration on the request line, a non-negative integer.
 * - `port`: the listening port on the start-up line, an integer from 0 to 65535.
 * Later work adds a name here explicitly, with its range, and never widens the list by pattern.
 */
export const TOP_LEVEL_NUMBER_ALLOWLIST: ReadonlySet<string> = new Set([
  'time',
  'durationMs',
  'port',
]);

/** True when `value` may be written as a number under the top-level field `key`. */
export function isAllowedTopLevelNumber(key: string, value: unknown): boolean {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return false;
  if (key === 'time' || key === 'durationMs') return true;
  if (key === 'port') return value <= 65_535;
  return false;
}

/**
 * Fields pino writes itself. A caller's value under these names, in a log record or in child
 * bindings, is dropped so it can neither replace pino's value nor carry a number.
 */
export const PINO_OWNED_KEYS: ReadonlySet<string> = new Set(['time', 'level', 'pid', 'hostname']);

/** Key fragments that mark a value as sensitive wherever they appear in a normalised key. */
export const SENSITIVE_KEY_FRAGMENTS: readonly string[] = [
  'header', // headers, rawHeaders
  'cookie', // cookie, cookies, set-cookie
  'authorization',
  'signature', // x-twilio-signature
  'token',
  'secret',
  'password',
  'passwd',
  'passphrase',
  'apikey', // apiKey, api_key, x-api-key, AI_API_KEY
  'credential',
  'session', // session, sessionId, hmc_session
  'query', // query, querystring
  'search', // search, searchParams
  'digit', // digit, digits
  'dtmf',
  'keypad',
  'phone',
  'caller', // caller, callerId, callerName
  'msisdn',
  'pairingcode',
  'accountsid',
  'callsid',
  'remoteaddr', // remoteAddress
  'remoteport',
  'forwardedfor', // x-forwarded-for
  'transcript',
  'utterance',
  'prompt', // prompt, voicePrompt
  'speech',
  'payload',
  'completion',
];

/** Normalised keys that are sensitive only as a whole word. */
export const SENSITIVE_KEYS: ReadonlySet<string> = new Set([
  'auth',
  'code',
  'codes',
  'pin',
  'otp',
  'key',
  'keys',
  'sid',
  'from',
  'to',
  'called',
  'number',
  'ip',
  'ips',
  'messages',
  'content',
  'body',
  'text',
  'host',
  'hostname',
  'address',
]);

/** Normalised key endings that mark a value as sensitive (pairingCode, callSid, toNumber). */
export const SENSITIVE_KEY_SUFFIXES: readonly string[] = ['code', 'codes', 'sid', 'number', 'from'];

/** Normalised keys that would match a rule above but are known to be safe. */
const SAFE_KEYS: ReadonlySet<string> = new Set(['statuscode']);

/** Lower case, letters and digits only: `X-Twilio-Signature` becomes `xtwiliosignature`. */
export function normaliseKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** True when the value under `key` must be replaced whole. A key that is too long is. */
export function isSensitiveKey(key: string): boolean {
  if (key.length > MAX_KEY_LENGTH) return true;
  const normal = normaliseKey(key);
  if (SAFE_KEYS.has(normal)) return false;
  if (SENSITIVE_KEYS.has(normal)) return true;
  if (SENSITIVE_KEY_FRAGMENTS.some((fragment) => normal.includes(fragment))) return true;
  return SENSITIVE_KEY_SUFFIXES.some((suffix) => normal.endsWith(suffix));
}

/* String scrubbing. */

/** Zero-width and other format characters, removed before any pattern runs. */
const FORMAT_CHARACTERS = /\p{Cf}/gu;

/** A percent-encoded decimal digit, decoded so the digit grouping sees it. */
const ENCODED_DIGIT = /%3([0-9])/g;

/**
 * A name followed by `:` or `=`. When the name is a sensitive key (`auth_token=…`, `AI_API_KEY=…`,
 * `cookies: …`, `"authorization":…`) everything after it up to the end of the line is removed.
 * The look-behind makes the name start only at the start of a run of name characters, and the
 * name is bounded, so each run is tried once.
 */
const NAME_SEPARATOR = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{1,128})([ \t]{0,3}["']?[ \t]{0,3}[:=])/g;

/** A credential after an HTTP auth scheme. */
const AUTH_SCHEME = /\b(Bearer|Basic|Digest)([ \t]{1,8})[^\s"',;]+/gi;

/** A query string: from `?` or `%3F` to the end of the URL token. */
const QUERY_STRING = /(?:\?|%3[Ff])[^\s"'<>`\\]+/g;

/** A run of token characters, judged whole by `classifyToken`. */
const TOKEN = /[A-Za-z0-9+/=_-]+/g;

/** Padded base64 of 16 or more characters, alone or after `name=`, whatever its characters. */
const PADDED_BASE64 = /(?:^|=)[A-Za-z0-9+/_-]{16,}={1,2}$/;

/** Characters dropped from the end of a cut string, so no part of a number is left. */
const TRAILING_NUMBER_PART = /^[\p{Nd}\s.,:;_+*#"'()[\]{}/%-]$/u;

/** A string made only of keypad characters and separators: one key or a sequence of keys. */
const KEYPAD_STRING = /^[\p{Nd}*#\s.,:;_+()[\]{}"'/-]+$/u;

const DECIMAL_DIGIT = /^\p{Nd}$/u;
const WHITESPACE = /^\s$/;

/** Single characters that may sit between the digit groups of one number. */
const SEPARATOR_CHARACTERS: ReadonlySet<string> = new Set([
  ...'.,-/():;_+*#"\'[]{}xX',
  '‐',
  '‑',
  '‒',
  '–',
  '—',
  '―',
  '−',
]);

/** Percent-encoded separators, upper case. */
const ENCODED_SEPARATORS: ReadonlySet<string> = new Set([
  '%09',
  '%0A',
  '%0D',
  '%20',
  '%22',
  '%23',
  '%27',
  '%28',
  '%29',
  '%2A',
  '%2B',
  '%2C',
  '%2D',
  '%2E',
  '%2F',
  '%3A',
  '%3B',
  '%5B',
  '%5D',
  '%5F',
  '%7B',
  '%7D',
]);

/** Separator units allowed between two digit groups; more and the groups are separate numbers. */
const MAX_GAP_UNITS = 8;

/** The length in code units of the decimal digit at `index`, or 0. */
function digitLengthAt(text: string, index: number): number {
  const codePoint = text.codePointAt(index);
  if (codePoint === undefined) return 0;
  if (codePoint >= 0x30 && codePoint <= 0x39) return 1;
  if (codePoint < 0x80) return 0;
  const character = String.fromCodePoint(codePoint);
  return DECIMAL_DIGIT.test(character) ? character.length : 0;
}

/** A quoted JSON key and its colon (`"value":`), which counts as one separator unit. */
const QUOTED_KEY = /(["'])[A-Za-z_][A-Za-z0-9_-]{0,31}\1[ \t]{0,2}:/y;

/** The length in code units of the separator unit at `index`, or 0. */
function separatorLengthAt(text: string, index: number): number {
  const character = text[index];
  if (character === undefined) return 0;
  if (character === '"' || character === "'") {
    QUOTED_KEY.lastIndex = index;
    const key = QUOTED_KEY.exec(text);
    if (key !== null) return key[0].length;
  }
  if (SEPARATOR_CHARACTERS.has(character) || WHITESPACE.test(character)) return 1;
  if (character === '%' && ENCODED_SEPARATORS.has(text.slice(index, index + 3).toUpperCase())) {
    return 3;
  }
  return 0;
}

/**
 * Replaces every group of decimal digits (any script) that holds four or more digits in total,
 * counting groups joined by up to MAX_GAP_UNITS separators (spaces, punctuation, JSON quotes and
 * brackets, `x`, and their percent-encoded forms). Linear: each separator is looked at a bounded
 * number of times.
 */
function scrubDigitGroups(text: string): string {
  let out = '';
  let index = 0;
  while (index < text.length) {
    // A percent-encoded separator right before a digit (`%2B` of a phone number) joins the group,
    // so its hex digits go with it.
    const lead = separatorLengthAt(text, index) === 3 ? 3 : 0;
    if (digitLengthAt(text, index + lead) === 0) {
      out += text.charAt(index);
      index += 1;
      continue;
    }
    const start = index;
    let digits = 0;
    let cursor = index + lead;
    let end = index;
    for (;;) {
      let length = digitLengthAt(text, cursor);
      while (length > 0) {
        digits += 1;
        cursor += length;
        length = digitLengthAt(text, cursor);
      }
      end = cursor;
      let gap = cursor;
      let units = 0;
      while (units < MAX_GAP_UNITS) {
        const separator = separatorLengthAt(text, gap);
        if (separator === 0) break;
        gap += separator;
        units += 1;
      }
      if (units === 0 || digitLengthAt(text, gap) === 0) break;
      cursor = gap;
    }
    out += digits >= 4 ? REDACTED : text.slice(start, end);
    index = end;
  }
  return out;
}

/** Removes the rest of the line after every sensitive `name:` or `name=`. Linear. */
function removeNamedValues(text: string): string {
  const pattern = new RegExp(NAME_SEPARATOR.source, 'g');
  let out = '';
  let from = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    if (!isSensitiveKey(match[1] ?? '')) continue;
    const valueStart = match.index + match[0].length;
    const lineEnd = text.indexOf('\n', valueStart);
    const end = lineEnd === -1 ? text.length : lineEnd;
    const space = /^[ \t]*/.exec(text.slice(valueStart, Math.min(end, valueStart + 3)))?.[0] ?? '';
    out += `${text.slice(from, valueStart)}${space}${REDACTED}`;
    from = end;
    pattern.lastIndex = end;
  }
  return out + text.slice(from);
}

/** Removes the user information of every `scheme://user:pass@host`. Linear. */
function removeUserinfo(text: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const at = text.indexOf('://', from);
    if (at === -1) break;
    const start = at + 3;
    let cursor = start;
    while (cursor < text.length && !'/?#@"\'<>'.includes(text.charAt(cursor))) {
      if (WHITESPACE.test(text.charAt(cursor))) break;
      cursor += 1;
    }
    if (text.charAt(cursor) === '@' && cursor > start) {
      out += `${text.slice(from, start)}${REDACTED}@`;
      from = cursor + 1;
    } else {
      out += text.slice(from, start);
      from = start;
    }
  }
  return out + text.slice(from);
}

function classifySegment(segment: string): string {
  if (segment.length > LOGGABLE_IDENTIFIER_MAX_LENGTH) return REDACTED;
  if (segment.length >= 20 && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment)) return REDACTED;
  return segment;
}

/**
 * Judges one run of token characters: padded base64 goes whole; otherwise each `/`-separated
 * segment longer than LOGGABLE_IDENTIFIER_MAX_LENGTH, or of 20 or more characters mixing letters
 * and digits, is removed. A SID (two letters and 32 hex characters) is such a segment.
 */
function classifyToken(token: string): string {
  if (PADDED_BASE64.test(token)) return REDACTED;
  return token.split('/').map(classifySegment).join('/');
}

/** Cuts `text` to `max`, dropping any digits or separators at the cut. */
function capText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  if (text.endsWith(TRUNCATED) && text.length <= max + TRUNCATED.length) {
    return { text: text.slice(0, -TRUNCATED.length), truncated: true };
  }
  let end = max;
  while (end > 0 && TRAILING_NUMBER_PART.test(text.charAt(end - 1))) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

function scrubWithLimit(input: string, max: number): string {
  const capped = capText(input, max);
  let text = capped.text.replace(FORMAT_CHARACTERS, '').replace(ENCODED_DIGIT, '$1');
  text = removeNamedValues(text);
  text = text.replace(AUTH_SCHEME, `$1$2${REDACTED}`);
  text = removeUserinfo(text);
  text = text.replace(QUERY_STRING, `?${REDACTED}`);
  text = text.replace(TOKEN, classifyToken);
  text = scrubDigitGroups(text);
  return capped.truncated ? text + TRUNCATED : text;
}

/** Replaces every sensitive pattern in a string, after cutting it to MAX_TEXT_LENGTH. */
export function scrubText(text: string): string {
  return scrubWithLimit(text, MAX_TEXT_LENGTH);
}

/** A key as written: cut to MAX_KEY_LENGTH and scrubbed like any string. */
export function scrubKey(key: string): string {
  return scrubWithLimit(key, MAX_KEY_LENGTH);
}

/** A number whose decimal form would be scrubbed (four or more digits) becomes REDACTED. */
export function scrubNumber(value: number | bigint): number | string {
  if (typeof value === 'number' && !Number.isFinite(value)) return value;
  const text = String(value);
  if (scrubText(text) !== text) return REDACTED;
  return typeof value === 'bigint' ? text : value;
}

/* Structured values. */

const MAX_DEPTH = 8;
const MAX_ENTRIES = 100;
/** The most objects and arrays one call visits, so shared references cannot blow up. */
const MAX_NODES = 2000;

interface WalkContext {
  readonly seen: WeakSet<object>;
  nodesLeft: number;
}

function newContext(): WalkContext {
  return { seen: new WeakSet(), nodesLeft: MAX_NODES };
}

function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function ownEntries(value: object): [string, unknown][] {
  const entries: [string, unknown][] = [];
  for (const key of Object.keys(value).slice(0, MAX_ENTRIES)) {
    let child: unknown;
    try {
      child = (value as Record<string, unknown>)[key];
    } catch {
      child = '[unreadable]';
    }
    entries.push([key, child]);
  }
  return entries;
}

function readField(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** True for an object whose prototype is `Object.prototype` or null. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function countKeypadCharacters(text: string): number {
  let count = 0;
  for (const character of text) {
    if (character === '*' || character === '#' || DECIMAL_DIGIT.test(character)) count += 1;
  }
  return count;
}

/**
 * The keypad characters (digits, `*`, `#`) spelled by the leaves of a value: numbers, and strings
 * made only of keypad characters and separators, inside nested arrays and plain objects. Stops
 * counting at four.
 */
function keypadCharactersIn(value: unknown, depth: number, budget: { left: number }): number {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return countKeypadCharacters(String(value).replace(/[^0-9]/g, ''));
  }
  if (typeof value === 'string') {
    return value.length <= 64 && KEYPAD_STRING.test(value) ? countKeypadCharacters(value) : 0;
  }
  if (typeof value !== 'object' || value === null || depth >= MAX_DEPTH || budget.left <= 0) {
    return 0;
  }
  budget.left -= 1;
  const children = Array.isArray(value)
    ? value.slice(0, MAX_ENTRIES)
    : isPlainRecord(value)
      ? ownEntries(value).map(([, child]) => child)
      : [];
  let total = 0;
  for (const child of children) {
    total += keypadCharactersIn(child, depth + 1, budget);
    if (total >= 4) return total;
  }
  return total;
}

function isRequestLike(value: object): boolean {
  return (
    typeof readField(value, 'method') === 'string' &&
    typeof readField(value, 'url') === 'string' &&
    (typeof readField(value, 'headers') === 'object' || typeof readField(value, 'raw') === 'object')
  );
}

function isResponseLike(value: object): boolean {
  return (
    typeof readField(value, 'setHeader') === 'function' ||
    (typeof readField(value, 'statusCode') === 'number' &&
      typeof readField(value, 'raw') === 'object' &&
      typeof readField(value, 'request') === 'object')
  );
}

function constructorName(value: object): string {
  const name: unknown = readField(value, 'constructor');
  return typeof name === 'function' && name.name !== '' ? name.name : 'object';
}

function walk(
  value: unknown,
  key: string | undefined,
  depth: number,
  context: WalkContext,
): unknown {
  if (key !== undefined && isSensitiveKey(key)) return value === undefined ? undefined : REDACTED;
  switch (typeof value) {
    case 'string':
      return scrubText(value);
    case 'number':
    case 'bigint':
      return scrubNumber(value);
    case 'boolean':
      return value;
    case 'undefined':
    case 'function':
    case 'symbol':
      return undefined;
  }
  if (typeof value !== 'object' || value === null) return null;
  if (context.seen.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH || context.nodesLeft <= 0) return TRUNCATED;
  context.nodesLeft -= 1;

  if (value instanceof Error) return walkError(value, depth, context);
  if (value instanceof Date) {
    return scrubText(Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString());
  }
  if (value instanceof URL) return scrubText(value.href);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
  if (value instanceof Map || value instanceof WeakMap) return '[map]';
  if (value instanceof Set || value instanceof WeakSet) return '[set]';
  if (value instanceof Promise) return '[promise]';
  if (isRequestLike(value)) return serializeRequest(value);
  if (isResponseLike(value)) return serializeResponse(value);
  if (value instanceof EventEmitter) return `[${constructorName(value)}]`;

  context.seen.add(value);
  try {
    if (Array.isArray(value)) {
      if (keypadCharactersIn(value, 0, { left: MAX_NODES }) >= 4) return REDACTED;
      const items = value.slice(0, MAX_ENTRIES).map((item) => {
        const result = walk(item, undefined, depth + 1, context);
        return result === undefined ? null : result;
      });
      if (value.length > MAX_ENTRIES) items.push(TRUNCATED);
      return items;
    }
    const toJSON = readField(value, 'toJSON');
    if (typeof toJSON === 'function') {
      let json: unknown;
      try {
        json = (toJSON as () => unknown).call(value);
      } catch {
        return '[unserialisable]';
      }
      return walk(json, undefined, depth + 1, context);
    }
    const out: Record<string, unknown> = {};
    for (const [childKey, child] of ownEntries(value)) {
      const result = walk(child, childKey, depth + 1, context);
      if (result !== undefined) setKey(out, scrubKey(childKey), result);
    }
    return out;
  } finally {
    context.seen.delete(value);
  }
}

const ERROR_OWN_FIELDS = new Set(['name', 'message', 'stack', 'code', 'cause', 'statusCode']);

function walkError(error: Error, depth: number, context: WalkContext): Record<string, unknown> {
  context.seen.add(error);
  try {
    const out: Record<string, unknown> = {};
    const name = readField(error, 'name');
    setKey(out, 'type', scrubText(typeof name === 'string' ? name : constructorName(error)));
    const message = readField(error, 'message');
    setKey(out, 'message', typeof message === 'string' ? scrubText(message) : '');
    const stack = readField(error, 'stack');
    if (typeof stack === 'string') setKey(out, 'stack', scrubText(stack));
    // The error code goes under `kind`, because a key ending in "code" is redacted whole.
    const code = readField(error, 'code');
    if (typeof code === 'string') setKey(out, 'kind', scrubText(code));
    const statusCode = readField(error, 'statusCode');
    if (typeof statusCode === 'number') setKey(out, 'statusCode', scrubNumber(statusCode));
    const cause = readField(error, 'cause');
    if (cause !== undefined) setKey(out, 'cause', walk(cause, undefined, depth + 1, context));
    for (const [childKey, child] of ownEntries(error)) {
      if (ERROR_OWN_FIELDS.has(childKey)) continue;
      const result = walk(child, childKey, depth + 1, context);
      if (result !== undefined) setKey(out, scrubKey(childKey), result);
    }
    return out;
  } finally {
    context.seen.delete(error);
  }
}

/**
 * Returns a copy of any value with every sensitive part replaced. `key` is the name the value is
 * stored under, if any; a sensitive key replaces the whole value. Never throws, never returns a
 * reference to the input object.
 */
export function redactValue(value: unknown, key?: string): unknown {
  return walk(value, key, 0, newContext());
}

/** Serialises an error: type, message, stack, code (as `kind`), cause and own fields, scrubbed. */
export function serializeError(value: unknown): unknown {
  if (value instanceof Error) return walkError(value, 0, newContext());
  return redactValue(value);
}

/**
 * Serialises a request as its method and the matched route pattern, or UNMATCHED_ROUTE when no
 * route matched. Never reads headers, host, remote address, body or the requested path. Accepts a
 * framework request, a raw Node request or an already serialised `{ method, path }`.
 */
export function serializeRequest(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return redactValue(value);
  const method = readField(value, 'method');
  const routeOptions = readField(value, 'routeOptions');
  const route =
    typeof routeOptions === 'object' && routeOptions !== null
      ? readField(routeOptions, 'url')
      : undefined;
  const url = readField(value, 'url');
  const path = readField(value, 'path');
  let target: string | undefined;
  if (typeof route === 'string') target = route;
  else if (typeof url === 'string') target = UNMATCHED_ROUTE;
  else if (typeof path === 'string') target = stripQuery(path);
  return redactValue({
    method: typeof method === 'string' ? method : undefined,
    path: target,
  });
}

/** Serialises a response as its status code only. */
export function serializeResponse(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return redactValue(value);
  const statusCode = readField(value, 'statusCode');
  return { statusCode: typeof statusCode === 'number' ? scrubNumber(statusCode) : undefined };
}

/** The part of a URL or path before any query string or fragment. */
export function stripQuery(url: string): string {
  const end = url.search(/[?#]/);
  return end === -1 ? url : url.slice(0, end);
}

function redactTopLevel(record: object, pinoLine: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const context = newContext();
  for (const [key, value] of ownEntries(record)) {
    let result: unknown;
    if (PINO_OWNED_KEYS.has(key)) {
      // In a finished line these are pino's own; from a caller they are dropped.
      if (!pinoLine || key === 'pid' || key === 'hostname') continue;
      result =
        key === 'time'
          ? isAllowedTopLevelNumber(key, value)
            ? value
            : REDACTED
          : walk(value, undefined, 0, context);
    } else if (TOP_LEVEL_NUMBER_ALLOWLIST.has(key) && typeof value === 'number') {
      result = isAllowedTopLevelNumber(key, value) ? value : REDACTED;
    } else if (key === 'req') result = serializeRequest(value);
    else if (key === 'res') result = serializeResponse(value);
    else if (key === 'err') result = serializeError(value);
    else result = walk(value, key, 0, context);
    if (result !== undefined) setKey(out, scrubKey(key), result);
  }
  return out;
}

/**
 * Redacts the top level of a caller's log record: pino's own keys are dropped, allowlisted numbers
 * pass within their range, `req`, `res` and `err` go through their serialisers, and every other
 * field through `redactValue` under its key.
 */
export function redactLogRecord(record: object): Record<string, unknown> {
  return redactTopLevel(record, false);
}

/**
 * The last pass over a finished log line: parses it, redacts every field again and writes it back
 * as one JSON line. A line that is not a JSON object is replaced by WITHHELD_LINE.
 */
export function sanitizeLogLine(line: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return WITHHELD_LINE;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return WITHHELD_LINE;
  return `${JSON.stringify(redactTopLevel(parsed, true))}\n`;
}
