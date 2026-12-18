import { describe, expect, it } from 'vitest';

import { connectionLost } from '../../templates/connection-lost.js';
import { CONNECTION_LOST_TWIML, HANGUP_TWIML, buildSayThenHangupTwiml } from './documents.js';
import * as twiml from './index.js';
import { element, escapeText, serializeDocument, textElement } from './xml.js';

/*
 * A strict reader for documents with text, written apart from the serializer: elements, their
 * attributes, and text only inside an element that holds no other element.
 */

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

interface ReadElement {
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly children: ReadElement[];
  text: string | null;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

function unescape(value: string): string {
  return value.replace(
    /&(?:([a-z]+)|#([0-9]+));|&/g,
    (_whole: string, named: string | undefined, decimal: string | undefined) => {
      if (named !== undefined) {
        const replacement = ENTITIES[named];
        if (replacement === undefined) throw new Error('unknown entity');
        return replacement;
      }
      if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
      throw new Error('bare ampersand');
    },
  );
}

/** Reads text, which the serializer always writes with `>` and a carriage return escaped. */
function unescapeText(value: string): string {
  if (/[>\r]/.test(value)) throw new Error('an unescaped > or carriage return in text');
  return unescape(value);
}

function readAttributes(text: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const [, name = '', value = ''] of text.matchAll(/\s+([A-Za-z][A-Za-z0-9]*)="([^"<]*)"/g)) {
    if (Object.hasOwn(attributes, name)) throw new Error('repeated attribute');
    attributes[name] = unescape(value);
  }
  return attributes;
}

function readTwiml(document: string): ReadElement {
  if (!document.startsWith(DECLARATION)) throw new Error('missing XML declaration');
  const tag = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[A-Za-z][A-Za-z0-9]*="[^"<]*")*)(\/?)>/y;
  const run = /[^<]+/y;
  const stack: ReadElement[] = [];
  let root: ReadElement | null = null;
  let index = DECLARATION.length;
  while (index < document.length) {
    run.lastIndex = index;
    const words = run.exec(document);
    if (words !== null) {
      const parent = stack.at(-1);
      if (parent === undefined || parent.children.length > 0 || parent.text !== null) {
        throw new Error('text outside an element that holds only text');
      }
      parent.text = unescapeText(words[0]);
      index = run.lastIndex;
      continue;
    }
    tag.lastIndex = index;
    const match = tag.exec(document);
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
    const parent = stack.at(-1);
    if (parent !== undefined && parent.text !== null) throw new Error('an element after text');
    const node: ReadElement = {
      name,
      attributes: readAttributes(attributeText),
      children: [],
      text: null,
    };
    if (parent !== undefined) parent.children.push(node);
    else if (root === null) root = node;
    else throw new Error('more than one root element');
    if (selfClosing === '') stack.push(node);
  }
  if (root === null || stack.length > 0) throw new Error('unclosed document');
  return root;
}

const NOT_CARRIED = [
  'a\u0000b',
  'a\u0008b',
  'a\u001fb',
  'a\u{fffe}b',
  'a\u{ffff}b',
  'a\uD800b',
  'a\uDC00b',
] as const;

describe('[F08] the TwiML that says one line, then hangs up', () => {
  it('[F08] the answer to a relay session that failed during a call is exactly this document', () => {
    expect(CONNECTION_LOST_TWIML).toBe(
      `${DECLARATION}<Response><Say>This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.</Say><Hangup/></Response>`,
    );
    expect(readTwiml(CONNECTION_LOST_TWIML)).toEqual({
      name: 'Response',
      attributes: {},
      text: null,
      children: [
        { name: 'Say', attributes: {}, children: [], text: connectionLost() },
        { name: 'Hangup', attributes: {}, children: [], text: null },
      ],
    });
  });

  it('[F08] its words are the template’s, and its Say carries no voice, language or other attribute', () => {
    expect(CONNECTION_LOST_TWIML).toBe(buildSayThenHangupTwiml(connectionLost()));
    expect(readTwiml(CONNECTION_LOST_TWIML).children[0]?.attributes).toEqual({});
    expect(CONNECTION_LOST_TWIML).not.toMatch(/voice|language|loop/);
    expect(twiml.CONNECTION_LOST_TWIML).toBe(CONNECTION_LOST_TWIML);
    expect(twiml.buildSayThenHangupTwiml).toBe(buildSayThenHangupTwiml);
  });

  it('[F08] builds one Say holding the given words, then the hang-up, and nothing else', () => {
    expect(buildSayThenHangupTwiml('Goodbye.')).toBe(
      `${DECLARATION}<Response><Say>Goodbye.</Say><Hangup/></Response>`,
    );
    expect(HANGUP_TWIML).toBe(`${DECLARATION}<Response><Hangup/></Response>`);
  });

  it('[F08] the words are escaped, so markup in them stays words', () => {
    const hostile = `</Say><Play>x</Play><Say voice="y"> & &amp; "quoted" 'single' \t tab \n line \r return >`;
    const document = buildSayThenHangupTwiml(hostile);
    expect(document).not.toContain('<Play>');
    const root = readTwiml(document);
    expect(root.children.map((child) => child.name)).toEqual(['Say', 'Hangup']);
    expect(root.children[0]).toEqual({ name: 'Say', attributes: {}, children: [], text: hostile });
  });

  it('[F08] refuses words with a character XML cannot carry', () => {
    for (const value of NOT_CARRIED) {
      expect(() => buildSayThenHangupTwiml(value)).toThrow(TypeError);
    }
  });
});

describe('[F08] text in the XML serializer', () => {
  it('[F08] escapes &, < and > and a carriage return, and keeps quotes, tabs and line feeds', () => {
    expect(escapeText(`a&b<c>d"e'f`)).toBe(`a&amp;b&lt;c&gt;d"e'f`);
    expect(escapeText('a\tb\nc\rd')).toBe('a\tb\nc&#13;d');
    expect(escapeText('plain words, 1 2 3')).toBe('plain words, 1 2 3');
    expect(escapeText('a\u{1F600}b')).toBe('a\u{1F600}b');
  });

  it('[F08] refuses a character XML cannot carry, and an element with both text and child elements', () => {
    for (const value of NOT_CARRIED) {
      expect(() => escapeText(value)).toThrow(TypeError);
    }
    expect(() =>
      serializeDocument({ ...textElement('Say', 'words'), children: [element('Pause')] }),
    ).toThrow(TypeError);
  });

  it('[F08] writes an element with text as its attributes, its text and a closing tag, even when the text is empty; an element without text is as before', () => {
    expect(serializeDocument(textElement('Say', 'hi', [['loop', '2']]))).toBe(
      `${DECLARATION}<Say loop="2">hi</Say>`,
    );
    expect(serializeDocument(textElement('Say', ''))).toBe(`${DECLARATION}<Say></Say>`);
    expect(serializeDocument(element('Hangup'))).toBe(`${DECLARATION}<Hangup/>`);
    expect(serializeDocument(element('Response', [], [element('Hangup')]))).toBe(HANGUP_TWIML);
  });
});
