import { DTMF_KEYS, type DtmfKey } from '../../voice/twilio/types.js';

/*
 * What a typed line stands for.
 *
 * - A line that does not start with the key marker is one sentence of speech.
 * - The key marker followed by keypad keys presses those keys, one after another. The keypad has
 *   0 to 9, `*` and `#`, so a line of those characters alone would be ambiguous: is "1" a spoken
 *   word or a key? The marker settles it. Spaces between the keys are ignored.
 * - `/hangup` hangs up and `/help` prints the scheme again, in any letter case. Any other line
 *   that starts with the marker is not a command and sends nothing.
 * - A blank line sends nothing.
 */

/** The first character of a line of keys and of a command. */
export const KEY_MARKER = '/';
/** The line that hangs up. */
export const HANG_UP_COMMAND = '/hangup';
/** The line that prints the scheme again. */
export const HELP_COMMAND = '/help';

/** What one typed line stands for. */
export type TypedLine =
  | { readonly kind: 'speech'; readonly text: string }
  | { readonly kind: 'keys'; readonly keys: readonly DtmfKey[] }
  | { readonly kind: 'hangUp' }
  | { readonly kind: 'help' }
  | { readonly kind: 'notCommand' }
  | { readonly kind: 'nothing' };

/** How to type, as the banner and the help command print it. */
export const INPUT_SCHEME: readonly string[] = Object.freeze([
  'How to type:',
  '  A sentence on its own line is speech. For example: what is the total',
  `  ${KEY_MARKER} and keys press the keypad: ${KEY_MARKER}1 presses 1, ${KEY_MARKER}* presses star, ${KEY_MARKER}12# presses 1, 2 and the hash key.`,
  '  The keys are 0 to 9, * and #.',
  `  ${HANG_UP_COMMAND} hangs up. So do Ctrl-C and the end of the input (Ctrl-D on an empty line).`,
  `  ${HELP_COMMAND} shows this again.`,
]);

const NOTHING: TypedLine = Object.freeze({ kind: 'nothing' });
const HANG_UP: TypedLine = Object.freeze({ kind: 'hangUp' });
const HELP: TypedLine = Object.freeze({ kind: 'help' });
const NOT_COMMAND: TypedLine = Object.freeze({ kind: 'notCommand' });

const KEYPAD: ReadonlySet<string> = new Set<string>(DTMF_KEYS);

function isKey(character: string): character is DtmfKey {
  return KEYPAD.has(character);
}

/** Reads one typed line. */
export function readTypedLine(line: string): TypedLine {
  const text = line.trim();
  if (text.length === 0) return NOTHING;
  if (!text.startsWith(KEY_MARKER)) return Object.freeze({ kind: 'speech', text });

  const command = text.toLowerCase();
  if (command === HANG_UP_COMMAND) return HANG_UP;
  if (command === HELP_COMMAND) return HELP;

  const keys: DtmfKey[] = [];
  for (const character of text.slice(KEY_MARKER.length).replace(/\s+/g, '')) {
    if (!isKey(character)) return NOT_COMMAND;
    keys.push(character);
  }
  if (keys.length === 0) return NOT_COMMAND;
  return Object.freeze({ kind: 'keys', keys: Object.freeze(keys) });
}
