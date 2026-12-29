import { connectionLost } from '../../templates/connection-lost.js';
import { relaySocketUrl, webhookUrl, type PublicOrigin } from '../signature/index.js';
import { RELAY_TOKEN_PARAMETER, VOICE_STATUS_PATH } from '../types.js';
import { SPEECH_SETTINGS, type SpeechSettings } from './speech-settings.js';
import { element, serializeDocument, textElement } from './xml.js';

/** The media type of every TwiML reply. */
export const TWIML_CONTENT_TYPE = 'text/xml; charset=utf-8';

export interface ConnectTwimlInput {
  /** The configured public origin: the relay socket and the Connect action are built from it. */
  readonly origin: PublicOrigin;
  /** The one-use relay token the call store issued for this call. */
  readonly relayToken: string;
}

/**
 * The TwiML that connects an admitted call to the relay socket:
 *
 * `<Response><Connect action><ConversationRelay ...><Parameter/></ConversationRelay></Connect></Response>`
 *
 * - `action` is the public status webhook, so the end of the relay session is reported there.
 * - `url` is the secure socket form of the relay URL, the same form the handshake check knows as
 *   `wss-url`.
 * - The speech settings come from `settings`; `voice` is written only when the settings name one.
 * - The relay token travels as the `relayToken` parameter, which the platform hands back in the
 *   socket's `setup` message.
 *
 * There is no welcome greeting: the server speaks the welcome itself, so it is tracked like every
 * other message.
 */
export function buildConnectTwiml(
  input: ConnectTwimlInput,
  settings: SpeechSettings = SPEECH_SETTINGS,
): string {
  const relayAttributes: [string, string][] = [
    ['url', relaySocketUrl(input.origin)],
    ['language', settings.language],
    ['ttsProvider', settings.ttsProvider],
  ];
  if (settings.voice !== null) relayAttributes.push(['voice', settings.voice]);
  relayAttributes.push(
    ['transcriptionProvider', settings.transcriptionProvider],
    ['speechModel', settings.speechModel],
    ['dtmfDetection', settings.dtmfDetection ? 'true' : 'false'],
    ['interruptible', settings.interruptible],
    ['reportInputDuringAgentSpeech', settings.reportInputDuringAgentSpeech],
    ['partialPrompts', settings.partialPrompts ? 'true' : 'false'],
    ['includeInPrompt', settings.includeInPrompt],
    ['events', settings.events],
    ['hints', settings.hints],
  );

  return serializeDocument(
    element(
      'Response',
      [],
      [
        element(
          'Connect',
          [['action', webhookUrl(input.origin, VOICE_STATUS_PATH)]],
          [
            element('ConversationRelay', relayAttributes, [
              element('Parameter', [
                ['name', RELAY_TOKEN_PARAMETER],
                ['value', input.relayToken],
              ]),
            ]),
          ],
        ),
      ],
    ),
  );
}

/**
 * Ends the call: the answer to a call that cannot be connected, and to every status callback but
 * the one CONNECTION_LOST_TWIML answers.
 */
export const HANGUP_TWIML = serializeDocument(element('Response', [], [element('Hangup')]));

/** Refuses the call as busy: the answer when no more calls can be taken. */
export const REJECT_BUSY_TWIML = serializeDocument(
  element('Response', [], [element('Reject', [['reason', 'busy']])]),
);

/**
 * Says one line, then ends the call: `<Response><Say>words</Say><Hangup/></Response>`. The words
 * are written as escaped text. `<Say>` carries no voice or language attribute, so the platform
 * says the line in its own default voice.
 */
export function buildSayThenHangupTwiml(words: string): string {
  return serializeDocument(element('Response', [], [textElement('Say', words), element('Hangup')]));
}

/**
 * Tells the caller that the call lost its connection to the service and how to carry on, then
 * ends the call: the answer to a status callback reporting that the relay session failed while
 * the call is still in progress. The words are the template's (`connectionLost`).
 */
export const CONNECTION_LOST_TWIML = buildSayThenHangupTwiml(connectionLost());
