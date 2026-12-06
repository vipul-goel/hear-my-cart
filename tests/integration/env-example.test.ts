import fs from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';

import { ENV_KEYS } from '@hear-my-cart/contracts';
import { loadConfig } from '@hear-my-cart/server/config';
import { afterEach, describe, expect, it } from 'vitest';

import { productionSource, secretsOf } from '../support/environments.js';
import { closeAllTestApps, createTestApp } from '../support/harness.js';

const EXAMPLE_PATH = fileURLToPath(new URL('../../.env.example', import.meta.url));

/**
 * The environment keys of the configuration fields that hold a `Secret`, by field path. The test
 * below checks this table against the configuration itself, so a new secret field fails it.
 */
const SECRET_FIELD_KEYS: Readonly<Record<string, string>> = {
  'twilio.accountSid': 'TWILIO_ACCOUNT_SID',
  'twilio.authToken': 'TWILIO_AUTH_TOKEN',
  'twilio.phoneNumber': 'TWILIO_PHONE_NUMBER',
  'ai.apiKey': 'AI_API_KEY',
  sessionSecret: 'SESSION_SECRET',
};

async function readExample(): Promise<string> {
  return fs.readFile(EXAMPLE_PATH, 'utf8');
}

afterEach(async () => {
  await closeAllTestApps();
});

describe('[T18] the environment example', () => {
  it('[T18] the environment example lists every configuration key exactly once, in contract order', async () => {
    const text = await readExample();
    const assigned = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]);
    // The order is read from the lines, because the parser returns its keys sorted.
    expect(assigned).toEqual([...ENV_KEYS]);
    expect(Object.keys(parseEnv(text)).sort()).toEqual([...ENV_KEYS].sort());
  });

  it('[T18] the environment example, copied as it is, loads as local mode with the fake provider', async () => {
    const source = parseEnv(await readExample());
    const loaded = loadConfig(source);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.config.mode).toBe('local');
    expect(loaded.config.ai.provider).toBe('fake');
    expect(loaded.config.ai.apiKey).toBeNull();
    expect(loaded.config.twilio.authToken).toBeNull();

    const testApp = await createTestApp({ env: source });
    expect(testApp.config.mode).toBe('local');
    const response = await fetch(`${testApp.origin}/healthz`);
    expect(await response.text()).toBe('{"ok":true}');
  });

  it('[T15] every secret-holding key in the environment example is empty', async () => {
    const loaded = loadConfig(productionSource());
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    const secretPaths = [...secretsOf(loaded.config).keys()].sort();
    expect(secretPaths).toEqual(Object.keys(SECRET_FIELD_KEYS).sort());

    const example = parseEnv(await readExample());
    for (const [fieldPath, key] of Object.entries(SECRET_FIELD_KEYS)) {
      expect(ENV_KEYS as readonly string[], fieldPath).toContain(key);
      expect(Object.hasOwn(example, key), key).toBe(true);
      expect(example[key], key).toBe('');
    }
  });
});
