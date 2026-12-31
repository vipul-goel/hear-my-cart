import { describe, expect, it } from 'vitest';

import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  askingAbout,
  changesFrom,
  checkEveryHarness,
  expectOnly,
  harness,
  howMany,
  removal,
  setTo,
  type Change,
  type Subject,
} from './test-support.js';

/*
 * Words that hold a request and do not make it: the caller declines it, somebody else said it, or it
 * was done before. The nearest real request stands beside each kind.
 */

checkEveryHarness();

const changesNothing = (all: readonly string[]): void => {
  it.each(all.map((words) => [words] as const))('[F04] "%s"', async (words) => {
    expect(await changesFrom(words)).toEqual([]);
  });
};

type Request = readonly [words: string, item: Subject, change: Change];
const ask = (item: Subject, change: Change, ...all: readonly string[]): readonly Request[] =>
  all.map((words) => [words, item, change]);

const isReadBack = (all: readonly Request[]): void => {
  it.each(all)('[F04] "%s"', async (words, item, change) => {
    await expectOnly(words, item, change);
  });
};

describe('[F04] words that decline to have an item go change nothing', () => {
  changesNothing([
    "I'd rather not remove the bread.",
    "I'd rather not return the bread.",
    "I'd rather not drop the bread.",
    "I won't be returning the bread.",
    "I won't be dropping the bread.",
    "I don't think we should take the bread off.",
    "I don't think I want to return the bread.",
    "I doubt I'll return the bread.",
    'I decided against returning the bread.',
    "I'm not interested in returning the bread.",
    "I've no interest in returning the rice.",
    "I don't fancy returning the bread.",
    'bread hatao mat',
    'tea hatana mat',
    'bread hatao nahi',
    'bread mat hatao',
  ]);

  it('[F04] "Take nothing off." after a question about the tea', async () => {
    const h = harness({ answer: askingAbout('Tea', 'linePrice') });
    await h.say('How much is the tea?');
    h.answer(removal('Tea'));
    expect((await h.say('Take nothing off.')).kind).not.toBe('change');
  });
});

describe('[F04] words that decline to have an item ask for it to go', () => {
  isReadBack([
    ...ask(
      BREAD,
      0,
      "I'd rather not have the bread.",
      "I won't be having the bread.",
      "I don't think I'll take the bread.",
      'I decided against the bread.',
      "I'm not interested in the bread.",
      'bread nahi chahiye',
    ),
  ]);
});

describe('[F04] what a third person said is a report, wherever that is said', () => {
  changesNothing([
    'Remove the bread, she said.',
    'Take the rice off, the cashier told me.',
    "Take the tea off, that's what she told me.",
    'She told the cashier, drop the rice.',
    'The lady behind me asked, take the bread off please.',
    'The message read, remove the rice.',
    'I heard someone shout take the bread off.',
    'A man in the queue is shouting remove the bread.',
    'The recording keeps repeating remove the tea.',
    'cashier ne bola bread hata do',
    'usne kaha tea hata do',
    'Take the rice off, the cashier said so.',
    'Take the rice off, she said so.',
    'Take the rice off, the cashier told me to.',
  ]);
});

describe('[F04] what the caller said, or someone of theirs wishes, is asked for', () => {
  isReadBack([
    ...ask(BREAD, 0, 'Remove the bread, I said.', 'My wife said, remove the bread.'),
    ...ask(BREAD, 0, 'my daughter says take the bread off', 'my husband wants the bread off'),
  ]);
});

describe('[F04] what someone was had, let or made to do was done before', () => {
  changesNothing([
    'I had the cashier take the tea off yesterday.',
    'I had them drop the tea before I called.',
    'My son had them take the bread off.',
    'I let them take the tea off.',
    'I made her take the tea off.',
    'I had cashier take the tea off.',
  ]);
  // Company is had with no "the" or "my", and does nothing to the bill.
  isReadBack([
    ...ask(BREAD, 2, 'we had friends add one more bread', 'we had family add one more bread'),
  ]);
});

describe('[F04] whether goods may be given back, and what others will do, is no request', () => {
  changesNothing([
    'Can the bread be returned if it goes stale?',
    'Can the bread go back once it is opened?',
    'woh tea hata denge',
    'bread kal hata denge woh log',
  ]);
  isReadBack([
    ...ask(
      BREAD,
      0,
      'Can the bread be taken off if it is over fifty?',
      'aap bread hata denge?',
      'kya aap bread hata denge',
    ),
  ]);
});

describe('[F04] everyday words that decline, quote or tell change nothing', () => {
  changesNothing([
    // The caller does not want it done.
    "i'm not keen on sending the rice back",
    "I'm not going to give the bread back.",
    "we're not planning to return the tea",
    "I can't bring myself to return the bread.",
    "there's no point in taking the tea off",
    "I don't see why I should return the bread.",
    "i'm not sure about taking the rice off",
    'no need to cancel the tea',
    'tea ko mat hatana please',
    'rice wapas nahi karna hai',
    // Somebody else says it.
    "take one coffee off, that's what the girl said",
    'The man before me was saying, drop the tea.',
    "she's telling me remove the bread",
    'Remove the rice, according to the cashier.',
    'somebody in the line yelled cancel the tea',
    'a lady was shouting at the cashier take the rice off',
    'unhone bola rice wapas kar do',
    'the cashier asked me should she take the bread off',
    'Take the bread off, the lady suggested.',
    // It was done before.
    'we had the lady remove the rice already',
    'they made me put the bread back',
    'my husband let them drop the tea',
    "I've had the bread taken off",
    'she had him scan the tea twice and then take it off',
    'I got them to take the rice off earlier',
    // Whether it may be done, or what others will do.
    'can I bring the tea back if it has gone off',
    "do they take the bread back once it's cut",
    'cashier rice hata dega',
    "they'll be taking the tea off in a minute",
    'is it allowed to return the rice if the packet is open',
  ]);
});

describe('[F04] everyday requests in words that lie close to those are read back', () => {
  isReadBack([
    ...ask(TEA, 0, "I'd rather not take the tea", 'tea nahi chahiye mujhe'),
    ...ask(TEA, 0, "I'm not that keen on the tea, please remove it"),
    ...ask(RICE, 0, "I won't be needing the rice after all", "I don't think we need the rice"),
    ...ask(BREAD, 0, "i've decided not to get the bread"),
    ...ask(BREAD, 0, "I doubt we'll eat the bread so leave it out"),
    ...ask(COFFEE, 1, "I've no use for two coffees, one is enough"),
    ...ask(
      BREAD,
      0,
      'Take the bread off, like my daughter said.',
      "I'm telling you take the bread off",
    ),
    ...ask(RICE, 0, 'my mother says drop the rice', 'meri beti ne kaha rice hata do'),
    ...ask(TEA, 0, 'Remove the tea, I already told the lady.', 'maine bola na tea hata do'),
    ...ask(BREAD, 0, 'have the lady take the bread off please', 'make them take the bread off'),
    ...ask(TEA, 0, 'get them to drop the tea', 'can the tea be taken off please'),
    ...ask(
      RICE,
      0,
      "let them take the rice off, it's fine",
      "could the rice go back, it's too heavy",
    ),
    ...ask(BREAD, 0, 'will you take the bread off for me'),
  ]);
});

describe('[F04] a reason in words that lie close to those leaves the request one', () => {
  isReadBack([
    ...ask(BREAD, 2, 'we have guests add one more bread', 'we had guests add one more bread'),
    ...ask(BREAD, 2, 'we had guests please add one more bread'),
    ...ask(
      RICE,
      0,
      "I won't be able to carry the rice.",
      "I'm not able to carry the rice, drop it.",
    ),
    ...ask(
      RICE,
      0,
      'Take the rice off, the doctor told me to.',
      "I won't be interested in the rice.",
    ),
    ...ask(TEA, 0, 'take the tea off nobody asked me', 'they never told me, take the tea off'),
    ...ask(
      TEA,
      0,
      'Take the tea off, the label says so.',
      'could you repeat that, and take the tea off',
    ),
    ...ask(
      BREAD,
      0,
      'My daughter is here, take the bread off, she says.',
      'my wife is outside, it is about the bread, she says take it off',
    ),
  ]);
  // "She" is the one who was named last, and that is the cashier.
  changesNothing([
    'My husband asked the cashier, remove the bread, she said.',
    'My husband asked the cashier, she says remove the bread.',
  ]);
});

describe('[F04] how a caller opens or closes a request of their own is no quotation', () => {
  isReadBack([
    ...ask(
      BREAD,
      0,
      'I just wanted to ask, can you take the bread off?',
      'I wanted to ask you, take the bread off.',
      'I forgot to ask, take the bread off.',
      'I should have said, take the bread off.',
      'May I ask you, please take the bread off.',
      'The cashier told me to ask you, take the bread off please.',
      'Papa said, remove the bread.',
      'My wife wants me to take the bread off.',
    ),
    ...ask(
      TEA,
      0,
      'I just wanted to say, take the tea off.',
      'Take the tea off please, I should have said.',
      'Remove the tea, since you asked.',
    ),
    ...ask(RICE, 0, 'Mummy said, take the rice off.', 'My wife told me to take the rice off.'),
    ...ask(BREAD, 0, 'take the bread off nothing else', "We won't be eating the bread."),
    ...ask(BREAD, 0, "I don't want the bread to be on my bill."),
    ...ask(TEA, 0, "I won't be using the tea."),
    ...ask(RICE, 0, "I've no room left for the rice."),
  ]);
});

describe('[F04] words that deny a request stay with it, also with no pause after them', () => {
  changesNothing([
    'bread hatao mat wo mera hai',
    'bread hatana nahi hai mujhe',
    'tea hatao mat yeh meri hai',
    "I'd hate to give the bread back.",
    "I'd hate to see the bread taken off.",
    'Drop the rice, said the cashier.',
  ]);
});

describe('[F04] the nearest words to those that are no request of the caller', () => {
  changesNothing([
    'She should have said, remove the bread.',
    'The cashier wanted me to say it, but she said, remove the bread.',
    'The lady must have said, take the tea off.',
    'You said, remove the bread.',
    'The cashier told me to take the bread off.',
    'The cashier wants me to take the bread off.',
    'My wife told me to buy the tea.',
    'My wife told me not to take the bread off.',
    "My wife doesn't want me to take the bread off.",
    'Take nothing else off.',
    'Remove nothing else.',
    "I'd hate to be without the bread.",
    "I don't want the bread to be taken off my bill.",
    'bread hata do mat',
  ]);
  isReadBack([
    ...ask(BREAD, 0, "I'd hate to have the bread.", 'bread hata do nahi chahiye'),
    ...ask(TEA, 0, 'Take the tea off, said my wife.'),
  ]);
});

describe('[F04] close neighbours of the requests above are still none', () => {
  changesNothing([
    'bread hatao mat mujhe chahiye',
    'bread hatana nahi mujhe chahiye',
    'tea hatao mat abhi chahiye',
    'bread hatana nahi chahiye',
    'My wife told me to get the tea on my way back.',
    'My wife told me to bring back the bread.',
    'My wife wants me to get the bread out of the car.',
    'The cashier wanted to ask, can you take the bread off?',
    'She was about to say, remove the bread.',
    'My husband asked the cashier, she told me to take the bread off.',
    'Mum heard the cashier say, remove the bread.',
    'My wife heard the lady say, take the tea off.',
    "I'd hate to go without the bread.",
    "I'd hate for the bread to go to waste.",
    'My wife told me to not take the bread off.',
    'My wife asked me to keep the bread.',
    "I've no room left to put the bread back.",
    'The lady told mum, remove the bread.',
  ]);

  it.each(['Take off nothing else.', 'Take off nothing else, please.', "I'm not cooking tonight."])(
    '[F04] "%s" after a question about the tea',
    async (words) => {
      const h = harness({ answer: askingAbout('Tea', 'linePrice') });
      await h.say('How much is the tea?');
      h.answer(removal('Tea'));
      const { kind } = await h.say(words);
      expect(['change', 'clarify']).not.toContain(kind);
    },
  );

  isReadBack([
    ...ask(
      BREAD,
      0,
      'My wife told me to remove the bread.',
      'My wife wants me to return the bread.',
    ),
    ...ask(TEA, 0, 'My wife wants me to cancel the tea.', 'My wife told me to put the tea back.'),
    ...ask(RICE, 0, 'Mother said, take the rice off.', "I'm not cooking the rice after all."),
    ...ask(TEA, 0, 'Take it off nothing else, I mean the tea.', "The tea I won't be drinking."),
    ...ask(BREAD, 0, 'bread hatao nahi chahiye', 'bread hata do mujhe nahi chahiye'),
    ...ask(COFFEE, 1, 'coffee do nahi ek chahiye'),
  ]);
});

describe('[T04] a price said as a bare number is no count', () => {
  // Said without its hundred it is an amount of money: a check of the price may come of it, and no
  // quantity of one, two, forty or sixty.
  isReadBack([
    ...ask(TEA, 'price', 'Make the tea one sixty.'),
    ...ask(COFFEE, 'price', 'The coffee should be two forty.', 'make the coffee two ninety nine'),
  ]);
  // What something should be, with nothing counted, may be its price or its number.
  changesNothing(['The tea should be sixty.', 'the bread should be forty']);
  isReadBack([
    ...ask(TEA, 2, 'The tea should be two.'),
    ...ask(COFFEE, 1, 'The coffee should be one.'),
    ...ask(RICE, 21, 'Make the rice twenty-one packets.', 'the rice should be twenty one packets'),
  ]);

  it.each(['Sixty.', 'It should be sixty.'])(
    '[T04] "The tea should be sixty." asks how many should remain, and "%s" says it',
    async (words) => {
      const h = harness({ answer: setTo('Tea', 60) });
      expect(await h.say('The tea should be sixty.')).toEqual(howMany(h.item('TEA')));
      expect(await h.say(words)).toEqual({
        kind: 'change',
        change: { lineId: h.lineOf('TEA'), proposal: { kind: 'setQuantity', quantity: 60 } },
      });
    },
  );

  it('[T04] "Make it twenty-one packets." after a question about the coffee is a count', async () => {
    const h = harness({ answer: askingAbout('Instant coffee', 'linePrice') });
    await h.say('How much is the coffee?');
    h.answer(setTo('Instant coffee', 21));
    expect(await h.say('Make it twenty-one packets.')).toEqual({
      kind: 'change',
      change: { lineId: h.lineOf('COF-I'), proposal: { kind: 'setQuantity', quantity: 21 } },
    });
  });

  it('[T04] a time of day beside a request is no amount of money', async () => {
    await expectOnly('i leave at two thirty make the coffee one', COFFEE, 1);
  });
});
