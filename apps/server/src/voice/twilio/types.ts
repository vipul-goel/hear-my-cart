import type { CallHandle, CallSid } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';
import type { FastifyInstance } from 'fastify';

import type { AppConfig } from '../../config/index.js';
import type { AppLogger } from '../../logging/index.js';

/*
 * The contracts of the telephony adapter. Everything the webhooks, the relay socket, the message
 * schemas and the call session share is declared here, so that each of them can be built and
 * tested alone. Nothing in this file touches the network.
 */

/* ------------------------------------------------------------------------------------------ *
 * Endpoints
 * ------------------------------------------------------------------------------------------ */

/** The signed webhook that answers an incoming call with TwiML. */
export const VOICE_INCOMING_PATH = '/voice/incoming';
/** The signed webhook for the end of a call: the Connect action and the number's status callback. */
export const VOICE_STATUS_PATH = '/voice/status';
/** The signed WebSocket the platform opens for a call. */
export const VOICE_RELAY_PATH = '/voice/relay';

/** The request header that carries the platform's signature, in lower case. */
export const SIGNATURE_HEADER = 'x-twilio-signature';

/** The name of the TwiML `<Parameter>` that carries the one-use relay token to the `setup` message. */
export const RELAY_TOKEN_PARAMETER = 'relayToken';

/* ------------------------------------------------------------------------------------------ *
 * Keypad
 * ------------------------------------------------------------------------------------------ */

export const DTMF_KEYS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '#'] as const;
/** One keypad key. A key is caller input: it never reaches a log. */
export type DtmfKey = (typeof DTMF_KEYS)[number];

/* ------------------------------------------------------------------------------------------ *
 * Inbound: what the relay socket hands to the application
 *
 * These are the application's own shapes, produced by the message schemas from the platform's
 * wire messages. The wire field names stay inside the schemas, so a difference found on a live
 * call changes the schemas and nothing else. An `info` event alone keeps its wire fields, as
 * RelayInfo says. Every text field is untrusted caller or platform text and is never logged, except
 * an `info` event's own name.
 * ------------------------------------------------------------------------------------------ */

/** The first message of a socket. It names the call the socket claims to belong to. */
export interface RelaySetup {
  readonly type: 'setup';
  readonly callSid: CallSid;
  /** The account the platform says the call belongs to; checked against the configured account. */
  readonly accountSid: string;
  /** The value of the `relayToken` custom parameter, or null when the message carries none. */
  readonly relayToken: string | null;
}

/** Where in the caller's turn a prompt stands, as the platform says it. */
export const RELAY_TURN_STATES = ['start', 'interim', 'end'] as const;
export type RelayTurnState = (typeof RELAY_TURN_STATES)[number];

/** Transcribed caller speech. Only a final prompt may lead to a proposal. */
export interface RelayPrompt {
  readonly type: 'prompt';
  readonly text: string;
  /** True for the last part of an utterance. A partial prompt never acts. */
  readonly final: boolean;
  /** The language the platform reports, or null when it reports none. */
  readonly language: string | null;
  /** Where in the turn the prompt stands. Absent when the platform says nothing it is known to say. */
  readonly turnState?: RelayTurnState;
}

/** One keypad key. */
export interface RelayDtmf {
  readonly type: 'dtmf';
  readonly digit: DtmfKey;
}

/** The caller interrupted agent speech. */
export interface RelayInterrupt {
  readonly type: 'interrupt';
  /** What the platform says had been spoken before the interruption, or null. */
  readonly utteranceUntilInterrupt: string | null;
  /** How long the utterance had played before the interruption, or null. */
  readonly durationUntilInterruptMs: number | null;
}

/**
 * A platform event message: a `name` and a `value`. The platform's message reference shows that
 * form for the configuration event, which this server does not subscribe to, and does not describe
 * the speaker and tokens-played events it does subscribe to. Live calls have shown three of those,
 * each with those two fields: `agentSpeaking` and `clientSpeaking` with the value `on` or `off`, and
 * `tokensPlayed` with the text just played. As no reference promises that, every field other than
 * `type` is passed on as received for the playback tracker to judge. The call session itself reads
 * three things: the event's own `name`, to tell its flow that the caller is active when it is
 * `clientSpeaking`; whether an `agentSpeaking` event says `on` or `off`; and whether a
 * `clientSpeaking` event says `on`, to judge when the caller began to speak. The first two also tell
 * it what a key cut off.
 *
 * Values are untrusted, and the only one ever logged is the event's own `name`, when it is a string
 * of 1 to 32 ASCII letters: on the relay socket's trace line for the message, or on its refusal
 * line when the event is the socket's first frame. The logger writes a 32-letter name as
 * [redacted]. Of the value of a speaking event the same lines say `on`, `off` or `other`, in words
 * of the server's own.
 */
export interface RelayInfo {
  readonly type: 'info';
  readonly fields: Readonly<Record<string, unknown>>;
}

/** The platform rejected something the server sent. The description is dropped: it may echo text. */
export interface RelayPlatformError {
  readonly type: 'error';
}

/** The shape of a message with its values removed: the only form in which a shape is recorded. */
export interface ObservedShape {
  /** The message's `type` when it is a short plain word, otherwise null. */
  readonly reportedType: string | null;
  /** The message's top-level field names, sorted, each a short plain word; others are left out. */
  readonly fieldNames: readonly string[];
}

/**
 * Any message that is not one of the shapes above: an unknown type, a known type with an
 * unexpected shape, or text that is not a JSON object. It is recorded, never acted on, and never
 * ends the call.
 */
export interface RelayObserved {
  readonly type: 'observed';
  readonly shape: ObservedShape;
}

export type RelayInbound =
  | RelaySetup
  | RelayPrompt
  | RelayDtmf
  | RelayInterrupt
  | RelayInfo
  | RelayPlatformError
  | RelayObserved;

/** Every inbound message a call session can receive: `setup` is consumed by the socket itself. */
export type RelayCallMessage = Exclude<RelayInbound, RelaySetup>;

/* ------------------------------------------------------------------------------------------ *
 * Outbound: what the server may send to the platform
 *
 * These are wire shapes. The platform rejects a message with an unknown field, so a message is
 * only ever made by a builder, and a builder refuses any field that is not listed for its type.
 * ------------------------------------------------------------------------------------------ */

export const OUTBOUND_MESSAGE_TYPES = [
  'text',
  'play',
  'sendDigits',
  'language',
  'config',
  'hints',
  'end',
] as const;
export type OutboundMessageType = (typeof OUTBOUND_MESSAGE_TYPES)[number];

/** Text to speak. An utterance is one or more tokens; the last carries `last: true`. */
export interface TextMessage {
  readonly type: 'text';
  readonly token: string;
  readonly last: boolean;
  readonly lang?: string;
  readonly interruptible?: boolean;
  readonly preemptible?: boolean;
}

/** Audio to play from a URL. */
export interface PlayMessage {
  readonly type: 'play';
  readonly source: string;
  readonly loop?: number;
  readonly interruptible?: boolean;
  readonly preemptible?: boolean;
}

/** Keypad tones to send into the call. */
export interface SendDigitsMessage {
  readonly type: 'sendDigits';
  readonly digits: string;
}

/**
 * Switches the speech language, the transcription language or both: at least one is present. The
 * platform accepts further settings on this message; this server sends none of them, so a builder
 * refuses them.
 */
export interface LanguageMessage {
  readonly type: 'language';
  readonly ttsLanguage?: string;
  readonly transcriptionLanguage?: string;
}

/** The kinds of caller input a session setting can name. */
export const CALLER_INPUT_KINDS = ['none', 'dtmf', 'speech', 'any'] as const;
export type CallerInputKinds = (typeof CALLER_INPUT_KINDS)[number];

/**
 * The settings of one language in a `config` message. `code` names the language to change;
 * without it the change applies to the language in use. An entry carries at least one setting
 * besides `code`.
 */
export interface ConfigLanguageSettings {
  readonly code?: string;
  readonly ttsProvider?: string;
  readonly voice?: string;
  readonly transcriptionProvider?: string;
  readonly speechModel?: string;
  /** Recognition hints, separated by commas. */
  readonly hints?: string;
}

/**
 * The session settings a `config` message may carry. The platform lets a session change more
 * than these; the list is kept to the settings this server sets when it answers a call, and a
 * builder refuses every other name.
 */
export interface ConfigSessionSettings {
  /** Which caller input stops agent speech. */
  readonly interruptible?: CallerInputKinds;
  /** Which caller input is reported while the agent speaks. */
  readonly reportInputDuringAgentSpeech?: CallerInputKinds;
  /** Whether keypad tones are detected and reported. */
  readonly dtmfDetection?: boolean;
}

/**
 * Changes settings during a call. A setting that is left out keeps its value. The message
 * carries at least one setting, in `language` or in `session`.
 */
export interface ConfigMessage {
  readonly type: 'config';
  readonly language?: ConfigLanguageSettings;
  readonly session?: ConfigSessionSettings;
}

/** Replaces the recognition hints of the language being recognised. */
export interface HintsMessage {
  readonly type: 'hints';
  /** Words and phrases, separated by commas. An empty string clears the hints. */
  readonly hints: string;
}

/** Ends the relay session deliberately. */
export interface EndMessage {
  readonly type: 'end';
  readonly handoffData?: string;
}

export type OutboundRelayMessage =
  | TextMessage
  | PlayMessage
  | SendDigitsMessage
  | LanguageMessage
  | ConfigMessage
  | HintsMessage
  | EndMessage;

/** The fields a builder takes: the message without its `type`. */
export type OutboundFields<Message extends OutboundRelayMessage> = Omit<Message, 'type'>;

/**
 * One builder per outbound message type. A builder returns a frozen message holding exactly the
 * listed fields, and throws a `TypeError` for an unknown field or a value of the wrong type: both
 * are programming mistakes, never caller input.
 */
export interface OutboundBuilders {
  text(fields: OutboundFields<TextMessage>): TextMessage;
  play(fields: OutboundFields<PlayMessage>): PlayMessage;
  sendDigits(fields: OutboundFields<SendDigitsMessage>): SendDigitsMessage;
  language(fields: OutboundFields<LanguageMessage>): LanguageMessage;
  config(fields: OutboundFields<ConfigMessage>): ConfigMessage;
  hints(fields: OutboundFields<HintsMessage>): HintsMessage;
  end(fields?: OutboundFields<EndMessage>): EndMessage;
}

/** The message schemas as the socket and the session use them. */
export interface RelayMessageCodec {
  /**
   * Reads one text frame. Never throws: anything that is not a documented message in its exact
   * shape comes back as `observed`, with field names only.
   */
  parseInbound(frame: string): RelayInbound;
  readonly outbound: OutboundBuilders;
  /**
   * The text frame for a message. Checks the message again and throws a `TypeError` for an
   * unknown field, so nothing reaches the platform that a builder would have refused.
   */
  serializeOutbound(message: OutboundRelayMessage): string;
}

/* ------------------------------------------------------------------------------------------ *
 * The relay socket as the call session sees it
 * ------------------------------------------------------------------------------------------ */

/**
 * The sending side of one call's relay socket. The call session sends through this port and
 * nothing else, so a typed caller or a test can stand in for the socket.
 */
export interface RelaySocketPort {
  /** True until the socket has closed or `close` was called. */
  readonly open: boolean;
  /**
   * Sends one message. Returns false, and sends nothing, when the socket is not open. Never
   * throws for a closed socket.
   */
  send(message: OutboundRelayMessage): boolean;
  /**
   * Closes the socket. Idempotent. To end a call deliberately send `end` first; closing alone
   * drops the call.
   */
  close(): void;
}

/** What ended a call, as the server learned it first. */
export const CALL_END_SOURCES = ['socket', 'status', 'expired'] as const;
/**
 * - `socket`: the relay socket closed.
 * - `status`: a signed status callback reported the call or the relay session over.
 * - `expired`: no socket claimed the call before its relay token ran out.
 */
export type CallEndSource = (typeof CALL_END_SOURCES)[number];

/** The receiving side of one call: what a socket delivers after a valid `setup`. */
export interface RelayCallHandler {
  /** One inbound message, in arrival order. Never called after `onClosed`. Must not throw. */
  onMessage(message: RelayCallMessage): void;
  /** The single teardown of the call. Called exactly once, whatever ended the call. */
  onClosed(source: CallEndSource): void;
}

/**
 * A caller's number in E.164 form: a plus sign, then 7 to 15 digits, the first not 0. Only the
 * incoming-call route makes one, from the `From` field of the signed webhook
 * (`http/caller-number.ts`). Server-internal: never logged, never spoken, never sent on, and used
 * only for the pairing attempt limit.
 */
export type CallerNumber = string & { readonly __callerNumber: true };

/** A call whose socket passed the handshake, sent a valid `setup` and claimed its relay token. */
export interface AcceptedCall {
  /** The internal handle: the only identifier of the call that may be logged. */
  readonly handle: CallHandle;
  /** The platform's identifier. Server-internal: never logged, never spoken, never sent on. */
  readonly callSid: CallSid;
  /**
   * The caller's number from the signed incoming-call webhook, present only when its `From` field
   * holds a phone number in E.164 form. Absent when that field holds anything else or is missing:
   * such a call shares the pairing attempt limit for withheld numbers. Server-internal: never
   * logged, never spoken, never sent on. It is used only for the pairing attempt limit: the
   * composition root turns it into a keyed hash once per call.
   */
  readonly callerNumber?: CallerNumber;
}

/**
 * Connects an accepted call to the application. Called once per call, after the relay token was
 * claimed; the returned handler receives every later message and the teardown.
 */
export type ConnectRelayCall = (call: AcceptedCall, port: RelaySocketPort) => RelayCallHandler;

/* ------------------------------------------------------------------------------------------ *
 * Signatures
 * ------------------------------------------------------------------------------------------ */

export const SIGNATURE_FAILURES = [
  'not-configured',
  'missing',
  'invalid',
  'wrong-account',
] as const;
/**
 * - `not-configured`: no signing secret, account or public URL is configured, so nothing can be
 *   validated and everything is refused.
 * - `missing`: the request has no signature header.
 * - `invalid`: the signature does not match.
 * - `wrong-account`: the signature matches but the request names another account.
 */
export type SignatureFailure = (typeof SIGNATURE_FAILURES)[number];

export type WebhookSignatureCheck =
  { readonly ok: true } | { readonly ok: false; readonly reason: SignatureFailure };

export type HandshakeSignatureCheck =
  | {
      readonly ok: true;
      /**
       * Which form of the relay URL matched: a short fixed label from the validator's own list
       * (letters and hyphens only), safe to log.
       */
      readonly form: string;
    }
  | { readonly ok: false; readonly reason: Exclude<SignatureFailure, 'wrong-account'> };

export interface WebhookSignatureInput {
  /** The route's path, such as `/voice/incoming`: a constant, never taken from the request. */
  readonly path: string;
  /** The value of the signature header, or undefined when the request has none. */
  readonly signature: string | undefined;
  /** The parsed form fields of the request body. */
  readonly params: Readonly<Record<string, string>>;
}

export interface HandshakeSignatureInput {
  /** The value of the signature header on the upgrade request, or undefined. */
  readonly signature: string | undefined;
}

/**
 * Validates the platform's signatures with the platform SDK and the account's signing secret.
 * The signed URL is always built from the configured public origin, never from the request's
 * host. There is no mode in which a check is skipped.
 */
export interface SignatureValidator {
  /**
   * A webhook: the signature over the public URL of `path` and the form fields, and then the
   * `AccountSid` field against the configured account.
   */
  validateWebhook(input: WebhookSignatureInput): WebhookSignatureCheck;
  /**
   * The relay socket's upgrade request: the signature against the public relay URL as the TwiML names
   * it, the one entry of the validator's fixed list, or against a port variant of that URL that the
   * platform SDK accepts for it. The account is not known at the handshake; it is checked from the
   * `setup` message with `isExpectedAccount`.
   */
  validateHandshake(input: HandshakeSignatureInput): HandshakeSignatureCheck;
  /** True when `accountSid` is the configured account. False when none is configured. */
  isExpectedAccount(accountSid: string): boolean;
}

/** Builds the validator from the configured public origin, account and signing secret. */
export type CreateSignatureValidator = (
  config: Pick<AppConfig, 'publicBaseUrl' | 'twilio'>,
) => SignatureValidator;

/* ------------------------------------------------------------------------------------------ *
 * Calls between the webhook and the socket
 * ------------------------------------------------------------------------------------------ */

export type AdmitCallResult =
  | {
      readonly ok: true;
      readonly handle: CallHandle;
      /** The one-use token for the TwiML `<Parameter>`. Never logged. */
      readonly relayToken: string;
    }
  | { readonly ok: false; readonly reason: 'connected' | 'ended' | 'full' };

export type ClaimCallResult =
  | { readonly ok: true; readonly call: AcceptedCall }
  | {
      readonly ok: false;
      readonly reason: 'unknown-call' | 'token-mismatch' | 'token-used' | 'expired' | 'ended';
    };

/** `ended`: this signal ended the call. `already-ended`: an earlier one did. `unknown-call`: never admitted. */
export type EndCallResult = 'ended' | 'already-ended' | 'unknown-call';

/** A call that has ended, as its listeners see it. It never carries the caller's number. */
export interface EndedCall {
  readonly handle: CallHandle;
  /** Server-internal: never logged. */
  readonly callSid: CallSid;
  readonly source: CallEndSource;
  /** True when a socket had claimed the call. */
  readonly wasConnected: boolean;
}

/** How many calls the store holds in each state. Counts only: safe to log. */
export interface CallCounts {
  readonly pending: number;
  readonly connected: number;
  readonly ended: number;
}

/**
 * The calls the server knows about, from the signed incoming-call webhook to the end of the
 * call. It is the one piece of state the webhooks and the relay socket share:
 *
 * - the webhook admits a call and puts the relay token it gets into the TwiML;
 * - the socket claims the call with the token from `setup`, once;
 * - whichever signal arrives first ends the call, and every later one is a no-op.
 *
 * All state is in memory and belongs to one app. The store logs nothing. It keeps a caller's
 * number only while the call waits for its socket.
 */
export interface PendingCallStore {
  /**
   * Admits a call from a signed incoming-call webhook and issues its relay token. Admitting a
   * call that is still waiting for its socket again replaces the token: the earlier one stops
   * working. Refused when the call is already connected or over, or when the store is full.
   *
   * `callerNumber` is the caller's number from that webhook, or null, the default, when it named
   * none. The store keeps it with the waiting call and hands it over once, in the call a claim
   * returns; it keeps no number after the claim or the end of the call, and puts none in an
   * ended call, the counts or a refusal. Admitting a waiting call again replaces its number with
   * the one this admit gives, none included. A refused admit keeps no number.
   */
  admit(callSid: CallSid, callerNumber?: CallerNumber | null): AdmitCallResult;
  /**
   * Claims a call for a socket whose `setup` named it. Succeeds once per call, with the current
   * token, before the token expires. A claim with a wrong token changes nothing, so the right
   * socket can still claim the call. A claim after the token ran out ends the call as `expired`.
   * The claimed call carries the caller's number when its admit gave one.
   */
  claim(callSid: CallSid, relayToken: string | null): ClaimCallResult;
  /** Ends a call. Idempotent: only the first signal for a call has an effect. */
  end(callSid: CallSid, source: CallEndSource): EndCallResult;
  /**
   * Registers a listener that is called once for every call that ends, after the store has
   * recorded the end. Returns the function that removes it.
   */
  onEnded(listener: (call: EndedCall) => void): () => void;
  counts(): CallCounts;
}

/* ------------------------------------------------------------------------------------------ *
 * Entry points of the adapter's parts
 * ------------------------------------------------------------------------------------------ */

export interface VoiceWebhookDeps {
  readonly config: AppConfig;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly signatures: SignatureValidator;
  readonly calls: PendingCallStore;
}

/**
 * Registers `POST /voice/incoming` and `POST /voice/status` on the given instance. Both refuse a
 * request whose signature or account does not validate with status 403 and no TwiML. The
 * incoming-call route admits the call, with the caller's number when its `From` field holds a
 * phone number, and answers with the TwiML that connects it to the relay socket. The status route
 * ends the call in the store and answers with a hang-up; when the callback reports that the relay
 * session failed while the call is still in progress, the hang-up follows one line said in the
 * platform's own voice.
 */
export type RegisterVoiceWebhooks = (
  fastify: FastifyInstance,
  deps: VoiceWebhookDeps,
) => Promise<void>;

export interface RelaySocketDeps {
  readonly config: AppConfig;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly signatures: SignatureValidator;
  readonly calls: PendingCallStore;
  readonly messages: RelayMessageCodec;
  readonly connect: ConnectRelayCall;
}

/**
 * Registers the WebSocket at `/voice/relay` on the given instance. The handshake signature is
 * validated before the upgrade is accepted. The first message must be a `setup` that names the
 * configured account and claims a call with its relay token; then `connect` is called once and
 * every later message goes to its handler. One socket per call. The handler's `onClosed` is
 * called exactly once, when the socket closes or the store reports the call over, and the socket
 * ends the call in the store when it closes. If `connect` or a handler throws, the socket is
 * closed and the call ends the same way.
 */
export type RegisterRelaySocket = (
  fastify: FastifyInstance,
  deps: RelaySocketDeps,
) => Promise<void>;
