import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../../config/index.js';
import { isAllowedOrigin } from './index.js';

type OriginConfig = Pick<AppConfig, 'mode' | 'publicBaseUrl'>;

const LOCAL: OriginConfig = { mode: 'local', publicBaseUrl: null };
const LOCAL_WITH_PUBLIC: OriginConfig = { mode: 'local', publicBaseUrl: 'https://example.com' };
const PRODUCTION: OriginConfig = { mode: 'production', publicBaseUrl: 'https://example.com' };

describe('[T15] the origin rule of the browser endpoints', () => {
  it('[T15] a missing, empty or null Origin is refused in every mode', () => {
    for (const config of [LOCAL, LOCAL_WITH_PUBLIC, PRODUCTION]) {
      for (const origin of [undefined, '', 'null', 'NULL', ' ']) {
        expect(isAllowedOrigin(config, origin, 'localhost:3000')).toBe(false);
        expect(isAllowedOrigin(config, origin, 'example.com')).toBe(false);
      }
    }
  });

  it('[T15] an Origin that is not a bare http or https origin is refused, even beside a matching host', () => {
    const malformed = [
      'localhost:3000',
      'http:localhost:3000',
      '//localhost:3000',
      'http://',
      'http://:3000',
      'http://localhost:3000/',
      'http://localhost:3000/register',
      'http://localhost:3000?lane=1',
      'http://localhost:3000#top',
      'http://user@localhost:3000',
      'http://user:pass@localhost:3000',
      'http://@localhost:3000',
      'http://localhost:3000\\',
      'http://local host:3000',
      ' http://localhost:3000',
      'http://localhost:3000 ',
      'http://local\thost:3000',
      'http://localhost:99999',
      'http://localhost:port',
      // A letter of another script that looks like an o.
      `http://l${String.fromCharCode(0x43e)}calhost:3000`,
      'ws://localhost:3000',
      'ftp://localhost:3000',
      'file://localhost',
      'javascript://localhost:3000',
      'http://localhost:3000, http://localhost:3000',
    ];
    for (const origin of malformed) {
      expect(isAllowedOrigin(LOCAL, origin, 'localhost:3000')).toBe(false);
      expect(isAllowedOrigin(LOCAL_WITH_PUBLIC, origin, 'localhost:3000')).toBe(false);
    }
    for (const origin of [
      'https://example.com/',
      'https://example.com/x',
      'https://u@example.com',
      'https://example.com?x',
    ]) {
      expect(isAllowedOrigin(PRODUCTION, origin, 'example.com')).toBe(false);
    }
  });

  it('[T15] the public origin is allowed in either mode, whatever the Host header says', () => {
    for (const config of [LOCAL_WITH_PUBLIC, PRODUCTION]) {
      for (const host of ['example.com', 'internal.example:8080', undefined, '']) {
        expect(isAllowedOrigin(config, 'https://example.com', host)).toBe(true);
      }
    }
  });

  it('[T15] the public origin matches after parsing: letter case and the default port do not matter', () => {
    for (const origin of [
      'HTTPS://EXAMPLE.COM',
      'https://Example.Com',
      'https://example.com:443',
    ]) {
      expect(isAllowedOrigin(PRODUCTION, origin, 'example.com')).toBe(true);
    }
    const withPort: OriginConfig = {
      mode: 'production',
      publicBaseUrl: 'https://Example.com:8443',
    };
    expect(isAllowedOrigin(withPort, 'https://example.com:8443', undefined)).toBe(true);
    expect(isAllowedOrigin(withPort, 'https://example.com', undefined)).toBe(false);
  });

  it('[T15] any other site is refused, and production allows the public origin and nothing else', () => {
    const others = [
      'http://example.com',
      'https://example.com:8443',
      'https://www.example.com',
      'https://example.com.evil.example',
      'https://evil.example',
      'http://localhost:3000',
      'http://127.0.0.1:3000',
      'http://[::1]:3000',
    ];
    for (const origin of others) {
      const host = origin.replace(/^https?:\/\//, '');
      expect(isAllowedOrigin(PRODUCTION, origin, host)).toBe(false);
    }
    const noPublic: OriginConfig = { mode: 'production', publicBaseUrl: null };
    expect(isAllowedOrigin(noPublic, 'https://example.com', 'example.com')).toBe(false);
    expect(isAllowedOrigin(noPublic, 'http://localhost:3000', 'localhost:3000')).toBe(false);
  });

  it('[T15] in local mode a loopback origin is allowed when it names the Host the request was sent to', () => {
    const allowed: [string, string][] = [
      ['http://localhost:3000', 'localhost:3000'],
      ['http://127.0.0.1:3000', '127.0.0.1:3000'],
      ['http://[::1]:3000', '[::1]:3000'],
      ['https://localhost:8443', 'localhost:8443'],
      ['http://localhost:5173', 'localhost:5173'],
    ];
    for (const [origin, host] of allowed) {
      expect(isAllowedOrigin(LOCAL, origin, host)).toBe(true);
      expect(isAllowedOrigin(LOCAL_WITH_PUBLIC, origin, host)).toBe(true);
    }
  });

  it('[T15] in local mode letter case and default ports do not matter on either side', () => {
    const allowed: [string, string][] = [
      ['HTTP://LOCALHOST:3000', 'localhost:3000'],
      ['http://localhost:3000', 'LocalHost:3000'],
      ['http://localhost', 'localhost:80'],
      ['http://localhost:80', 'localhost'],
      ['https://localhost', 'localhost:443'],
      ['https://localhost:443', 'localhost'],
      ['http://[0:0:0:0:0:0:0:1]:3000', '[::1]:3000'],
    ];
    for (const [origin, host] of allowed) {
      expect(isAllowedOrigin(LOCAL, origin, host)).toBe(true);
    }
  });

  it('[T15] in local mode a loopback origin is refused when the Host names another port or name', () => {
    const refused: [string, string][] = [
      ['http://localhost:3000', 'localhost:3001'],
      ['http://localhost:3000', 'localhost'],
      ['http://localhost', 'localhost:443'],
      ['https://localhost', 'localhost:80'],
      ['http://localhost:3000', '127.0.0.1:3000'],
      ['http://127.0.0.1:3000', 'localhost:3000'],
      ['http://[::1]:3000', 'localhost:3000'],
    ];
    for (const [origin, host] of refused) {
      expect(isAllowedOrigin(LOCAL, origin, host)).toBe(false);
    }
  });

  it('[T15] in local mode a missing or malformed Host header refuses a loopback origin', () => {
    const origin = 'http://localhost:3000';
    for (const host of [
      undefined,
      '',
      ' localhost:3000',
      'localhost:3000 ',
      'localhost:3000/',
      'localhost:3000/x',
      'localhost:3000?x',
      'localhost:3000#x',
      'user@localhost:3000',
      'localhost:3000\\',
      'localhost:port',
      'localhost:99999',
      'localhost:3000, localhost:3000',
    ]) {
      expect(isAllowedOrigin(LOCAL, origin, host)).toBe(false);
    }
  });

  it('[T15] in local mode an origin that is not a loopback name is refused even when it names the Host', () => {
    for (const [origin, host] of [
      ['http://example.com', 'example.com'],
      ['http://evil.example:3000', 'evil.example:3000'],
      ['http://localhost.evil.example:3000', 'localhost.evil.example:3000'],
      ['http://localhost.:3000', 'localhost.:3000'],
      ['http://127.0.0.2:3000', '127.0.0.2:3000'],
      ['http://0.0.0.0:3000', '0.0.0.0:3000'],
      ['http://[::2]:3000', '[::2]:3000'],
    ] as const) {
      expect(isAllowedOrigin(LOCAL, origin, host)).toBe(false);
    }
  });

  it('[T15] the loopback rule never applies in production', () => {
    for (const [origin, host] of [
      ['http://localhost:3000', 'localhost:3000'],
      ['http://127.0.0.1:3000', '127.0.0.1:3000'],
      ['http://[::1]:3000', '[::1]:3000'],
    ] as const) {
      expect(isAllowedOrigin(PRODUCTION, origin, host)).toBe(false);
    }
  });
});
