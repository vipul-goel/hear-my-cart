import {
  clearScreenDown,
  createInterface,
  cursorTo,
  moveCursor,
  type Interface,
} from 'node:readline';

import { KEY_MARKER } from './input.js';
import { MOCK_CALL_LABEL, type TextSink } from './label.js';

/*
 * Where a person types and reads. Both kinds give the typed lines one at a time and take the text
 * to print. Reading starts when the first line is asked for, not before.
 *
 * - A pipe or a file: lines in, text out, and nothing else.
 * - A keyboard and a screen: a labelled prompt stays below everything printed. Text that arrives
 *   while a person is typing goes above the prompt, and what they have typed so far is drawn
 *   again. Ctrl-C, and Ctrl-D on an empty line, end the input. When the window is resized while
 *   typed text covers several rows, nothing here follows how the window wraps those rows again, so
 *   parts of them may stay on the screen or be drawn over until the line is entered. Only this kind
 *   sees the keys as they are typed, so only it can tell that a sentence was begun.
 */

/** What stands before the typed text at a keyboard. */
export const PROMPT = `${MOCK_CALL_LABEL} > `;

export interface CallerTerminal {
  /** The typed lines. They end when the input ends or the terminal closes. Read them once. */
  readonly lines: AsyncIterable<string>;
  /** Where text is printed: whole lines, each ending in a newline. */
  readonly out: TextSink;
  /** Stops reading. At a keyboard the prompt goes too. Idempotent. */
  close(): void;
}

export interface KeyboardTerminal extends CallerTerminal {
  /**
   * Calls `begun` each time a person has begun to type a sentence: once for a line, at the first
   * character that makes it one. A blank line, and a line of keys or a command, is no sentence.
   * Returns what stops the calls.
   */
  readonly onTyping: (begun: () => void) => () => void;
}

/** Lines that open their reader when the first one is asked for. */
function linesFrom(open: () => Interface): AsyncIterable<string> {
  return {
    [Symbol.asyncIterator]: () => open()[Symbol.asyncIterator](),
  };
}

/** Typed lines from a pipe or a file. Nothing but the printed text reaches the output. */
export function plainTerminal(input: NodeJS.ReadableStream, out: TextSink): CallerTerminal {
  let reader: Interface | null = null;
  return Object.freeze({
    lines: linesFrom(() => {
      reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY, terminal: false });
      return reader;
    }),
    out,
    close(): void {
      reader?.close();
    },
  });
}

/** Takes the prompt and the typed text off the screen. The cursor is left where they began. */
function erase(reader: Interface, output: NodeJS.WritableStream): void {
  const { rows } = reader.getCursorPos();
  cursorTo(output, 0);
  if (rows > 0) moveCursor(output, 0, -rows);
  clearScreenDown(output);
}

/**
 * Draws the prompt and the typed text at the cursor, and puts the cursor back at its place in the
 * text. The reader's own `prompt()` first moves up by the rows it last drew, which is not where
 * the cursor is after something else was printed, and it loses count of them after a paste.
 */
function draw(reader: Interface, output: NodeJS.WritableStream): void {
  const place = reader.getCursorPos();
  // The reader tells only where its cursor is, so the end of the text is asked for as its place.
  const editing: { cursor: number } = reader;
  const { cursor } = editing;
  editing.cursor = reader.line.length;
  const end = reader.getCursorPos();
  editing.cursor = cursor;

  output.write(PROMPT + reader.line);
  // A full row: a terminal goes to the next one only when something is written there.
  if (end.cols === 0) output.write(' ');
  cursorTo(output, place.cols);
  if (end.rows > place.rows) moveCursor(output, 0, place.rows - end.rows);
}

/** A keyboard and a screen. */
export function keyboardTerminal(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
): KeyboardTerminal {
  /** The reader while its prompt is on the screen. */
  let reader: Interface | null = null;
  const listeners = new Set<() => void>();
  /** Whether the line being typed was told as a sentence that was begun. */
  let told = false;

  /** A key was typed, and the reader has taken it. */
  const keyTyped = (): void => {
    const text = reader?.line.trimStart() ?? '';
    if (told || text.length === 0 || text.startsWith(KEY_MARKER)) return;
    told = true;
    for (const begun of listeners) begun();
  };

  return Object.freeze({
    lines: linesFrom(() => {
      const opened = createInterface({ input, output, prompt: PROMPT, terminal: true });
      reader = opened;
      opened.on('line', () => {
        told = false;
        if (reader !== null) opened.prompt();
      });
      opened.once('close', () => {
        input.off('keypress', keyTyped);
        erase(opened, output);
        reader = null;
      });
      // After the reader's own listener, which is there since it was opened.
      input.on('keypress', keyTyped);
      opened.prompt();
      return opened;
    }),
    onTyping(begun: () => void): () => void {
      listeners.add(begun);
      return () => {
        listeners.delete(begun);
      };
    },
    out: {
      write(text: string): void {
        if (reader !== null) erase(reader, output);
        output.write(text);
        if (reader !== null) draw(reader, output);
      },
    },
    close(): void {
      reader?.close();
    },
  });
}
