export {
  CONNECTION_LOST_TWIML,
  HANGUP_TWIML,
  REJECT_BUSY_TWIML,
  TWIML_CONTENT_TYPE,
  buildConnectTwiml,
  buildSayThenHangupTwiml,
} from './documents.js';
export type { ConnectTwimlInput } from './documents.js';
export { CATALOG_HINTS, SPEECH_SETTINGS } from './speech-settings.js';
export type { SpeechSettings } from './speech-settings.js';
export { XML_DECLARATION, escapeAttribute } from './xml.js';
