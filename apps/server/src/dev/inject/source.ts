/*
 * Who may use the test seam: programs on this computer, and nobody through a proxy or a tunnel.
 */

/** The parts of a request the check reads. */
export interface SeamRequest {
  /** The request's target as it was sent. */
  readonly url?: string | undefined;
  /** The header names and values in turn, as they came in: repeated ones are all there. */
  readonly rawHeaders: readonly string[];
  readonly socket: { readonly remoteAddress?: string | undefined };
}

/** 127.0.0.0/8, also written as an IPv6 address, and ::1. */
const LOOPBACK_ADDRESS = /^(?:(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1)$/i;
/** A loopback name, with or without a port. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

/**
 * The headers a proxy, a tunnel or a content network adds to what it passes on: the standard ones,
 * the common ones without a standard, and the families that hosts name after themselves.
 */
const FORWARDING_HEADER = new RegExp(
  [
    '^(?:forwarded|via|client-ip|true-client-ip|cdn-loop)$',
    '^x-(?:forwarded|original|real-ip|client-ip|cluster-client-ip|remote-ip|remote-addr|proxy)',
    '^x-(?:amzn|amz-cf|azure|appengine|envoy|railway|vercel)-',
    '^(?:cf|fly|fastly|ngrok|tailscale)-',
  ].join('|'),
  'i',
);

/**
 * Whether a request to the seam comes from this computer. All of this must hold:
 *
 * - The other end of the connection is a loopback address. The address is that of the connection
 *   itself, never one that a forwarded header or the trusted-proxy setting gives.
 * - No header says that something passed the request on. A proxy or tunnel that runs on this
 *   computer connects from a loopback address too, so this is what tells it apart.
 * - Every `Host` is a loopback name, so a name that was made to resolve to this computer is
 *   refused. Any port is taken: the page server of the web app passes on the page's own `Host`.
 *   A target that is a whole URL is refused, since its host would count in place of `Host`.
 *
 * What it does not see: a forward that adds no header and keeps or writes a loopback `Host`. The
 * check is a guard for a development server and no sign-in; in production the seam is not there.
 */
export function comesFromThisComputer(request: SeamRequest): boolean {
  if (!LOOPBACK_ADDRESS.test(request.socket.remoteAddress ?? '')) return false;
  if (!(request.url ?? '').startsWith('/')) return false;
  let hosts = 0;
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    const name = request.rawHeaders[index] ?? '';
    if (FORWARDING_HEADER.test(name)) return false;
    if (name.toLowerCase() !== 'host') continue;
    if (!LOOPBACK_HOST.test(request.rawHeaders[index + 1] ?? '')) return false;
    hosts += 1;
  }
  return hosts > 0;
}
