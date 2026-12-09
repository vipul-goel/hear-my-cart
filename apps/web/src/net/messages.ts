import { ServerEventSchema, type ServerEvent } from '@hear-my-cart/contracts';

/**
 * The server event in one socket message, or null. Only a text message holding JSON that passes the
 * protocol's schema is an event; anything else changes nothing. The text inside stays data.
 */
export function parseServerMessage(data: unknown): ServerEvent | null {
  if (typeof data !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return null;
  }
  const parsed = ServerEventSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
