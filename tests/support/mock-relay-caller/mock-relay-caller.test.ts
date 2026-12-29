import { loadConfig } from '@hear-my-cart/server/config';
import { messages, signature, twiml } from '@hear-my-cart/server/voice/twilio';
import { describe, expect, it } from 'vitest';

import {
  RELAY_FRAME_FILES,
  RELAY_FRAME_PLACEHOLDERS,
  createMockRelayCaller,
  parseConnectTwiml,
  relayFrame,
  relayFrameTemplate,
  signHandshake,
  signWebhook,
  turnPrompt,
  type RelayFrameName,
} from './index.js';

/*
 * The mock relay caller's own parts: the fixture frames, the TwiML reader and the signatures.
 * Every identifier and secret is built at run time.
 */

const PUBLIC_BASE_URL = 'https://example.com';
const ACCOUNT = 'AC' + 'a'.repeat(32);
const SECRET = 'q'.repeat(32);
const CALL = 'CA' + '0123456789abcdef'.repeat(2);
const RELAY_TOKEN = 'r'.repeat(43);

const FILLS: Readonly<Record<string, string>> = {
  sessionId: 'VX' + 'b'.repeat(32),
  accountSid: ACCOUNT,
  callSid: CALL,
  relayToken: RELAY_TOKEN,
  text: 'what is the total',
  digit: '1',
  spokenSoFar: 'The sample bill',
  description: 'synthetic error',
  state: 'on',
};

function validator() {
  const loaded = loadConfig({
    PUBLIC_BASE_URL,
    TWILIO_ACCOUNT_SID: ACCOUNT,
    TWILIO_AUTH_TOKEN: SECRET,
  });
  if (!loaded.ok) throw new Error('expected a configuration');
  return signature.createSignatureValidator(loaded.config);
}

const FRAME_NAMES = Object.keys(RELAY_FRAME_FILES) as RelayFrameName[];

describe('[F10] the relay fixture frames', () => {
  it.each(FRAME_NAMES)('[F10] the %s frame, filled in, is read as its documented type', (name) => {
    const frame = relayFrame(name, FILLS);
    const parsed = messages.relayMessages.parseInbound(JSON.stringify(frame));
    const expected: Readonly<Record<RelayFrameName, string>> = {
      setup: 'setup',
      promptFinal: 'prompt',
      promptPartial: 'prompt',
      dtmf: 'dtmf',
      interrupt: 'interrupt',
      error: 'error',
      info: 'info',
      callSpeaking: 'info',
      speechPlayed: 'info',
      callerSpeaking: 'info',
    };
    expect(parsed.type).toBe(expected[name]);
  });

  it('[F10] the frames about speech are read as the events that live calls have shown', () => {
    const read = (name: RelayFrameName, values: Readonly<Record<string, string>>) =>
      messages.relayMessages.parseInbound(JSON.stringify(relayFrame(name, values)));
    expect(read('callSpeaking', { state: 'off' })).toEqual({
      type: 'info',
      fields: { name: 'agentSpeaking', value: 'off' },
    });
    expect(read('speechPlayed', { text: 'The sample bill.' })).toEqual({
      type: 'info',
      fields: { name: 'tokensPlayed', value: 'The sample bill.' },
    });
    expect(read('callerSpeaking', { state: 'on' })).toEqual({
      type: 'info',
      fields: { name: 'clientSpeaking', value: 'on' },
    });
  });

  it('[F10] the setup frame carries the call, the account and the relay token', () => {
    const parsed = messages.relayMessages.parseInbound(JSON.stringify(relayFrame('setup', FILLS)));
    expect(parsed).toEqual({
      type: 'setup',
      callSid: CALL,
      accountSid: ACCOUNT,
      relayToken: RELAY_TOKEN,
    });
  });

  it('[F10] the prompt frames are final and partial', () => {
    const final = messages.relayMessages.parseInbound(
      JSON.stringify(relayFrame('promptFinal', FILLS)),
    );
    const partial = messages.relayMessages.parseInbound(
      JSON.stringify(relayFrame('promptPartial', FILLS)),
    );
    expect(final).toMatchObject({ type: 'prompt', text: 'what is the total', final: true });
    expect(partial).toMatchObject({ type: 'prompt', text: 'what is the total', final: false });
  });

  it('[F10] a prompt with a turn state is the prompt of the platform and that one field more, and the server reads the three values it knows', () => {
    const read = (frame: Record<string, unknown>) =>
      messages.relayMessages.parseInbound(JSON.stringify(frame));
    for (const [last, turnState] of [
      [false, 'start'],
      [false, 'interim'],
      [true, 'end'],
    ] as const) {
      const frame = turnPrompt('what is the total', { last, turnState });
      expect(frame).toEqual({
        ...relayFrame(last ? 'promptFinal' : 'promptPartial', FILLS),
        turnState,
      });
      expect(read(frame)).toMatchObject({ type: 'prompt', final: last, turnState });
    }
    const plain = turnPrompt('what is the total', { last: false });
    expect(plain).toEqual(relayFrame('promptPartial', FILLS));
    expect(read(plain)).not.toHaveProperty('turnState');
  });

  it('[F10] the dtmf frame carries the key', () => {
    for (const digit of ['0', '1', '9', '*', '#']) {
      const parsed = messages.relayMessages.parseInbound(
        JSON.stringify(relayFrame('dtmf', { digit })),
      );
      expect(parsed).toEqual({ type: 'dtmf', digit });
    }
  });

  it('[F10] each frame names exactly the placeholders listed for it', () => {
    for (const name of FRAME_NAMES) {
      const found: string[] = [];
      const walk = (value: unknown): void => {
        if (typeof value === 'string') {
          const placeholder = /^\{\{([A-Za-z]+)\}\}$/.exec(value)?.[1];
          if (placeholder !== undefined) found.push(placeholder);
        } else if (typeof value === 'object' && value !== null) {
          for (const item of Object.values(value)) walk(item);
        }
      };
      walk(relayFrameTemplate(name));
      expect(found.sort()).toEqual([...RELAY_FRAME_PLACEHOLDERS[name]].sort());
    }
  });

  it('[F10] a placeholder without a value is refused', () => {
    expect(() => relayFrame('dtmf')).toThrow(/digit/);
  });
});

describe('[F10] the TwiML reader', () => {
  const origin = signature.parsePublicOrigin(PUBLIC_BASE_URL);
  if (origin === null) throw new Error('expected an origin');

  it('[F10] reads the relay URL, the status action, the relay token and the attributes', () => {
    const document = twiml.buildConnectTwiml({ origin, relayToken: 'a&b<c>"d' });
    const parsed = parseConnectTwiml(document);
    expect(parsed?.relayUrl).toBe('wss://example.com/voice/relay');
    expect(parsed?.actionUrl).toBe('https://example.com/voice/status');
    expect(parsed?.relayToken).toBe('a&b<c>"d');
    expect(parsed?.attributes.dtmfDetection).toBe('true');
    expect(parsed?.attributes.url).toBe('wss://example.com/voice/relay');
  });

  it('[F10] a hang-up or a refusal is not a connect answer', () => {
    expect(parseConnectTwiml(twiml.HANGUP_TWIML)).toBeNull();
    expect(parseConnectTwiml(twiml.REJECT_BUSY_TWIML)).toBeNull();
    expect(parseConnectTwiml('')).toBeNull();
  });
});

describe('[F10] the mock caller signatures', () => {
  it('[F10] a webhook signature over the public URL validates on the server', () => {
    const fields = { AccountSid: ACCOUNT, CallSid: CALL, CallStatus: 'ringing' };
    const check = validator().validateWebhook({
      path: '/voice/incoming',
      signature: signWebhook(SECRET, `${PUBLIC_BASE_URL}/voice/incoming`, fields),
      params: fields,
    });
    expect(check).toEqual({ ok: true });
  });

  it('[F10] a handshake signature over the relay URL validates as the wss-url form', () => {
    const check = validator().validateHandshake({
      signature: signHandshake(SECRET, 'wss://example.com/voice/relay'),
    });
    expect(check).toEqual({ ok: true, form: 'wss-url' });
  });

  it('[F10] the caller connects only to loopback', () => {
    const base = { publicBaseUrl: PUBLIC_BASE_URL, accountSid: ACCOUNT, signingSecret: SECRET };
    expect(() => createMockRelayCaller({ ...base, target: 'http://example.com' })).toThrow(
      /loopback/,
    );
    expect(() => createMockRelayCaller({ ...base, target: 'http://127.0.0.1:9' })).not.toThrow();
  });
});
