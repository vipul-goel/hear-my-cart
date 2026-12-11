import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { relayMessages } from '../../voice/twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../voice/twilio/types.js';
import { MOCK_CALL_LABEL, labelLines } from './label.js';
import { createConsolePort } from './port.js';

const START_MS = 1_000;
const { outbound } = relayMessages;

/** A sink that keeps everything written to it. */
function captured() {
  let text = '';
  return {
    sink: {
      write(chunk: string): void {
        text += chunk;
      },
    },
    text: (): string => text,
    lines: (): string[] => text.split('\n').filter((line) => line.length > 0),
  };
}

function openPort() {
  const scheduler = createFakeScheduler(START_MS);
  const output = captured();
  let ended = 0;
  const port = createConsolePort({
    out: output.sink,
    clock: scheduler,
    scheduler,
    messages: relayMessages,
    ended: () => {
      ended += 1;
    },
  });
  return { port, scheduler, output, ended: (): number => ended };
}

const labelled = (line: string): string => `${MOCK_CALL_LABEL} ${line}`;

describe('the mocked-call label', () => {
  it('[F10] names a mocked call', () => {
    expect(MOCK_CALL_LABEL).toMatch(/mock call/i);
  });

  it('[F10] starts every line of the text, blank lines included', () => {
    expect(labelLines('one\ntwo')).toBe(`${labelled('one')}\n${labelled('two')}\n`);
    const withBlankLine = `${labelled('a')}\n${MOCK_CALL_LABEL}\n${labelled('b')}\n`;
    expect(labelLines('a\r\n\nb')).toBe(withBlankLine);
  });
});

describe('the console port', () => {
  it("[F10] prints the agent's speech, with the mocked-call label on every line", () => {
    const { port, output } = openPort();
    expect(port.open).toBe(true);
    expect(port.send(outbound.text({ token: 'The total is ready.', last: true }))).toBe(true);
    const twoLines = outbound.text({ token: 'First line.\nSecond line.', last: true });
    expect(port.send(twoLines)).toBe(true);
    expect(output.lines()).toEqual([
      labelled('Agent: The total is ready.'),
      labelled('Agent: First line.'),
      labelled('Second line.'),
    ]);
  });

  it('[F10] joins the tokens of one utterance and prints it once, at its last token', () => {
    const { port, output } = openPort();
    port.send(outbound.text({ token: 'Your total ', last: false }));
    expect(output.lines()).toEqual([]);
    port.send(outbound.text({ token: 'is ready.', last: true }));
    expect(output.lines()).toEqual([labelled('Agent: Your total is ready.')]);
  });

  it('[F10] keeps the session settings each config message changes, and notes each change', () => {
    const { port, output } = openPort();
    expect(port.settings()).toEqual({});
    expect(port.send(outbound.config({ session: { interruptible: 'dtmf' } }))).toBe(true);
    expect(port.settings()).toEqual({ interruptible: 'dtmf' });
    port.send(outbound.config({ session: { dtmfDetection: true } }));
    expect(port.settings()).toEqual({ interruptible: 'dtmf', dtmfDetection: true });
    port.send(outbound.config({ session: { interruptible: 'any' } }));
    expect(port.settings()).toEqual({ interruptible: 'any', dtmfDetection: true });
    expect(output.lines()).toEqual([
      labelled('(Setting: interruptible is now dtmf.)'),
      labelled('(Setting: dtmfDetection is now true.)'),
      labelled('(Setting: interruptible is now any.)'),
    ]);
  });

  it('[F10] notes any other message, and does nothing else with it', () => {
    const { port, output } = openPort();
    expect(port.send(outbound.hints({ hints: 'coffee, rice' }))).toBe(true);
    expect(output.lines()).toEqual([
      labelled('(The agent sent a hints message, which does nothing in a typed call.)'),
    ]);
    expect(port.open).toBe(true);
    expect(port.settings()).toEqual({});
  });

  it('[F10] an end message ends the call: the port closes, and the end is passed on at the next turn', () => {
    const { port, scheduler, output, ended } = openPort();
    expect(port.send(outbound.end())).toBe(true);
    expect(port.open).toBe(false);
    expect(output.lines()).toEqual([labelled('The agent ended the call.')]);
    expect(ended()).toBe(0);
    scheduler.advanceBy(0);
    expect(ended()).toBe(1);
  });

  it('[F10] refuses every send after the end, prints nothing for it, and passes the end on once', () => {
    const { port, scheduler, output, ended } = openPort();
    port.send(outbound.end());
    scheduler.advanceBy(0);
    const printed = output.text();
    expect(port.send(outbound.text({ token: 'Too late.', last: true }))).toBe(false);
    expect(port.send(outbound.config({ session: { interruptible: 'any' } }))).toBe(false);
    expect(port.send(outbound.end())).toBe(false);
    scheduler.advanceBy(60_000);
    expect(output.text()).toBe(printed);
    expect(port.sends()).toBe(1);
    expect(ended()).toBe(1);
  });

  it('[F10] close is idempotent, and a closed port refuses every send', () => {
    const { port, scheduler, output, ended } = openPort();
    port.close();
    port.close();
    expect(port.open).toBe(false);
    expect(port.send(outbound.text({ token: 'Hello.', last: true }))).toBe(false);
    scheduler.advanceBy(1_000);
    expect(output.lines()).toEqual([]);
    expect(ended()).toBe(0);
  });

  it('[F10] throws for a message the platform would refuse, as the relay socket does', () => {
    const { port, output } = openPort();
    const refused = {
      type: 'text',
      token: 'Hello.',
      last: true,
      volume: 3,
    } as unknown as OutboundRelayMessage;
    expect(() => port.send(refused)).toThrow(TypeError);
    expect(output.lines()).toEqual([]);
    expect(port.sends()).toBe(0);
  });

  it('[F10] counts the messages it accepted, and when the last one came', () => {
    const { port, scheduler } = openPort();
    expect(port.sends()).toBe(0);
    expect(port.lastSendAt()).toBeNull();
    scheduler.advanceBy(250);
    port.send(outbound.text({ token: 'Hello.', last: true }));
    expect(port.sends()).toBe(1);
    expect(port.lastSendAt()).toBe(START_MS + 250);
  });
});
