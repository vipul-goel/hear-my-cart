import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
  AuthenticationError,
  BadRequestError,
  InternalServerError,
  RateLimitError,
  type ClientOptions,
} from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import type {
  JSONOutputFormat,
  Message,
  MessageCreateParamsNonStreaming,
} from '@anthropic-ai/sdk/resources/messages';
import type { IntentFailure, IntentProposal } from '@hear-my-cart/contracts';

import type { Secret } from '../../config/index.js';
import { buildIntentContext } from '../context/index.js';
import {
  INVALID_PROPOSAL,
  runPreparation,
  runProposal,
  validateIntent,
} from '../proposal/index.js';
import type { IntentContext, IntentProvider, IntentProviderDeps } from '../types.js';
import { SYSTEM_PROMPT, renderContext } from './prompt.js';
import { refusedRequest, type RefusedRequest } from './refused-request.js';
import { IntentReplySchema, intentOfReply } from './reply.js';

/*
 * The live provider: one non-streaming request per question to the provider's Messages API
 * through the official SDK.
 *
 * - The client is built once, with the key passed explicitly, a fixed API origin, no retries, the
 *   configured timeout, and the SDK's own logging and tracing off.
 * - The reply format comes from the SDK's structured-output helper over a Zod schema. The helper
 *   moves constraints the provider cannot enforce into descriptions; the strict schema still
 *   decides after the reply arrives.
 * - The request carries no tools, no thinking setting, no sampling setting and no fallback model,
 *   and the model ID comes from configuration only.
 * - The stop reason is read before any content. The SDK's own `parse` reads the content first,
 *   so the request goes through `create` and this module parses the reply itself.
 * - The provider compiles the reply format before it answers the first request that uses it. The
 *   request that prepares it (`prepare`) is built by the same function as a question, from words
 *   fixed below, so that the format it leaves compiled is the one a question uses.
 */

/** The API origin. Fixed, so an environment setting cannot send the key elsewhere. */
export const LIVE_API_BASE_URL = 'https://api.anthropic.com';

/**
 * The output limit of one reply. Most replies are a few dozen tokens; three questions and requests
 * that each list every item are a few hundred. The limit is at least twice the longest of them, and
 * leaves room for the short reasoning the model does at low effort, which counts toward it.
 */
export const MAX_REPLY_TOKENS = 1536;

/** The reasoning effort of every request. */
export const REQUEST_EFFORT = 'low';

/** The reply format sent with every request, built once by the SDK's helper from the reply form. */
export const REPLY_FORMAT: JSONOutputFormat = (() => {
  const helper = zodOutputFormat(IntentReplySchema);
  return { type: helper.type, schema: helper.schema };
})();

/**
 * What the preparing request asks: a made-up question with no item, no earlier turn and no caller.
 * It is a constant of this module, so nothing that happens on a call can change it.
 */
export const PREPARATION_CONTEXT: IntentContext = buildIntentContext({
  utterance: 'what is the total',
  candidates: [],
  recentTurns: [],
  pendingClarification: null,
}).context;

/**
 * How long the preparing request may take. It exists to wait for the provider's first, slow work
 * on the reply format, and nobody waits for it, so the limit of a question (`MODEL_TIMEOUT_MS`, a
 * few seconds) is the wrong one: it would give up just when the wait is of use. How long that work
 * takes is not known. Half a minute is ten times the default limit of a question, and it still
 * ends a request that will never be answered.
 */
export const PREPARATION_TIMEOUT_MS = 30_000;

/** Messages for a configuration that cannot start the live provider. They carry no value. */
export const LIVE_PROVIDER_MESSAGES = {
  missingModel: 'The live intent provider needs a model ID (AI_MODEL).',
  missingKey: 'The live intent provider needs a key (AI_API_KEY).',
} as const;

export interface LiveIntentProviderOptions {
  /** The transport. Default: the SDK's own. Tests pass a stub, so no test reaches the network. */
  readonly fetch?: ClientOptions['fetch'];
  /**
   * Told when the provider refused a request as malformed, which on a call is one more `unavailable`.
   * For a program that compares models: nothing is logged, and only the status and the class of the
   * error are handed over.
   */
  readonly onRefusedRequest?: (refused: RefusedRequest) => void;
}

/**
 * The client options. Pinned here, so no environment setting changes them: the API origin (the
 * SDK would otherwise read ANTHROPIC_BASE_URL), the credential (passing the key stops it reading
 * ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN), the webhook signing key (ANTHROPIC_WEBHOOK_SIGNING_KEY),
 * the log level (ANTHROPIC_LOG) and tracing (the ANTHROPIC_OPEN_TELEMETRY variables), plus no
 * retries and the configured timeout. Not pinned: the SDK still reads ANTHROPIC_CUSTOM_HEADERS on
 * every client and adds those headers to each request; the SDK offers no option to turn that off.
 */
export function liveClientOptions(
  apiKey: Secret,
  timeoutMs: number,
  fetch?: ClientOptions['fetch'],
): ClientOptions {
  return {
    apiKey: apiKey.reveal(),
    baseURL: LIVE_API_BASE_URL,
    maxRetries: 0,
    timeout: timeoutMs,
    logLevel: 'off',
    openTelemetry: false,
    webhookKey: null,
    ...(fetch === undefined ? {} : { fetch }),
  };
}

/** The request for one question. */
export function buildRequest(
  model: string,
  context: IntentContext,
): MessageCreateParamsNonStreaming {
  return {
    model,
    max_tokens: MAX_REPLY_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [{ role: 'user', content: renderContext(context) }],
    output_config: { effort: REQUEST_EFFORT, format: REPLY_FORMAT },
  };
}

const REFUSED: IntentProposal = Object.freeze({ ok: false, failure: 'refused' });

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a reply: the stop reason first, then exactly one text block, then the JSON of the reply
 * form, which `intentOfReply` turns into an intent, then the one validation path. The reply is
 * untrusted, whatever the SDK's types say: a body that is not an object, a missing or null block,
 * or a property that cannot be read is `invalid`. Never throws.
 */
export function readReply(message: unknown, context: IntentContext): IntentProposal {
  try {
    return readCheckedReply(message, context);
  } catch {
    // A property that cannot be read (a throwing getter, a revoked proxy).
    return INVALID_PROPOSAL;
  }
}

function readCheckedReply(message: unknown, context: IntentContext): IntentProposal {
  if (!isRecord(message)) return INVALID_PROPOSAL;
  switch (message['stop_reason']) {
    case 'end_turn':
      break;
    case 'refusal':
    case 'max_tokens':
      // Declined, or cut short: a cut reply is never read.
      return REFUSED;
    default:
      return INVALID_PROPOSAL;
  }
  const content: unknown = message['content'];
  if (!Array.isArray(content)) return INVALID_PROPOSAL;
  const texts: string[] = [];
  for (const block of content as readonly unknown[]) {
    if (!isRecord(block)) return INVALID_PROPOSAL;
    const type = block['type'];
    if (type === 'text') {
      const blockText = block['text'];
      if (typeof blockText !== 'string') return INVALID_PROPOSAL;
      texts.push(blockText);
    } else if (type !== 'thinking' && type !== 'redacted_thinking') {
      return INVALID_PROPOSAL;
    }
  }
  const [text] = texts;
  if (texts.length !== 1 || text === undefined) return INVALID_PROPOSAL;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return INVALID_PROPOSAL;
  }
  const intent = intentOfReply(value);
  return intent === 'invalid' ? INVALID_PROPOSAL : validateIntent(intent, context);
}

/**
 * The failure for an error from the SDK, most specific class first. Only a connection timeout is
 * `timeout`; every other error, including a refused key, a rate limit, a bad request and a
 * server error, is `unavailable`.
 */
export function failureOf(error: unknown): IntentFailure {
  if (error instanceof APIConnectionTimeoutError) return 'timeout';
  if (error instanceof APIUserAbortError) return 'unavailable';
  if (error instanceof APIConnectionError) return 'unavailable';
  if (error instanceof AuthenticationError) return 'unavailable';
  if (error instanceof RateLimitError) return 'unavailable';
  if (error instanceof BadRequestError) return 'unavailable';
  if (error instanceof InternalServerError) return 'unavailable';
  if (error instanceof APIError) return 'unavailable';
  return 'unavailable';
}

/**
 * Builds the live provider. Throws, with a message that carries no value, when the configuration
 * has no model or no key. Building it sends nothing.
 */
export function createLiveIntentProvider(
  deps: IntentProviderDeps,
  options: LiveIntentProviderOptions = {},
): IntentProvider {
  const { model, apiKey } = deps.config.ai;
  if (model === null) throw new Error(LIVE_PROVIDER_MESSAGES.missingModel);
  if (apiKey === null) throw new Error(LIVE_PROVIDER_MESSAGES.missingKey);

  const timeoutMs = deps.config.timing.modelTimeoutMs;
  const client = new Anthropic(liveClientOptions(apiKey, timeoutMs, options.fetch));
  const run = { clock: deps.clock, scheduler: deps.scheduler, logger: deps.logger, timeoutMs };

  /** One request and its reply. Its limit is the client's own, a question's, unless one is given. */
  const ask = async (
    context: IntentContext,
    signal: AbortSignal,
    limitMs?: number,
  ): Promise<IntentProposal> => {
    let message: Message;
    try {
      message = await client.messages.create(buildRequest(model, context), {
        signal,
        ...(limitMs === undefined ? {} : { timeout: limitMs }),
      });
    } catch (error) {
      // The error is classified and dropped: its message can carry the response body.
      const refused = refusedRequest(error);
      if (refused !== null) options.onRefusedRequest?.(refused);
      return { ok: false, failure: failureOf(error) };
    }
    return readReply(message, context);
  };

  return {
    provider: 'anthropic',
    propose(context, signal) {
      return runProposal(run, signal, (attemptSignal) => ask(context, attemptSignal));
    },
    prepare(signal) {
      const preparation = { ...run, timeoutMs: PREPARATION_TIMEOUT_MS };
      return runPreparation(preparation, signal, async (attemptSignal) => {
        // The proposal is dropped here: only its class goes on.
        const reply = await ask(PREPARATION_CONTEXT, attemptSignal, PREPARATION_TIMEOUT_MS);
        return reply.ok ? 'ok' : reply.failure;
      });
    },
  };
}
