import AxeBuilder from '@axe-core/playwright';

import { expect, test } from '../support/browser.js';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

test('[F09] the built page loads from the server with its landmarks and the synthetic-data label', async ({
  page,
}) => {
  await page.goto('/');

  await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeAttached();
  await expect(
    page.getByRole('heading', { level: 1, name: 'Hear My Cart register' }),
  ).toBeVisible();
  await expect(page.getByText('Simulated register, synthetic data')).toBeVisible();
  await expect(page.locator('main#main')).toBeVisible();
  await expect(page.getByRole('banner')).toBeVisible();
  await expect(page.getByRole('contentinfo')).toBeVisible();
  await expect(page).toHaveTitle('Hear My Cart register');
});

test('[F09] the skip link is the first tab stop and moves focus to the main region', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const skipLink = page.getByRole('link', { name: 'Skip to main content' });
  await page.keyboard.press('Tab');
  await expect(skipLink).toBeFocused();
  await expect(skipLink).toBeInViewport();

  await page.keyboard.press('Enter');
  await expect(page.locator('main#main')).toBeFocused();
  await expect(page).toHaveURL(/#main$/);
});

test('[F09] the page passes the automated WCAG 2.2 AA rule checks', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  expect(
    results.violations.map((violation) => ({
      rule: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
});

test('[F09] the page has no horizontal scroll at 320 CSS pixels wide', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();

  const widths = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    content: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
  }));
  expect(widths.viewport).toBe(320);
  expect(widths.content).toBeLessThanOrEqual(widths.viewport);
  expect(widths.body).toBeLessThanOrEqual(widths.viewport);
});

test('[F10] the page makes no request outside the server under test', async ({ page, baseURL }) => {
  expect(baseURL).toBeDefined();
  const allowed = new URL(baseURL ?? '').origin;
  const origins = new Set<string>();
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol === 'http:' || url.protocol === 'https:') origins.add(url.origin);
  });

  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.waitForLoadState('networkidle');

  expect([...origins]).toEqual([allowed]);
});
