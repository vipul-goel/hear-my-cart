/*
 * A small XML serializer for the TwiML documents the server answers with. The documents are
 * built from fixed element and attribute names; only attribute values vary, and every value is
 * escaped. There is no text content.
 */

/** The declaration every TwiML document starts with, as the platform SDK writes it. */
export const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

/** One element: a fixed name, attributes in order, and child elements. */
export interface XmlElement {
  readonly name: string;
  readonly attributes: readonly (readonly [name: string, value: string])[];
  readonly children: readonly XmlElement[];
}

/** Element and attribute names are fixed words: letters and digits, starting with a letter. */
const NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * False for a character XML 1.0 does not allow at all, even escaped: a C0 control other than tab,
 * line feed and carriage return, a lone surrogate, or one of the non-characters U+FFFE and U+FFFF.
 */
function isAllowedInXml(codePoint: number): boolean {
  if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d) return true;
  if (codePoint < 0x20) return false;
  // Iterating a string by code points yields a surrogate only when it is unpaired.
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return false;
  return codePoint !== 0xfffe && codePoint !== 0xffff;
}

function allAllowedInXml(value: string): boolean {
  for (const character of value) {
    if (!isAllowedInXml(character.codePointAt(0) ?? 0)) return false;
  }
  return true;
}

const ESCAPES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  // Written as character references so that attribute-value normalisation keeps them.
  '\t': '&#9;',
  '\n': '&#10;',
  '\r': '&#13;',
};

/**
 * Escapes an attribute value: `&`, `<`, `>`, `"` and `'`, and tab, line feed and carriage return.
 * Throws a `TypeError` for a character XML cannot carry; values come from configuration and the
 * server's own tokens, so that is a programming mistake, never caller input.
 */
export function escapeAttribute(value: string): string {
  if (!allAllowedInXml(value)) {
    throw new TypeError('An attribute value holds a character XML cannot carry.');
  }
  return value.replace(/[&<>"'\t\n\r]/g, (character) => ESCAPES[character] ?? character);
}

function assertName(name: string): void {
  if (!NAME.test(name)) throw new TypeError('An element or attribute name is not a plain word.');
}

function serializeElement(element: XmlElement): string {
  assertName(element.name);
  let text = `<${element.name}`;
  const seen = new Set<string>();
  for (const [name, value] of element.attributes) {
    assertName(name);
    if (seen.has(name)) throw new TypeError('An element names the same attribute twice.');
    seen.add(name);
    text += ` ${name}="${escapeAttribute(value)}"`;
  }
  if (element.children.length === 0) return `${text}/>`;
  return `${text}>${element.children.map(serializeElement).join('')}</${element.name}>`;
}

/** The whole document: the XML declaration followed by the root element, on one line. */
export function serializeDocument(root: XmlElement): string {
  return `${XML_DECLARATION}${serializeElement(root)}`;
}

/** Builds an element. */
export function element(
  name: string,
  attributes: readonly (readonly [string, string])[] = [],
  children: readonly XmlElement[] = [],
): XmlElement {
  return { name, attributes, children };
}
