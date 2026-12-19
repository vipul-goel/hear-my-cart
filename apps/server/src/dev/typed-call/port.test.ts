import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../logging/index.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import type { OutboundRelayMessage, RelaySocketPort } from '../../voice/twilio/types.js';
import { createTypedCallPort } from './port.js';
import { frameOf, readServerMessage, type ServerMessage } from './protocol.js';

/*
 * What a call sends the platform, as the messages a terminal gets.
 */

const { outbound } = relayMessages;

interface Bench {
  readonly port: RelaySocketPort;
  readonly capture: LineCapture;
  /** Everything that happened, in order: a message written, a line named to the playback, the end. */
  readonly steps: unknown[];
  readonly written: () => ServerMessage[];
  open: boolean;
}

function start(): Bench {
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const steps: unknown[] = [];
  const written: ServerMessage[] = [];
  const bench: Bench = {
    port: createTypedCallPort({
      logger,
      messages: relayMessages,
      playback: {
        lineSent: (line, text) => steps.push({ playback: line, text }),
      },
      isOpen: () => bench.open,
      write: (message) => {
        steps.push(message);
        written.push(message);
      },
      ended: () => steps.push('ended'),
    }),
    capture,
    steps,
    written: () => written,
    open: true,
  };
  return bench;
}

describe('[F10] what a terminal is sent', () => {
  it('[F10] one line for each utterance, numbered from 1, and the playback hears of it first', () => {
    const { port, steps } = start();
    expect(port.send(outbound.text({ token: 'Welcome.', last: true }))).toBe(true);
    expect(port.send(outbound.text({ token: 'Press 1.', last: true }))).toBe(true);
    expect(steps).toEqual([
      { playback: 1, text: 'Welcome.' },
      { type: 'line', line: 1, text: 'Welcome.' },
      { playback: 2, text: 'Press 1.' },
      { type: 'line', line: 2, text: 'Press 1.' },
    ]);
  });

  it('[F10] an utterance that comes in parts is one line, sent with its last part', () => {
    const { port, written } = start();
    port.send(outbound.text({ token: 'Your total ', last: false }));
    port.send(outbound.text({ token: 'is nine hundred ', last: false }));
    expect(written()).toEqual([]);
    port.send(outbound.text({ token: 'rupees.', last: true }));
    port.send(outbound.text({ token: 'Next.', last: true }));
    expect(written()).toEqual([
      { type: 'line', line: 1, text: 'Your total is nine hundred rupees.' },
      { type: 'line', line: 2, text: 'Next.' },
    ]);
  });

  it('[T15] an utterance of no words has no number, so nothing can be reported for it', () => {
    const { port, steps } = start();
    port.send(outbound.text({ token: '', last: true }));
    port.send(outbound.text({ token: 'Hello.', last: true }));
    expect(steps).toEqual([
      { type: 'note', sent: 'text' },
      { playback: 1, text: 'Hello.' },
      { type: 'line', line: 1, text: 'Hello.' },
    ]);
  });

  it('[F10] each setting of the session is a message of its own', () => {
    const { port, written } = start();
    port.send(
      outbound.config({
        session: {
          interruptible: 'dtmf',
          reportInputDuringAgentSpeech: 'any',
          dtmfDetection: true,
        },
      }),
    );
    expect(written()).toEqual([
      { type: 'setting', name: 'interruptible', value: 'dtmf' },
      { type: 'setting', name: 'reportInputDuringAgentSpeech', value: 'any' },
      { type: 'setting', name: 'dtmfDetection', value: true },
    ]);
  });

  const OTHERS: readonly OutboundRelayMessage[] = [
    outbound.hints({ hints: 'rice, coffee' }),
    outbound.language({ ttsLanguage: 'en-US' }),
    outbound.sendDigits({ digits: '12' }),
    outbound.play({ source: 'https://example.com/tone.wav' }),
    outbound.config({ language: { hints: 'rice, '.repeat(40) } }),
  ];
  it.each(OTHERS.map((message) => [message.type, message] as const))(
    '[F10] a message of type %s is a note with its type and nothing of its content',
    (type, message) => {
      const { port, written } = start();
      expect(port.send(message)).toBe(true);
      expect(written()).toEqual([{ type: 'note', sent: type }]);
    },
  );

  it('[F10] every message it writes is one the terminal can read', () => {
    const { port, written } = start();
    for (const message of OTHERS) port.send(message);
    port.send(outbound.text({ token: 'Hello.', last: true }));
    port.send(outbound.config({ session: { interruptible: 'any' } }));
    port.send(outbound.end());
    expect(written().length).toBe(OTHERS.length + 3);
    for (const message of written()) expect(readServerMessage(frameOf(message))).toEqual(message);
  });
});

describe('[F10] the end of what a call sends', () => {
  it('[F10] the end is sent, then the call is told, and nothing is sent after it', () => {
    const { port, steps } = start();
    expect(port.open).toBe(true);
    expect(port.send(outbound.end())).toBe(true);
    expect(port.open).toBe(false);
    expect(port.send(outbound.text({ token: 'Late.', last: true }))).toBe(false);
    expect(port.send(outbound.end())).toBe(false);
    port.close();
    expect(steps).toEqual([{ type: 'end' }, 'ended']);
  });

  it('[F10] closing the port ends the call once, with no message, and nothing is sent after it', () => {
    const { port, steps, written } = start();
    port.close();
    port.close();
    expect(port.open).toBe(false);
    expect(steps).toEqual(['ended']);

    // The socket is still open here, so it is the closed port alone that refuses.
    expect(port.send(outbound.text({ token: 'Late.', last: true }))).toBe(false);
    expect(port.send(outbound.config({ session: { interruptible: 'any' } }))).toBe(false);
    expect(port.send(outbound.end())).toBe(false);
    expect(steps).toEqual(['ended']);
    expect(written()).toEqual([]);
  });

  it('[F10] nothing is sent, and no line is counted, once the socket is not open', () => {
    const bench = start();
    bench.open = false;
    expect(bench.port.open).toBe(false);
    expect(bench.port.send(outbound.text({ token: 'Lost.', last: true }))).toBe(false);
    expect(bench.steps).toEqual([]);
  });

  it('[T15] a message the platform would refuse is refused with the codec’s error, and nothing of it is sent', () => {
    const { port, steps, capture } = start();
    const wrong = { type: 'text', token: 'Hello.', last: true, volume: 3 };
    expect(() => port.send(wrong as unknown as OutboundRelayMessage)).toThrow(TypeError);
    expect(steps).toEqual([]);
    const [record] = capture.records();
    expect(capture.lines).toHaveLength(1);
    expect(record).toMatchObject({
      msg: 'typed call message refused',
      relayType: 'text',
      errorType: 'TypeError',
    });
    expect(capture.lines.join('')).not.toContain('Hello');
    port.send(outbound.text({ token: 'Hello.', last: true }));
    expect(steps.at(-1)).toEqual({ type: 'line', line: 1, text: 'Hello.' });
  });
});
