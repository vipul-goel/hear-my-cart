/*
 * Reads the TwiML that answers an incoming call. The server writes a small, regular document on
 * one line: `<Response><Connect action><ConversationRelay ...><Parameter .../></ConversationRelay>
 * </Connect></Response>`, with every attribute value escaped. This reader takes exactly that
 * shape apart with regular expressions; it is not a general XML parser.
 */

/** What the platform would take from the TwiML to connect a call to the relay socket. */
export interface ConnectTwiml {
  /** The `url` of `<ConversationRelay>`: the socket the platform opens. */
  readonly relayUrl: string;
  /** The `action` of `<Connect>`: where the end of the relay session is reported. */
  readonly actionUrl: string;
  /** The value of the `relayToken` parameter, or null when there is none. */
  readonly relayToken: string | null;
  /** Every attribute of `<ConversationRelay>`, by name. */
  readonly attributes: Readonly<Record<string, string>>;
  /** Every `<Parameter>` of `<ConversationRelay>`, by name. */
  readonly parameters: Readonly<Record<string, string>>;
}

const ENTITIES: Readonly<Record<string, string>> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&#9;': '\t',
  '&#10;': '\n',
  '&#13;': '\r',
};

function unescapeAttribute(value: string): string {
  return value.replace(/&(?:amp|lt|gt|quot|apos|#9|#10|#13);/g, (entity) => ENTITIES[entity] ?? '');
}

/** The attributes of one start tag's attribute text, by name. A repeated name is refused. */
function attributesOf(text: string): Record<string, string> | null {
  const attributes: Record<string, string> = {};
  const pattern = /([A-Za-z][A-Za-z0-9]*)="([^"]*)"/g;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const [, name, value] = match;
    if (name === undefined || value === undefined || Object.hasOwn(attributes, name)) return null;
    attributes[name] = unescapeAttribute(value);
  }
  return attributes;
}

/** The attributes of the first `<name ...>` start tag, or null when there is none. */
function startTag(document: string, name: string): Record<string, string> | null {
  const match = new RegExp(`<${name}((?:\\s+[A-Za-z][A-Za-z0-9]*="[^"]*")*)\\s*/?>`).exec(document);
  const text = match?.[1];
  return text === undefined ? null : attributesOf(text);
}

/**
 * The connect instructions of a TwiML answer, or null when the document is not one: a hang-up or
 * a refusal, or a document without a `<Connect action>` holding a `<ConversationRelay url>`.
 */
export function parseConnectTwiml(document: string): ConnectTwiml | null {
  if (!/^<\?xml [^>]*\?><Response>.*<\/Response>$/s.test(document)) return null;
  const connect = startTag(document, 'Connect');
  const relay = startTag(document, 'ConversationRelay');
  const actionUrl = connect?.action;
  const relayUrl = relay?.url;
  if (relay === null || actionUrl === undefined || relayUrl === undefined) return null;

  const parameters: Record<string, string> = {};
  const pattern = /<Parameter((?:\s+[A-Za-z][A-Za-z0-9]*="[^"]*")*)\s*\/>/g;
  for (let match = pattern.exec(document); match !== null; match = pattern.exec(document)) {
    const attributes = attributesOf(match[1] ?? '');
    const name = attributes?.name;
    const value = attributes?.value;
    if (name === undefined || value === undefined) continue;
    parameters[name] = value;
  }
  return Object.freeze({
    relayUrl,
    actionUrl,
    relayToken: Object.hasOwn(parameters, 'relayToken') ? (parameters.relayToken ?? null) : null,
    attributes: Object.freeze(relay),
    parameters: Object.freeze(parameters),
  });
}
