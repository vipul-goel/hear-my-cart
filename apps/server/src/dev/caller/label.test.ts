import { describe, expect, it } from 'vitest';

import { MOCK_CALL_LABEL, labelLines } from './label.js';
import { labelled } from './test-support.js';

describe('the mocked-call label', () => {
  it('[F10] names a mocked call', () => {
    expect(MOCK_CALL_LABEL).toMatch(/mock call/i);
  });

  it('[F10] starts every line of the text, blank lines included', () => {
    expect(labelLines('one\ntwo')).toBe(`${labelled('one')}\n${labelled('two')}\n`);
    const withBlankLine = `${labelled('a')}\n${MOCK_CALL_LABEL}\n${labelled('b')}\n`;
    expect(labelLines('a\r\n\nb')).toBe(withBlankLine);
  });
});
