import { defaultWebRoot } from '@hear-my-cart/server/app';
import { expect, test as base } from '@playwright/test';

import { createTestApp, type TestApp } from './harness.js';

/*
 * The entry point of every browser test. `test` is Playwright's own with three additions: one app
 * under test per worker (the real server on an ephemeral loopback port, serving the built web
 * page), a `baseURL` that points at it, and a guard that refuses and reports every browser request
 * to any other origin. Spec files import `test` and `expect` from here and nowhere else.
 */

interface WorkerFixtures {
  /** The app under test: started once per worker, closed when the worker ends. */
  readonly appUnderTest: TestApp;
}

interface TestFixtures {
  /** Automatic: aborts and records requests to other origins, and fails the test if any occurred. */
  readonly outsideRequestGuard: undefined;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  appUnderTest: [
    // Playwright reads the fixtures a function needs from this destructuring; this one needs none.
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const testApp = await createTestApp({ webRoot: defaultWebRoot() });
      try {
        if (!testApp.app.webServed) {
          throw new Error(
            'The built web page was not found, so the browser tests cannot run. ' +
              'Run "npm run build" first, then run them again.',
          );
        }
        await use(testApp);
      } finally {
        await testApp.close();
      }
    },
    { scope: 'worker' },
  ],

  baseURL: async ({ appUnderTest }, use) => {
    await use(appUnderTest.origin);
  },

  outsideRequestGuard: [
    async ({ context, page, appUnderTest }, use) => {
      const allowed = new URL(appUnderTest.origin).origin;
      const outside: string[] = [];

      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        const local = url.protocol === 'data:' || url.protocol === 'blob:';
        if (local || url.origin === allowed) {
          await route.continue();
          return;
        }
        // Only the origin is recorded: a full address could carry a query string.
        outside.push(`${route.request().method()} ${url.origin}`);
        await route.abort('blockedbyclient');
      });
      page.on('websocket', (socket) => {
        const url = new URL(socket.url());
        const origin = `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
        if (origin !== allowed) outside.push(`WEBSOCKET ${origin}`);
      });

      await use(undefined);

      expect(outside, 'the page made requests outside the server under test').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
