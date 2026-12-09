import { ActionIdSchema, type ActionId } from '@hear-my-cart/contracts';

/** The URL-safe alphabet of an action ID: 64 characters, so each random byte maps evenly. */
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Random characters in each action ID: 132 random bits. */
const RANDOM_CHARACTERS = 22;

/**
 * Makes action IDs for one client. Each ID is 22 random URL-safe characters followed by the
 * client's own count of IDs made, so no client ever gives the same ID twice, even if its random
 * source repeats itself, and IDs from different browsers and page loads differ by chance alone.
 * The server answers a repeated action ID with its first result and does nothing else, so a reused
 * ID would silently drop a command.
 */
export function createActionIdSource(randomBytes: (length: number) => Uint8Array): () => ActionId {
  let made = 0;
  return () => {
    const bytes = randomBytes(RANDOM_CHARACTERS);
    if (bytes.length !== RANDOM_CHARACTERS) {
      throw new Error('The random source gave the wrong number of bytes.');
    }
    let text = '';
    for (const byte of bytes) text += ALPHABET.charAt(byte % ALPHABET.length);
    made += 1;
    return ActionIdSchema.parse(`${text}${made.toString(36)}`);
  };
}
