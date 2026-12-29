/*
 * The speech settings of every call, in one place. They become attributes of the TwiML
 * `<ConversationRelay>` element. The speech providers are named explicitly because the platform's
 * defaults depend on the age of the account.
 */

/** The settings the TwiML carries for speech, transcription and caller input. */
export interface SpeechSettings {
  /** The language of both speech and transcription. */
  readonly language: string;
  /** The text-to-speech provider. */
  readonly ttsProvider: string;
  /**
   * The text-to-speech voice. Null leaves the attribute out of the TwiML, so the provider's
   * default voice is used.
   */
  readonly voice: string | null;
  /** The speech-to-text provider. */
  readonly transcriptionProvider: string;
  /** The speech-to-text model. */
  readonly speechModel: string;
  /** Keypad tones are detected and reported. */
  readonly dtmfDetection: boolean;
  /** Which caller input may interrupt agent speech. */
  readonly interruptible: string;
  /**
   * Which caller input is reported while the agent speaks. It is `any` so that keys and speech
   * during agent speech reach the server, where early keys are detected and discarded.
   */
  readonly reportInputDuringAgentSpeech: string;
  /**
   * Prompts that are not final are sent as well, so that the server hears of speech before its words
   * are complete. Such a prompt is a sign that the caller is speaking, and never an answer.
   */
  readonly partialPrompts: boolean;
  /**
   * What each prompt says beyond its words. `turn-state`, the one value the platform knows, adds
   * where in the caller's turn the prompt stands: its start, the middle or its end. The start and the
   * middle come only with `partialPrompts`.
   */
  readonly includeInPrompt: string;
  /** The platform events the relay socket receives, separated by spaces. */
  readonly events: string;
  /** Words that help recognition, separated by a comma and a space. */
  readonly hints: string;
}

/**
 * The spoken names of the demo catalog's products, each once, in catalog order. A test checks
 * this list against the fixture, so the two cannot drift apart; the server never reads the
 * fixture file for it.
 */
export const CATALOG_HINTS = 'instant coffee, rice, bread, tea, filter coffee';

/**
 * The speech settings of every call.
 *
 * No voice is recorded yet, so `voice` is null and the TwiML carries no voice attribute. A voice
 * ID is set here, and nowhere else, once one has been chosen.
 */
export const SPEECH_SETTINGS: SpeechSettings = Object.freeze({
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
