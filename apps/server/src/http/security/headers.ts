import type { AppConfig } from '../../config/index.js';

/** The security headers of one app: each name with its value. Every answer carries all of them. */
export type SecurityHeaders = Readonly<Record<string, string>>;

/** One year, in seconds. */
const HSTS_MAX_AGE_S = 31_536_000;

/** The device features a page may ask a browser for that the register never uses. */
const UNUSED_FEATURES = [
  'accelerometer',
  'camera',
  'display-capture',
  'geolocation',
  'gyroscope',
  'magnetometer',
  'microphone',
  'midi',
  'payment',
  'usb',
] as const;

/**
 * The content security policy, as narrow as the built web app allows. The page is one HTML file
 * with one module script, one stylesheet and the font files the stylesheet names, all files of this
 * server; it has no inline script, style or font, no image, frame or media file (its chime is made
 * with Web Audio), and it talks to this server only: one request for a lane and one WebSocket. So
 * everything is off but those four.
 *
 * `'self'` in `connect-src` covers the WebSocket of the page's own host. Some older browsers read
 * it as covering http and https only, so the public origin's socket is also named when it is known.
 */
function contentSecurityPolicy(publicBaseUrl: string | null): string {
  const sockets = publicBaseUrl === null ? '' : ` ${publicBaseUrl.replace(/^http/, 'ws')}`;
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    `connect-src 'self'${sockets}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/**
 * The headers every answer of the app carries (docs/TRD.md section 14).
 *
 * - `Referrer-Policy` is `same-origin` and not `no-referrer`: under `no-referrer` a browser sends
 *   `Origin: null` with the page's own request for a lane, and the lane route refuses that origin.
 * - `Permissions-Policy` leaves `autoplay` alone, because the page plays a chime.
 * - `Strict-Transport-Security` is sent in production only, where the public URL must be https. A
 *   local server speaks plain http, and a browser that had read the header would no longer open it.
 *   It covers this host alone: the server cannot speak for the subdomains of a host it was given.
 */
export function securityHeadersFor(
  config: Pick<AppConfig, 'mode' | 'publicBaseUrl'>,
): SecurityHeaders {
  return Object.freeze({
    'content-security-policy': contentSecurityPolicy(config.publicBaseUrl),
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'permissions-policy': UNUSED_FEATURES.map((feature) => `${feature}=()`).join(', '),
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
    ...(config.mode === 'production'
      ? { 'strict-transport-security': `max-age=${HSTS_MAX_AGE_S}` }
      : {}),
  });
}
