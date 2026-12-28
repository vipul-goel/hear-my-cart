import { z } from 'zod';

import { DTMF_KEYS } from '../../voice/twilio/types.js';

/*
 * What the typed caller's terminal (dev/caller) and the development server (this folder) say to
 * each other over one WebSocket. One socket is one typed call: opening it is dialling, and closing
 * it, from either side and for any reason, is hanging up.
 *
 * The terminal stands in for the phone and the speech platform. It says that a person began to type a
 * sentence, what a person typed, and when it has shown a line to its end. It can name nothing else:
 * no event of the platform, no call, no lane and no account. The server turns what was typed into the
 * platform's own messages before the call session sees it.
 *
 * Every message is one JSON text frame, read strictly: an unknown type, an unknown or missing
 * field, or a value out of range makes the whole frame unreadable.
 */

/** The path of the typed call's socket. The web development server does not forward it. */
export const TYPED_CALL_PATH = '/dev/caller';

/** The most characters one typed sentence may have. The terminal refuses a longer one itself. */
export const MAX_TYPED_SENTENCE_LENGTH = 1_000;

/** The most keys one typed line may press. The terminal refuses a longer one itself. */
export const MAX_TYPED_KEYS = 32;

/**
 * The number of a line of the agent: 1 for the first line the call says, then one more for each.
 * One line is one whole utterance.
 */
const LineNumberSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

const TerminalMessageSchema = z.discriminatedUnion('type', [
  /** A person has begun to type a sentence. Nothing of it is told: not a letter, nor how many. */
  z.strictObject({ type: z.literal('typing') }),
  /** One typed sentence, as final speech. */
  z.strictObject({
    type: z.literal('speech'),
    text: z.string().min(1).max(MAX_TYPED_SENTENCE_LENGTH),
  }),
  /** Keys pressed one after another, in order. */
  z.strictObject({
    type: z.literal('keys'),
    keys: z.array(z.enum(DTMF_KEYS)).min(1).max(MAX_TYPED_KEYS),
  }),
  /** The terminal has shown the line with this number to its end. */
  z.strictObject({ type: z.literal('shown'), line: LineNumberSchema }),
]);

/** What the terminal sends. */
export type TerminalMessage = z.infer<typeof TerminalMessageSchema>;

const ServerMessageSchema = z.discriminatedUnion('type', [
  /** One whole line of the agent, to be shown to its end and then reported as shown. */
  z.strictObject({ type: z.literal('line'), line: LineNumberSchema, text: z.string().min(1) }),
  /** A setting of the speech platform that the call changed. It does nothing at a terminal. */
  z.strictObject({
    type: z.literal('setting'),
    name: z.string().min(1).max(64),
    value: z.union([z.string().max(64), z.boolean()]),
  }),
  /** The call sent the platform another message, named by its type. It does nothing here. */
  z.strictObject({ type: z.literal('note'), sent: z.string().min(1).max(64) }),
  /** The agent ended the call. The server closes the socket right after it. */
  z.strictObject({ type: z.literal('end') }),
]);

/** What the server sends. */
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

function readFrame<T>(schema: z.ZodType<T>, frame: string): T | null {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** A frame from the terminal, or null when it is not exactly one of its messages. Never throws. */
export function readTerminalMessage(frame: string): TerminalMessage | null {
  return readFrame(TerminalMessageSchema, frame);
}

/** A frame from the server, or null when it is not exactly one of its messages. Never throws. */
export function readServerMessage(frame: string): ServerMessage | null {
  return readFrame(ServerMessageSchema, frame);
}

/** The frame of a message of either side. */
export function frameOf(message: TerminalMessage | ServerMessage): string {
  return JSON.stringify(message);
}

/**
 * Why the server closed the socket, as its close code and reason: fixed words that name nothing of
 * the call. A socket that ends with any other code was lost.
 */
export const TYPED_CALL_CLOSES = Object.freeze({
  /** The call is over: the agent ended it. */
  ended: Object.freeze({ code: 1000, reason: 'call ended' }),
  /** The server is stopping. */
  goingAway: Object.freeze({ code: 1001, reason: 'server closing' }),
  /** A frame from the terminal was not one of its messages. */
  unreadable: Object.freeze({ code: 1008, reason: 'unreadable message' }),
  /** The call could not be built, or failed on a message. */
  failed: Object.freeze({ code: 1011, reason: 'call failed' }),
  /** The server has as many calls as it takes. */
  busy: Object.freeze({ code: 1013, reason: 'too many calls' }),
});

export type TypedCallClose = keyof typeof TYPED_CALL_CLOSES;
