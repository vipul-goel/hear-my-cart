import { createHmac, createSecretKey, hkdfSync, timingSafeEqual } from 'node:crypto';

import type { RandomSource } from '@hear-my-cart/domain/kernel';

import type { Secret } from '../../config/index.js';

/** The name of the cookie that carries a cashier session. */
export const SESSION_COOKIE_NAME = 'hmc_session';

/**
 * Names this one use of the session secret. The signing key is derived from the secret with this
 * label (HKDF with SHA-256), so it serves nothing else, and no other use of the secret can make or
 * check a session cookie.
 */
const SIGNING_KEY_LABEL = 'register session cookie: signing key, version 1';

/** The length of the derived signing key, in bytes. */
const SIGNING_KEY_BYTES = 32;

/** A session ID is 32 random bytes: eight 32-bit draws. */
const SESSION_ID_DRAWS = 8;

/**
 * A cookie value: the session ID, a dot and the MAC of the ID. Each is 32 bytes in base64url
 * without padding, 43 characters. Nothing else is accepted: no quotes, spaces or percent-encoding.
 */
const COOKIE_VALUE = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;

export interface SessionCookieOptions {
  /** The secret the signing key is derived from. */
  readonly secret: Secret;
  /** Marks the cookie `Secure`: in production. */
  readonly secure: boolean;
}

/** Makes and reads the cookie of a cashier session. Holds no session. */
export interface SessionCookies {
  /** A new session ID: 32 bytes from the random source, in base64url. */
  drawId(random: RandomSource): string;
  /** The cookie value that carries a session ID: the ID, a dot and its MAC. */
  valueFor(id: string): string;
  /** The `Set-Cookie` header value that carries a session ID. */
  setCookieFor(id: string): string;
  /**
   * The session ID a request's `Cookie` header carries, or null. The header must name the session
   * cookie exactly once, with a value of the right form whose MAC is right; the MAC is compared in
   * constant time. Never throws.
   */
  idFrom(cookieHeader: string | undefined): string | null;
}

/** Every value a `Cookie` header gives the named cookie, in order. */
function cookieValues(header: string, name: string): string[] {
  const values: string[] = [];
  for (const pair of header.split(';')) {
    const equals = pair.indexOf('=');
    if (equals !== -1 && pair.slice(0, equals).trim() === name) {
      values.push(pair.slice(equals + 1).trim());
    }
  }
  return values;
}

/**
 * The session cookie (docs/TRD.md section 14): an opaque random ID signed with HMAC-SHA-256 under a
 * key derived from the session secret for this use alone. The cookie is `HttpOnly`,
 * `SameSite=Strict` and `Path=/`, `Secure` in production, and has no `Domain`, `Max-Age` or
 * `Expires`: it lasts for the browser session, and the server's idle timer decides when the session
 * ends. Building it draws nothing from the random source.
 */
export function createSessionCookies(options: SessionCookieOptions): SessionCookies {
  const signingKey = createSecretKey(
    new Uint8Array(
      hkdfSync('sha256', options.secret.reveal(), '', SIGNING_KEY_LABEL, SIGNING_KEY_BYTES),
    ),
  );
  const attributes = `Path=/; HttpOnly; SameSite=Strict${options.secure ? '; Secure' : ''}`;

  const macOf = (id: string): string =>
    createHmac('sha256', signingKey).update(id, 'utf8').digest('base64url');
  const valueFor = (id: string): string => `${id}.${macOf(id)}`;

  return {
    drawId(random) {
      const bytes = Buffer.alloc(SESSION_ID_DRAWS * 4);
      for (let draw = 0; draw < SESSION_ID_DRAWS; draw += 1) {
        bytes.writeUInt32BE(random.nextUint32() >>> 0, draw * 4);
      }
      return bytes.toString('base64url');
    },
    valueFor,
    setCookieFor: (id) => `${SESSION_COOKIE_NAME}=${valueFor(id)}; ${attributes}`,
    idFrom(cookieHeader) {
      try {
        if (typeof cookieHeader !== 'string') return null;
        const values = cookieValues(cookieHeader, SESSION_COOKIE_NAME);
        if (values.length !== 1) return null;
        const match = COOKIE_VALUE.exec(values[0] ?? '');
        const id = match?.[1];
        const mac = match?.[2];
        if (id === undefined || mac === undefined) return null;
        const given = Buffer.from(mac, 'utf8');
        const expected = Buffer.from(macOf(id), 'utf8');
        return given.length === expected.length && timingSafeEqual(given, expected) ? id : null;
      } catch {
        return null;
      }
    },
  };
}
