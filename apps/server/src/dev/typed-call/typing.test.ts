import { afterEach, describe, expect, it } from 'vitest';

import { cardsIn, laneWithSample } from '../inject/test-support.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import { relayMessagesFor } from './input.js';
import { frameOf, readServerMessage, readTerminalMessage } from './protocol.js';
import {
  ASK_COFFEES,
  ASK_ONE_COFFEE,
  GUARD_MS,
  WORDS,
  acceptCall,
  closeAll,
  dial,
  issueCode,
  linkedCall,
  pass,
  recordsOf,
  settle,
  startListening,
  types,
} from './test-support.js';

/*
 * A terminal's word that a sentence was begun: what the contract takes for it, the one event of the
 * platform it stands for, and what it does to a call that is linked before the sentence comes
 * (docs/FEATURES.md, section 8 "Before pairing"; docs/TEST_PLAN.md, T15).
 */

afterEach(closeAll);

const TYPING = { type: 'typing' } as const;

describe('[T15] a sentence that was begun, in the contract', () => {
  it('[T15] is read from the terminal alone, and with anything more in it it is unreadable', () => {
    expect(readTerminalMessage(frameOf(TYPING))).toEqual(TYPING);
    expect(readServerMessage(frameOf(TYPING))).toBeNull();
    for (const more of [
      { name: 'tokensPlayed' },
      { value: 'off' },
      { line: 1 },
      { text: 'how many' },
      { at: 0 },
    ]) {
      expect(readTerminalMessage(JSON.stringify({ ...TYPING, ...more }))).toBeNull();
    }
  });

  it('[T15] stands for one event of the platform, that the caller began to speak, and for none about playback', () => {
    const frames: unknown[] = [];
    const messages = relayMessagesFor(TYPING, {
      parseInbound: (frame) => {
        frames.push(JSON.parse(frame));
        return relayMessages.parseInbound(frame);
      },
    });
    expect(frames).toEqual([{ type: 'info', name: 'clientSpeaking', value: 'on' }]);
    expect(messages).toEqual([{ type: 'info', fields: { name: 'clientSpeaking', value: 'on' } }]);
  });
});

describe('[T15] a sentence that was begun, on a call', () => {
  it('[T15] begun while the call waits for the cashier and entered after the accept: it goes neither to the model nor to the log, the person is asked once to say it again, and then it is answered', async () => {
    const world = await startListening();
    const lane = await laneWithSample(world, 'Lane A');
    const code = await issueCode(world, lane.label);
    const terminal = await dial(world);
    await settle(world, terminal);
    for (const keys of ['2', code, '1']) {
      terminal.press(keys);
      await settle(world, terminal);
    }
    expect(terminal.fresh().at(-1)).toBe(WORDS.waiting);

    terminal.send(TYPING);
    await pass(world, 2_000, terminal);
    expect(terminal.fresh(), 'nothing is said for it').toEqual([]);
    await acceptCall(world, lane.label);
    await pass(world, 10_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.connected]);
    terminal.say('is the marmalade next to the gherkins');
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.sayAgain]);
    expect(recordsOf(world, 'intent proposal')).toEqual([]);
    expect(recordsOf(world, 'words begun before the basket were not used')).toHaveLength(1);
    expect(world.capture.lines.join('')).not.toMatch(/marmalade|gherkins/i);

    terminal.say(ASK_COFFEES);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual(['Instant coffee. Two packets are on the register.']);
    expect(recordsOf(world, 'intent proposal')).toHaveLength(1);
  });

  it('[T15] never counts as a readback that was shown: a 1 after it is still too early, and nothing is sent', async () => {
    const world = await startListening();
    const { terminal, lane } = await linkedCall(world, 'Lane A');
    await types(world, terminal, ASK_ONE_COFFEE);
    await settle(world, terminal);
    expect(terminal.fresh()).toEqual([WORDS.coffeeReadback]);
    for (let sent = 0; sent < 3; sent += 1) {
      terminal.send(TYPING);
      await pass(world, GUARD_MS, terminal);
    }
    terminal.press('1');
    await pass(world, 2_000, terminal);
    expect(terminal.fresh()).toEqual([WORDS.tooEarly]);
    expect(cardsIn(lane.messages)).toEqual([]);
  });
});
