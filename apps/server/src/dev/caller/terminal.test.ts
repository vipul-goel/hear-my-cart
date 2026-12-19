import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import { printLabelled } from './label.js';
import { PROMPT, keyboardTerminal, plainTerminal } from './terminal.js';
import { agentLine, labelled, textCapture } from './test-support.js';

/*
 * The two kinds of terminal, over plain streams. What a keyboard's screen shows is read from a
 * small screen that follows the control sequences the reader writes.
 */

const CTRL_C = '\u0003';
const CTRL_D = '\u0004';
const BACKSPACE = '\u007f';
const ARROW_LEFT = '\u001b[D';

/** Lets the streams and the reader take what was written. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/** A screen of `columns` columns that keeps every row ever shown. */
function screen(columns: number) {
  const output = Object.assign(new PassThrough(), { columns, isTTY: true });
  const rows: string[][] = [[]];
  let row = 0;
  let column = 0;

  const put = (character: string): void => {
    // A Chinese character takes two columns, and goes to the next row when only one is left.
    const width = /\p{Script=Han}/u.test(character) ? 2 : 1;
    if (column + width > columns) {
      row += 1;
      column = 0;
    }
    const cells = (rows[row] ??= []);
    while (cells.length < column) cells.push(' ');
    cells[column] = character;
    if (width === 2) cells[column + 1] = '';
    column += width;
  };
  const control = (count: number, letter: string): void => {
    switch (letter) {
      case 'A':
        row = Math.max(0, row - count);
        return;
      case 'B':
        row += count;
        return;
      case 'C':
        column += count;
        return;
      case 'D':
        column = Math.max(0, column - count);
        return;
      case 'G':
        column = count - 1;
        return;
      case 'J':
        rows.length = row + 1;
        rows[row]?.splice(column);
        return;
      case 'K':
        rows[row]?.splice(column);
        return;
      default:
        throw new Error(`the screen does not know the control sequence ${letter}`);
    }
  };

  output.setEncoding('utf8');
  output.on('data', (text: string) => {
    // eslint-disable-next-line no-control-regex
    for (const part of text.matchAll(/\u001b\[(\d*)([A-Za-z])|([\s\S])/gu)) {
      const [, count = '', letter, character = ''] = part;
      if (letter !== undefined) control(count === '' && letter !== 'J' ? 1 : Number(count), letter);
      else if (character === '\r') column = 0;
      else if (character === '\n') {
        row += 1;
        column = 0;
        rows[row] ??= [];
      } else put(character);
    }
  });
  return {
    output,
    /** The rows as a person sees them, without the empty ones at the end. */
    shown(): string[] {
      const text = rows.map((cells) => cells.join('').trimEnd());
      while (text.at(-1) === '') text.pop();
      return text;
    },
    cursor: () => ({ row, column }),
  };
}

function atKeyboard(columns = 200) {
  const input = new PassThrough();
  const view = screen(columns);
  const terminal = keyboardTerminal(input, view.output);
  const lines: string[] = [];
  let ended = false;
  const read = async (): Promise<void> => {
    for await (const line of terminal.lines) lines.push(line);
    ended = true;
  };
  return {
    terminal,
    view,
    lines,
    ended: () => ended,
    start: async (): Promise<void> => {
      void read();
      await settle();
    },
    /** Keys that arrive together, as from a paste, or one key. */
    press: async (text: string): Promise<void> => {
      input.write(text);
      await settle();
    },
    print: async (text: string): Promise<void> => {
      printLabelled(terminal.out, text);
      await settle();
    },
  };
}

describe('a keyboard and a screen', () => {
  it('[F10] the prompt carries the mocked-call label and stays below what is printed', async () => {
    const { view, start, print } = atKeyboard();
    await print('Before the reading starts.');
    expect(view.shown()).toEqual([labelled('Before the reading starts.')]);
    await start();
    expect(PROMPT.startsWith(labelled('>'))).toBe(true);
    await print('Agent: Press a key.');
    expect(view.shown()).toEqual([
      labelled('Before the reading starts.'),
      agentLine('Press a key.'),
      PROMPT.trimEnd(),
    ]);
    expect(view.cursor()).toEqual({ row: 2, column: PROMPT.length });
  });

  it('[F10] keeps half-typed text when a line arrives, and the finished line is read whole', async () => {
    const { view, lines, start, press, print } = atKeyboard();
    await start();
    await press('how many co');
    await print('Agent: One moment.\nAgent: Still here.');
    expect(view.shown()).toEqual([
      agentLine('One moment.'),
      agentLine('Still here.'),
      `${PROMPT}how many co`,
    ]);
    await press('ffees\r');
    expect(lines).toEqual(['how many coffees']);
    expect(view.shown()).toEqual([
      agentLine('One moment.'),
      agentLine('Still here.'),
      `${PROMPT}how many coffees`,
      PROMPT.trimEnd(),
    ]);
  });

  it('[F10] keeps the place in the typed text, so that it can still be corrected', async () => {
    const { view, lines, start, press, print } = atKeyboard();
    await start();
    await press(`/12${ARROW_LEFT}`);
    await print('Agent: One moment.');
    expect(view.cursor()).toEqual({ row: 1, column: PROMPT.length + 2 });
    await press(`${BACKSPACE}3\r`);
    expect(lines).toEqual(['/32']);
  });

  it('[F10] keeps typed text that runs over several rows, and every printed line above it', async () => {
    const columns = 40;
    const { view, lines, start, press, print } = atKeyboard(columns);
    const typed =
      'a sentence that is much longer than one row of this narrow screen, and then some';
    const drawn = PROMPT + typed;
    const typedRows = Array.from({ length: Math.ceil(drawn.length / columns) }, (_row, index) =>
      drawn.slice(index * columns, (index + 1) * columns).trimEnd(),
    );
    expect(typedRows.length).toBeGreaterThan(2);
    await start();
    for (const key of typed) await press(key);
    await print('Agent: One.');
    await print('Agent: Two.');
    expect(view.shown()).toEqual([agentLine('One.'), agentLine('Two.'), ...typedRows]);

    // The same from a place in the middle of the text.
    for (let left = typed.length; left > 10; left -= 1) await press(ARROW_LEFT);
    const before = view.cursor();
    expect(before).toEqual({ row: 2, column: PROMPT.length + 10 });
    await print('Agent: Three.');
    const printed = ['One.', 'Two.', 'Three.'].map(agentLine);
    expect(view.shown()).toEqual([...printed, ...typedRows]);
    expect(view.cursor()).toEqual({ row: before.row + 1, column: before.column });
    await press('\r');
    expect(lines).toEqual([typed]);
  });

  it('[F10] keeps pasted text that runs over several rows', async () => {
    const { view, lines, start, press, print } = atKeyboard(40);
    const pasted = 'x'.repeat(90);
    await start();
    await press(pasted);
    await print('Agent: One.');
    await print('Agent: Two.');
    expect(view.shown().slice(0, 2)).toEqual([agentLine('One.'), agentLine('Two.')]);
    expect(view.shown().slice(2).join('')).toBe(PROMPT + pasted);
    await press('\r');
    expect(lines).toEqual([pasted]);
  });

  it('[F10] keeps typed text that fills a row to its last column', async () => {
    const columns = 40;
    const { view, lines, start, press, print } = atKeyboard(columns);
    const typed = 'x'.repeat(columns - PROMPT.length);
    await start();
    await press(typed);
    await print('Agent: One.');
    await print('Agent: Two.');
    expect(view.shown()).toEqual([agentLine('One.'), agentLine('Two.'), PROMPT + typed]);
    await press('yz\r');
    expect(lines).toEqual([`${typed}yz`]);
  });

  it('[F10] keeps half-typed text with wide characters, also where one does not fit at the end of a row', async () => {
    // The prompt takes 14 of the 39 columns, so twelve wide characters fit and one column is left.
    const { view, lines, start, press, print } = atKeyboard(39);
    const typed = '咖啡'.repeat(10);
    await start();
    await press(typed);
    await print('Agent: One.');
    await print('Agent: Two.');
    expect(PROMPT).toHaveLength(14);
    expect(view.shown()).toEqual([
      agentLine('One.'),
      agentLine('Two.'),
      PROMPT + typed.slice(0, 12),
      typed.slice(12),
    ]);
    expect(view.cursor()).toEqual({ row: 3, column: 16 });
    await press(' two\r');
    expect(lines).toEqual([`${typed} two`]);
  });

  it('[F10] draws the prompt again after a blank line', async () => {
    const { view, lines, start, press } = atKeyboard();
    await start();
    await press('\r');
    expect(lines).toEqual(['']);
    expect(view.shown()).toEqual([PROMPT.trimEnd(), PROMPT.trimEnd()]);
  });

  it('[F10] Ctrl-C, and Ctrl-D on an empty line, end the input and take the prompt away', async () => {
    for (const [typed, key] of [
      ['', CTRL_D],
      ['half a sen', CTRL_C],
    ] as const) {
      const { view, lines, ended, start, press, print } = atKeyboard();
      await start();
      await press(typed);
      expect(ended()).toBe(false);
      await press(key);
      expect(ended()).toBe(true);
      expect(lines).toEqual([]);
      await print('You hung up.');
      expect(view.shown()).toEqual([labelled('You hung up.')]);
    }
  });

  it('[F10] closing takes the prompt away and ends the lines, and can be done again', async () => {
    const { terminal, view, ended, start, press, print } = atKeyboard();
    await start();
    await print('The agent ended the call.');
    await press('/1');
    terminal.close();
    terminal.close();
    await settle();
    expect(ended()).toBe(true);
    expect(view.shown()).toEqual([labelled('The agent ended the call.')]);
    expect(view.cursor()).toEqual({ row: 1, column: 0 });
  });
});

describe('a pipe or a file', () => {
  it('[F10] gives every line, also when all come at once, and prints the text and nothing else', async () => {
    const input = new PassThrough();
    const out = textCapture();
    const terminal = plainTerminal(input, out.sink);
    input.end('what is the total\r\n/1\n\nlast');
    await settle();
    const lines: string[] = [];
    for await (const line of terminal.lines) {
      lines.push(line);
      printLabelled(terminal.out, `You typed ${line}`);
    }
    expect(lines).toEqual(['what is the total', '/1', '', 'last']);
    expect(out.lines()).toEqual(lines.map((line) => labelled(`You typed ${line}`)));
    expect(out.text()).not.toContain('\u001b');
  });

  it('[F10] closing ends the lines while the input is still open', async () => {
    const input = new PassThrough();
    const terminal = plainTerminal(input, textCapture().sink);
    terminal.close();
    const iterator = terminal.lines[Symbol.asyncIterator]();
    const next = iterator.next();
    terminal.close();
    expect((await next).done).toBe(true);
  });
});
