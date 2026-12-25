import { connect as connectSocket } from 'node:net';

import type { LaneLabel } from '@hear-my-cart/contracts';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import { expect } from 'vitest';

import {
  basketOf,
  openLane,
  type OpenedLane,
  type RegisterWorld,
} from '../../../apps/server/src/register/ws/test-support.js';

/*
 * What the security tests share: requests written byte by byte, the content security policy read as
 * a browser reads it, and the state of a lane as one comparable text.
 */

/* ------------------------------------------------------------------------------------------ *
 * Requests on a socket of their own
 * ------------------------------------------------------------------------------------------ */

/** The start line and headers of one answer. */
export interface RawAnswer {
  readonly status: number;
  /** Every header line, in order, its name in lower case. */
  readonly headers: readonly (readonly [name: string, value: string])[];
}

/** How long a test waits for the headers of one answer before it fails. */
const ANSWER_WAIT_MS = 3_000;

/**
 * Writes `text` to the server as it is and reads the answer up to the end of its headers. No client
 * library stands between, so nothing repairs a malformed request and nothing hides a header.
 */
export function exchange(port: number, text: string): Promise<RawAnswer> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connectSocket({ host: '127.0.0.1', port }, () => {
      socket.write(text);
    });
    const fail = (why: string): void => {
      socket.destroy();
      reject(new Error(`${why}; received: ${JSON.stringify(received)}`));
    };
    socket.setTimeout(ANSWER_WAIT_MS, () => {
      fail('the server did not answer');
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      const end = received.indexOf('\r\n\r\n');
      if (end === -1) return;
      socket.destroy();
      resolve(answerOf(received.slice(0, end)));
    });
    socket.on('error', () => {
      fail('the socket failed');
    });
    socket.on('end', () => {
      fail('the server closed the socket before the end of the headers');
    });
  });
}

/** An answer from its start line and header lines. */
function answerOf(head: string): RawAnswer {
  const [start = '', ...lines] = head.split('\r\n');
  return {
    status: Number(/^HTTP\/1\.1 (\d{3})/.exec(start)?.[1]),
    headers: lines.map((line) => {
      const colon = line.indexOf(':');
      return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()] as const;
    }),
  };
}

/** Everything the server sent on one connection. */
export interface Conversation {
  /** The bytes as text, whole. */
  readonly text: string;
  /** Each answer in order, with its body. Empty when the server sent nothing. */
  readonly answers: readonly (RawAnswer & { readonly body: string })[];
  /** True when the server closed the connection; false when it still held it at the time limit. */
  readonly closed: boolean;
}

/** The answers in what the server sent: a body is as long as its `Content-Length` says. */
function answersIn(text: string): Conversation['answers'] {
  const answers: (RawAnswer & { readonly body: string })[] = [];
  let rest = text;
  while (rest !== '') {
    const end = rest.indexOf('\r\n\r\n');
    if (end === -1) throw new Error(`an answer has no end: ${JSON.stringify(rest)}`);
    const answer = answerOf(rest.slice(0, end));
    const length = answer.headers.find(([name]) => name === 'content-length')?.[1];
    const from = end + 4;
    const to = length === undefined ? rest.length : from + Number(length);
    answers.push({ ...answer, body: rest.slice(from, to) });
    rest = rest.slice(to);
  }
  return answers;
}

/**
 * Writes `text` to the server as it is and reads all it sends until it closes the connection, or for
 * three seconds. A connection closed without a word is no failure here: the test says what it wants.
 */
export function converse(port: number, text: string): Promise<Conversation> {
  return new Promise((resolve, reject) => {
    let received = '';
    let closed = true;
    const socket = connectSocket({ host: '127.0.0.1', port }, () => {
      socket.write(text);
    });
    const limit = setTimeout(() => {
      closed = false;
      socket.destroy();
    }, ANSWER_WAIT_MS);
    // One byte is one character, so that a length in bytes is a length of the text.
    socket.setEncoding('latin1');
    socket.on('data', (chunk: string) => {
      received += chunk;
    });
    // A reset ends the conversation as a close does; `close` follows it.
    socket.on('error', () => undefined);
    socket.on('close', () => {
      clearTimeout(limit);
      try {
        resolve({ text: received, answers: answersIn(received), closed });
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

/** One request as `exchange` writes it. */
export interface RawRequest {
  readonly method?: string;
  /** The request target, written as it is. */
  readonly target: string;
  /** Every header but `Content-Length`, which follows from the body. */
  readonly headers: readonly (readonly [name: string, value: string])[];
  readonly body?: string;
}

/** The bytes of a request. */
export function written({ method = 'GET', target, headers, body }: RawRequest): string {
  const lines = headers.map(([name, value]) => `${name}: ${value}`);
  if (body !== undefined) lines.push(`Content-Length: ${String(Buffer.byteLength(body))}`);
  return [`${method} ${target} HTTP/1.1`, ...lines, '', body ?? ''].join('\r\n');
}

/** The headers that ask for a WebSocket. */
export const UPGRADE_HEADERS = [
  ['Connection', 'Upgrade'],
  ['Upgrade', 'websocket'],
  ['Sec-WebSocket-Version', '13'],
  ['Sec-WebSocket-Key', Buffer.from('k'.repeat(16)).toString('base64')],
] as const;

/* ------------------------------------------------------------------------------------------ *
 * The protective headers
 * ------------------------------------------------------------------------------------------ */

/** Referrer policies that give another site no path and no query. */
const QUIET_REFERRERS = [
  'no-referrer',
  'same-origin',
  'strict-origin',
  'strict-origin-when-cross-origin',
];

/** A policy by directive: the first of a name counts, as in a browser. */
type Policy = ReadonlyMap<string, readonly string[]>;

function policyOf(text: string): Policy {
  const policy = new Map<string, readonly string[]>();
  for (const directive of text.split(';')) {
    const [name, ...values] = directive.trim().split(/\s+/);
    if (name === undefined || name === '' || policy.has(name.toLowerCase())) continue;
    policy.set(name.toLowerCase(), values);
  }
  return policy;
}

/** The sources of the first of these directives the policy names; null when it names none. */
function sourcesOf(policy: Policy, ...names: readonly string[]): readonly string[] | null {
  for (const name of names) {
    const sources = policy.get(name);
    if (sources !== undefined) return sources;
  }
  return null;
}

/** A source that lets one inline script through and no other: a hash or a nonce. */
const ONE_INLINE = /^'(?:nonce-|sha(?:256|384|512)-)/;

/**
 * What is wrong with the protective headers of one answer, in words; nothing when all is well.
 * `hosts` are the hosts, with their ports, of the origins the server serves its own page from: the
 * address it listens on in local mode, and the public one when it is set. No other may be named.
 */
export function headerProblems(answer: RawAnswer, ...hosts: readonly string[]): string[] {
  const valuesOf = (name: string): string[] =>
    answer.headers.filter(([header]) => header === name).map(([, value]) => value);
  const problems: string[] = [];

  if (valuesOf('x-content-type-options').join() !== 'nosniff') problems.push('sniffing allowed');
  const referrer = valuesOf('referrer-policy');
  if (referrer.length !== 1 || !QUIET_REFERRERS.includes(referrer[0] ?? '')) {
    problems.push('no strict referrer policy');
  }

  const policies = valuesOf('content-security-policy');
  const [text] = policies;
  if (text === undefined || policies.length > 1) {
    return [...problems, `${String(policies.length)} content security policies`];
  }
  const policy = policyOf(text);

  const frames = policy.get('frame-ancestors');
  const framed =
    frames === undefined
      ? !/^(?:deny|sameorigin)$/i.test(valuesOf('x-frame-options').join())
      : frames.length > 0 && !["'none'", "'self'"].includes(frames.join(' '));
  if (framed) problems.push('framing allowed');

  // The own origin, or nothing. A bare scheme, a wildcard or another host is foreign.
  const own = new Set(["'self'", "'none'"]);
  for (const host of hosts) own.add(`ws://${host}`).add(`wss://${host}`);
  const scripts = [
    sourcesOf(policy, 'script-src', 'default-src'),
    sourcesOf(policy, 'script-src-elem', 'script-src', 'default-src'),
    sourcesOf(policy, 'script-src-attr', 'script-src', 'default-src'),
    sourcesOf(policy, 'worker-src', 'child-src', 'script-src', 'default-src'),
  ];
  for (const [what, lists] of [
    ['scripts', scripts],
    ['connections', [sourcesOf(policy, 'connect-src', 'default-src')]],
  ] as const) {
    if (lists.includes(null)) problems.push(`any ${what} allowed`);
    const foreign = new Set(
      lists
        .flatMap((list) => list ?? [])
        .filter((each) => !own.has(each) && !ONE_INLINE.test(each)),
    );
    if (foreign.size > 0) problems.push(`${what} allowed from ${[...foreign].join(' ')}`);
  }

  const plugins = sourcesOf(policy, 'object-src', 'default-src');
  if (plugins === null || (plugins.length > 0 && plugins.join(' ') !== "'none'")) {
    problems.push('plugin content allowed');
  }
  return problems;
}

/**
 * What of its own the page could not load or reach under the policy of this answer: its script, its
 * style sheet and its same-origin socket. `secure` tells whether the page is served over https.
 */
export function blockedOfThePage(answer: RawAnswer, host: string, secure: boolean): string[] {
  const text = answer.headers.find(([name]) => name === 'content-security-policy')?.[1];
  if (text === undefined) return [];
  const policy = policyOf(text);
  const allows = (sources: readonly string[] | null, ...any: readonly string[]): boolean =>
    sources === null || sources.some((source) => any.includes(source));
  const blocked: string[] = [];
  if (!allows(sourcesOf(policy, 'script-src-elem', 'script-src', 'default-src'), "'self'")) {
    blocked.push('its script');
  }
  if (!allows(sourcesOf(policy, 'style-src-elem', 'style-src', 'default-src'), "'self'")) {
    blocked.push('its style sheet');
  }
  const socket = `${secure ? 'wss' : 'ws'}://${host}`;
  if (!allows(sourcesOf(policy, 'connect-src', 'default-src'), "'self'", socket)) {
    blocked.push('its socket');
  }
  const sandbox = policy.get('sandbox');
  if (sandbox !== undefined) blocked.push('everything, by a sandbox');
  if (!secure && policy.has('upgrade-insecure-requests')) blocked.push('everything over http');
  return blocked;
}

/* ------------------------------------------------------------------------------------------ *
 * Lanes
 * ------------------------------------------------------------------------------------------ */

export interface LanePost {
  readonly remoteAddress: string;
  readonly origin: string;
  readonly host: string;
  /** More headers. A list is sent as that many header lines. */
  readonly headers?: InjectOptions['headers'];
}

/** Asks for a lane, as a page does, with headers of the test's choosing. */
export function postLane(
  fastify: FastifyInstance,
  { remoteAddress, origin, host, headers }: LanePost,
): Promise<LightMyRequestResponse> {
  return fastify.inject({
    method: 'POST',
    url: '/api/demo/lanes',
    remoteAddress,
    headers: { host, origin, 'content-type': 'application/json', ...headers },
    payload: '{}',
  });
}

/** Everything a request from outside could change on a lane, as one text. */
export function laneState(world: RegisterWorld, lane: LaneLabel): string {
  const { store, requests, pairing, faults } = world.services;
  return JSON.stringify([
    store.current(lane),
    requests.openCards(lane),
    pairing.laneView(lane),
    faults?.commitFault(lane),
    faults?.receiptFault(lane),
  ]);
}

/** A lane with the sample bill on it. */
export async function laneWithSample(world: RegisterWorld): Promise<OpenedLane> {
  const opened = await openLane(world);
  const loaded = await world.services.cashier.act(
    { kind: 'lane', lane: opened.lane },
    { type: 'LoadSample', generation: basketOf(world, opened.lane).generation },
  );
  expect(loaded).toEqual({ outcome: 'applied' });
  return opened;
}
