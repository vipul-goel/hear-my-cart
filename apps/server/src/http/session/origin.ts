import type { AppConfig } from '../../config/index.js';

/**
 * The host names a page may be served from in local mode: this machine's loopback names, as the
 * URL parser writes them.
 */
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * A scheme, `://` and an authority with nothing after it: no path (not even `/`), query or
 * fragment, and no `@` or backslash, which the URL parser would read as credentials or a path.
 */
const ORIGIN_SHAPE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#@\\]+$/;

/** A `Host` header: an authority alone. */
const HOST_SHAPE = /^[^/?#@\\]+$/;

/** True when every character is visible ASCII: no space, control character or other script. */
function isVisibleAscii(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return false;
  }
  return text.length > 0;
}

/** `text` parsed as an http or https URL with a host and nothing after it; otherwise null. */
function bareHttpUrl(text: string): URL | null {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  return url.hostname === '' ? null : url;
}

/** An `Origin` header parsed as an http or https origin, or null for anything else. */
function parseOrigin(origin: string): URL | null {
  if (!isVisibleAscii(origin) || !ORIGIN_SHAPE.test(origin)) return null;
  return bareHttpUrl(origin);
}

/** The host and port a `Host` header names, read with the origin's scheme; null if malformed. */
function requestHost(scheme: string, host: string): string | null {
  if (!isVisibleAscii(host) || !HOST_SHAPE.test(host)) return null;
  return bareHttpUrl(`${scheme}//${host}`)?.host ?? null;
}

/** The origin of the configured public base URL, or null when none is set or it does not parse. */
function publicOrigin(publicBaseUrl: string | null): string | null {
  if (publicBaseUrl === null) return null;
  try {
    return new URL(publicBaseUrl).origin;
  } catch {
    return null;
  }
}

/**
 * The one origin rule of the register's browser endpoints: the lane endpoint and the register
 * socket (docs/TRD.md section 14; EC-SEC-09 and EC-SEC-22 in docs/EDGE_CASES.md).
 *
 * The `Origin` header must be an http or https origin with nothing after its authority: a missing
 * header, `null`, an empty value and anything malformed are refused. It is allowed when:
 * - it is the origin of `PUBLIC_BASE_URL`, when that is set, in any mode; or
 * - in local mode only, its host name is `localhost`, `127.0.0.1` or `[::1]` and its host and port
 *   equal the request's `Host` header.
 * Both sides are compared after parsing, the `Host` header with the origin's scheme, so letter case
 * and default ports do not matter. Production allows the public origin and nothing else.
 */
export function isAllowedOrigin(
  config: Pick<AppConfig, 'mode' | 'publicBaseUrl'>,
  origin: string | undefined,
  host: string | undefined,
): boolean {
  if (typeof origin !== 'string') return false;
  const parsed = parseOrigin(origin);
  if (parsed === null) return false;
  if (parsed.origin === publicOrigin(config.publicBaseUrl)) return true;
  if (config.mode !== 'local' || !LOOPBACK_HOSTNAMES.has(parsed.hostname)) return false;
  if (typeof host !== 'string') return false;
  return requestHost(parsed.protocol, host) === parsed.host;
}
