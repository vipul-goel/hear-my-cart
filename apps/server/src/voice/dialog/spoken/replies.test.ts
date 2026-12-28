import { describe, expect, it } from 'vitest';

import { codeReply, laneReply } from './index.js';

/*
 * What the caller said in the code entry and at the store and lane question. Every phrase below is
 * written out, not taken from the lists in the code.
 */

describe('[T01][F01] the reply in the code entry', () => {
  it.each([
    ['482156', '482156'],
    ['four eight two', '482'],
    ['Four, eight, two.', '482'],
    ['my code is 482156', '482156'],
    ['double two', '22'],
  ])('[T01][F01] %j is the digits %s', (transcript, digits) => {
    expect(codeReply(transcript)).toEqual({ kind: 'digits', digits });
  });

  it.each([
    'No.',
    'no, sorry',
    'nope',
    'Sorry.',
    'oh, sorry',
    'wait',
    'no wait',
    'actually',
    'oops',
    'my mistake',
    "that's wrong",
    "that isn't right",
    "that's not right",
    'I mean',
    'let me start again',
    'start over',
    'restart',
    'cancel',
    'cancel that',
    'never mind',
    'scratch that',
  ])('[T01][F01] %j takes back what was said before', (transcript) => {
    expect(codeReply(transcript)).toEqual({ kind: 'correction' });
  });

  it.each(['say that again', 'repeat', 'one more time', 'Pardon?', 'sorry, what was that?'])(
    '[T01][F01] %j asks for the prompt again',
    (transcript) => {
      expect(codeReply(transcript)).toEqual({ kind: 'repeat' });
    },
  );

  it.each(['which keys?', 'what are the keys', 'help', 'I need help'])(
    '[T01][F01] %j asks for the keys',
    (transcript) => {
      expect(codeReply(transcript)).toEqual({ kind: 'keys' });
    },
  );

  it.each(['um', 'hold on', 'the cashier is coming', 'hello', '...', 'yes', 'okay'])(
    '[T01][F01] %j holds no digit and takes nothing back',
    (transcript) => {
      expect(codeReply(transcript)).toEqual({ kind: 'none' });
    },
  );

  it.each([
    "It's lane four.",
    'no, 156',
    'sorry, 482156',
    'two coffees',
    'four hundred',
    '482156\n',
    'x'.repeat(200),
  ])('[T01][F01] %j is unclear', (transcript) => {
    expect(codeReply(transcript)).toEqual({ kind: 'unclear' });
  });

  it('[T01][F01] a transcript that is no text is unclear, and nothing throws', () => {
    const noText: readonly unknown[] = [undefined, null, 482_156, {}, ['482156']];
    for (const value of noText) {
      expect(codeReply(value as string)).toEqual({ kind: 'unclear' });
      expect(laneReply(value as string)).toBe('unclear');
    }
  });
});

describe('[T01][F01] the reply at the store and lane question', () => {
  it.each([
    ['Yes.', 'yes'],
    ['yes please', 'yes'],
    ['connect me', 'yes'],
    ['No.', 'no'],
    ['no thanks', 'no'],
    ['cancel', 'no'],
    ['say that again', 'repeat'],
    ['can you repeat that?', 'repeat'],
    ['which keys?', 'keys'],
    ['okay', 'unclear'],
    ['yes, but wait', 'unclear'],
    ['yes and no', 'unclear'],
    ['which lane?', 'unclear'],
    ['help', 'unclear'],
    ['send it', 'unclear'],
    ['482156', 'unclear'],
    ['', 'unclear'],
  ])('[T01][F01] %j is %s', (transcript, reply) => {
    expect(laneReply(transcript)).toBe(reply);
  });
});
