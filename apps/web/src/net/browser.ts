import type { RegisterClientDependencies } from './dependencies.js';

/**
 * The register client's dependencies in a browser. Each reads its browser global only when it is
 * called, so making them, and a client over them, while rendering on a server touches nothing.
 */
export function browserDependencies(): RegisterClientDependencies {
  return {
    openSocket: (url) => new WebSocket(url),
    fetch: (url, init) => window.fetch(url, init),
    setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
    clearTimeout: (handle) => {
      window.clearTimeout(handle);
    },
    now: () => Date.now(),
    randomBytes: (length) => window.crypto.getRandomValues(new Uint8Array(length)),
    pageOrigin: () => window.location.origin,
  };
}
