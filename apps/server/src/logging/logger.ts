import { format } from 'node:util';

import pino, { type DestinationStream, type LevelWithSilent, type LogFn, type Logger } from 'pino';

import {
  PINO_OWNED_KEYS,
  isPlainRecord,
  redactLogRecord,
  redactValue,
  sanitizeLogLine,
  scrubText,
  serializeError,
  serializeRequest,
  serializeResponse,
} from './redact.js';

/** The server's logger: a pino logger whose every line has passed redaction. */
export type AppLogger = Logger;

export interface CreateLoggerOptions {
  /** The lowest level written. Default `info`. */
  readonly level?: LevelWithSilent;
  /**
   * Where finished lines go. Default: standard output, written synchronously. Tests pass a
   * capturing stream.
   */
  readonly destination?: DestinationStream;
}

/** The arguments of one log call, redacted and with the message already formatted. */
export interface PreparedLogCall {
  readonly record: Record<string, unknown>;
  readonly message: string | undefined;
}

function isRequestShaped(value: object): boolean {
  return 'method' in value && 'headers' in value && 'socket' in value;
}

function isResponseShaped(value: object): boolean {
  return typeof (value as { setHeader?: unknown }).setHeader === 'function';
}

/**
 * Turns the arguments of a log call into a redacted record and a formatted, scrubbed message.
 * Accepts every call shape pino accepts: `(message, ...args)`, `(object, message?, ...args)` and
 * `(error, message?, ...args)`. Interpolation happens here, on redacted arguments, and the
 * finished message is scrubbed again, so digits split across arguments are still caught.
 */
export function prepareLogCall(args: readonly unknown[]): PreparedLogCall {
  const [first] = args;
  let source: object = {};
  let rest: readonly unknown[];
  let fallbackMessage: string | undefined;

  if (first instanceof Error) {
    source = { err: first };
    fallbackMessage = first.message;
    rest = args.slice(1);
  } else if (typeof first === 'object' && first !== null) {
    // Only a plain record is used as the record. Anything else (an array, a Buffer or typed
    // array, a Map, Set, Date, URL, Promise, emitter or class instance) goes under `data`, where
    // it gets the same type handling as any nested value.
    if (isRequestShaped(first)) source = { req: first };
    else if (isResponseShaped(first)) source = { res: first };
    else if (isPlainRecord(first)) source = first;
    else source = { data: first };
    const err = (source as { err?: unknown }).err;
    const msg = (source as { msg?: unknown }).msg;
    if (msg === undefined && err instanceof Error) fallbackMessage = err.message;
    rest = args.slice(1);
  } else if (first === undefined) {
    rest = args.slice(1);
  } else {
    rest = args;
  }

  const record = redactLogRecord(source);
  if (rest.length === 0) {
    return {
      record,
      message: fallbackMessage === undefined ? undefined : scrubText(fallbackMessage),
    };
  }
  const [template, ...params] = rest;
  if (template === undefined && params.length === 0) {
    return { record, message: undefined };
  }
  const safeTemplate = typeof template === 'string' ? template : redactValue(template);
  const safeParams = params.map((param) => redactValue(param));
  const message =
    safeParams.length === 0 && typeof safeTemplate === 'string'
      ? safeTemplate
      : format(safeTemplate, ...safeParams);
  return { record, message: scrubText(message) };
}

/** The pino `logMethod` hook: every call is redacted before pino sees its arguments. */
function redactingLogMethod(this: Logger, args: Parameters<LogFn>, method: LogFn): void {
  const { record, message } = prepareLogCall(args);
  if (message === undefined) method.call(this, record);
  else method.call(this, record, message);
}

/**
 * Creates a logger. Every call is redacted before formatting, and every finished line is parsed
 * and redacted again before it is written. There is no process id or host name in the lines;
 * pino's `time` is kept. Request, response and error fields use the serialisers of `redact.ts`,
 * which also replace the framework's own serialisers.
 */
export function createLogger(options: CreateLoggerOptions = {}): AppLogger {
  const destination = options.destination ?? pino.destination({ dest: 1, sync: true });
  // A serialiser that returns undefined makes pino leave the field out. Child bindings pass
  // through serialisers too, so a binding named after one of pino's own fields is dropped.
  const dropped: Record<string, () => undefined> = {};
  for (const key of PINO_OWNED_KEYS) dropped[key] = () => undefined;
  return pino(
    {
      level: options.level ?? 'info',
      base: null,
      serializers: {
        ...dropped,
        req: serializeRequest,
        res: serializeResponse,
        err: serializeError,
      },
      hooks: { logMethod: redactingLogMethod, streamWrite: sanitizeLogLine },
    },
    destination,
  );
}
