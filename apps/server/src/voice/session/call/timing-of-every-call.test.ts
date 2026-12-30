import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

/*
 * No product code can switch off the rule for words soon after the link or the one for a spoken yes,
 * or shorten either by a time of its own (docs/FEATURES.md, section 8 "Before pairing" and section
 * 6.5; docs/TEST_PLAN.md, T15 and T06), read from the source files:
 *
 * - the four times of the rules and the rules themselves are in certainly-after.ts, and nothing but
 *   open-speech.ts asks one of them, by any of their three names: the consent gate and the call
 *   session, which act on what is said of a spoken yes, are handed the answer and ask nothing;
 * - the shortest window of the rules is 300 ms, and the window handed in is used for one thing there:
 *   the longer of the two is taken. The other three times are used as they stand here, and nothing
 *   there makes one of them shorter;
 * - the rule for a yes is, statement for statement, the one that stands here. open-speech.ts asks it
 *   about the utterance as it came, against the moment that it is itself asked for;
 * - the call session alone keeps the signs of speech, with the clock and the guard window it is
 *   handed;
 * - whoever builds a call session hands it the configured timing and the clock as they are, and
 *   nothing that is not on the list here;
 * - the guard window is given a value in the configuration alone.
 *
 * Product files are all source files but tests and their support files (`*.test.ts`,
 * `test-support.ts` and `*-support.ts`). A name put together while the program runs is not seen.
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverSource = resolve(here, '..', '..', '..');

const RULE = 'voice/session/call/certainly-after.ts';
const SIGNS = 'voice/session/call/open-speech.ts';
const SESSION = 'voice/session/call/call-session.ts';
const GATE = 'voice/session/gate/consent-gate.ts';
const CONFIG = 'config/config.ts';

/** The files that may hold each name, wherever in the file it stands. */
const MAY_NAME: Readonly<Record<string, readonly string[]>> = {
  WINDOW_AT_LEAST_MS: [RULE],
  KNOWN_START_LEAD_MS: [RULE],
  WORDS_HANDED_OVER_MS: [RULE],
  SPEECH_PER_WORD_MS: [RULE],
  certainlyBeganAfter: [RULE, SIGNS],
  startOfSpeech: [RULE, SIGNS],
  startOfYes: [RULE, SIGNS],
  createOpenSpeech: [SIGNS, SESSION],
  createCallSession: [
    SESSION,
    'voice/session/call/index.ts',
    'voice/session/index.ts',
    'voice/plugin.ts',
    'dev/typed-call/calls.ts',
  ],
};

/** The files that build call sessions, and all that they may hand to one. */
const BUILDERS = ['voice/plugin.ts', 'dev/typed-call/calls.ts'];
const HANDED = [
  'call',
  'port',
  'messages',
  'clock',
  'scheduler',
  'logger',
  'timing',
  'tracker',
  'flow',
  'readAnswer',
  'metrics',
];

type File = readonly [name: string, source: string];

/** Every product file of the server, by its path from the source folder, with its text. */
const productFiles: readonly File[] = readdirSync(serverSource, {
  recursive: true,
  encoding: 'utf8',
})
  .filter((name) => /\.[cm]?[jt]sx?$/.test(name) && !/(?:\.test|-support)\.ts$/.test(name))
  .map((name) => join(serverSource, name))
  .map((file) => [relative(serverSource, file).split(sep).join('/'), readFileSync(file, 'utf8')]);

/**
 * The members of the object handed to each call of a function, in the order they are written, each
 * without white space. A call that is handed anything but one object literal gives its text.
 */
function handedTo(name: string, source: string): string[][] {
  const calls: string[][] = [];
  for (const call of source.matchAll(new RegExp(String.raw`(?<!function )\b${name}\s*\(`, 'g'))) {
    const members: string[] = [];
    let depth = 1;
    let member = '';
    for (const character of withoutComments(source.slice(call.index + call[0].length))) {
      if ('({['.includes(character)) depth += 1;
      if (')}]'.includes(character)) depth -= 1;
      if (depth === 0) break;
      const opens = depth === 2 && character === '{' && member === '';
      const ends = depth === 2 && character === ',';
      const closes = depth === 1 && character === '}';
      if (ends || closes) {
        if (member !== '') members.push(member);
        member = '';
      } else if (!opens && !/\s/.test(character)) {
        member += character;
      }
    }
    if (member !== '' && member !== ',') members.push(member);
    calls.push(members);
  }
  return calls;
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/[^\n]*/g, '$1');
}

/** All that the rules' own code may do with their window and times, without white space, in order. */
const WINDOW_IN_RULE = [
  'constWINDOW_AT_LEAST_MS=300;',
  'constKNOWN_START_LEAD_MS=50;',
  'constWORDS_HANDED_OVER_MS=2_520;',
  'constSPEECH_PER_WORD_MS=600;',
  'readonlyguardMs:number;',
  'const{moment,guardMs,earlierFinalAt,firstSign,wordsAt,words}=utterance;',
  'constwindowMs=Math.max(guardMs,WINDOW_AT_LEAST_MS);',
  'constendedAfterFrom=moment+Math.max(windowMs,WORDS_HANDED_OVER_MS);',
  "if(earlierFinalAt!==null&&earlierFinalAt>=endedAfterFrom)return'after';",
  "if(!(firstSign.at>=moment+windowMs))return'early';",
  'constolderWordsWithinMs=WORDS_HANDED_OVER_MS+SPEECH_PER_WORD_MS*countSpokenWords(words);',
  'conststartIsKnown=firstSign.reportsStart&&wordsAt-firstSign.at>=KNOWN_START_LEAD_MS&&' +
    '(earlierFinalAt===null||firstSign.at-earlierFinalAt>=WORDS_HANDED_OVER_MS)&&' +
    'wordsAt-moment>=olderWordsWithinMs;',
  "if(firstSign!==null&&!(firstSign.at>=moment+WINDOW_AT_LEAST_MS))return'early';",
  'constolderWordsWithinMs=WORDS_HANDED_OVER_MS+SPEECH_PER_WORD_MS*countSpokenWords(words);',
  'constwordsAreNew=wordsAt-moment>=olderWordsWithinMs&&(earlierFinalAt===null||' +
    '(firstSign?.at??wordsAt)-earlierFinalAt>=WORDS_HANDED_OVER_MS);',
];

/** The rule for a yes, all of it, without white space. */
const RULE_FOR_YES =
  'exportfunctionstartOfYes(utterance:EndedUtterance,moment:number):SpeechStart{' +
  'const{earlierFinalAt,firstSign,wordsAt,words}=utterance;' +
  "if(firstSign!==null&&!(firstSign.at>=moment+WINDOW_AT_LEAST_MS))return'early';" +
  'constolderWordsWithinMs=WORDS_HANDED_OVER_MS+SPEECH_PER_WORD_MS*countSpokenWords(words);' +
  'constwordsAreNew=wordsAt-moment>=olderWordsWithinMs&&' +
  '(earlierFinalAt===null||(firstSign?.at??wordsAt)-earlierFinalAt>=WORDS_HANDED_OVER_MS);' +
  "returnwordsAreNew?'after':'unknown';}";

/** The function that stands under this name in a file, without comments and white space. */
function functionOf(name: string, source: string): string {
  const found = new RegExp(String.raw`export function ${name}\b[\s\S]*?\n\}`).exec(source);
  return withoutComments(found?.[0] ?? '').replace(/\s/g, '');
}

/** The statements that name the window handed in, or one of the rules' times, without white space. */
function windowLinesOf(source: string): string[] {
  const named =
    /\b(?:guardMs|windowMs|endedAfterFrom|olderWordsWithinMs|(?:startIsKnown|wordsAreNew)\s*=|(?:WINDOW_AT_LEAST|KNOWN_START_LEAD|WORDS_HANDED_OVER|SPEECH_PER_WORD)_MS)/;
  return withoutComments(source)
    .split(/(?<=;)/)
    .filter((statement) => named.test(statement))
    .map((statement) => statement.replace(/\s/g, '').replace(/^.*?(?=const|readonlyguardMs)/, ''));
}

/** Everything in these files by which one of the rules could be asked or timed in another way. */
function otherTimings(files: readonly File[]): string[] {
  return files.flatMap(([file, source]) => {
    const found: string[] = [];
    if (file === RULE && windowLinesOf(source).join() !== WINDOW_IN_RULE.join()) {
      found.push(`${file} takes its times in another way: ${windowLinesOf(source).join(' ')}`);
    }
    if (file === RULE && functionOf('startOfYes', source) !== RULE_FOR_YES) {
      found.push(`${file} judges a yes in another way: ${functionOf('startOfYes', source)}`);
    }
    for (const members of handedTo('startOfYes', source)) {
      if (members.join() !== 'utterance,moment') {
        found.push(`${file} asks when a yes began with ${members.join()}`);
      }
    }
    for (const [name, allowed] of Object.entries(MAY_NAME)) {
      if (new RegExp(String.raw`\b${name}\b`).test(source) && !allowed.includes(file)) {
        found.push(`${file} names ${name}`);
      }
    }
    for (const members of handedTo('createOpenSpeech', source)) {
      if (members.join() !== 'clock,guardMs:deps.timing.consentGuardMs') {
        found.push(`${file} keeps the signs with ${members.join()}`);
      }
    }
    for (const members of handedTo('createCallSession', source)) {
      for (const needed of ['clock', 'timing:config.timing']) {
        if (!members.includes(needed)) found.push(`${file} builds a session without ${needed}`);
      }
      for (const member of members) {
        if (!HANDED.includes(member.split(':')[0] ?? '')) {
          found.push(`${file} hands a session ${member}`);
        }
      }
    }
    // In a file that builds sessions the factory is imported by its name and called, no more.
    const uses = source.replace(/^import \{[^}]*\} from [^\n]*;$/gm, (statement) =>
      statement.replace(/\bcreateCallSession\b(?!\s+as\b)/, ''),
    );
    if (BUILDERS.includes(file) && /\bcreateCallSession\b(?!\s*\()/.test(uses)) {
      found.push(`${file} uses createCallSession without calling it`);
    }
    if (file !== CONFIG && /\bconsentGuardMs\b['"\]]*\s*(?::|=(?!=))/.test(source)) {
      found.push(`${file} gives the guard window a value`);
    }
    return found;
  });
}

/** The product files with a change made to one of them. */
function withChange(file: string, change: (source: string) => string): readonly File[] {
  const before = productFiles.find(([name]) => name === file)?.[1];
  if (before === undefined) throw new Error(`There is no ${file}.`);
  const after = change(before);
  expect(after, 'the change was made').not.toBe(before);
  return productFiles.map((entry) => (entry[0] === file ? [file, after] : entry));
}

describe('[T15] [T06] the rule for words soon after the link and the one for a spoken yes have one timing', () => {
  it('[T15] [T06] no product file asks one of the rules or times it in another way', () => {
    expect(otherTimings(productFiles)).toEqual([]);
  });

  it('[T15] the search reads the files that it is about', () => {
    const names = productFiles.map(([name]) => name);
    expect(names).toEqual(expect.arrayContaining([RULE, SIGNS, SESSION, CONFIG, ...BUILDERS]));
    const builders = productFiles.filter(
      ([, source]) => handedTo('createCallSession', source).length > 0,
    );
    expect(builders.map(([name]) => name).sort()).toEqual([...BUILDERS].sort());
    const [, signs] = productFiles.find(([name]) => name === SESSION) ?? [];
    expect(handedTo('createOpenSpeech', signs ?? '')).toHaveLength(1);
  });

  it('[T06] the rule for a yes is asked in one place, about the utterance as it came and against the moment that is asked for', () => {
    const asking = productFiles.filter(([, source]) => handedTo('startOfYes', source).length > 0);
    expect(asking.map(([name]) => name)).toEqual([SIGNS]);
    expect(handedTo('startOfYes', asking[0]?.[1] ?? '')).toEqual([['utterance,moment']]);
  });

  it('[T06] the consent gate, which acts on when a yes began, is a file the search reads, and names none of the three forms of the rules', () => {
    const gate = productFiles.find(([name]) => name === GATE)?.[1] ?? '';
    expect(gate, 'the gate asks for the start of a reply').toMatch(/\breply\.began\(/);
    for (const form of ['certainlyBeganAfter', 'startOfSpeech', 'startOfYes']) {
      expect(MAY_NAME[form], form).not.toContain(GATE);
      expect(gate, form).not.toContain(form);
    }
  });

  const TIMING = 'timing: config.timing,';
  it.each<readonly [string, string, (source: string) => string]>([
    [
      'a guard window of its own for phone calls',
      'voice/plugin.ts',
      (source) => source.replace(TIMING, 'timing: { ...config.timing, consentGuardMs: 0 },'),
    ],
    [
      'a timing made elsewhere for phone calls',
      'voice/plugin.ts',
      (source) => source.replace(TIMING, 'timing: shorter(config.timing),'),
    ],
    [
      'a timing made elsewhere for typed calls',
      'dev/typed-call/calls.ts',
      (source) => source.replace(TIMING, 'timing: typedTiming,'),
    ],
    [
      'a member of its own for the times of the rule',
      'dev/typed-call/calls.ts',
      (source) => source.replace(TIMING, `${TIMING}\n      startOfSpeech: { baseMs: 0 },`),
    ],
    [
      'members that cannot be read here',
      'voice/plugin.ts',
      (source) => source.replace(TIMING, `${TIMING}\n      ...options.forTests,`),
    ],
    [
      'another clock',
      'voice/plugin.ts',
      (source) =>
        source.replace(
          /createCallSession\(\{([\s\S]*?)clock,/,
          'createCallSession({$1clock: ahead,',
        ),
    ],
    [
      'the session factory under another name',
      'voice/plugin.ts',
      (source) => `${source}\nconst build = createCallSession;\n`,
    ],
    [
      'the session factory imported under another name',
      'dev/typed-call/calls.ts',
      (source) => source.replace('{ createCallSession }', '{ createCallSession as build }'),
    ],
    [
      'a further place that builds sessions',
      'app.ts',
      (source) => `${source}\ncreateCallSession({ clock, timing: config.timing });\n`,
    ],
    [
      'a shorter guard window for the signs alone',
      SESSION,
      (source) => source.replace('guardMs: deps.timing.consentGuardMs }', 'guardMs: 0 }'),
    ],
    [
      'the rule asked by another file',
      'voice/plugin.ts',
      (source) => `${source}\ncertainlyBeganAfter({ ...said, guardMs: 0 });\n`,
    ],
    [
      'the rule asked by the gate itself for a spoken yes',
      GATE,
      (source) => `${source}\nstartOfSpeech({ ...said, guardMs: 0 });\n`,
    ],
    [
      'a time of the rule used elsewhere',
      'dev/typed-call/calls.ts',
      (source) => `${source}\nimport { WORDS_HANDED_OVER_MS } from './times.js';\n`,
    ],
    [
      'the shortest window made shorter',
      RULE,
      (source) => source.replace('WINDOW_AT_LEAST_MS = 300;', 'WINDOW_AT_LEAST_MS = 30;'),
    ],
    [
      'the window handed in used however short it is',
      RULE,
      (source) => source.replace('Math.max(guardMs, WINDOW_AT_LEAST_MS)', 'guardMs'),
    ],
    [
      'the shorter of the two windows',
      RULE,
      (source) => source.replace('Math.max(guardMs', 'Math.min(guardMs'),
    ],
    [
      'the window handed in used beside the longer of the two',
      RULE,
      (source) => source.replace('earlierFinalAt >= endedAfterFrom', 'earlierFinalAt >= guardMs'),
    ],
    [
      'the time in which words are handed over made shorter',
      RULE,
      (source) => source.replace('WORDS_HANDED_OVER_MS = 2_520;', 'WORDS_HANDED_OVER_MS = 252;'),
    ],
    [
      'the time of a spoken word made shorter',
      RULE,
      (source) => source.replace('SPEECH_PER_WORD_MS = 600;', 'SPEECH_PER_WORD_MS = 60;'),
    ],
    [
      'a reported start that counts however soon the words come',
      RULE,
      (source) => source.replace(/ &&\s*wordsAt - moment >= olderWordsWithinMs/, ''),
    ],
    [
      'a reported start that counts however soon it follows other words',
      RULE,
      (source) => source.replace(/ &&\s*\(earlierFinalAt === null \|\|[^)]*\)/, ''),
    ],
    [
      'the rule for a yes asked by the gate itself',
      GATE,
      (source) => `${source}\nstartOfYes(utterance, moment);\n`,
    ],
    [
      'the rule for a yes asked by the call session',
      SESSION,
      (source) => `${source}\nstartOfYes(utterance, moment);\n`,
    ],
    [
      'the rule for a yes asked against an earlier moment',
      SIGNS,
      (source) => source.replace('startOfYes(utterance, moment)', 'startOfYes(utterance, 0)'),
    ],
    [
      'the rule for a yes with a moment that it moves itself',
      RULE,
      (source) => source.replace(/(export function startOfYes\([^{]*\{)/, '$1\n  moment -= 1_000;'),
    ],
    [
      'a yes that counts however early its first sign came',
      RULE,
      (source) => source.replace(/ {2}if \(firstSign !== null[^\n]*\n/, ''),
    ],
    [
      'a yes that counts however soon its words come',
      RULE,
      (source) => source.replace(/ {4}wordsAt - moment >= olderWordsWithinMs &&\n/, ''),
    ],
    [
      'a yes whose words are given no time of their own',
      RULE,
      (source) =>
        source.replace(
          /(export function startOfYes[\s\S]*?) \+ SPEECH_PER_WORD_MS \* countSpokenWords\(words\)/,
          '$1',
        ),
    ],
    [
      'a yes that counts however soon it follows other words',
      RULE,
      (source) =>
        source.replace(
          /(export function startOfYes[\s\S]*?) &&\s*\(earlierFinalAt === null \|\|[\s\S]*?\);/,
          '$1;',
        ),
    ],
    [
      'a yes that a report of its start makes up for',
      RULE,
      (source) =>
        source.replace(
          "return wordsAreNew ? 'after' : 'unknown';",
          "return wordsAreNew || firstSign?.reportsStart ? 'after' : 'unknown';",
        ),
    ],
    [
      'the shortest window named elsewhere',
      SIGNS,
      (source) => `${source}\nconst least = WINDOW_AT_LEAST_MS / 2;\n`,
    ],
    [
      'a value given to the guard window outside the configuration',
      'app.ts',
      (source) => `${source}\nconfig.timing.consentGuardMs = 0;\n`,
    ],
  ])('[T15] the search finds %s, put into a real file', (_name, file, change) => {
    const found = otherTimings(withChange(file, change));
    expect(found.length).toBeGreaterThan(0);
    for (const line of found) expect(line.startsWith(`${file} `), line).toBe(true);
  });
});
