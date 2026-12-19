import { readFileSync } from 'node:fs';

import { DTMF_KEYS, type DtmfKey } from '@hear-my-cart/server/voice/twilio';
import { describe, expect, it } from 'vitest';

import { keypad } from '../../../apps/server/src/voice/dialog/keypad/index.js';
import {
  KEY_TABLES,
  type ContextKeyTables,
} from '../../../apps/server/src/voice/dialog/keypad/tables.js';
import type { KeyTable, KeypadContext } from '../../../apps/server/src/voice/dialog/types.js';

/*
 * docs/keypad.md against the key tables that the call uses, in both directions.
 *
 * How the page is read:
 * - The section of a context is a heading whose first non-blank line is the comment
 *   `<!-- keypad: NAME -->`, with the context's name in the tables. Any other heading starts a
 *   section of prose, which names no key.
 * - A key or a group of keys is one bullet: the keys in bold, then perhaps a kind of call in round
 *   brackets, then a colon and the text, as in `- **8 and 9** (staffed call): ...`. With no kind of
 *   call the bullet holds for every kind in which the context can occur.
 * - A text that begins with "The call says nothing" describes a silent key, and any other text a
 *   key that acts. A key with no action has no bullet.
 * - A bullet that starts with bold and does not have this form is an error, never prose.
 *
 * The contexts, the keys and the kinds of call in which a context can occur all come from the
 * tables: a context cannot occur in a call whose table has neither an acting nor a silent key.
 */

const PAGE = new URL('../../../docs/keypad.md', import.meta.url);

function readPage(): string {
  return readFileSync(PAGE, 'utf8');
}

type CallKind = keyof ContextKeyTables;
type Tables = Readonly<
  Record<string, Readonly<Record<CallKind, Pick<KeyTable, 'keys' | 'silent'>>>>
>;
type Effect = 'acts' | 'is silent';

/** Each kind of call in words: the page uses the words of the two modes in brackets. */
const CALL_WORDS: Readonly<Record<CallKind, string>> = {
  none: 'before a choice',
  staffed: 'staffed call',
  solo: 'solo demo',
};
const CALL_KINDS = Object.keys(CALL_WORDS) as CallKind[];

/** One bullet that names keys, as read from the page. */
interface KeyBullet {
  readonly context: string;
  readonly keys: readonly DtmfKey[];
  readonly kinds: readonly CallKind[];
  readonly effect: Effect;
  /** Everything before the text, such as `- **8** (solo demo):`. */
  readonly head: string;
  /** Its first line, counted from 0, and the line after its last. */
  readonly start: number;
  readonly end: number;
}

interface Section {
  readonly context: string;
  /** The line of the heading, of the marker, and the line after the section's last. */
  readonly start: number;
  readonly marker: number;
  end: number;
}

interface Reading {
  readonly sections: readonly Section[];
  readonly bullets: readonly KeyBullet[];
  /** What could not be read, each with its place. */
  readonly problems: readonly string[];
}

const HEADING = /^ {0,3}#{1,6}(?:\s|$)/;
const BULLET = /^[\s>]*(?:[-*+]|\d+[.)])\s+/;
const BOLD_BULLET = /^[\s>]*(?:[-*+]|\d+[.)])\s+(?:\*\*|__|<b>|<strong>)/i;
const KEY_BULLET = /^(- \*\*(.+?)\*\*(?: \(([^()]*)\))?:)(.*)$/;
const ANY_MARKER = /<!--\s*keypad\b/i;
const MARKER = /^<!-- keypad: (.*?) ?-->$/;

function effectOf(table: Pick<KeyTable, 'keys' | 'silent'>, key: DtmfKey): Effect | null {
  if (table.keys[key] !== undefined) return 'acts';
  return table.silent.includes(key) ? 'is silent' : null;
}

/** The kinds of call in which a context can occur: those whose table has a key. */
function kindsOf(tables: Tables, context: string): CallKind[] {
  return CALL_KINDS.filter((kind) => {
    const table = tables[context]?.[kind];
    return table !== undefined && DTMF_KEYS.some((key) => effectOf(table, key) !== null);
  });
}

/** One key as the page names it, or null. */
function keyNamed(name: string): DtmfKey | null {
  if (/^Star \(\\?\*\)$/.test(name)) return '*';
  if (/^Hash \(\\?#\)$/.test(name)) return '#';
  return /^\d$/.test(name) ? (DTMF_KEYS.find((key) => key === name) ?? null) : null;
}

/** The keys of a bullet's bold start, or null when any part of it names no key. */
function keysNamed(label: string): DtmfKey[] | null {
  const keys: DtmfKey[] = [];
  for (const part of label.split(/, | and /)) {
    const range = /^(\d) to (\d)$/.exec(part);
    if (range === null) {
      const key = keyNamed(part);
      if (key === null) return null;
      keys.push(key);
      continue;
    }
    const [, first = '', last = ''] = range;
    if (first >= last) return null;
    keys.push(...DTMF_KEYS.filter((key) => /^\d$/.test(key) && key >= first && key <= last));
  }
  return keys;
}

function readKeypadPage(page: string, tables: Tables): Reading {
  const lines = page.split(/\r?\n/);
  const sections: Section[] = [];
  const bullets: KeyBullet[] = [];
  const problems: string[] = [];
  let heading = 'before the first heading';
  let headingLine = -1;
  /** True from a heading to the first non-blank line after it. */
  let underHeading = false;
  let section: Section | null = null;

  const problem = (index: number, text: string): void => {
    problems.push(`line ${String(index + 1)} (${heading}): ${text}`);
  };

  const readMarker = (index: number, line: string, first: boolean): void => {
    const name = MARKER.exec(line.trim())?.[1];
    if (name === undefined) {
      problem(index, 'a marker that cannot be read');
    } else if (!first) {
      problem(index, `the marker "${name}" is not the first line under a heading`);
    } else if (!Object.hasOwn(tables, name)) {
      problem(index, `the marker "${name}" names no context of the tables`);
    } else if (sections.some(({ context }) => context === name)) {
      problem(index, `the context ${name} has a second section`);
    } else {
      section = { context: name, start: headingLine, marker: index, end: lines.length };
      sections.push(section);
    }
  };

  const readBullet = (start: number): void => {
    let end = start + 1;
    for (; end < lines.length; end += 1) {
      const next = lines[end] ?? '';
      if (next.trim() === '' || HEADING.test(next) || BULLET.test(next) || next.includes('<!--')) {
        break;
      }
    }
    const [first = '', ...rest] = lines.slice(start, end);
    const whole = [first.trimEnd(), ...rest.map((line) => line.trim())].join(' ');
    const match = KEY_BULLET.exec(whole);
    if (match === null) {
      problem(start, `a bullet that starts with bold and cannot be read: ${whole}`);
      return;
    }
    const [, head = '', label = '', mode, rawText = ''] = match;
    const keys = keysNamed(label);
    if (keys === null) {
      problem(start, `"${label}" does not name keys`);
      return;
    }
    if (section === null) {
      problem(start, `the key bullet "${label}" is in no section with a valid marker`);
      return;
    }
    const { context } = section;
    const possible = kindsOf(tables, context);
    let kinds = possible;
    if (mode !== undefined) {
      const kind = CALL_KINDS.find((each) => each !== 'none' && CALL_WORDS[each] === mode);
      if (kind === undefined) {
        problem(start, `"${mode}" is not a kind of call`);
        return;
      }
      kinds = [kind];
    }
    if (kinds.length === 0 || kinds.some((kind) => !possible.includes(kind))) {
      problem(start, `${context} cannot occur in the call that the bullet "${label}" is for`);
      return;
    }
    const text = rawText.replace(/<!--.*?-->/g, '').trim();
    if (text === '') {
      problem(start, `the bullet "${label}" has no text`);
      return;
    }
    const own = { context, keys, kinds, head, start, end };
    for (const kind of kinds) {
      const before = bullets
        .filter((each) => each.context === context && each.kinds.includes(kind))
        .flatMap((each) => each.keys);
      for (const key of new Set(keys)) {
        if (before.includes(key) || keys.indexOf(key) !== keys.lastIndexOf(key)) {
          problem(start, `${context}, ${CALL_WORDS[kind]}, key ${key}: named twice`);
        }
      }
    }
    bullets.push({
      ...own,
      effect: /^The call says nothing\b/.test(text) ? 'is silent' : 'acts',
    });
  };

  for (const [index, line] of lines.entries()) {
    if (HEADING.test(line)) {
      if (section !== null) (section as Section).end = index;
      section = null;
      heading = line.trim();
      headingLine = index;
      underHeading = true;
      continue;
    }
    if (line.trim() === '') continue;
    const first = underHeading;
    underHeading = false;
    if (ANY_MARKER.test(line)) readMarker(index, line, first);
    else if (/<!--(?!.*-->)/.test(line)) problem(index, 'a comment that runs over several lines');
    else if (/^[\s>]*(?:```|~~~)/.test(line)) problem(index, 'a code block, which is not read');
    else if (BOLD_BULLET.test(line)) readBullet(index);
  }
  return { sections, bullets, problems };
}

function noSection(context: string): string {
  return `${context}: in the tables, with no section on the page`;
}

function keyDifference(
  context: string,
  kind: CallKind,
  key: DtmfKey,
  page: Effect | null,
  table: Effect | null,
): string {
  const words = (effect: Effect | null): string => effect ?? 'has no action';
  return `${context}, ${CALL_WORDS[kind]}, key ${key}: on the page it ${words(page)}, in the tables it ${words(table)}`;
}

/** Everything in which the page and the tables differ, and everything on the page that is unreadable. */
function differences(page: string, tables: Tables): string[] {
  const { sections, bullets, problems } = readKeypadPage(page, tables);
  const found = [...problems];
  for (const [context, byKind] of Object.entries(tables)) {
    if (!sections.some((section) => section.context === context)) {
      found.push(noSection(context));
      continue;
    }
    for (const kind of kindsOf(tables, context)) {
      const own = bullets.filter((each) => each.context === context && each.kinds.includes(kind));
      for (const key of DTMF_KEYS) {
        const onPage = own.find(({ keys }) => keys.includes(key))?.effect ?? null;
        const inTable = effectOf(byKind[kind], key);
        if (onPage !== inTable) found.push(keyDifference(context, kind, key, onPage, inTable));
      }
    }
  }
  return found;
}

/* ------------------------------------------------------------------------------------------ *
 * Changes to the real page and to a copy of the tables, to show that a difference is reported
 * ------------------------------------------------------------------------------------------ */

/** The page with some lines replaced. Fails when that leaves the text as it was. */
function withLines(
  page: string,
  start: number,
  end: number,
  replacement: readonly string[],
): string {
  const lines = page.split(/\r?\n/);
  lines.splice(start, end - start, ...replacement);
  const changed = lines.join('\n');
  expect(changed, 'the change left the page as it was').not.toBe(page.replaceAll('\r\n', '\n'));
  return changed;
}

/** The page with lines added directly under a context's marker. */
function withAdded(page: string, context: string, ...added: string[]): string {
  const section = readKeypadPage(page, KEY_TABLES).sections.find(
    (each) => each.context === context,
  );
  if (section === undefined) throw new Error(`The page has no section for ${context}.`);
  return withLines(page, section.marker + 1, section.marker + 1, ['', ...added, '']);
}

function withAppended(page: string, ...added: string[]): string {
  const end = page.split(/\r?\n/).length;
  return withLines(page, end, end, ['', ...added, '']);
}

/** The tables with one context's table for one kind of call replaced. */
function withTable(
  context: string,
  kind: CallKind,
  change: (table: Pick<KeyTable, 'keys' | 'silent'>) => Pick<KeyTable, 'keys' | 'silent'>,
): Tables {
  const tables: Tables = KEY_TABLES;
  const byKind = tables[context];
  if (byKind === undefined) throw new Error(`The tables have no context ${context}.`);
  return { ...tables, [context]: { ...byKind, [kind]: change(byKind[kind]) } };
}

/** The change is reported in these words, which the real page and tables do not give. */
function expectReported(page: string, tables: Tables, expected: readonly string[]): void {
  expect(expected).not.toHaveLength(0);
  const before = differences(readPage(), KEY_TABLES);
  const after = differences(page, tables);
  for (const message of expected) {
    expect(before).not.toContain(message);
    expect(after).toContain(message);
  }
}

function keyName(key: DtmfKey): string {
  if (key === '*') return 'Star (\\*)';
  return key === '#' ? 'Hash (#)' : key;
}

const CONTEXTS = Object.keys(KEY_TABLES) as KeypadContext[];
const NO_SUCH_CONTEXT = 'noSuchContext';

/** Each context with each kind of call in which it can occur, and that table. */
const PLACES = CONTEXTS.flatMap((context) =>
  kindsOf(KEY_TABLES, context).map((kind) => ({ context, kind, table: KEY_TABLES[context][kind] })),
);

/** The first place that fits, so that a case names no context of its own. */
function placeWhere(fits: (place: (typeof PLACES)[number]) => boolean): (typeof PLACES)[number] {
  const place = PLACES.find(fits);
  if (place === undefined) throw new Error('The tables have no place for this case.');
  return place;
}

describe('[F10] the keypad page', () => {
  it('[F10] the keypad page and the key tables list the same contexts, with the same acting and silent keys in every kind of call', () => {
    expect(differences(readPage(), KEY_TABLES)).toEqual([]);
  });

  it('[F10] the tables compared with the page are the ones the call looks keys up in', () => {
    expect(PLACES).not.toHaveLength(0);
    for (const context of CONTEXTS) {
      for (const kind of CALL_KINDS) {
        const mode = kind === 'none' ? null : kind;
        expect(keypad.table(context, mode), `${context}, ${kind}`).toBe(KEY_TABLES[context][kind]);
      }
    }
  });
});

describe('[F10] a changed keypad page is reported', () => {
  it('[F10] any one key bullet taken out', () => {
    const page = readPage();
    const { bullets } = readKeypadPage(page, KEY_TABLES);
    expect(bullets).not.toHaveLength(0);
    for (const { context, keys, kinds, effect, start, end } of bullets) {
      expectReported(
        withLines(page, start, end, []),
        KEY_TABLES,
        kinds.flatMap((kind) => keys.map((key) => keyDifference(context, kind, key, null, effect))),
      );
    }
  });

  it('[F10] a key added that has no action in its context', () => {
    const page = readPage();
    let cases = 0;
    for (const context of CONTEXTS) {
      const kinds = kindsOf(KEY_TABLES, context);
      for (const key of DTMF_KEYS) {
        if (kinds.some((kind) => effectOf(KEY_TABLES[context][kind], key) !== null)) continue;
        cases += 1;
        expectReported(
          withAdded(page, context, `- **${keyName(key)}**: Something happens.`),
          KEY_TABLES,
          kinds.map((kind) => keyDifference(context, kind, key, 'acts', null)),
        );
      }
    }
    expect(cases).toBeGreaterThan(0);
  });

  it('[F10] any one section taken out', () => {
    const page = readPage();
    const { sections } = readKeypadPage(page, KEY_TABLES);
    expect(sections).not.toHaveLength(0);
    for (const { context, start, end } of sections) {
      expectReported(withLines(page, start, end, []), KEY_TABLES, [noSection(context)]);
    }
  });

  it('[F10] a section added for a context that does not exist', () => {
    const changed = withAppended(
      readPage(),
      '## Another place',
      '',
      `<!-- keypad: ${NO_SUCH_CONTEXT} -->`,
      '',
      '- **1**: Something happens.',
    );
    expect(differences(changed, KEY_TABLES)).toContainEqual(
      expect.stringContaining(`the marker "${NO_SUCH_CONTEXT}" names no context of the tables`),
    );
  });

  it('[F10] a silent key described as acting, and an acting key described as silent', () => {
    const page = readPage();
    const { bullets } = readKeypadPage(page, KEY_TABLES);
    expect(new Set(bullets.map(({ effect }) => effect)).size).toBe(2);
    for (const { context, keys, kinds, effect, head, start, end } of bullets) {
      const [text, other]: [string, Effect] =
        effect === 'acts'
          ? ['The call says nothing.', 'is silent']
          : ['Something happens.', 'acts'];
      expectReported(
        withLines(page, start, end, [`${head} ${text}`]),
        KEY_TABLES,
        kinds.flatMap((kind) =>
          keys.map((key) => keyDifference(context, kind, key, other, effect)),
        ),
      );
    }
  });
});

describe('[F10] a change of the key tables that the keypad page does not follow is reported', () => {
  it('[F10] one key less', () => {
    const page = readPage();
    let cases = 0;
    for (const { context, kind, table } of PLACES) {
      const used = DTMF_KEYS.filter((key) => effectOf(table, key) !== null);
      // Without its only key the context could no longer occur in that kind of call.
      if (used.length < 2) continue;
      for (const key of used) {
        cases += 1;
        const tables = withTable(context, kind, ({ keys, silent }) => ({
          keys: { ...keys, [key]: undefined },
          silent: silent.filter((each) => each !== key),
        }));
        expectReported(page, tables, [
          keyDifference(context, kind, key, effectOf(table, key), null),
        ]);
      }
    }
    expect(cases).toBeGreaterThan(0);
  });

  it('[F10] one key more, acting or silent', () => {
    const page = readPage();
    let cases = 0;
    for (const { context, kind, table } of PLACES) {
      for (const key of DTMF_KEYS) {
        if (effectOf(table, key) !== null) continue;
        cases += 1;
        const acting = withTable(context, kind, ({ keys, silent }) => ({
          keys: { ...keys, [key]: { kind: 'repeat' } },
          silent,
        }));
        expectReported(page, acting, [keyDifference(context, kind, key, null, 'acts')]);
        const silenced = withTable(context, kind, ({ keys, silent }) => ({
          keys,
          silent: [...silent, key],
        }));
        expectReported(page, silenced, [keyDifference(context, kind, key, null, 'is silent')]);
      }
    }
    expect(cases).toBeGreaterThan(0);
  });

  it('[F10] one context less', () => {
    const page = readPage();
    for (const context of CONTEXTS) {
      const tables: Tables = Object.fromEntries(
        Object.entries(KEY_TABLES).filter(([name]) => name !== context),
      );
      expect(Object.keys(tables)).toHaveLength(CONTEXTS.length - 1);
      expect(differences(page, tables)).toContainEqual(
        expect.stringContaining(`the marker "${context}" names no context of the tables`),
      );
    }
  });

  it('[F10] one context more', () => {
    const tables: Tables = {
      ...KEY_TABLES,
      [NO_SUCH_CONTEXT]: KEY_TABLES[placeWhere(() => true).context],
    };
    expectReported(readPage(), tables, [noSection(NO_SUCH_CONTEXT)]);
  });
});

describe('[F10] a keypad page that cannot be read exactly is refused', () => {
  /** A place, and a key with no action in any kind of call there, so that only the form is wrong. */
  const free = (): { context: string; key: string } => {
    for (const context of CONTEXTS) {
      const key = DTMF_KEYS.find((each) =>
        CALL_KINDS.every((kind) => effectOf(KEY_TABLES[context][kind], each) === null),
      );
      if (key !== undefined) return { context, key: keyName(key) };
    }
    throw new Error('The tables have no context with a free key.');
  };
  const addedBullet =
    (bullet: (key: string) => string) =>
    (page: string): string => {
      const { context, key } = free();
      return withAdded(page, context, bullet(key));
    };

  const CASES: readonly {
    readonly name: string;
    readonly change: (page: string) => string;
    readonly message: string;
  }[] = [
    {
      name: 'a context with two sections',
      change: (page) =>
        withAppended(page, '## Again', '', `<!-- keypad: ${placeWhere(() => true).context} -->`),
      message: 'has a second section',
    },
    {
      name: 'a marker that is not directly under its heading',
      change: (page) =>
        withAppended(page, '## Late', '', 'Some text.', '', `<!-- keypad: ${NO_SUCH_CONTEXT} -->`),
      message: 'is not the first line under a heading',
    },
    {
      name: 'a marker with another form',
      change: (page) => withAppended(page, '## Odd', '', '<!-- keypad linked -->'),
      message: 'a marker that cannot be read',
    },
    {
      name: 'a key named by two bullets for one kind of call',
      change: (page) => {
        const { context, table } = placeWhere(() => true);
        const key = DTMF_KEYS.find((each) => effectOf(table, each) !== null);
        if (key === undefined) throw new Error('The table has no key.');
        return withAdded(page, context, `- **${keyName(key)}**: Something happens.`);
      },
      message: 'named twice',
    },
    {
      name: 'a key named twice in one bullet',
      change: addedBullet((key) => `- **${key} and ${key}**: Something happens.`),
      message: 'named twice',
    },
    {
      name: 'a key name that is not a key',
      change: addedBullet(() => '- **Pound**: Something happens.'),
      message: '"Pound" does not name keys',
    },
    {
      name: 'a range that runs backwards',
      change: addedBullet(() => '- **9 to 0**: Something happens.'),
      message: '"9 to 0" does not name keys',
    },
    {
      name: 'a kind of call that is not known',
      change: addedBullet((key) => `- **${key}** (kiosk): Something happens.`),
      message: '"kiosk" is not a kind of call',
    },
    {
      name: 'a kind of call in which the context cannot occur',
      change: (page) => {
        for (const context of CONTEXTS) {
          const kind = CALL_KINDS.find(
            (each) => each !== 'none' && !kindsOf(KEY_TABLES, context).includes(each),
          );
          if (kind === undefined) continue;
          return withAdded(page, context, `- **1** (${CALL_WORDS[kind]}): Something happens.`);
        }
        throw new Error('Every context can occur in every kind of call.');
      },
      message: 'cannot occur in the call that the bullet "1" is for',
    },
    {
      name: 'a key bullet in a section of prose',
      change: (page) => withAppended(page, '## Prose', '', '- **1**: Something happens.'),
      message: 'is in no section with a valid marker',
    },
    {
      name: 'a key bullet before the first heading',
      change: (page) => withLines(page, 0, 0, ['- **1**: Something happens.', '']),
      message: 'line 1 (before the first heading): the key bullet "1" is in no section',
    },
    {
      name: 'a bullet that starts with bold and has no colon after it',
      change: addedBullet((key) => `- **${key}** does something.`),
      message: 'a bullet that starts with bold and cannot be read',
    },
    {
      name: 'a key bullet inside another bullet',
      change: addedBullet((key) => `- Some text.\n  - **${key}**: Something happens.`),
      message: 'a bullet that starts with bold and cannot be read',
    },
    {
      name: 'a key bullet with no text',
      change: addedBullet((key) => `- **${key}**:`),
      message: 'has no text',
    },
    {
      name: 'a comment over several lines, which could hide a key',
      change: addedBullet((key) => `<!--\n- **${key}**: Something happens.\n-->`),
      message: 'a comment that runs over several lines',
    },
    {
      name: 'a code block, whose lines are not bullets',
      change: (page) => withAppended(page, '~~~', 'text', '~~~'),
      message: 'a code block, which is not read',
    },
  ];

  for (const { name, change, message } of CASES) {
    it(`[F10] ${name}`, () => {
      const page = readPage();
      const containing = (found: readonly string[]): string[] =>
        found.filter((each) => each.includes(message));
      expect(containing(differences(page, KEY_TABLES))).toEqual([]);
      const reported = containing(differences(change(page), KEY_TABLES));
      expect(reported).not.toHaveLength(0);
      for (const each of reported) expect(each).toMatch(/^line \d+ \(.+\): /);
    });
  }

  it('[F10] a page with no text at all, for every context', () => {
    expect(differences('', KEY_TABLES)).toEqual(CONTEXTS.map(noSection));
  });
});
