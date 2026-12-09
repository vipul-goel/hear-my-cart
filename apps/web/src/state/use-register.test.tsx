import { StrictMode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useRegister } from './use-register.js';

function Probe() {
  const { view } = useRegister();
  return <p>{view.phase}</p>;
}

describe('[F09] useRegister', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('[F09] renders on a server with the initial view, and opens no socket and no request', () => {
    const opened: string[] = [];
    vi.stubGlobal(
      'WebSocket',
      class {
        constructor(url: string) {
          opened.push(`socket ${url}`);
        }
      },
    );
    vi.stubGlobal('fetch', (url: string) => {
      opened.push(`fetch ${url}`);
      return Promise.reject(new Error('no network in this test'));
    });

    const html = renderToStaticMarkup(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );

    expect(html).toBe('<p>noLane</p>');
    expect(opened).toEqual([]);
  });
});
