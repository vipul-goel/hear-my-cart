import { AI_PROVIDERS } from '@hear-my-cart/contracts';
import { Secret, type AppConfig } from '@hear-my-cart/server/config';

/** Placeholders for a complete production environment, built at run time. */
export const PRODUCTION_VALUES = {
  accountSid: 'AC' + 'f'.repeat(32),
  authToken: 't'.repeat(40),
  phoneNumber: '+15005550006',
  model: 'test-model',
  apiKey: 'k'.repeat(40),
  sessionSecret: 's'.repeat(48),
} as const;

/** A complete production environment with the live provider taken from the contract. */
export function productionSource(): Record<string, string> {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('The contract lists no live provider.');
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: PRODUCTION_VALUES.accountSid,
    TWILIO_AUTH_TOKEN: PRODUCTION_VALUES.authToken,
    TWILIO_PHONE_NUMBER: PRODUCTION_VALUES.phoneNumber,
    AI_PROVIDER: provider,
    AI_MODEL: PRODUCTION_VALUES.model,
    AI_API_KEY: PRODUCTION_VALUES.apiKey,
    SESSION_SECRET: PRODUCTION_VALUES.sessionSecret,
  };
}

/** The dotted path of every `Secret` the configuration holds, with its value revealed. */
export function secretsOf(config: AppConfig): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (value: unknown, path: string): void => {
    if (value instanceof Secret) {
      found.set(path, value.reveal());
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        walk(child, path === '' ? key : `${path}.${key}`);
      }
    }
  };
  walk(config, '');
  return found;
}
