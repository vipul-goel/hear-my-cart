import { TYPED_CALL_PATH } from './protocol.js';

/*
 * Who may open a typed call's socket. A phone call proves itself with the platform's signature; a
 * typed call has none, so its handshake must look like the one the terminal makes.
 */

/** Why a handshake was refused: the only thing a log line says of it. */
export type TypedCallRefusal =
  /** The other end of the connection is not a loopback address. */
  | 'peer'
  /** The request is not HTTP/1.1, or its target is not exactly the typed call's path. */
  | 'request-line'
  /** A header the terminal does not send, such as `Origin` or one a proxy adds. */
  | 'unlisted-header'
  /** A header that is there more than once. */
  | 'repeated-header'
  /** A header the terminal sends is not there. */
  | 'missing-header'
  /** `Host` is not a loopback name with the port the connection came in on. */
  | 'host';

/** The parts of an upgrade request the check reads. */
export interface HandshakeRequest {
  /** The version of HTTP the request was made in, such as `1.1`. */
  readonly httpVersion: string;
  /** The request's target as it was sent: not decoded, and with nothing taken off. */
  readonly url?: string | undefined;
  /** The header names and values in turn, as they came in: repeated ones are all there. */
  readonly rawHeaders: readonly string[];
  readonly socket: {
    readonly remoteAddress?: string | undefined;
    readonly localPort?: number | undefined;
  };
}

/**
 * The headers of the terminal's handshake: the five a WebSocket client cannot do without. The
 * terminal turns compression off, so `sec-websocket-extensions` is not among them.
 */
const TERMINAL_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'connection',
  'upgrade',
  'sec-websocket-key',
  'sec-websocket-version',
]);

/** 127.0.0.0/8, also written as an IPv6 address, and ::1. */
const LOOPBACK_ADDRESS = /^(?:(?:::ffff:)?127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1)$/i;
/** A loopback name and a port. A `Host` without a port names port 80, and is not taken. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})$/i;

/**
 * Why a typed call's handshake is refused, or null when it is taken. All of this must hold, checked
 * in this order, and the first that does not gives the reason:
 *
 * - The other end of the connection is a loopback address. This is necessary and by itself proves
 *   nothing: a page in a browser on this computer, and a proxy or tunnel that runs on it, connect
 *   from a loopback address too. The rest of the check is there for them.
 * - The request is HTTP/1.1 and its target is exactly TYPED_CALL_PATH, character for character. A
 *   target may also be a whole URL, whose host then counts in place of `Host`, while the router
 *   takes the path alone. No such target is taken, whatever host it names, and neither is one with
 *   a query string or with the path spelled another way.
 * - Every header is one of the five the terminal sends, each there once. A web page cannot open a
 *   socket without an `Origin` header, so every page is refused, this server's own included. A
 *   proxy or tunnel that adds a header of any name is refused, so no list of their headers is kept.
 * - `Host` names a loopback name and the port the connection came in on. A request whose `Host` is
 *   another name is refused, also when that name was made to resolve to this computer, and so is
 *   one whose `Host` has another port.
 *
 * What it does not see: whoever can send exactly the terminal's handshake is taken for the
 * terminal. A raw TCP forward that someone sets up themselves adds nothing to the request, and one
 * that is aimed at a loopback address of this computer comes from one too. When it listens on
 * another machine at the same port number, as an SSH local forward can, the terminal run there
 * reaches the route unchanged, because its `Host` is already right; at another port number the
 * client must forge `Host`. A proxy that is set to rewrite `Host` and adds nothing looks like the
 * terminal too. Every program on this computer can make the handshake as well. The check is a guard
 * for a development server and no sign-in, and the route it guards does not exist in production.
 *
 * A server on port 80 takes no typed call, because a client leaves that port out of `Host`.
 */
export function handshakeRefusalOf(request: HandshakeRequest): TypedCallRefusal | null {
  const { httpVersion, url, rawHeaders, socket } = request;
  if (!LOOPBACK_ADDRESS.test(socket.remoteAddress ?? '')) return 'peer';
  if (httpVersion !== '1.1' || url !== TYPED_CALL_PATH) return 'request-line';

  const values = new Map<string, string>();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? '').toLowerCase();
    if (!TERMINAL_HEADERS.has(name)) return 'unlisted-header';
    if (values.has(name)) return 'repeated-header';
    values.set(name, rawHeaders[index + 1] ?? '');
  }
  if (values.size !== TERMINAL_HEADERS.size) return 'missing-header';

  const port = LOOPBACK_HOST.exec(values.get('host') ?? '')?.[1];
  if (port === undefined || port !== String(socket.localPort)) return 'host';
  return null;
}
