import { afterEach, describe, expect, it, vi } from 'vitest';

import { browserDependencies } from './browser.js';

describe('[F09] browser dependencies', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('[F09] making them reads no browser global', () => {
    expect(typeof window).toBe('undefined');
    expect(() => browserDependencies()).not.toThrow();
  });

  it('[F09] each reads its browser global only when called', () => {
    const opened: string[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          opened.push(url);
        }
      },
    );
    vi.stubGlobal('window', {
      location: { origin: 'https://register.example.com' },
      crypto: { getRandomValues: (bytes: Uint8Array) => bytes.fill(7) },
    });
    const deps = browserDependencies();
    expect(deps.pageOrigin()).toBe('https://register.example.com');
    expect([...deps.randomBytes(3)]).toEqual([7, 7, 7]);
    deps.openSocket('wss://register.example.com/register/events');
    expect(opened).toEqual(['wss://register.example.com/register/events']);
  });
});
