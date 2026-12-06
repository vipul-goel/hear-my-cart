import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DECLARATIONS, MODIFIERS, findSkips, listTestFiles } from './skip-scan.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('[F10] no skipped tests', () => {
  it('[F10] no test file skips, focuses or defers a test', async () => {
    const files = await listTestFiles(ROOT, ['apps', 'packages', 'tests']);
    expect(files.length).toBeGreaterThan(5);

    const findings: string[] = [];
    for (const file of files) {
      const source = await fs.readFile(file, 'utf8');
      for (const finding of findSkips(source)) {
        findings.push(`${path.relative(ROOT, file)}:${String(finding.line)}: ${finding.text}`);
      }
    }
    expect(findings).toEqual([]);
  });

  it('[F10] the scan finds every way of skipping, focusing or deferring a test', () => {
    for (const declaration of DECLARATIONS) {
      for (const modifier of MODIFIERS) {
        const direct = `${declaration}.${modifier}('a name', () => {});`;
        expect(findSkips(direct), direct).toHaveLength(1);
        const chained = `${declaration}.concurrent.${modifier}('a name', () => {});`;
        expect(findSkips(chained), chained).toHaveLength(1);
      }
    }
    const lines = [
      ['x', 'it'].join('') + "('a name', () => {});",
      ['x', 'describe'].join('') + "('a name', () => {});",
      `test.describe.${MODIFIERS[0]}('a name', () => {});`,
      `  context.${MODIFIERS[0]}();`,
      `  ${MODIFIERS[0]}(true, 'reason');`,
    ];
    for (const line of lines) expect(findSkips(line), line).toHaveLength(1);
    expect(findSkips(`one\ntwo\n  it.${MODIFIERS[1]}('c', () => {});\n`)).toEqual([
      { line: 3, text: `it.${MODIFIERS[1]}('c', () => {});` },
    ]);
  });

  it('[F10] the scan leaves ordinary words and ordinary tests alone', () => {
    const lines = [
      "it('the page has a skip link', () => {});",
      "await expect(page.getByRole('link', { name: 'Skip to main content' })).toBeVisible();",
      'const onlyOnce = skipped + only;',
      "describe('only the health route', () => {});",
      "test('skipping nothing', async () => {});",
      "expect(result).toBe('todo');",
      'await skipLink.click();',
    ];
    for (const line of lines) expect(findSkips(line), line).toEqual([]);
  });
});
