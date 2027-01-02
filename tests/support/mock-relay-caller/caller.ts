import { Buffer } from 'node:buffer';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http';

import WebSocket, { type RawData } from 'ws';

import { isLoopbackHost } from '../network.js';
import { relayFrame } from './frames.js';
import { signWebhook } from './signing.js';
import { createSpeechPlayer, type SpeechPlayer } from './speech.js';
import { parseConnectTwiml, type ConnectTwiml } from './twiml.js';

/*
 * A caller that behaves like the telephony platform towards the server under test:
 *
 * 1. `dial` posts the signed incoming-call webhook and reads the TwiML answer;
 * 2. `connect` opens the relay socket the TwiML names, with a signed handshake, and sends
 *    `setup` with the call, the account and the relay token;
 * 3. the returned call sends typed speech, keys and events, and records everything the server
 *    sends back, in order.
 *
 * Every signature is computed over the PUBLIC URL, the way the platform computes it, while the
 * requests go to the test server's own loopback address: the server validates against its
 * configured public origin only. The tampering options change what this caller sends; none of
 * them is a switch on the server.
 *
 * It connects only to loopback, never reads the process environment, and imports no test runner.
 *
 * As live calls have shown it:
 * - the handshake signature is computed over the relay URL exactly as the TwiML gives it;
 * - a key press produces one `dtmf` message at once, also while the call speaks. A key pressed in
 *   silence brings nothing else; one pressed while the call speaks cuts the speech off, and an
 *   `interrupt` for that speech follows within milliseconds. `press` sends the key alone, and
 *   `cutWithKey` all of it;
 * - the platform reports when the call begins and stops to speak, what has been played, and when
 *   the caller begins and stops to speak. Only the calls of `SpeechPlayer` send these events, in the
 *   order and about as far apart as they came; the others send none of them, as before;
 * - the speaking events say `on` and `off`, as on every live call whose log tells the values, and
 *   `tokensPlayed` comes once for each sentence, as it ends, with the text just played, as mostly on
 *   live calls.
 *
 * Still assumed:
 * - the platform closes the socket itself once the server has sent `end`, with close code 1000,
 *   after the speech sent before `end`.
 *
 * Seen on a live call only by the times of six answers, on 31 December 2026, and in no log line: a
 * `tokensPlayed` after a question mark that another sentence follows, which `playOut` can report
 * either way. Not seen on a live call: a key pressed after a line was sent and before its audio
 * begins. `press` sends the key alone then too, and `cutWithKey` lets the audio begin first.
 */

/** Signature header the platform sets, in lower case. */
export const SIGNATURE_HEADER = 'x-twilio-signature';

const INCOMING_PATH = '/voice/incoming';
const STATUS_PATH = '/voice/status';
const FORM_TYPE = 'application/x-www-form-urlencoded';

/** The default real-time limit of a wait, in milliseconds. */
export const DEFAULT_WAIT_MS = 2_000;

/** The test number the fields of a call carry for both ends. */
export const TEST_NUMBER = '+15005550006';

export interface MockRelayCallerOptions {
  /** The address to connect to: the test server's origin, such as `http://127.0.0.1:<port>`. */
  readonly target: string;
  /** The public base URL the server is configured with: every signature is computed over it. */
  readonly publicBaseUrl: string;
  /** The account identifier the server is configured with. */
  readonly accountSid: string;
  /** The signing secret the server is configured with. */
  readonly signingSecret: string;
  /** The call identifier. Default: a well-formed one built at run time. */
  readonly callSid?: string;
}

/**
 * The signature this caller sends. Default: a correct signature over the public URL.
 * - `omit`: no signature header;
 * - `value`: this exact header value;
 * - `secret`: signed correctly but with another secret;
 * - `url`: signed with the right secret over another URL;
 * - `repeat`: the correct signature, in two header lines.
 */
export type SignatureChoice =
  | { readonly kind: 'omit' }
  | { readonly kind: 'value'; readonly value: string }
  | { readonly kind: 'secret'; readonly secret: string }
  | { readonly kind: 'url'; readonly url: string }
  | { readonly kind: 'repeat' };

export interface WebhookOptions {
  /** Fields added to, or replacing, the default fields. */
  readonly fields?: Readonly<Record<string, string>>;
  /** The account the form names. Default: the configured account. */
  readonly accountSid?: string;
  readonly signature?: SignatureChoice;
  /** Fields changed after the signature was computed: a tampered request. */
  readonly changeAfterSigning?: Readonly<Record<string, string>>;
  /** A field sent a second time, with the same value. */
  readonly repeatField?: string;
}

export interface HttpAnswer {
  readonly status: number;
  readonly contentType: string | undefined;
  readonly body: string;
}

export interface DialAnswer extends HttpAnswer {
  /** The connect instructions, or null when the answer is not a connect TwiML. */
  readonly twiml: ConnectTwiml | null;
}

export interface ConnectOptions {
  /** The TwiML to follow. Default: the one the last successful `dial` returned. */
  readonly twiml?: ConnectTwiml;
  readonly signature?: SignatureChoice;
  /** The account `setup` names. Default: the configured account. */
  readonly accountSid?: string;
  /** The call `setup` names. Default: the caller's call. */
  readonly callSid?: string;
  /** The relay token `setup` carries; null sends none. Default: the TwiML's token. */
  readonly relayToken?: string | null;
  /** Top-level fields added to `setup` or replacing its fields. */
  readonly setupFields?: Readonly<Record<string, unknown>>;
  /** False opens the socket without sending `setup`. Default true. */
  readonly sendSetup?: boolean;
  /** False keeps the socket open after the server sends `end`. Default true. */
  readonly closeOnEnd?: boolean;
}

/** The server refused the socket handshake. No socket was opened. */
export class HandshakeRefusedError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The relay handshake was refused with status ${String(status)}.`);
    this.name = 'HandshakeRefusedError';
    this.status = status;
  }
}

export interface CloseInfo {
  readonly code: number;
  readonly reason: string;
}

/** What an utterance is matched against: the whole text, a pattern, or a test. */
export type UtteranceMatch = string | RegExp | ((utterance: string) => boolean);

export interface WaitOptions {
  /** How many matching utterances to wait for in all. Default 1. */
  readonly occurrence?: number;
  /** The real-time limit, in milliseconds. Default DEFAULT_WAIT_MS. */
  readonly timeoutMs?: number;
}

/**
 * One connected relay socket, as the platform's side of a call. The calls of `SpeechPlayer` play what
 * the server says and report it as the platform does; every other call sends one kind of message.
 */
export interface RelayCall extends SpeechPlayer {
  /** Every message the server sent, parsed, in order. A frame that is not JSON is kept as text. */
  messages(): readonly unknown[];
  /** Every spoken utterance: the text tokens joined up to the one marked last. */
  utterances(): readonly string[];
  /** How many utterances match. */
  heard(match: UtteranceMatch): number;
  /** Resolves with the matching utterance once enough have been heard; rejects at the limit. */
  waitForUtterance(match: UtteranceMatch, options?: WaitOptions): Promise<string>;
  /** True once the server has sent `end`. */
  endReceived(): boolean;

  /** One final prompt, after a partial prompt for each entry of `partials`. */
  say(text: string, options?: { readonly partials?: readonly string[] }): void;
  /** One `dtmf` message per key. */
  press(keys: string): void;
  /** An `interrupt` message. */
  interrupt(spokenSoFar?: string): void;
  /** A platform `error` message. */
  platformError(description?: string): void;
  /** An `info` message: the documented form by default, or these fields after `type`. */
  sendInfo(fields?: Readonly<Record<string, unknown>>): void;
  /** Any JSON value, serialised as one text frame. */
  sendFrame(frame: unknown): void;
  /** One text frame exactly as given. */
  sendRaw(frame: string): void;

  /**
   * Resolves once the server has handled every frame sent so far, and once every frame the
   * server sent before that has arrived: the server answers a ping only after the frames before
   * it, and its pong comes after what it sent earlier.
   */
  sync(options?: { readonly timeoutMs?: number }): Promise<void>;

  /** Hangs up: closes the socket. */
  hangUp(code?: number): void;
  /** Resolves when the socket has closed. */
  readonly closed: Promise<CloseInfo>;
  /** The close code and reason, once the socket has closed. */
  closeInfo(): CloseInfo | null;
}

export interface MockRelayCaller {
  readonly callSid: string;
  /** Posts the signed incoming-call webhook. */
  dial(options?: WebhookOptions): Promise<DialAnswer>;
  /** Opens the relay socket the TwiML names and sends `setup`. Rejects when refused. */
  connect(options?: ConnectOptions): Promise<RelayCall>;
  /** Posts a signed status callback, such as `{ SessionStatus: 'ended' }`. */
  postStatus(
    fields: Readonly<Record<string, string>>,
    options?: Omit<WebhookOptions, 'fields'>,
  ): Promise<HttpAnswer>;
  /** Closes every socket this caller opened. */
  close(): void;
}

function loopbackTarget(target: string): URL {
  const url = new URL(target);
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname)) {
    throw new Error('The mock relay caller connects only to a loopback http origin.');
  }
  return url;
}

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function matches(match: UtteranceMatch, utterance: string): boolean {
  if (typeof match === 'string') return utterance === match;
  if (match instanceof RegExp) return match.test(utterance);
  return match(utterance);
}

function describeMatch(match: UtteranceMatch): string {
  if (typeof match === 'string') return JSON.stringify(match);
  if (match instanceof RegExp) return String(match);
  return 'a test';
}

function headerText(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

/** Posts a form to a loopback address. */
function postForm(
  target: URL,
  path: string,
  body: string,
  headers: OutgoingHttpHeaders,
): Promise<HttpAnswer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path,
        method: 'POST',
        headers: {
          'content-type': FORM_TYPE,
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            contentType: headerText(response.headers, 'content-type'),
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
        response.on('error', reject);
      },
    );
    request.on('error', reject);
    request.end(body);
  });
}

/** The signature header value or values for a choice, or undefined for none. */
function signatureHeader(
  choice: SignatureChoice | undefined,
  secret: string,
  url: string,
  fields: Readonly<Record<string, string>>,
): string | string[] | undefined {
  const kind = choice?.kind;
  switch (choice?.kind) {
    case 'omit':
      return undefined;
    case 'value':
      return choice.value;
    case 'secret':
      return signWebhook(choice.secret, url, fields);
    case 'url':
      return signWebhook(secret, choice.url, fields);
    case 'repeat': {
      const signature = signWebhook(secret, url, fields);
      return [signature, signature];
    }
    case undefined:
      return signWebhook(secret, url, fields);
    default:
      throw new Error(`Unknown signature choice ${String(kind)}.`);
  }
}

export function createMockRelayCaller(options: MockRelayCallerOptions): MockRelayCaller {
  const target = loopbackTarget(options.target);
  const publicBase = options.publicBaseUrl.replace(/\/$/, '');
  // Built at run time: a well-formed identifier, never a real one.
  const callSid = options.callSid ?? 'CA' + 'c'.repeat(32);
  const sockets = new Set<WebSocket>();
  let lastTwiml: ConnectTwiml | null = null;
  let syncCount = 0;

  const sendWebhook = (
    path: string,
    defaults: Readonly<Record<string, string>>,
    webhook: WebhookOptions,
  ): Promise<HttpAnswer> => {
    const fields: Record<string, string> = {
      ...defaults,
      AccountSid: webhook.accountSid ?? options.accountSid,
      ...webhook.fields,
    };
    const publicUrl = `${publicBase}${path}`;
    const signature = signatureHeader(webhook.signature, options.signingSecret, publicUrl, fields);
    const sent: [string, string][] = Object.entries({ ...fields, ...webhook.changeAfterSigning });
    const repeated = webhook.repeatField;
    if (repeated !== undefined) {
      const value = sent.find(([name]) => name === repeated)?.[1] ?? '';
      sent.push([repeated, value]);
    }
    const headers: OutgoingHttpHeaders = {};
    if (signature !== undefined) headers[SIGNATURE_HEADER] = signature;
    return postForm(target, path, new URLSearchParams(sent).toString(), headers);
  };

  const openCall = (connect: ConnectOptions): Promise<RelayCall> => {
    const twiml = connect.twiml ?? lastTwiml;
    if (twiml === null) throw new Error('Dial first, or pass the TwiML to follow.');
    const relayUrl = new URL(twiml.relayUrl);
    const address = `ws://${target.host}${relayUrl.pathname}${relayUrl.search}`;
    const signature = signatureHeader(connect.signature, options.signingSecret, twiml.relayUrl, {});
    const finishRequest: WebSocket.FinishRequestCallback = (request) => {
      if (signature !== undefined) request.setHeader(SIGNATURE_HEADER, signature);
      request.end();
    };
    const ws = new WebSocket(address, { perMessageDeflate: false, finishRequest });
    sockets.add(ws);

    const messages: unknown[] = [];
    const utterances: string[] = [];
    let partial = '';
    let endSeen = false;
    let closeInfo: CloseInfo | null = null;
    const waiters = new Set<() => void>();
    const notify = (): void => {
      for (const waiter of [...waiters]) waiter();
    };

    const closed = new Promise<CloseInfo>((resolve) => {
      ws.on('close', (code, reason) => {
        sockets.delete(ws);
        closeInfo = { code, reason: reason.toString('utf8') };
        resolve(closeInfo);
        notify();
      });
    });

    ws.on('message', (data, isBinary) => {
      const text = rawText(data);
      let message: unknown = text;
      if (!isBinary) {
        try {
          message = JSON.parse(text) as unknown;
        } catch {
          message = text;
        }
      }
      messages.push(message);
      if (typeof message === 'object' && message !== null) {
        const { type, token, last } = message as {
          type?: unknown;
          token?: unknown;
          last?: unknown;
        };
        if (type === 'text' && typeof token === 'string') {
          partial += token;
          if (last === true) {
            utterances.push(partial);
            partial = '';
          }
        }
        if (type === 'end') {
          endSeen = true;
          if (connect.closeOnEnd !== false && ws.readyState === WebSocket.OPEN) ws.close(1000);
        }
      }
      notify();
    });

    const send = (frame: unknown): void => {
      ws.send(typeof frame === 'string' ? frame : JSON.stringify(frame));
    };

    const speech = createSpeechPlayer({
      lines: () => utterances,
      send(frame) {
        if (ws.readyState !== WebSocket.OPEN) throw new Error('The call is closed.');
        send(frame);
      },
      sync: () => call.sync(),
    });

    const call: RelayCall = {
      ...speech,
      messages: () => [...messages],
      utterances: () => [...utterances],
      heard: (match) => utterances.filter((utterance) => matches(match, utterance)).length,
      waitForUtterance(match, wait = {}) {
        const occurrence = wait.occurrence ?? 1;
        const timeoutMs = wait.timeoutMs ?? DEFAULT_WAIT_MS;
        return new Promise<string>((resolve, reject) => {
          const check = (): boolean => {
            const found = utterances.filter((utterance) => matches(match, utterance));
            const hit = found[occurrence - 1];
            if (hit === undefined) return false;
            resolve(hit);
            return true;
          };
          if (check()) return;
          const timer = setTimeout(() => {
            waiters.delete(waiter);
            reject(
              new Error(
                `No utterance matching ${describeMatch(match)} was heard ${String(occurrence)} ` +
                  `time(s) within ${String(timeoutMs)} ms. Heard: ${JSON.stringify(utterances)}`,
              ),
            );
          }, timeoutMs);
          const waiter = (): void => {
            if (check()) {
              clearTimeout(timer);
              waiters.delete(waiter);
            }
          };
          waiters.add(waiter);
        });
      },
      endReceived: () => endSeen,

      say(text, sayOptions = {}) {
        for (const piece of sayOptions.partials ?? []) {
          send(relayFrame('promptPartial', { text: piece }));
        }
        send(relayFrame('promptFinal', { text }));
      },
      press(keys) {
        for (const digit of keys) send(relayFrame('dtmf', { digit }));
      },
      interrupt(spokenSoFar = '') {
        send(relayFrame('interrupt', { spokenSoFar }));
      },
      platformError(description = 'synthetic error') {
        send(relayFrame('error', { description }));
      },
      sendInfo(fields) {
        send(fields === undefined ? relayFrame('info') : { type: 'info', ...fields });
      },
      sendFrame: send,
      sendRaw(frame) {
        ws.send(frame);
      },

      sync(syncOptions = {}) {
        const timeoutMs = syncOptions.timeoutMs ?? DEFAULT_WAIT_MS;
        if (ws.readyState !== WebSocket.OPEN) return Promise.resolve();
        syncCount += 1;
        const payload = `sync-${String(syncCount)}`;
        return new Promise<void>((resolve, reject) => {
          const done = (): void => {
            clearTimeout(timer);
            ws.off('pong', onPong);
            ws.off('close', onClose);
            resolve();
          };
          const onPong = (data: Buffer): void => {
            if (data.toString('utf8') === payload) done();
          };
          const onClose = (): void => {
            done();
          };
          const timer = setTimeout(() => {
            ws.off('pong', onPong);
            ws.off('close', onClose);
            reject(new Error(`The server did not answer a ping within ${String(timeoutMs)} ms.`));
          }, timeoutMs);
          ws.on('pong', onPong);
          ws.on('close', onClose);
          ws.ping(payload);
        });
      },

      hangUp(code = 1000) {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(code);
        }
      },
      closed,
      closeInfo: () => closeInfo,
    };

    return new Promise<RelayCall>((resolve, reject) => {
      ws.on('unexpected-response', (request, response) => {
        response.resume();
        request.destroy();
        reject(new HandshakeRefusedError(response.statusCode ?? 0));
      });
      ws.on('error', (error) => {
        reject(error);
      });
      ws.once('open', () => {
        if (connect.sendSetup !== false) {
          const relayToken =
            connect.relayToken === undefined ? twiml.relayToken : connect.relayToken;
          const setup = relayFrame('setup', {
            // Built at run time: a well-formed identifier, never a real one.
            sessionId: 'VX' + 'b'.repeat(32),
            accountSid: connect.accountSid ?? options.accountSid,
            callSid: connect.callSid ?? callSid,
            relayToken: relayToken ?? '',
          });
          if (relayToken === null) setup.customParameters = {};
          send({ ...setup, ...connect.setupFields });
        }
        resolve(call);
      });
    });
  };

  return {
    callSid,
    async dial(webhook = {}) {
      const answer = await sendWebhook(
        INCOMING_PATH,
        {
          CallSid: callSid,
          From: TEST_NUMBER,
          To: TEST_NUMBER,
          CallStatus: 'ringing',
          Direction: 'inbound',
        },
        webhook,
      );
      const twiml = answer.status === 200 ? parseConnectTwiml(answer.body) : null;
      if (twiml !== null) lastTwiml = twiml;
      return { ...answer, twiml };
    },
    connect: (connect = {}) => openCall(connect),
    postStatus(fields, webhook = {}) {
      return sendWebhook(STATUS_PATH, { CallSid: callSid }, { ...webhook, fields });
    },
    close() {
      for (const ws of [...sockets]) ws.terminate();
      sockets.clear();
    },
  };
}
