import { afterEach, describe, expect, it } from 'vitest';

import { KEYPAD_CHARACTER, joinSeparatedDigits } from '../../logging/index.js';
import { decide } from '../inject/test-support.js';
import { TYPED_CALL_PATH } from './protocol.js';
import {
  ASK_ONE_COFFEE,
  GUARD_MS,
  WORDS,
  closeAll,
  dial,
  handlesOf,
  linkedCall,
  logged,
  newRequestOn,
  pass,
  recordsOf,
  settle,
  startListening,
  types,
} from './test-support.js';

/*
 * What the log holds of typed calls, with every line of the app captured at the lowest level: the
 * call's handle, the types of what arrived and fixed words.
 */

afterEach(closeAll);

/** A sentence no template has, so that any trace of it in the log came from the terminal. */
const SENTENCE = 'zebra marmalade how many instant coffees';

describe('[T15] the log of a typed call', () => {
  it('[T15] holds no typed sentence, code, key, lane, spoken line, header or call identifier', async () => {
    const world = await startListening();
    const { terminal, lane, code } = await linkedCall(world, 'Lane A');
    await types(world, terminal, SENTENCE);
    await settle(world, terminal);
    terminal.say(ASK_ONE_COFFEE);
    await settle(world, terminal);
    terminal.press('1');
    await pass(world, 1_000, terminal);
    terminal.shown(99);
    terminal.shown(terminal.numberOf(WORDS.coffeeReadback));
    await pass(world, GUARD_MS, terminal);
    terminal.press('1');
    await settle(world, terminal);
    const requestId = newRequestOn(lane);
    await decide(world, lane.label, 'CardRendered', requestId);
    await decide(world, lane.label, 'ApplyRequest', requestId);
    await pass(world, 1_000, terminal);
    terminal.press('6*#');
    await pass(world, 1_000, terminal);
    expect(terminal.lines().map(({ text }) => text)).toContain(WORDS.nowOnePacket);
    terminal.sendRaw(`{"type":"speech","words":"${SENTENCE}"}`);
    await terminal.closed;
    await logged(world, 'typed call ended');
    await dial(world, { client: { origin: 'https://example.com' } }).catch(() => undefined);

    const all = world.capture.lines.join('').toLowerCase();
    const forbidden = [
      'zebra',
      'marmalade',
      ASK_ONE_COFFEE,
      'coffee',
      'lane a',
      lane.label.toLowerCase(),
      code,
      code.split('').join(' '),
      'rupees',
      'example.com',
      '127.0.0.1',
      'sec-websocket',
    ];
    // A line that does not come back the same after parsing could lose a value before the search.
    for (const line of world.capture.lines) {
      expect(`${JSON.stringify(JSON.parse(line))}\n`).toBe(line);
    }
    // The code is digits alone, which the logger's own time can hold by chance.
    const withoutTime = world.capture.textWithoutTime();
    for (const words of forbidden) {
      const text = /^\d+$/.test(words) ? withoutTime : all;
      expect(text.includes(words), words).toBe(false);
    }
    for (const { text } of terminal.lines()) expect(all.includes(text.toLowerCase())).toBe(false);
    expect(joinSeparatedDigits(world.capture.textWithoutOwnedNumbers())).not.toMatch(/\d{4}/);
    // The identifier of a call: the platform's prefix, then 32 hexadecimal characters.
    expect(all).not.toMatch(/ca[0-9a-f]{32}/);

    // A single key on a line of its own would be seen: no line that names the call has one.
    const [call] = handlesOf(world);
    const ofCall = world.capture
      .textWithoutLoggerNumbers()
      .split('\n')
      .filter((line) => call !== undefined && line.includes(call));
    expect(ofCall.length).toBeGreaterThan(20);
    for (const line of ofCall) expect(line).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] names what arrived by its type alone, and a shown line by whether it counted', async () => {
    const world = await startListening();
    const terminal = await dial(world);
    await settle(world, terminal);
    terminal.say(SENTENCE);
    terminal.press('0');
    terminal.shown(1);
    terminal.shown(1);
    await settle(world, terminal);
    const [call] = handlesOf(world);
    const line = { level: 30, call };
    const bare = (message: string) =>
      recordsOf(world, message).map((record) => ({ ...record, time: undefined }));
    expect(bare('typed call message received')).toEqual([
      { ...line, event: 'typedMessage', relayType: 'prompt', msg: 'typed call message received' },
      { ...line, event: 'typedMessage', relayType: 'dtmf', msg: 'typed call message received' },
    ]);
    expect(bare('typed call line shown')).toEqual([
      { ...line, event: 'lineShown', outcome: 'finished', msg: 'typed call line shown' },
      { ...line, event: 'lineShown', outcome: 'ignored', msg: 'typed call line shown' },
    ]);
  });

  it('[T15] a refused handshake leaves a fixed word, and the request line the route alone', async () => {
    const world = await startListening();
    const client = { headers: { 'X-Private': 'marmalade' }, origin: 'https://example.com' };
    await dial(world, { client }).catch(() => undefined);
    await logged(world, 'typed call handshake refused');
    const all = world.capture.lines.join('').toLowerCase();
    for (const words of ['marmalade', 'x-private', 'example.com', 'origin']) {
      expect(all.includes(words), words).toBe(false);
    }
    expect(all).toContain(TYPED_CALL_PATH);
  });
});
