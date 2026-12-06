import { joinSeparatedDigits } from '@hear-my-cart/server/logging';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { productionSource, secretsOf } from '../support/environments.js';
import { closeAllTestApps, createTestApp } from '../support/harness.js';

afterEach(async () => {
  await closeAllTestApps();
});

describe('[F10] health check', () => {
  it('[F10] GET /healthz answers ok on an ephemeral port', async () => {
    const testApp = await createTestApp();
    expect(testApp.port).toBeGreaterThan(0);

    const response = await fetch(`${testApp.origin}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('[T15] health check exposes nothing', () => {
  it('[T15] GET /healthz exposes no session identifiers or secrets', async () => {
    const testApp = await createTestApp({ env: productionSource() });
    const secrets = [...secretsOf(testApp.config).values()];
    expect(secrets.length).toBeGreaterThan(1);

    const response = await fetch(`${testApp.origin}/healthz`);
    const text = await response.text();
    expect(response.status).toBe(200);

    const body = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(['ok']);
    expect(body.ok).toBe(true);

    expect(response.headers.has('set-cookie')).toBe(false);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.has('x-powered-by')).toBe(false);
    expect(response.headers.has('server')).toBe(false);

    const headerText = [...response.headers].map(([name, value]) => `${name}: ${value}`).join('\n');
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
      expect(headerText).not.toContain(secret);
    }
  });

  it('[T15] the log of health requests holds no run of four or more digits', async () => {
    const testApp = await createTestApp();
    const paths = [
      '/healthz',
      '/healthz',
      '/healthz?session=12345678&code=4815',
      '/nothing-here/48151623',
    ];
    for (const path of paths) {
      const response = await fetch(`${testApp.origin}${path}`);
      await response.arrayBuffer();
    }
    const requestLines = (): number =>
      testApp.capture.records().filter((record) => record.msg === 'request completed').length;
    await vi.waitFor(() => {
      expect(requestLines()).toBe(paths.length);
    });

    const text = testApp.capture.lines.join('');
    expect(text).not.toContain('12345678');
    expect(text).not.toContain('48151623');
    expect(text).not.toContain('session=');
    expect(joinSeparatedDigits(testApp.capture.textWithoutOwnedNumbers())).not.toMatch(/\d{4,}/);
  });
});
