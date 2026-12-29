import { readFileSync } from 'node:fs';

/*
 * The wire frames the mock caller sends, read from the JSON files in `fixtures/relay/`. The three
 * about speech have the names and fields that live calls have shown; `info` is the event of the
 * platform's message reference, about a changed configuration. A frame is data with placeholders: a
 * string value that is exactly `{{name}}` is replaced by the value given for `name`. Identifiers and
 * tokens are never written into the files; they are filled in at run time.
 */

/** The frames there is a file for, by name. */
export const RELAY_FRAME_FILES = {
  setup: 'setup.json',
  promptFinal: 'prompt-final.json',
  promptPartial: 'prompt-partial.json',
  dtmf: 'dtmf.json',
  interrupt: 'interrupt.json',
  error: 'error.json',
  info: 'info.json',
  callSpeaking: 'call-speaking.json',
  speechPlayed: 'speech-played.json',
  callerSpeaking: 'caller-speaking.json',
} as const;

export type RelayFrameName = keyof typeof RELAY_FRAME_FILES;

/** The placeholders each frame holds, so a test can fill all of them. */
export const RELAY_FRAME_PLACEHOLDERS: Readonly<Record<RelayFrameName, readonly string[]>> = {
  setup: ['sessionId', 'accountSid', 'callSid', 'relayToken'],
  promptFinal: ['text'],
  promptPartial: ['text'],
  dtmf: ['digit'],
  interrupt: ['spokenSoFar'],
  error: ['description'],
  info: [],
  callSpeaking: ['state'],
  speechPlayed: ['text'],
  callerSpeaking: ['state'],
};

const PLACEHOLDER = /^\{\{([A-Za-z]+)\}\}$/;

const cache = new Map<RelayFrameName, unknown>();

/** The frame as stored, placeholders included. Read once per file. */
export function relayFrameTemplate(name: RelayFrameName): unknown {
  if (!cache.has(name)) {
    const url = new URL(`../../../fixtures/relay/${RELAY_FRAME_FILES[name]}`, import.meta.url);
    cache.set(name, JSON.parse(readFileSync(url, 'utf8')) as unknown);
  }
  return structuredClone(cache.get(name));
}

/** Replaces every placeholder in a JSON value. Throws, naming the placeholder, for one not given. */
export function fillPlaceholders(
  value: unknown,
  values: Readonly<Record<string, string>>,
): unknown {
  if (typeof value === 'string') {
    const name = PLACEHOLDER.exec(value)?.[1];
    if (name === undefined) return value;
    if (!Object.hasOwn(values, name)) {
      throw new Error(`No value was given for the frame placeholder ${name}.`);
    }
    return values[name];
  }
  if (Array.isArray(value)) return value.map((item) => fillPlaceholders(item, values));
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, fillPlaceholders(item, values)]),
    );
  }
  return value;
}

/** A frame with its placeholders filled, as a plain object. */
export function relayFrame(
  name: RelayFrameName,
  values: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const filled = fillPlaceholders(relayFrameTemplate(name), values);
  if (typeof filled !== 'object' || filled === null || Array.isArray(filled)) {
    throw new Error(`The relay frame ${name} is not a JSON object.`);
  }
  return filled as Record<string, unknown>;
}

/**
 * A prompt as the platform sends it once it was asked for the caller's turn: with a `turnState`. It
 * says `start` and `interim` on prompts that are not final, and `end` on the final one. Any other
 * value, of any type, can be given, to see what the server makes of it; without one the prompt has
 * no such field.
 */
export function turnPrompt(
  text: string,
  { last, turnState }: { readonly last: boolean; readonly turnState?: unknown },
): Record<string, unknown> {
  const prompt = relayFrame(last ? 'promptFinal' : 'promptPartial', { text });
  return turnState === undefined ? prompt : { ...prompt, turnState };
}
