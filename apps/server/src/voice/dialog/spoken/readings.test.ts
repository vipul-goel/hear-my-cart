import { describe, expect, it } from 'vitest';

import { callCommand, goOnReply, readsItemsAlone, saysStop, yesNo } from './index.js';

/*
 * The closed lists for how much of the bill is read aloud, for what the caller was not told yet, and
 * for "stop" (docs/FEATURES.md, F03).
 */

const ITEMS = [
  'Read every item.',
  'read each item',
  'Read the items, please.',
  'Please read all items as they are scanned.',
  'Read all the items as they are scanned.',
  'read everything as it is scanned',
  'Read the items as you scan them.',
  'Start reading.',
  'Start reading again.',
  'Keep reading.',
  'go on reading',
  'Resume reading.',
  'Keep reading the items.',
  'Go back to reading every item.',
  'Every item, please.',
  'From now on, read every item.',
  'Okay, read every item again.',
  'Can you read every item?',
  'Could you start reading again, please?',
  "I'd like you to read every single item.",
];

const TOTALS = [
  'Only totals.',
  'Only the total.',
  'Just the totals.',
  'Just the total, please.',
  'Totals only.',
  'The total only.',
  'Only read the totals.',
  'Just read the total.',
  'Read only the totals.',
  'Read me just the total.',
  'Only tell me the totals.',
  'Tell me only the totals.',
  'Now only the totals.',
  'Only the totals from now on.',
  'From now on, just the total.',
  'I only want the total.',
  'I just want to hear the totals.',
  'Can you read only the totals?',
  'Would you just read the total, please?',
];

const NOTHING = [
  'Stop reading.',
  'Please stop reading.',
  'Stop reading now.',
  'Stop reading the items.',
  'Stop reading every item.',
  'Stop reading out the bill.',
  "Don't read the items.",
  'Do not read the items.',
  'dont read it out',
  "Don't read anything.",
  'No need to read the items.',
  'No more reading.',
  'Read nothing.',
  'Be quiet.',
  'Quiet, please.',
  'Stay quiet.',
  'Stop talking.',
  'Stop speaking now.',
  'Can you stop reading?',
  'Could you be quiet, please?',
];

const LEFT = [
  'What did I miss?',
  'So, what did I miss?',
  'what have I missed',
  'Did I miss anything?',
  'did I miss something',
  'Have I missed anything so far?',
  'Tell me what I missed.',
  "What haven't I heard yet?",
  'What have you not told me?',
  "Is there anything I haven't heard?",
];

describe('[F03] how much is read aloud', () => {
  it.each([
    ['readItems', ITEMS],
    ['readTotals', TOTALS],
    ['readNothing', NOTHING],
    ['whatIsLeft', LEFT],
  ] as const)('[F03] %s in the usual wordings', (command, wordings) => {
    for (const words of wordings) expect(callCommand(words), words).toBe(command);
  });

  it('[F03] knows at least fifteen wordings of each setting', () => {
    for (const wordings of [ITEMS, TOTALS, NOTHING]) {
      expect(new Set(wordings).size).toBeGreaterThanOrEqual(15);
    }
  });

  it.each([
    'Stop.',
    'Stop listening.',
    'Only the rice.',
    'Just the rice.',
    'Read the rice.',
    'Keep reading the rice.',
    'Is that the total?',
    'What is the total?',
    'Tell me the total.',
    'Just tell me the total.',
    'The total.',
    "Don't stop reading.",
    "Don't read every item.",
    'Stop reading the rice.',
    'Stop reading the total.',
    "Don't read the rice.",
    'Remove every item.',
    'Ask the cashier to read every item.',
    'Read my bill.',
    'Read the whole bill.',
    'Read all the items.',
    'Read everything.',
    'Read again.',
    'Stop reading?',
    'Only the totals?',
    'Stop reading...',
    'Stop reading, and',
    'Only the total is',
    'No.',
    'Yes.',
  ])('[F03] "%s" sets nothing', (words) => {
    expect(['readItems', 'readTotals', 'readNothing']).not.toContain(callCommand(words));
  });

  it('[F03] only the wordings that speak of nothing to come could mean the bill as it is', () => {
    const alone = [
      ...['Read every item.', 'read each item', 'Read the items, please.', 'Every item, please.'],
      ...['Okay, read every item again.', 'Can you read every item?'],
      ...["I'd like you to read every single item.", 'Read me each item.', 'Read out the items.'],
    ];
    for (const words of alone) {
      expect(readsItemsAlone(words), words).toBe(true);
      expect(callCommand(words), words).toBe('readItems');
    }
    const others = ITEMS.filter((words) => !alone.includes(words));
    for (const words of [...others, 'Read every item from now on.', ...TOTALS, ...NOTHING]) {
      expect(readsItemsAlone(words), words).toBe(false);
    }
  });

  it('[F03][T06] no wording of them is a clear yes or no to a question of a request', () => {
    for (const words of [...ITEMS, ...TOTALS, ...NOTHING, ...LEFT]) {
      expect(yesNo(words, 'draft'), words).toBe('unclear');
      expect(yesNo(words, 'withdrawal'), words).toBe('unclear');
    }
  });

  it('[F03] none of them is a no to "Shall I go on?"', () => {
    for (const words of [...ITEMS, ...TOTALS, ...LEFT]) {
      expect(goOnReply(words), words).not.toBe('enough');
    }
  });
});

describe('[F03] "stop" alone', () => {
  it.each([
    ...['Stop.', 'stop', 'Stop, stop!', 'Please stop.', 'Okay, stop.', 'Stop it.', 'Stop now.'],
    ...['Enough.', "That's enough.", 'thats enough, thanks', 'Stop...'],
  ])('[F03] "%s"', (words) => {
    expect(saysStop(words)).toBe(true);
    expect(callCommand(words)).toBeNull();
  });

  it.each([
    ...['', 'Stop?', "Don't stop.", 'Stop reading.', 'Stop listening.', 'Stop the rice alerts.'],
    ...['Stop following the rice.', 'Stop it from changing.', 'Is that enough?', 'No.'],
  ])('[F03] not "%s"', (words) => {
    expect(saysStop(words)).toBe(false);
  });
});
