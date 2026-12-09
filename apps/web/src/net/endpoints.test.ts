import { describe, expect, it } from 'vitest';

import { laneRequestUrl, registerSocketUrl } from './endpoints.js';

describe('[F09] register endpoints', () => {
  it('[F09] the register socket is on the page origin: wss: on https, ws: on http', () => {
    expect(registerSocketUrl('https://register.example.com')).toBe(
      'wss://register.example.com/register/events',
    );
    expect(registerSocketUrl('http://localhost:5173')).toBe('ws://localhost:5173/register/events');
    expect(registerSocketUrl('http://127.0.0.1:3000')).toBe('ws://127.0.0.1:3000/register/events');
  });

  it('[F09] the lane route is on the page origin', () => {
    expect(laneRequestUrl('https://register.example.com')).toBe(
      'https://register.example.com/api/demo/lanes',
    );
    expect(laneRequestUrl('http://localhost:5173')).toBe('http://localhost:5173/api/demo/lanes');
  });

  it('[F09] takes only the scheme and host from the page, never a path, query or fragment', () => {
    const page = 'https://register.example.com/lane/view?mode=x#top';
    expect(registerSocketUrl(page)).toBe('wss://register.example.com/register/events');
    expect(laneRequestUrl(page)).toBe('https://register.example.com/api/demo/lanes');
  });

  it('[F09] refuses a page that is not served over http or https', () => {
    expect(() => registerSocketUrl('file:///index.html')).toThrow();
    expect(() => laneRequestUrl('null')).toThrow();
  });
});
