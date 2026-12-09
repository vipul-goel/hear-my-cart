import type { LaneFetch } from './lane-request.js';

/** What the register client uses of a browser `WebSocket`. */
export interface RegisterSocket {
  /** As `WebSocket.readyState`: 1 while open. */
  readonly readyState: number;
  addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
  addEventListener(type: 'close', listener: (event: { readonly code: number }) => void): void;
  send(data: string): void;
  close(code?: number): void;
}

/**
 * Everything the register client takes from the browser, so that it runs and is tested without one.
 * Each is read only when the client needs it, never when the client is made, so that a client made
 * while rendering on a server touches no browser global.
 */
export interface RegisterClientDependencies {
  /** Opens a socket: `new WebSocket(url)` in a browser. */
  readonly openSocket: (url: string) => RegisterSocket;
  /** `fetch` in a browser. */
  readonly fetch: LaneFetch;
  readonly setTimeout: (callback: () => void, delayMs: number) => number;
  readonly clearTimeout: (handle: number) => void;
  /** The browser's clock, in milliseconds since the Unix epoch. */
  readonly now: () => number;
  /** `length` bytes from a cryptographically secure random source. */
  readonly randomBytes: (length: number) => Uint8Array;
  /** The page's origin, for example `https://register.example.com`. */
  readonly pageOrigin: () => string;
}
