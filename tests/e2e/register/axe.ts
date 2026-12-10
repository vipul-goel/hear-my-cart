import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

/** The WCAG 2.2 AA rule tags the browser smoke test checks, used for every register state. */
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** One axe violation, cut down to what a failure message needs. */
export interface AxeViolation {
  readonly rule: string;
  readonly impact: string | null | undefined;
  readonly nodes: readonly unknown[];
}

/**
 * Runs axe with AXE_TAGS over the whole page as it is now, and returns its violations: expect
 * the result to equal [] to check a state.
 */
export async function axeViolations(page: Page): Promise<AxeViolation[]> {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations.map((violation) => ({
    rule: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.map((node) => node.target),
  }));
}
