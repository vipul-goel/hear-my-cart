import type { AppLogger } from '../../logging/index.js';
import { logViewOf } from '../../voice/twilio/messages/index.js';
import { errorTypeOf } from '../../voice/twilio/relay/connection.js';
import type {
  ConfigMessage,
  OutboundRelayMessage,
  RelayMessageCodec,
  RelaySocketPort,
  TextMessage,
} from '../../voice/twilio/types.js';
import type { TypedCallPlayback } from './playback.js';
import type { ServerMessage } from './protocol.js';

export interface TypedCallPortDeps {
  /** The call's logger: its lines carry the call's handle. */
  readonly logger: Pick<AppLogger, 'error'>;
  readonly messages: Pick<RelayMessageCodec, 'serializeOutbound'>;
  readonly playback: Pick<TypedCallPlayback, 'lineSent'>;
  /** True while the socket is open and the call is not being ended. */
  readonly isOpen: () => boolean;
  /** Writes one message to the terminal. Called only while `isOpen` says so. */
  readonly write: (message: ServerMessage) => void;
  /** The call sent its end, or closed its port. Called once, inside that `send` or `close`. */
  readonly ended: () => void;
}

/** The settings of a `config` message, one message each, in the order the message holds them. */
function settingsOf({ session }: ConfigMessage): ServerMessage[] {
  const settings = Object.entries(session ?? {}) as [string, string | boolean][];
  return settings.map(([name, value]) => ({ type: 'setting', name, value }));
}

/**
 * The sending side of a typed call: what the call session says to the platform, as the terminal's
 * messages.
 *
 * - Each message is first checked by the relay message codec, as the relay socket does, so a
 *   message a phone call could not send is refused here too, with the codec's own error.
 * - One utterance is one line with the next number, from 1. Its tokens are held until the last.
 *   The playback is told of the line before it is written. An utterance of no words has no line:
 *   it is a note, and no report can finish it.
 * - A setting of the session is a setting. A language's settings and every other message are a
 *   note with the message's type: they do nothing at a terminal, and none of their content is sent.
 * - After the end nothing more is sent.
 */
export function createTypedCallPort(deps: TypedCallPortDeps): RelaySocketPort {
  const { logger, messages, playback, isOpen, write, ended } = deps;
  let over = false;
  let lines = 0;
  let tokens = '';

  const finish = (): void => {
    if (over) return;
    over = true;
    ended();
  };

  const say = ({ token, last }: TextMessage): void => {
    tokens += token;
    if (!last) return;
    const text = tokens;
    tokens = '';
    if (text.length === 0) {
      write({ type: 'note', sent: 'text' });
      return;
    }
    lines += 1;
    playback.lineSent(lines, text);
    write({ type: 'line', line: lines, text });
  };

  return Object.freeze({
    get open(): boolean {
      return !over && isOpen();
    },
    send(message: OutboundRelayMessage): boolean {
      if (over || !isOpen()) return false;
      try {
        messages.serializeOutbound(message);
      } catch (error) {
        // A refused message is a programming fault: it is logged by its type and passed on.
        logger.error(
          { ...logViewOf(message), errorType: errorTypeOf(error) },
          'typed call message refused',
        );
        throw error;
      }
      switch (message.type) {
        case 'text':
          say(message);
          break;
        case 'config':
          if (message.language !== undefined) write({ type: 'note', sent: message.type });
          for (const setting of settingsOf(message)) write(setting);
          break;
        case 'end':
          write({ type: 'end' });
          finish();
          break;
        default:
          write({ type: 'note', sent: message.type });
      }
      return true;
    },
    close(): void {
      finish();
    },
  });
}
