import type { RelayCallMessage, RelayMessageCodec } from '../../voice/twilio/types.js';
import type { TerminalMessage } from './protocol.js';

/** What a person typed: a sentence or keys. A report that a line was shown is neither. */
export type TypedInput = Exclude<TerminalMessage, { readonly type: 'shown' }>;

/** The language the platform reports with speech, as in the recorded sample prompt. */
const TYPED_LANGUAGE = 'en-US';

/** The platform's wire frames for what was typed, in the shapes of the recorded samples. */
function framesFor(input: TypedInput): readonly string[] {
  if (input.type === 'keys') {
    return input.keys.map((digit) => JSON.stringify({ type: 'dtmf', digit }));
  }
  return [
    JSON.stringify({ type: 'prompt', voicePrompt: input.text, lang: TYPED_LANGUAGE, last: true }),
  ];
}

/**
 * The platform messages that stand for what was typed, made the way the relay socket makes them: a
 * frame in the platform's wire shape, read by the relay message codec. A sentence is one final
 * prompt; keys are one message each, in the order pressed.
 *
 * Nothing else can come out of it. A typed sentence is only ever the text of a prompt, whatever it
 * says, so a terminal cannot send an event of the platform, such as one about playback.
 */
export function relayMessagesFor(
  input: TypedInput,
  codec: Pick<RelayMessageCodec, 'parseInbound'>,
): readonly RelayCallMessage[] {
  return framesFor(input).flatMap((frame) => {
    const message = codec.parseInbound(frame);
    // A `setup` belongs to the socket of a phone call, never to a call; none is ever made here.
    return message.type === 'setup' ? [] : [message];
  });
}
