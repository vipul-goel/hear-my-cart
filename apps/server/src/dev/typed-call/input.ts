import type { RelayCallMessage, RelayMessageCodec } from '../../voice/twilio/types.js';
import type { TerminalMessage } from './protocol.js';

/**
 * What a person typed: that a sentence was begun, a whole sentence, or keys. A report that a line was
 * shown is none of these.
 */
export type TypedInput = Exclude<TerminalMessage, { readonly type: 'shown' }>;

/** The language the platform reports with speech, as in the recorded sample prompt. */
const TYPED_LANGUAGE = 'en-US';

/** What the platform sends as a caller begins to speak, as live calls have shown it. */
const BEGAN_TO_SPEAK = JSON.stringify({ type: 'info', name: 'clientSpeaking', value: 'on' });

/** The platform's wire frames for what was typed, in the shapes of the recorded samples. */
function framesFor(input: TypedInput): readonly string[] {
  switch (input.type) {
    case 'typing':
      return [BEGAN_TO_SPEAK];
    case 'keys':
      return input.keys.map((digit) => JSON.stringify({ type: 'dtmf', digit }));
    case 'speech':
      return [
        JSON.stringify({
          type: 'prompt',
          voicePrompt: input.text,
          lang: TYPED_LANGUAGE,
          last: true,
        }),
      ];
  }
}

/**
 * The platform messages that stand for what was typed, made the way the relay socket makes them: a
 * frame in the platform's wire shape, read by the relay message codec. The start of a sentence is the
 * platform's event that the caller began to speak; a sentence is one final prompt; keys are one
 * message each, in the order pressed.
 *
 * Nothing else can come out of it. The one event is written out above, and nothing a terminal sends
 * goes into it. A typed sentence is only ever the text of a prompt, whatever it says. So a terminal
 * can send no other event of the platform, and none about playback.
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
