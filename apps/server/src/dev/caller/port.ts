import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type {
  ConfigSessionSettings,
  OutboundRelayMessage,
  RelayMessageCodec,
  RelaySocketPort,
} from '../../voice/twilio/types.js';
import { printLabelled, type TextSink } from './label.js';

/*
 * The stand-in for one call's relay socket. The call session sends through it exactly as through
 * the real socket; instead of a frame on the wire, each message is printed, every line labelled.
 *
 * - `text`: the tokens of one utterance are joined and printed once, when the last one arrives.
 * - `config`: the session settings it carries replace the earlier ones, setting by setting, and a
 *   note says what changed. A setting it leaves out keeps its value.
 * - `end`: the call is over. The port closes, and the end is passed on with a timer of delay zero,
 *   outside the send that brought it, as the platform closes the socket after an `end`.
 * - Any other message gets a short note and nothing else: a typed call has no audio and no tones.
 *
 * Like the real socket, it checks each message with the codec first and throws for one the
 * platform would refuse, and once closed it refuses every send and prints nothing.
 */

export interface ConsolePortDeps {
  /** Where the agent's speech and the port's notes are printed. */
  readonly out: TextSink;
  readonly clock: Clock;
  /** Passes the end of the call on, outside the send that brought it. */
  readonly scheduler: Scheduler;
  /** The relay message codec: each message is checked as the real socket checks it. */
  readonly messages: Pick<RelayMessageCodec, 'serializeOutbound'>;
  /** Told once, on a later turn of the scheduler, that an `end` message ended the call. */
  readonly ended: () => void;
}

export interface ConsolePort extends RelaySocketPort {
  /** The session settings as the `config` messages so far have left them. */
  settings(): ConfigSessionSettings;
  /** How many messages the port has accepted. */
  sends(): number;
  /** Clock time of the last message the port accepted, or null when none. */
  lastSendAt(): number | null;
}

/** The session settings a `config` message may carry, in the order a note names them. */
const SETTING_NAMES = ['interruptible', 'reportInputDuringAgentSpeech', 'dtmfDetection'] as const;

export function createConsolePort(deps: ConsolePortDeps): ConsolePort {
  const { out, clock, scheduler, messages } = deps;
  let open = true;
  let spoken = '';
  let settings: ConfigSessionSettings = Object.freeze({});
  let accepted = 0;
  let lastAt: number | null = null;

  const print = (text: string): void => {
    printLabelled(out, text);
  };

  const changeSettings = (changed: ConfigSessionSettings): void => {
    settings = Object.freeze({ ...settings, ...changed });
    for (const name of SETTING_NAMES) {
      const value = changed[name];
      if (value !== undefined) print(`(Setting: ${name} is now ${String(value)}.)`);
    }
  };

  const deliver = (message: OutboundRelayMessage): void => {
    switch (message.type) {
      case 'text':
        spoken += message.token;
        if (message.last) {
          print(`Agent: ${spoken}`);
          spoken = '';
        }
        return;
      case 'config':
        if (message.session !== undefined) changeSettings(message.session);
        if (message.language !== undefined) print('(Setting: a speech language setting changed.)');
        return;
      case 'end':
        open = false;
        print('The agent ended the call.');
        scheduler.schedule(0, () => {
          deps.ended();
        });
        return;
      default:
        print(`(The agent sent a ${message.type} message, which does nothing in a typed call.)`);
    }
  };

  return Object.freeze({
    get open(): boolean {
      return open;
    },
    send(message: OutboundRelayMessage): boolean {
      if (!open) return false;
      // Throws for a message the platform would refuse, as the real socket does.
      messages.serializeOutbound(message);
      accepted += 1;
      lastAt = clock.now();
      deliver(message);
      return true;
    },
    close(): void {
      open = false;
    },
    settings: (): ConfigSessionSettings => settings,
    sends: (): number => accepted,
    lastSendAt: (): number | null => lastAt,
  });
}
