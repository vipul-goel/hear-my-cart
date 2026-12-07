import { createHmac } from 'node:crypto';

/*
 * The platform's request signature, computed here with node:crypto alone: HMAC-SHA1 with the
 * signing secret over the URL followed by every form field, sorted by name, each written as its
 * name and then its value, in base64. A socket handshake has no form fields.
 */

/** The signature of a webhook: `url` is the public URL the platform posts to. */
export function signWebhook(
  secret: string,
  url: string,
  fields: Readonly<Record<string, string>>,
): string {
  let data = url;
  for (const name of Object.keys(fields).sort()) data += `${name}${fields[name] ?? ''}`;
  return createHmac('sha1', secret).update(data, 'utf8').digest('base64');
}

/** The signature of a socket handshake over `url`, the relay URL as the platform names it. */
export function signHandshake(secret: string, url: string): string {
  return signWebhook(secret, url, {});
}
