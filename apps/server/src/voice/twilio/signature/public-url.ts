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
  /**
   * The socket origin with its scheme's default port written out (443 for wss, 80 for ws), such
   * as `wss://example.com:443`. Null when the configured origin names a port of its own.
   */
  readonly socketOriginWithDefaultPort: string | null;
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
  const defaultPort = socketScheme === 'wss' ? '443' : '80';
  return Object.freeze({
    httpOrigin: `${scheme}://${authority}`,
    socketOrigin: `${socketScheme}://${authority}`,
    socketOriginWithDefaultPort:
      port === undefined ? `${socketScheme}://${host}:${defaultPort}` : null,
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

/** One form of the relay URL that a handshake signature may have been computed over. */
export interface RelayUrlCandidate {
  /** A short fixed label, letters and hyphens only, safe to log. */
  readonly label: string;
  /** The URL of this form for an origin, or null when the form does not apply to it. */
  readonly url: (origin: PublicOrigin) => string | null;
}

/**
 * The only forms of the relay URL a handshake signature is checked against, in this order. The
 * platform's documentation does not say which form of the socket URL it signs when it opens the
 * relay socket, so the check accepts exactly these three and reports which one matched. The first
 * live call shows which form is really used; the others are then removed.
 *
 * - `wss-url`: the URL the TwiML gives the platform, the public origin under `wss://` (`ws://` for
 *   an http origin) plus the path.
 * - `wss-url-with-port`: the same URL with the scheme's default port written out, 443 for wss and
 *   80 for ws. It applies only when the configured origin names no port, and is skipped otherwise.
 * - `https-url`: the public origin as configured plus the path.
 *
 * The SDK also accepts a few port variants of each form; see the validator.
 */
export const RELAY_URL_CANDIDATES: readonly RelayUrlCandidate[] = Object.freeze([
  Object.freeze({ label: 'wss-url', url: relaySocketUrl }),
  Object.freeze({
    label: 'wss-url-with-port',
    url: (origin: PublicOrigin) =>
      origin.socketOriginWithDefaultPort === null
        ? null
        : `${origin.socketOriginWithDefaultPort}${VOICE_RELAY_PATH}`,
  }),
  Object.freeze({
    label: 'https-url',
    url: (origin: PublicOrigin) => `${origin.httpOrigin}${VOICE_RELAY_PATH}`,
  }),
]);
