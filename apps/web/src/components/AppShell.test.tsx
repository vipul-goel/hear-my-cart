import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppShell } from './AppShell.js';

const html = renderToStaticMarkup(<AppShell />);

function count(pattern: RegExp): number {
  return (html.match(pattern) ?? []).length;
}

describe('AppShell', () => {
  it('[F09] puts the skip link first and points it at the main element', () => {
    const firstAnchor = /<a [^>]*href="([^"]*)"/.exec(html);
    expect(firstAnchor).not.toBeNull();
    expect(html.indexOf('<a ')).toBeLessThan(html.indexOf('<header'));
    const target = firstAnchor?.[1] ?? '';
    expect(target.startsWith('#')).toBe(true);
    const mainTag = /<main [^>]*>/.exec(html)?.[0] ?? '';
    expect(mainTag).toContain(`id="${target.slice(1)}"`);
  });

  it('[F09] has exactly one header, main and footer', () => {
    expect(count(/<header[\s>]/g)).toBe(1);
    expect(count(/<main[\s>]/g)).toBe(1);
    expect(count(/<footer[\s>]/g)).toBe(1);
  });

  it('[F09] has exactly one h1', () => {
    expect(count(/<h1[\s>]/g)).toBe(1);
  });

  it('[F09] shows the synthetic data label inside the header', () => {
    const header = /<header[\s\S]*?<\/header>/.exec(html)?.[0] ?? '';
    expect(header).toContain('Simulated register, synthetic data');
  });

  it('[F09] has no inline style attribute and no inline script', () => {
    expect(html).not.toContain('style=');
    expect(html).not.toContain('<script');
  });

  // Every control belongs to the register screen, which the shell holds in its main landmark.
  it('[F09] the shell itself has no button, input or form', () => {
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<input');
    expect(html).not.toContain('<form');
  });

  it('[F09] does not mention a transcript', () => {
    expect(html.toLowerCase()).not.toContain('transcript');
  });
});
