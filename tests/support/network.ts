import net from 'node:net';
import process from 'node:process';

/*
 * The outbound network block for tests. Every TCP and TLS client in Node, whether it is `fetch`,
 * `node:http`, `node:https`, `node:net` or `node:tls`, opens its connection through
 * `net.Socket.prototype.connect`. Replacing that one method refuses a connection to any host that
 * is not this machine before a name lookup or a packet can happen.
 */

/** The text of the refusal. It names no host, port or address. */
export const NETWORK_BLOCKED_MESSAGE =
  'Tests may not use the network: only connections to this machine (loopback) are allowed.';

/** The error a refused connection fails with. */
export class NetworkBlockedError extends Error {
  readonly code = 'ERR_TEST_NETWORK_BLOCKED';

  constructor() {
    super(NETWORK_BLOCKED_MESSAGE);
    this.name = 'NetworkBlockedError';
  }
}

/** Splits an IPv6 address into its eight 16-bit groups, or null when it is not well formed. */
function ipv6Groups(address: string): number[] | null {
  let text = address;
  const embedded = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (embedded !== null) {
    const octets = embedded.slice(1, 5).map(Number);
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    text = `${text.slice(0, embedded.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === undefined || halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves[1] === undefined || halves[1] === '' ? [] : halves[1].split(':');
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...new Array<string>(missing).fill('0'), ...tail].map((group) =>
    /^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN,
  );
  return groups.some(Number.isNaN) ? null : groups;
}

/**
 * True for `localhost`, any IPv4 address in 127.0.0.0/8, `::1` and the IPv4-mapped form of a
 * loopback address (`::ffff:127.0.0.1` or `::ffff:7f00:1`). Brackets and a zone suffix are ignored.
 */
export function isLoopbackHost(host: string): boolean {
  let name = host.trim().toLowerCase();
  if (name.startsWith('[') && name.endsWith(']')) name = name.slice(1, -1);
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name === 'localhost') return true;
  if (net.isIPv4(name)) return name.startsWith('127.');
  const zone = name.indexOf('%');
  if (zone !== -1) name = name.slice(0, zone);
  if (!net.isIPv6(name)) return false;
  const groups = ipv6Groups(name);
  if (groups === null) return false;
  const leadingZeros = groups.slice(0, 5).every((group) => group === 0);
  if (leadingZeros && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) return true;
  return leadingZeros && groups[5] === 0xffff && (groups[6] ?? 0) >> 8 === 127;
}

/**
 * The host a `Socket.prototype.connect` call is aimed at, or null for a path (local IPC)
 * connection. The call forms are `(options)`, `(port, host)` and `(path)`.
 */
function targetHost(args: readonly unknown[]): string | null {
  // `net.connect` hands the method its arguments already normalised, as one array: [options, callback].
  const [first, second] =
    args.length === 1 && Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === 'object' && first !== null) {
    const options = first as { path?: unknown; host?: unknown };
    if (typeof options.path === 'string') return null;
    return typeof options.host === 'string' && options.host !== '' ? options.host : 'localhost';
  }
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    return typeof second === 'string' && second !== '' ? second : 'localhost';
  }
  return null;
}

const INSTALLED = Symbol.for('hear-my-cart.tests.networkBlock');

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;

/** True when the block is in place in this process. */
export function isNetworkBlockInstalled(): boolean {
  return (net.Socket.prototype as unknown as Record<symbol, unknown>)[INSTALLED] === true;
}

/**
 * Refuses every TCP or TLS connection to a host that is not loopback. The refused socket is
 * destroyed with a `NetworkBlockedError` on the next turn, the way a failed connection reports,
 * so every client library sees an ordinary connection error. Loopback connections, listening
 * sockets and path (IPC) connections are untouched. Safe to call more than once.
 */
export function installNetworkBlock(): void {
  if (isNetworkBlockInstalled()) return;
  const original = Reflect.get(net.Socket.prototype, 'connect') as Connect;
  const guarded: Connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const host = targetHost(args);
    if (host !== null && !isLoopbackHost(host)) {
      const error = new NetworkBlockedError();
      process.nextTick(() => {
        this.destroy(error);
      });
      return this;
    }
    return original.apply(this, args);
  };
  Object.defineProperty(net.Socket.prototype, 'connect', {
    value: guarded,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(net.Socket.prototype, INSTALLED, { value: true, configurable: true });
}
