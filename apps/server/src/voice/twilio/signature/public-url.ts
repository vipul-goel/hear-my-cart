import { VOICE_RELAY_PATH } from '../types.js';

/*
 * The externally visible URLs of the telephony endpoints. Every URL the server signs against or
 * puts into TwiML is built here, from the configured public origin and a constant path. Nothing
 * from a request (its Host header, forwarded headers, protocol or URL) is ever used.
 */

/** The configured public origin, in the forms the telephony endpoints use. */
export interface PublicOrigin {
  /** The origin as configured, such as `https://example.com`, with no trailing slash. */
  readonly httpOrigin: string;
  /** The same origin with its scheme mapped from https to wss (http to ws). */
  readonly socketOrigin: string;
}

/**
 * An origin: http or https, a host with an optional port, and nothing else (no credentials, path,
 * query or fragment). The configuration has already checked the value; this is a second, narrower
 * check so that an unusable value fails closed here too.
 */
const ORIGIN = /^(https?):\/\/([A-Za-z0-9.-]+)(?::([0-9]{1,5}))?$/;

/** Parses the configured public origin. Null for anything that is not a plain http(s) origin. */
export function parsePublicOrigin(value: string): PublicOrigin | null {
  const match = ORIGIN.exec(value);
  if (match === null) return null;
  const [, scheme, host, port] = match;
  if (scheme === undefined || host === undefined) return null;
  const authority = port === undefined ? host : `${host}:${port}`;
  const socketScheme = scheme === 'https' ? 'wss' : 'ws';
  return Object.freeze({
    httpOrigin: `${scheme}://${authority}`,
    socketOrigin: `${socketScheme}://${authority}`,
  });
}

/** The public URL of a webhook path, such as `https://example.com/voice/incoming`. */
export function webhookUrl(origin: PublicOrigin, path: string): string {
  return `${origin.httpOrigin}${path}`;
}

/** The secure socket URL of the relay, as the TwiML names it: `wss://example.com/voice/relay`. */
export function relaySocketUrl(origin: PublicOrigin): string {
  return `${origin.socketOrigin}${VOICE_RELAY_PATH}`;
}

/** A form of the relay URL that a handshake signature may have been computed over. */
export interface RelayUrlCandidate {
  /** A short fixed label, letters and hyphens only, safe to log. */
  readonly label: string;
  /** The URL of this form for an origin. */
  readonly url: (origin: PublicOrigin) => string;
}

/**
 * The relay URLs that the validator gives the platform SDK to check a handshake signature against:
 * one. The platform's documentation does not say which form of the socket URL it signs when it opens
 * the relay socket; on live calls the signature matched this check.
 *
 * - `wss-url`: the URL the TwiML gives the platform, the public origin under `wss://` (`ws://` for
 *   an http origin) plus the path.
 *
 * For this one URL the SDK accepts a signature over a port variant too: the same URL with `:80`
 * written out when the origin names no port, and without its port when the origin names one. The
 * label does not tell these apart. A signature over the URL with `:443` added, or over the
 * `https://` URL, is refused. See the validator.
 */
export const RELAY_URL_CANDIDATES: readonly RelayUrlCandidate[] = Object.freeze([
  Object.freeze({ label: 'wss-url', url: relaySocketUrl }),
]);
