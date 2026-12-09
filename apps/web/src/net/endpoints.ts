import { DEMO_LANES_PATH, REGISTER_EVENTS_PATH } from '@hear-my-cart/contracts';

/** The page's origin as a URL. The register runs only on an http or https page. */
function pageUrl(origin: string): URL {
  const url = new URL(origin);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('The register runs only on an http or https page.');
  }
  return url;
}

/**
 * The register socket on the page's own origin: `wss:` on an https page and `ws:` on an http page.
 * The browser authenticates with its session cookie, so the URL carries nothing secret, and nothing
 * but the scheme, host and path is taken from the page.
 */
export function registerSocketUrl(origin: string): string {
  const page = pageUrl(origin);
  const scheme = page.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${page.host}${REGISTER_EVENTS_PATH}`;
}

/** The lane route on the page's own origin. */
export function laneRequestUrl(origin: string): string {
  return `${pageUrl(origin).origin}${DEMO_LANES_PATH}`;
}
