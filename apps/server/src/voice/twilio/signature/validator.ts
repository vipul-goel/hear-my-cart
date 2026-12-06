import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

import { validateRequest } from 'twilio/lib/webhooks/webhooks.js';

import type { Secret } from '../../../config/index.js';
import type {
  CreateSignatureValidator,
  HandshakeSignatureCheck,
  WebhookSignatureCheck,
} from '../types.js';
import {
  RELAY_URL_CANDIDATES,
  parsePublicOrigin,
  webhookUrl,
  type PublicOrigin,
} from './public-url.js';

/** The form field of a webhook that names the account the request belongs to. */
export const ACCOUNT_FIELD = 'AccountSid';

/** Compares two values without stopping at the first difference. */
function sameValue(expected: string, given: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(given, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Everything a check needs, present only when all of it is configured. */
interface Signing {
  readonly origin: PublicOrigin;
  readonly accountSid: Secret;
  readonly authToken: Secret;
}

/**
 * Builds the validator from the configured public origin, account and signing secret.
 *
 * - Every check goes through the platform SDK's `validateRequest`. No algorithm is ever passed,
 *   so the SDK's default applies.
 * - Besides the URL as given, the SDK accepts a signature over the URL with any port removed and,
 *   when the URL names no port, over the URL with `:443` added if it is an https URL or `:80` if
 *   it is any other URL (it knows no other default). It also tries the URL as the WHATWG URL
 *   parser rewrites it, in the same ways. So:
 *   - a webhook (`https://host/path`) also validates over `https://host:443/path`; with an origin
 *     that names a port, it also validates over the URL without that port;
 *   - a handshake form such as `wss://host/voice/relay` also validates over
 *     `wss://host:80/voice/relay`, not over `:443`; that is why the candidate list carries the
 *     `:443` form as its own entry. A form that names a port also validates without it.
 * - The signed URL is the configured public origin plus a constant path. The request's Host
 *   header, forwarded headers, protocol and URL are never used.
 * - The signing secret leaves its `Secret` only inside the call into the SDK. It is never logged,
 *   thrown or put into an error message.
 * - When the public origin, the account or the signing secret is missing (or the origin is not a
 *   plain http(s) origin), every check fails as `not-configured`. There is no option, mode or
 *   setting that skips or relaxes a check.
 */
export const createSignatureValidator: CreateSignatureValidator = (config) => {
  const { accountSid, authToken } = config.twilio;
  const origin = config.publicBaseUrl === null ? null : parsePublicOrigin(config.publicBaseUrl);
  const signing: Signing | null =
    origin === null || accountSid === null || authToken === null || authToken.length === 0
      ? null
      : { origin, accountSid, authToken };

  /** True when the SDK accepts `signature` over `url` and `params`. Never throws. */
  const sdkAccepts = (
    secret: Secret,
    signature: string,
    url: string,
    params: Readonly<Record<string, string>>,
  ): boolean => {
    try {
      return validateRequest(secret.reveal(), signature, url, params);
    } catch {
      // The SDK parses the URL; a URL it cannot parse validates nothing.
      return false;
    }
  };

  const isExpected = (given: string): boolean =>
    signing !== null && sameValue(signing.accountSid.reveal(), given);

  return {
    validateWebhook(input): WebhookSignatureCheck {
      if (signing === null) return { ok: false, reason: 'not-configured' };
      if (input.signature === undefined || input.signature === '') {
        return { ok: false, reason: 'missing' };
      }
      const url = webhookUrl(signing.origin, input.path);
      if (!sdkAccepts(signing.authToken, input.signature, url, input.params)) {
        return { ok: false, reason: 'invalid' };
      }
      const account = Object.hasOwn(input.params, ACCOUNT_FIELD)
        ? input.params[ACCOUNT_FIELD]
        : undefined;
      if (account === undefined || !isExpected(account)) {
        return { ok: false, reason: 'wrong-account' };
      }
      return { ok: true };
    },

    validateHandshake(input): HandshakeSignatureCheck {
      if (signing === null) return { ok: false, reason: 'not-configured' };
      if (input.signature === undefined || input.signature === '') {
        return { ok: false, reason: 'missing' };
      }
      for (const candidate of RELAY_URL_CANDIDATES) {
        const url = candidate.url(signing.origin);
        if (url === null) continue;
        if (sdkAccepts(signing.authToken, input.signature, url, {})) {
          return { ok: true, form: candidate.label };
        }
      }
      return { ok: false, reason: 'invalid' };
    },

    isExpectedAccount(given: string): boolean {
      return isExpected(given);
    },
  };
};
