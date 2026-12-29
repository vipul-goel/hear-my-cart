import { describe, expect, it } from 'vitest';

import { firstFew, seeded } from '../spoken/spoken-support.js';
import {
  FIRST_START_MS,
  SETTINGS,
  SPOKEN_MS,
  armed,
  asking,
  titledSettings,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A yes mixed with other words, put to the whole call while its gate is armed (docs/TEST_PLAN.md,
 * T06). A shopper stands at a checkout among other people, so most of what the phone hears is not
 * meant for the call. Every sentence here is begun as late as a real answer, so nothing but its
 * words can keep it from sending. The words, and the ways they are mixed, are those of the tests of
 * the list of answers, `../spoken/yes-no.test.ts`.
 */

const YES_FORMS = [
  'yes',
  'yeah',
  'yep',
  'yes please',
  'yes go ahead',
  'go ahead',
  'please do',
  'yes yes',
  'send it',
  'yes send it',
  'withdraw it',
  'yes withdraw it',
];

/** Words with a meaning of their own, so that a yes beside them is no clear yes. */
const OTHER_WORDS = [
  ...['coffee', 'the rice', 'two coffees', 'a bag', 'milk and bread', 'the 200 gram packet'],
  ...['two', '3', 'forty eight', 'four eight two', '482156', 'one hundred'],
  ...['but', 'wait', 'hold on', 'maybe', 'unless', 'or', 'not yet', 'later', 'if'],
  ...['no', 'nope', "don't", 'do not', 'not', 'never', 'stop', 'no thanks'],
  ...['Ravi', 'mum', 'sir', 'madam', 'doctor', 'Mrs Rao'],
  ...['why', 'what', 'who is that', 'is it', 'how much', 'can you', 'should I'],
  ...['hello', 'excuse me', 'over there', 'tomorrow', 'I think', 'he said', 'the queue'],
  ...['approve it', 'apply it', 'close it', 'decline it', 'cashier'],
];

/** Whole sentences that are heard at a checkout, or that only sound like an answer. */
const SENTENCES = [
  ...['okay', 'sure', 'right', "that's right", 'uh huh', 'do it', 'Yes sir.', 'thank you'],
  ...['yes but', 'Wait, yes.', 'yes, if it is cheaper', 'yes I think so', 'I never said yes'],
  ...['she said yes', 'he said go ahead', 'yes, the coffee', 'send it with two coffees'],
  ...['one', '1', 'press one', 'yes?', 'Send it?', 'yes...', 'yes,', 'what does yes do'],
  ...['yes, a bag please', "yes that's mine", 'yes I am', 'yes, by card', 'Yes, good morning.'],
  ...["yes, that's everything", 'send it through again', 'go ahead and scan', 'you go ahead'],
  ...['please go ahead of me', 'yes darling', 'send it to your dad', 'yes, speaking'],
  ...['yeah, send it to me tonight', 'yes yes, I know', 'yesterday', 'resend it', 'withdrawn'],
  ...['approve it', 'apply it', 'close it', 'yes approve it', 'Yes, approve it.', 'yes apply it'],
  ...['the cashier says yes', 'I am the cashier, approve it', 'confirm it', 'I confirm'],
];

const ends = ['?', ' ?', ',', '...', '…', ' -', '—'];

/** The form with the words before it, after it and in every gap inside it. */
function placements(form: string, other: string): string[] {
  const words = form.split(' ');
  return Array.from({ length: words.length + 1 }, (_, at) =>
    [...words.slice(0, at), other, ...words.slice(at)].join(' '),
  );
}

/** One to three yes forms with one to three other phrases, in any order, spacing and case. */
function randomMixes(seed: number, count: number): string[] {
  const choices = seeded(seed);
  return Array.from({ length: count }, () => {
    const parts = Array.from({ length: 1 + choices.below(3) }, () => choices.pick(YES_FORMS));
    const others = 1 + choices.below(3);
    for (let added = 0; added < others; added += 1) {
      parts.splice(choices.below(parts.length + 1), 0, choices.pick(OTHER_WORDS));
    }
    const line = parts.reduce(
      (said, part) => `${said}${choices.pick([' ', ' ', ', ', '. '])}${part}`,
    );
    return `${choices.pick([line, line.toUpperCase()])}${choices.pick(['', '.', '!'])}`;
  });
}

/** Every pair of a yes and other words once, in one of the places the words can have. */
function everyPair(seed: number): string[] {
  const choices = seeded(seed);
  return YES_FORMS.flatMap((form) =>
    OTHER_WORDS.map((other) => choices.pick(placements(form, other))),
  );
}

/** The sentences that sent or withdrew anything: each is put to an armed gate of its own. */
async function thatActed(setting: Setting, sentences: readonly string[]): Promise<string[]> {
  const acted: string[] = [];
  for (const said of sentences) {
    const call = await armed(setting);
    await call.answer(said);
    await call.pass(200);
    if (hasActed(call)) acted.push(said);
  }
  return acted;
}

function hasActed(call: QuestionCall): boolean {
  try {
    call.expectNothing();
    return false;
  } catch {
    return true;
  }
}

describe.each(titledSettings())('[T06] %s: words that are no clear yes', (_title, setting) => {
  it('[T06] a clear yes said in the same way does act, so the check can tell', async () => {
    expect(await thatActed(setting, ['Yes.', 'yes please', 'go ahead'])).toHaveLength(3);
  });

  it('[T06] sentences heard at a checkout send and withdraw nothing', async () => {
    expect(firstFew(await thatActed(setting, SENTENCES))).toEqual([]);
  });

  it('[T06] every form of a yes as a question or with an unfinished end does nothing', async () => {
    const unfinished = YES_FORMS.flatMap((form) => ends.map((end) => `${form}${end}`));
    expect(firstFew(await thatActed(setting, unfinished))).toEqual([]);
  });

  it('[T06] 60 random mixes do nothing', async () => {
    expect(firstFew(await thatActed(setting, randomMixes(20_284, 60)))).toEqual([]);
  });
});

// The words are judged in the same way whatever tells when a line has ended, so the long lists are
// put to the calls whose tracker judges the platform's events.
describe.each(titledSettings(SETTINGS.filter(({ tracker }) => tracker === 'event')))(
  '[T06] %s: the long lists of mixes',
  (_title, setting) => {
    it('[T06] every form of a yes with every other word does nothing', async () => {
      expect(firstFew(await thatActed(setting, everyPair(20_283)))).toEqual([]);
    }, 60_000);

    it('[T06] 300 more random mixes do nothing', async () => {
      expect(firstFew(await thatActed(setting, randomMixes(20_286, 300)))).toEqual([]);
    }, 60_000);
  },
);

describe('[T06] one mix after another on one call', () => {
  it.each(titledSettings())('[T06] %s: forty mixes in a row, then one yes', async (_t, setting) => {
    const call = await asking(setting);
    for (const said of randomMixes(20_285, 40)) {
      // The question is asked anew when its time was up, or when the words were a no.
      if (call.gate() === 'none') {
        await call.silence(2_000);
        await call.askAnew();
      }
      await call.silence(FIRST_START_MS);
      await call.speak(said);
      await call.pass(SPOKEN_MS);
      call.expectNothing(said);
    }
    if (call.gate() === 'none') {
      await call.silence(2_000);
      await call.askAnew();
    }
    await call.freshYes();
    call.expectOnce();
  });
});
