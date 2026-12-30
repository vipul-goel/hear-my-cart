import type { Locator, Page } from '@playwright/test';

import { ITEMS, expect, test, type RegisterPage } from './fixtures.js';

/*
 * The register's typeface (docs/TEST_PLAN.md T16) and the policy it is loaded under (T15), on the
 * built page as the real server sends it: the font files come from this server, the browser draws
 * the page's Latin letters and the rupee sign with them, and the content security policy refuses
 * nothing the page does but one known question of its schema library (see `unwanted`).
 */

/** The family as its stylesheet names it, and as the font files name themselves. */
const FAMILY = 'Anek Latin Variable';
const DRAWN_FAMILY = /^Anek Latin/;

const RUPEE_SIGN = '\u20b9';
const LATIN = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** Something the content security policy refused, as an event or the console told it. */
interface Refusal {
  /** Whether a script asked to run text as code. */
  readonly ofEval: boolean;
  /** The address of the file that asked, or an empty text when the browser names none. */
  readonly source: string;
  /** The refusal in words, for a failure message. */
  readonly text: string;
}

declare global {
  interface Window {
    /** What the content security policy refused in this document. Set by `trackViolations`. */
    __policyViolations?: Refusal[];
  }
}

/** Runs in the page before any page script, so that a refusal during the first load is kept too. */
function trackViolations(): void {
  const violations: Refusal[] = [];
  window.__policyViolations = violations;
  window.addEventListener(
    'securitypolicyviolation',
    (event) => {
      const { effectiveDirective: directive, blockedURI: blocked, sourceFile: source } = event;
      violations.push({
        ofEval: ['script-src', 'script-src-elem'].includes(directive) && blocked === 'eval',
        source,
        text: `${directive} refused ${blocked}, asked by ${source === '' ? 'no file' : source}`,
      });
    },
    true,
  );
}

/** What the page's own events told of refusals so far. */
function violationsOf(page: Page): Promise<Refusal[]> {
  return page.evaluate(() => {
    if (window.__policyViolations === undefined) throw new Error('Refusals were not watched.');
    return window.__policyViolations;
  });
}

/**
 * The refusals that should not be there: all but one `eval` asked by a script of this server.
 *
 * The page's schema library asks once, as it loads, whether it may turn text into code. The policy
 * says no, and that is the wanted answer: the library then does without generated code, and the
 * policy goes on refusing it. A second such refusal, or one from anywhere else, is unwanted.
 */
function unwanted(refusals: readonly Refusal[], origin: string): string[] {
  const known = refusals.find(
    ({ ofEval, source }) =>
      ofEval && source.startsWith(`${origin}/assets/`) && source.endsWith('.js'),
  );
  return refusals.filter((refusal) => refusal !== known).map(({ text }) => text);
}

/** What the page asked for and was told, from before its first load on. */
interface Watched {
  readonly reg: RegisterPage;
  /** Every address the page asked for. */
  readonly requests: URL[];
  /** Every font file that was answered. */
  readonly fonts: { readonly url: URL; readonly status: number; readonly type: string }[];
  /** The messages on the console that speak of the policy. */
  readonly policyMessages: Refusal[];
}

/** Watches a register page that has not loaded yet, then opens a lane with the sample bill. */
async function openWatched(reg: RegisterPage): Promise<Watched> {
  const watched: Watched = { reg, requests: [], fonts: [], policyMessages: [] };
  await reg.context.addInitScript(trackViolations);
  reg.page.on('console', (message) => {
    const text = message.text();
    if (!/content.security.policy/i.test(text)) return;
    watched.policyMessages.push({
      ofEval: /'unsafe-eval'/.test(text) && /script-src/.test(text) && !/wasm/i.test(text),
      source: message.location().url,
      text,
    });
  });
  reg.page.on('request', (request) => {
    watched.requests.push(new URL(request.url()));
  });
  reg.page.on('response', (response) => {
    const url = new URL(response.url());
    if (!url.pathname.endsWith('.woff2')) return;
    const type = response.headers()['content-type'] ?? '';
    watched.fonts.push({ url, status: response.status(), type });
  });
  await reg.startLane('sample');
  // A font is asked for when its letters are laid out; this waits for every one asked for.
  await reg.page.evaluate(async () => {
    await document.fonts.ready;
  });
  return watched;
}

/** The characters of `text` that no loaded face of the family covers. */
function notCovered(page: Page, text: string): Promise<string[]> {
  return page.evaluate(
    ({ family, characters }) => {
      const ranges = [...document.fonts]
        .filter((face) => face.family.replace(/["']/g, '') === family && face.status === 'loaded')
        .flatMap((face) => face.unicodeRange.split(','))
        .map((range) => {
          const [first = '', last = first] = range.trim().replace(/^U\+/i, '').split('-');
          return [parseInt(first, 16), parseInt(last, 16)] as const;
        });
      return [...characters].filter((character) => {
        const code = character.codePointAt(0) ?? -1;
        return !ranges.some(([first, last]) => code >= first && code <= last);
      });
    },
    { family: FAMILY, characters: text },
  );
}

/** The fonts the browser really drew an element's text with, fallback fonts included. */
async function drawnWith(
  page: Page,
  target: Locator,
): Promise<{ readonly family: string; readonly fromFile: boolean }[]> {
  const marker = 'data-drawn-with';
  await target.evaluate((element, name) => {
    element.setAttribute(name, '');
  }, marker);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('DOM.enable');
    await session.send('CSS.enable');
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: `[${marker}]`,
    });
    const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId });
    return fonts.map((font) => ({ family: font.familyName, fromFile: font.isCustomFont }));
  } finally {
    await session.detach();
    await target.evaluate((element, name) => {
      element.removeAttribute(name);
    }, marker);
  }
}

test('[T16] the page’s letters and the rupee sign are drawn with the register’s typeface, from files of this server', async ({
  openRegister,
  appUnderTest,
}) => {
  const { reg, requests, fonts } = await openWatched(await openRegister());
  const { page } = reg;

  // The page needs the rupee sign, and a face that covers it has loaded, as for the letters.
  await expect(reg.runningTotal()).toContainText(RUPEE_SIGN);
  expect(await notCovered(page, LATIN), 'letters without a loaded face').toEqual([]);
  expect(await notCovered(page, RUPEE_SIGN), 'rupee sign without a loaded face').toEqual([]);

  // A loaded face may still go unused, so the browser is asked what it drew each text with.
  const texts: readonly (readonly [string, Locator])[] = [
    ['the page heading', page.getByRole('heading', { level: 1 })],
    ['the total', reg.runningTotal()],
    ['a Scan button', reg.scanButton(ITEMS.coffee)],
    ['a quantity on the bill', reg.lineQuantity(ITEMS.coffee)],
  ];
  for (const [name, target] of texts) {
    const drawn = await drawnWith(page, target);
    expect(drawn.length, `${name} has text`).toBeGreaterThan(0);
    for (const font of drawn) {
      expect(font.family, name).toMatch(DRAWN_FAMILY);
      expect(font.fromFile, `${name}: a font file, not an installed font`).toBe(true);
    }
  }

  // One file holds the letters and another the rupee sign.
  expect(fonts.length).toBeGreaterThanOrEqual(2);
  for (const { url, status, type } of fonts) {
    expect(url.origin, url.pathname).toBe(appUnderTest.origin);
    expect(status, url.pathname).toBe(200);
    expect(type, url.pathname).toBe('font/woff2');
  }
  expect([...new Set(requests.map((url) => url.origin))]).toEqual([appUnderTest.origin]);
});

test('[T15] the policy allows fonts from this server alone, and from the first load on it refuses the page nothing but one question about generated code', async ({
  openRegister,
  request,
  appUnderTest,
}) => {
  const { reg, policyMessages } = await openWatched(await openRegister());

  const answer = await request.get('/');
  const policy = (answer.headers()['content-security-policy'] ?? '').split('; ');
  expect(policy.filter((directive) => directive.startsWith('font-src'))).toEqual([
    "font-src 'self'",
  ]);
  expect(policy.join('; ')).not.toContain('unsafe-eval');

  // The policy refuses a font written into the stylesheet, so each one is a file under /assets/.
  const sheets = await reg.page
    .locator('link[rel="stylesheet"]')
    .evaluateAll((links) => links.map((link) => (link as HTMLLinkElement).href));
  expect(sheets.length).toBeGreaterThan(0);
  const css = (await Promise.all(sheets.map(async (url) => (await request.get(url)).text()))).join(
    '\n',
  );
  expect(css).not.toContain('data:');
  const sources = [...css.matchAll(/url\(["']?([^"')]+)["']?\)/g)].map((match) => match[1] ?? '');
  expect(sources.length).toBeGreaterThan(0);
  for (const source of sources) expect(source).toMatch(/^\/assets\/[^/]+\.woff2$/);

  expect(unwanted(await violationsOf(reg.page), appUnderTest.origin)).toEqual([]);
  expect(unwanted(policyMessages, appUnderTest.origin)).toEqual([]);
});

test('[T15] the check of refusals reports a refused font, a second refused eval and an eval from elsewhere', async ({
  openRegister,
  appUnderTest,
}) => {
  const { origin } = appUnderTest;
  const { reg, policyMessages } = await openWatched(await openRegister());
  const { page } = reg;

  // A font written into the page, as a build that puts small files into the stylesheet would do.
  await page.evaluate(async () => {
    const face = new FontFace('Written in', 'url(data:font/woff2;base64,AAAA)');
    await face.load().catch(() => undefined);
  });
  const refusedFont = /^font-src refused data,/;
  await expect
    .poll(async () => unwanted(await violationsOf(page), origin))
    .toEqual([expect.stringMatching(refusedFont)]);
  await expect
    .poll(() => unwanted(policyMessages, origin))
    .toEqual([expect.stringMatching(/^Loading the font 'data:.*"font-src 'self'"/)]);

  // One more script of this server that asks what the schema library has already asked.
  const second = `${origin}/assets/second.js`;
  await reg.context.route(second, (route) =>
    route.fulfill({
      contentType: 'text/javascript',
      body: "try { new Function(''); } catch {}",
    }),
  );
  await page.addScriptTag({ url: second });
  await expect
    .poll(async () => unwanted(await violationsOf(page), origin))
    .toEqual([expect.stringMatching(refusedFont), `script-src refused eval, asked by ${second}`]);

  // The place counts too, even for the first one: another origin, the page itself or no file.
  for (const source of ['https://example.com/assets/index.js', `${origin}/`, '']) {
    expect(unwanted([{ ofEval: true, source, text: source }], origin)).toEqual([source]);
  }
});
