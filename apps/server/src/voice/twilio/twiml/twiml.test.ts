import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import basket from '../../../../../../fixtures/basket.json' with { type: 'json' };
import { Secret } from '../../../config/index.js';
import {
  createSignatureValidator,
  parsePublicOrigin,
  type PublicOrigin,
} from '../signature/index.js';
import { RELAY_TOKEN_PARAMETER, VOICE_RELAY_PATH, VOICE_STATUS_PATH } from '../types.js';
import {
  HANGUP_TWIML,
  REJECT_BUSY_TWIML,
  buildConnectTwiml,
  type ConnectTwimlInput,
} from './documents.js';
import { CATALOG_HINTS, SPEECH_SETTINGS, type SpeechSettings } from './speech-settings.js';
import { XML_DECLARATION, element, escapeAttribute, serializeDocument } from './xml.js';

/* A strict reader for the documents under test, written apart from the serializer. */

interface ParsedElement {
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly children: ParsedElement[];
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescapeValue(value: string): string {
  return value.replace(
    /&(?:([a-z]+)|#([0-9]+));|&/g,
    (_whole: string, named: string | undefined, decimal: string | undefined) => {
      if (named !== undefined) {
        const replacement = ENTITIES[named];
        if (replacement === undefined) throw new Error('unknown entity');
        return replacement;
      }
      if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
      throw new Error('bare ampersand in an attribute value');
    },
  );
}

function parseAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /\s+([A-Za-z][A-Za-z0-9]*)="([^"<]*)"/gy;
  let consumed = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [, name = '', value = ''] = match;
    if (Object.hasOwn(attributes, name)) throw new Error('repeated attribute');
    attributes[name] = unescapeValue(value);
    consumed = pattern.lastIndex;
  }
  if (consumed !== text.length) throw new Error('malformed attributes');
  return attributes;
}

/** Parses one document: the declaration, then elements only, with no text between tags. */
function parseTwiml(text: string): ParsedElement {
  if (!text.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) {
    throw new Error('missing XML declaration');
  }
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9]*="[^"<]*")*)(\/?)>/y;
  const stack: ParsedElement[] = [];
  let root: ParsedElement | null = null;
  let index = '<?xml version="1.0" encoding="UTF-8"?>'.length;
  while (index < text.length) {
    tag.lastIndex = index;
    const match = tag.exec(text);
    if (match === null) throw new Error(`unexpected content at ${String(index)}`);
    index = tag.lastIndex;
    const [, closing = '', name = '', attributeText = '', selfClosing = ''] = match;
    if (closing === '/') {
      const open = stack.pop();
      if (open?.name !== name || attributeText !== '' || selfClosing !== '') {
        throw new Error('mismatched closing tag');
      }
      continue;
    }
    const node: ParsedElement = { name, attributes: parseAttributes(attributeText), children: [] };
    const parent = stack.at(-1);
    if (parent !== undefined) parent.children.push(node);
    else if (root === null) root = node;
    else throw new Error('more than one root element');
    if (selfClosing === '') stack.push(node);
  }
  if (root === null || stack.length > 0) throw new Error('unclosed document');
  return root;
}

/* Fixtures. */

const RELAY_TOKEN = 'r'.repeat(21) + '-' + 'R'.repeat(21);

function origin(value = 'https://example.com'): PublicOrigin {
  const parsed = parsePublicOrigin(value);
  if (parsed === null) throw new Error('expected an origin');
  return parsed;
}

function connect(input: Partial<ConnectTwimlInput> = {}, settings?: SpeechSettings): ParsedElement {
  return parseTwiml(
    buildConnectTwiml({ origin: origin(), relayToken: RELAY_TOKEN, ...input }, settings),
  );
}

/** Walks Response > Connect > ConversationRelay > Parameter, each the only child of its parent. */
function parts(root: ParsedElement): {
  connect: ParsedElement;
  relay: ParsedElement;
  parameter: ParsedElement;
} {
  expect(root.name).toBe('Response');
  expect(root.attributes).toEqual({});
  expect(root.children.map((child) => child.name)).toEqual(['Connect']);
  const [connectElement] = root.children;
  if (connectElement === undefined) throw new Error('no Connect');
  expect(connectElement.children.map((child) => child.name)).toEqual(['ConversationRelay']);
  const [relay] = connectElement.children;
  if (relay === undefined) throw new Error('no ConversationRelay');
  expect(relay.children.map((child) => child.name)).toEqual(['Parameter']);
  const [parameter] = relay.children;
  if (parameter === undefined) throw new Error('no Parameter');
  expect(parameter.children).toEqual([]);
  return { connect: connectElement, relay, parameter };
}

/** The attributes of the relay element, exactly as the technical design lists them. */
const DESIGN_RELAY_ATTRIBUTES = {
  url: 'wss://example.com/voice/relay',
  language: 'en-US',
  ttsProvider: 'ElevenLabs',
  transcriptionProvider: 'Deepgram',
  speechModel: 'nova-3-general',
  dtmfDetection: 'true',
  interruptible: 'any',
  reportInputDuringAgentSpeech: 'any',
  partialPrompts: 'true',
  includeInPrompt: 'turn-state',
  events: 'speaker-events tokens-played',
  hints: 'instant coffee, rice, bread, tea, filter coffee',
};

describe('[T15] the TwiML that connects a call to the relay socket', () => {
  it('[T15] has exactly the elements and attributes of the design, with no voice while none is set', () => {
    const { connect: connectElement, relay, parameter } = parts(connect());
    expect(connectElement.attributes).toEqual({ action: 'https://example.com/voice/status' });
    expect(relay.attributes).toEqual(DESIGN_RELAY_ATTRIBUTES);
    expect(parameter.attributes).toEqual({ name: 'relayToken', value: RELAY_TOKEN });
    expect(RELAY_TOKEN_PARAMETER).toBe('relayToken');
  });

  it('[F08] asks for prompts that are not final and for the turn state of each, right after the input reported during speech, and for nothing beyond the listed attributes', () => {
    // The whole list, in the order it is written: one attribute more, fewer or elsewhere fails.
    expect(Object.entries(parts(connect()).relay.attributes)).toEqual([
      ['url', 'wss://example.com/voice/relay'],
      ['language', 'en-US'],
      ['ttsProvider', 'ElevenLabs'],
      ['transcriptionProvider', 'Deepgram'],
      ['speechModel', 'nova-3-general'],
      ['dtmfDetection', 'true'],
      ['interruptible', 'any'],
      ['reportInputDuringAgentSpeech', 'any'],
      ['partialPrompts', 'true'],
      ['includeInPrompt', 'turn-state'],
      ['events', 'speaker-events tokens-played'],
      ['hints', 'instant coffee, rice, bread, tea, filter coffee'],
    ]);
    const text = buildConnectTwiml({ origin: origin(), relayToken: RELAY_TOKEN });
    expect(text).toContain(
      ' reportInputDuringAgentSpeech="any" partialPrompts="true" includeInPrompt="turn-state" events="',
    );
  });

  it('[F08] writes both from the settings', () => {
    const settings: SpeechSettings = {
      ...SPEECH_SETTINGS,
      partialPrompts: false,
      includeInPrompt: 'state-for-test',
    };
    expect(parts(connect({}, settings)).relay.attributes).toEqual({
      ...DESIGN_RELAY_ATTRIBUTES,
      partialPrompts: 'false',
      includeInPrompt: 'state-for-test',
    });
  });

  it('[T15] writes the voice attribute exactly when the settings name a voice', () => {
    const settings: SpeechSettings = { ...SPEECH_SETTINGS, voice: 'voice-for-test' };
    const { relay } = parts(connect({}, settings));
    expect(relay.attributes).toEqual({ ...DESIGN_RELAY_ATTRIBUTES, voice: 'voice-for-test' });

    expect(SPEECH_SETTINGS.voice).toBeNull();
    expect(Object.hasOwn(parts(connect()).relay.attributes, 'voice')).toBe(false);
  });

  it('[T15] has no welcome greeting and nothing outside the four elements', () => {
    const text = buildConnectTwiml({ origin: origin(), relayToken: RELAY_TOKEN });
    expect(text).not.toContain('welcomeGreeting');
    expect(text.startsWith(XML_DECLARATION)).toBe(true);
    expect(text).not.toContain('\n');
    expect(text.match(/<[A-Za-z]+/g)).toEqual([
      '<Response',
      '<Connect',
      '<ConversationRelay',
      '<Parameter',
    ]);
  });

  it('[T15] carries each relay token as given, so each admitted call gets its own', () => {
    const tokens = ['A'.repeat(43), 'b_'.repeat(21) + 'c', '-'.repeat(43)];
    for (const relayToken of tokens) {
      expect(parts(connect({ relayToken })).parameter.attributes.value).toBe(relayToken);
    }
  });

  it('[T15] builds both URLs from the public origin only', () => {
    const { connect: connectElement, relay } = parts(
      connect({ origin: origin('https://example.org:8443') }),
    );
    expect(connectElement.attributes.action).toBe(`https://example.org:8443${VOICE_STATUS_PATH}`);
    expect(relay.attributes.url).toBe(`wss://example.org:8443${VOICE_RELAY_PATH}`);

    const local = parts(connect({ origin: origin('http://127.0.0.1:3000') }));
    expect(local.connect.attributes.action).toBe(`http://127.0.0.1:3000${VOICE_STATUS_PATH}`);
    expect(local.relay.attributes.url).toBe(`ws://127.0.0.1:3000${VOICE_RELAY_PATH}`);
  });

  it('[T15] names the relay URL in the form the handshake check knows as wss-url', () => {
    const token = 't'.repeat(32);
    const validator = createSignatureValidator({
      publicBaseUrl: 'https://example.com',
      twilio: {
        accountSid: new Secret('AC' + 'f'.repeat(32)),
        authToken: new Secret(token),
        phoneNumber: null,
      },
    });
    const url = parts(connect()).relay.attributes.url ?? '';
    const signature = createHmac('sha1', token).update(url, 'utf8').digest('base64');
    expect(validator.validateHandshake({ signature })).toEqual({ ok: true, form: 'wss-url' });
  });
});

describe('[T15] the speech settings', () => {
  it('[T15] are one frozen constant with the explicit providers, language and model', () => {
    expect(Object.isFrozen(SPEECH_SETTINGS)).toBe(true);
    expect(SPEECH_SETTINGS).toEqual({
      language: 'en-US',
      ttsProvider: 'ElevenLabs',
      voice: null,
      transcriptionProvider: 'Deepgram',
      speechModel: 'nova-3-general',
      dtmfDetection: true,
      interruptible: 'any',
      reportInputDuringAgentSpeech: 'any',
      partialPrompts: true,
      includeInPrompt: 'turn-state',
      events: 'speaker-events tokens-played',
      hints: CATALOG_HINTS,
    });
  });

  it('[T15] the hints are exactly the catalog spoken names of the fixture, each once', () => {
    const expected = [...new Set(basket.catalog.map((entry) => entry.spokenName))].join(', ');
    expect(CATALOG_HINTS).toBe(expected);
    expect(SPEECH_SETTINGS.hints).toBe(expected);
  });
});

describe('[T15] the short TwiML answers', () => {
  it('[T15] hang up and reject as busy, and nothing else', () => {
    expect(HANGUP_TWIML).toBe(`${XML_DECLARATION}<Response><Hangup/></Response>`);
    expect(REJECT_BUSY_TWIML).toBe(
      `${XML_DECLARATION}<Response><Reject reason="busy"/></Response>`,
    );
    expect(parseTwiml(HANGUP_TWIML)).toEqual({
      name: 'Response',
      attributes: {},
      children: [{ name: 'Hangup', attributes: {}, children: [] }],
    });
    expect(parseTwiml(REJECT_BUSY_TWIML)).toEqual({
      name: 'Response',
      attributes: {},
      children: [{ name: 'Reject', attributes: { reason: 'busy' }, children: [] }],
    });
  });
});

describe('[T15] attribute values are escaped', () => {
  it('[T15] escapes the five markup characters and keeps tab, line feed and carriage return', () => {
    expect(escapeAttribute(`a&b<c>d"e'f`)).toBe('a&amp;b&lt;c&gt;d&quot;e&apos;f');
    expect(escapeAttribute('a\tb\nc\rd')).toBe('a&#9;b&#10;c&#13;d');
    expect(escapeAttribute('plain words, 1 2 3')).toBe('plain words, 1 2 3');
  });

  it('[T15] a value full of markup round-trips through the document unchanged', () => {
    const hostile = `"/><Hangup/><x a='1'> & &amp; \t\n\r end`;
    const settings: SpeechSettings = { ...SPEECH_SETTINGS, hints: hostile, voice: hostile };
    const { relay, parameter } = parts(connect({ relayToken: hostile }, settings));
    expect(relay.attributes.hints).toBe(hostile);
    expect(relay.attributes.voice).toBe(hostile);
    expect(parameter.attributes.value).toBe(hostile);
  });

  it('[T15] refuses a character XML cannot carry and a name that is not a plain word', () => {
    const notCarried = [
      'a\u0000b',
      'a\u0008b',
      'a\u001fb',
      'a\u{fffe}b',
      'a\u{ffff}b',
      'a\uD800b',
      'a\uDC00b',
    ];
    for (const value of notCarried) {
      expect(() => escapeAttribute(value)).toThrow(TypeError);
    }
    expect(escapeAttribute('a\u{1F600}b')).toBe('a\u{1F600}b');
    expect(() => serializeDocument(element('Bad Name'))).toThrow(TypeError);
    expect(() => serializeDocument(element('Response', [['on"x', 'y']]))).toThrow(TypeError);
    expect(() =>
      serializeDocument(
        element('Response', [
          ['a', 'x'],
          ['a', 'y'],
        ]),
      ),
    ).toThrow(TypeError);
  });
});
