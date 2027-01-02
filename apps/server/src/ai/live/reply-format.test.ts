import { OPEN_ASKS, QUESTION_SCOPES, REQUEST_TOPICS } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { MAX_CANDIDATES, MAX_STORE_ITEMS, candidateRef, storeRef } from '../context/index.js';
import {
  MAX_REPLY_TOKENS,
  REPLY_FORMAT,
  REPLY_REQUESTS,
  REPLY_SETTINGS,
  REPLY_TOPICS,
  intentOfReply,
} from './index.js';

/*
 * The schema that is really sent, against what the provider compiles, and the room a reply has.
 *
 * The provider counts the parameters with a union type and the optional parameters of a schema, and
 * refuses a schema with a feature it does not know. Both are checked here on the format as the
 * request carries it, after the helper of the provider's own library has written it. A schema can
 * still be refused for its size once compiled: no number is given for that, so only a request to the
 * provider can tell.
 */

type Json = Readonly<Record<string, unknown>>;

/** What the provider compiles at most, for one request. */
const MAX_UNION_PARAMETERS = 16;
const MAX_OPTIONAL_PARAMETERS = 24;

const SUPPORTED_KEYWORDS: ReadonlySet<string> = new Set([
  ...['type', 'enum', 'const', 'anyOf', 'allOf', '$ref', '$defs', 'definitions', 'default'],
  ...['properties', 'required', 'additionalProperties', 'items', 'minItems'],
  // The two lengths are accepted and not enforced.
  ...['format', 'pattern', 'minLength', 'maxLength', 'title', 'description'],
]);
const TYPES: ReadonlySet<unknown> = new Set([
  ...['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'],
]);
const FORMATS: ReadonlySet<unknown> = new Set([
  ...['date-time', 'time', 'date', 'duration', 'email', 'hostname', 'uri', 'ipv4', 'ipv6', 'uuid'],
]);
/** What may stand beside `anyOf` in one schema: words for the reader. */
const ANNOTATIONS: ReadonlySet<string> = new Set(['title', 'description']);
/** What a pattern cannot use: a look around, a word boundary or a group said again. */
const UNSUPPORTED_PATTERN = /\(\?(?:=|!|<=|<!)|\\[bB1-9]/;

interface SchemaCheck {
  readonly problems: string[];
  /** Parameters that use `anyOf` or a list of types, counted at each place they are used. */
  unions: number;
  /** Parameters that their object does not require, counted in the same way. */
  optional: number;
  /** Objects, lists and values that were looked at. */
  leaves: number;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isPlain = (value: unknown): boolean => value === null || typeof value !== 'object';

/** Walks a schema to its leaves, following every reference where it is used. */
function check(root: unknown): SchemaCheck {
  const found: SchemaCheck = { problems: [], unions: 0, optional: 0, leaves: 0 };

  const walk = (node: unknown, at: string, inside: readonly string[]): void => {
    const problem = (what: string): number => found.problems.push(`${at}: ${what}`);
    if (!isRecord(node)) {
      problem('not a schema');
      return;
    }
    found.leaves += 1;
    for (const keyword of Object.keys(node)) {
      if (!SUPPORTED_KEYWORDS.has(keyword)) problem(`unsupported keyword ${keyword}`);
    }

    const { type, anyOf, allOf, $ref: ref, properties, items } = node;
    const types: readonly unknown[] =
      type === undefined ? [] : Array.isArray(type) ? (type as readonly unknown[]) : [type];
    if (types.some((one) => !TYPES.has(one))) problem('unknown type');
    if (anyOf !== undefined || Array.isArray(type)) found.unions += 1;

    const values = node['enum'];
    if (values !== undefined && !(Array.isArray(values) && values.every(isPlain))) {
      problem('enum of something other than plain values');
    }
    if (!isPlain(node['const'])) problem('const of something other than a plain value');
    if (node['format'] !== undefined && !FORMATS.has(node['format'])) problem('unknown format');
    if (typeof node['pattern'] === 'string' && UNSUPPORTED_PATTERN.test(node['pattern'])) {
      problem('unsupported pattern');
    }
    if (node['minItems'] !== undefined && node['minItems'] !== 0 && node['minItems'] !== 1) {
      problem('minItems other than 0 or 1');
    }

    if (types.includes('object') || properties !== undefined) {
      if (node['additionalProperties'] !== false) problem('additionalProperties is not false');
    } else if ('additionalProperties' in node && node['additionalProperties'] !== false) {
      problem('additionalProperties is not false');
    }

    if (ref !== undefined) {
      if (typeof ref !== 'string' || !ref.startsWith('#')) {
        problem('external reference');
      } else if (ref === '#' || inside.includes(ref)) {
        problem('recursion');
      } else {
        const target = ref
          .slice(2)
          .split('/')
          .reduce<unknown>((parent, key) => (isRecord(parent) ? parent[key] : undefined), root);
        walk(target, `${at} -> ${ref}`, [...inside, ref]);
      }
    }
    if (anyOf !== undefined) {
      const beside = Object.keys(node).filter((key) => key !== 'anyOf' && !ANNOTATIONS.has(key));
      if (beside.length > 0) problem(`anyOf beside ${beside.join(', ')}`);
      if (!Array.isArray(anyOf)) problem('anyOf is not a list');
      else
        anyOf.forEach((one, index) => {
          walk(one, `${at}/anyOf/${String(index)}`, inside);
        });
    }
    if (allOf !== undefined) {
      if (!Array.isArray(allOf)) problem('allOf is not a list');
      else {
        for (const [index, one] of (allOf as readonly unknown[]).entries()) {
          if (isRecord(one) && ('$ref' in one || 'anyOf' in one || 'allOf' in one)) {
            problem('allOf with a reference or a union');
          }
          walk(one, `${at}/allOf/${String(index)}`, inside);
        }
      }
    }
    if (properties !== undefined) {
      const required = Array.isArray(node['required']) ? (node['required'] as unknown[]) : [];
      for (const [name, one] of Object.entries(isRecord(properties) ? properties : {})) {
        if (!required.includes(name)) found.optional += 1;
        walk(one, `${at}/${name}`, inside);
      }
    }
    if (items !== undefined) walk(items, `${at}[]`, inside);
  };

  walk(root, '#', []);
  return found;
}

/** An object with every property required, for the made-up schemas. */
const object = (properties: Json, more: Json = {}): Json => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
  ...more,
});
const TEXT: Json = { type: 'string' };

describe('the checker of a schema', () => {
  it.each<readonly [string, Json]>([
    ['every basic type', object({ a: TEXT, b: { type: 'integer' }, c: { type: 'null' } })],
    ['a closed list and a constant', object({ a: { enum: ['x', 1, null] }, b: { const: 'x' } })],
    ['a union on its own', object({ a: { anyOf: [TEXT, { type: 'null' }], title: 'T' } })],
    ['a list with at least one entry', object({ a: { type: 'array', items: TEXT, minItems: 1 } })],
    ['the two lengths of a text', object({ a: { type: 'string', minLength: 1, maxLength: 5 } })],
    ['a format and a simple pattern', object({ a: { ...TEXT, format: 'date', pattern: '^a+$' } })],
    [
      'a definition used twice',
      {
        ...object({ a: { $ref: '#/$defs/t' }, b: { $ref: '#/$defs/t' } }),
        $defs: { t: TEXT },
      },
    ],
    ['parts that do not conflict', object({ a: { allOf: [TEXT, { description: 'D' }] } })],
  ])('[F04] accepts %s', (_name, schema) => {
    expect(check(schema).problems).toEqual([]);
  });

  it.each<readonly [string, Json, RegExp]>([
    [
      'recursion through a definition',
      {
        ...object({ a: { $ref: '#/$defs/node' } }),
        $defs: { node: object({ next: { $ref: '#/$defs/node' } }) },
      },
      /recursion/,
    ],
    ['recursion to the root', object({ a: { $ref: '#' } }), /recursion/],
    ['oneOf', object({ a: { oneOf: [TEXT] } }), /unsupported keyword oneOf/],
    ['not', object({ a: { ...TEXT, not: { const: 'x' } } }), /unsupported keyword not/],
    [
      'allOf with a reference',
      { ...object({ a: { allOf: [{ $ref: '#/$defs/t' }, TEXT] } }), $defs: { t: TEXT } },
      /allOf with a reference or a union/,
    ],
    [
      'allOf with a union',
      object({ a: { allOf: [{ anyOf: [TEXT] }, TEXT] } }),
      /allOf with a reference or a union/,
    ],
    ['anyOf beside type', object({ a: { type: 'string', anyOf: [TEXT] } }), /anyOf beside type/],
    [
      'anyOf beside properties',
      object({ a: { anyOf: [TEXT], properties: {}, additionalProperties: false } }),
      /anyOf beside properties/,
    ],
    [
      'an external reference',
      object({ a: { $ref: 'https://example.com/schema.json' } }),
      /external reference/,
    ],
    ['a lowest number', object({ a: { type: 'integer', minimum: 0 } }), /keyword minimum/],
    ['a highest number', object({ a: { type: 'integer', maximum: 9 } }), /keyword maximum/],
    ['steps of a number', object({ a: { type: 'number', multipleOf: 2 } }), /keyword multipleOf/],
    ['a format that is not known', object({ a: { ...TEXT, format: 'phone' } }), /unknown format/],
    ['a pattern that looks ahead', object({ a: { ...TEXT, pattern: 'a(?=b)' } }), /pattern/],
    [
      'a list with at least two entries',
      object({ a: { type: 'array', items: TEXT, minItems: 2 } }),
      /minItems other than 0 or 1/,
    ],
    [
      'a list with an upper limit',
      object({ a: { type: 'array', items: TEXT, maxItems: 3 } }),
      /keyword maxItems/,
    ],
    [
      'a list of distinct entries',
      object({ a: { type: 'array', items: TEXT, uniqueItems: true } }),
      /keyword uniqueItems/,
    ],
    [
      'properties of any name',
      object({ a: object({}, { additionalProperties: TEXT }) }),
      /additionalProperties is not false/,
    ],
    [
      'an object that says nothing of other properties',
      object({ a: { type: 'object', properties: {}, required: [] } }),
      /additionalProperties is not false/,
    ],
    [
      'a keyword of another dialect',
      object({ a: { ...TEXT, nullable: true } }),
      /keyword nullable/,
    ],
    ['a closed list of objects', object({ a: { enum: [{ x: 1 }] } }), /enum of something/],
  ])('[F04] refuses %s, wherever it stands', (_name, schema, problem) => {
    expect(check(schema).problems.join('\n')).toMatch(problem);
    // The same inside a list, a union and a definition.
    const { $defs, ...inner } = schema;
    const nested = {
      ...object({ list: { type: 'array', items: { anyOf: [inner, TEXT] } } }),
      ...($defs === undefined ? {} : { $defs }),
    };
    expect(check(nested).problems.join('\n')).toMatch(problem);
  });

  it('[F04] counts unions and optional parameters at every place they are used', () => {
    const union: Json = { anyOf: [TEXT, { type: 'integer' }] };
    expect(check(object({ a: union, b: { type: ['string', 'null'] }, c: TEXT }))).toMatchObject({
      problems: [],
      unions: 2,
      optional: 0,
    });
    const shared = {
      ...object({ a: { $ref: '#/$defs/u' }, b: { $ref: '#/$defs/u' } }, { required: ['a'] }),
      $defs: { u: object({ x: union, y: TEXT }, { required: ['x'] }) },
    };
    expect(check(shared)).toMatchObject({ problems: [], unions: 2, optional: 3 });
  });
});

describe('the reply format that is sent', () => {
  const sent = check(REPLY_FORMAT.schema);

  it('[F04] has no feature that the provider refuses', () => {
    expect(REPLY_FORMAT.type).toBe('json_schema');
    expect(sent.problems).toEqual([]);
    expect(sent.leaves).toBeGreaterThan(20);
  });

  it('[F04] has one parameter with a union type and no optional parameter, far under the limits', () => {
    expect(sent.unions).toBeLessThanOrEqual(MAX_UNION_PARAMETERS);
    expect(sent.optional).toBeLessThanOrEqual(MAX_OPTIONAL_PARAMETERS);
    // How many there are now. A change of the form that moves them is a choice to make on purpose.
    expect({ unions: sent.unions, optional: sent.optional }).toEqual({ unions: 1, optional: 0 });
  });

  it('[F04] lists the properties in the order in which the model is to fill them in', () => {
    const shapes = (
      REPLY_FORMAT.schema as { properties: { intent: { anyOf: { properties: Json }[] } } }
    ).properties.intent.anyOf.map(({ properties }) => properties);
    expect(shapes.map((properties) => Object.keys(properties))).toEqual([
      ['kind', 'questions', 'requests'],
      ['kind', 'items'],
      ['kind', 'turnOn', 'turnOff'],
      ['kind'],
    ]);
    const entries = (list: unknown): string[] =>
      Object.keys((list as { items: { properties: Json } }).items.properties);
    expect(entries(shapes[0]?.['questions'])).toEqual(['ask', 'of', 'items', 'number']);
    expect(entries(shapes[0]?.['requests'])).toEqual(['do', 'topic', 'items', 'number']);
  });

  it('[F04] has no closed list with two words that differ only in their capitals', () => {
    for (const words of [
      OPEN_ASKS,
      QUESTION_SCOPES,
      REPLY_REQUESTS,
      REPLY_SETTINGS,
      REPLY_TOPICS,
    ]) {
      expect(new Set(words.map((word) => word.toLowerCase())).size).toBe(words.length);
    }
  });

  it('[F04] sends the topics as one closed list, with a word for a request that has none', () => {
    const sentForm = JSON.stringify(REPLY_FORMAT.schema);
    expect(sentForm).toContain(JSON.stringify([...REQUEST_TOPICS, 'none']));
    expect(REPLY_TOPICS).toHaveLength(10);
  });
});

describe('the room a reply has', () => {
  /*
   * A cautious estimate. Plain English is about four characters a token. A reply is mostly short
   * references between quotes and commas, where a token can be a single character, so it is taken to
   * be one and a half.
   */
  const CHARACTERS_PER_TOKEN = 1.5;
  /** Room for the short reasoning before the reply, which counts toward the same limit. */
  const REASONING_TOKENS = 256;

  const REFS = [
    ...Array.from({ length: MAX_CANDIDATES }, (_, index) => candidateRef(index)),
    ...Array.from({ length: MAX_STORE_ITEMS }, (_, index) => storeRef(index)),
  ];
  const NUMBERS = [0, 99, -99];
  const reply = (questions: readonly unknown[], requests: readonly unknown[]): unknown => ({
    intent: { kind: 'asks', questions, requests },
  });
  /** The reply as a model may write it, with a space after each comma and colon. */
  const written = (value: unknown): string => JSON.stringify(value, null, 1).replace(/\n\s*/g, ' ');
  const longest = (values: readonly unknown[], makes: (value: unknown) => unknown): unknown =>
    values
      .filter((value) => intentOfReply(makes(value)) !== 'invalid')
      .reduce((best, value) => (written(value).length > written(best).length ? value : best));

  const QUESTION = longest(
    OPEN_ASKS.flatMap((ask) =>
      QUESTION_SCOPES.flatMap((of) =>
        [[], REFS].flatMap((items) => NUMBERS.map((number) => ({ ask, of, items, number }))),
      ),
    ),
    (question) => reply([question], []),
  );
  const REQUEST = longest(
    REPLY_REQUESTS.flatMap((action) =>
      REPLY_TOPICS.flatMap((topic) =>
        NUMBERS.map((number) => ({ do: action, topic, items: REFS, number })),
      ),
    ),
    (request) => reply([], [request]),
  );

  it.each([
    ['three questions about every item', reply([QUESTION, QUESTION, QUESTION], [])],
    [
      'a question and three requests, each with words that fit every item',
      reply([QUESTION], [REQUEST, REQUEST, REQUEST]),
    ],
  ])('[F04] the limit is at least twice the longest valid reply: %s', (_name, value) => {
    expect(intentOfReply(value)).not.toBe('invalid');
    const text = written(value);
    for (const ref of REFS) expect(text).toContain(`"${ref}"`);
    expect(text.length).toBeGreaterThan(600);
    const tokens = Math.ceil(text.length / CHARACTERS_PER_TOKEN);
    expect(MAX_REPLY_TOKENS).toBeGreaterThanOrEqual(2 * tokens + REASONING_TOKENS);
  });
});
