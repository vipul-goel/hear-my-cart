import { describe, expect, it } from 'vitest';

import { EVERY_LISTENING_SENTENCE, LISTENING_WORDS } from '../spoken/listening-words.js';
import {
  ASK_FOR_ONE,
  FIRST_START_MS,
  SAY_YES_OR_NO,
  TOTAL_QUESTION,
  QuestionCall,
  answerWith,
  armed,
  asking,
  askingInVain,
  titledSettings,
  type Setting,
} from './spoken-consent-support.js';

/*
 * "Okay" and the like, said on a whole call while a request or an offer to withdraw waits for its
 * answer (docs/FEATURES.md, F05 and section 6.5; docs/TEST_PLAN.md, T06). Such words answer nothing.
 * So the caller is asked for a yes or a no and hears the question again, without the model. Where a
 * yes could not count, or another question was asked last, the words go the way of any other
 * sentence. In no state of a call do they send, withdraw or cancel anything.
 */

/** A sentence that means nothing to the call. The model has no answer to it either. */
const OTHER_WORDS = 'Good morning to you.';
const ONE_MOMENT = 'One moment.';
const DO_YOU_MEAN_TEA = 'Do you mean tea?';

/** One form for each entry, some said twice, for the tests that go through many states. */
const A_FEW = ['Okay.', 'ok ok', 'Sure?', 'Right.', 'alright', 'All right, all right.', 'Fine,'];

const asQuestion = [SAY_YES_OR_NO];

describe.each(titledSettings())('[T06][F05] %s: words that only show listening', (_t, setting) => {
  it('[T06][F05] every sentence of the list to the question just heard: "Please say yes or no." and the question again, no model, and nothing done', async () => {
    for (const said of EVERY_LISTENING_SENTENCE) {
      const call = await armed(setting);
      const asked = call.asked.length;
      await call.answer(said);
      await call.pass(500);
      expect(call.heard(), said).toEqual([...asQuestion, call.question]);
      expect(call.asked, said).toHaveLength(asked);
      expect(call.gate(), `${said}: the question still waits`).not.toBe('none');
      call.expectNothing(said);
    }
  }, 60_000);

  it('[T06][F05] twice in a row brings the question with its keys, and a yes to that one still counts, once', async () => {
    for (const [first, second] of [
      ['Okay.', 'Okay.'],
      ['Right.', 'Fine, fine.'],
    ] as const) {
      const call = await armed(setting);
      const asked = call.asked.length;
      await call.answer(first);
      expect(call.heard()).toEqual([SAY_YES_OR_NO, call.question]);
      await call.untilArmed();
      await call.answer(second);
      expect(call.heard()).toEqual([SAY_YES_OR_NO, call.withKeys]);
      call.expectNothing('two in a row');
      expect(call.asked).toHaveLength(asked);
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    }
  });

  it('[T06][F05] over the question while it is read: the same, and nothing done', async () => {
    for (const said of A_FEW) {
      const call = await asking(setting);
      const asked = call.asked.length;
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice(said, { pass: call.pass });
      await call.pass(0);
      expect(call.heard(), said).toEqual([SAY_YES_OR_NO, call.question]);
      expect(call.asked, said).toHaveLength(asked);
      await call.silence(3_000);
      call.expectNothing(said);
      expect(call.gate(), said).not.toBe('none');
    }
  });
});

/** Time passes until the call says something. After a sound that comes within some seconds. */
async function untilSomethingIsSaid(call: QuestionCall): Promise<void> {
  for (let waited = 0; call.player.unheard().length === 0; waited += 100) {
    if (waited > 10_000) {
      throw new Error(`Nothing was said for 10 s after: ${String(call.lines().at(-1))}`);
    }
    await call.pass(100);
  }
}

/** What a whole sentence brought about: what was said, and whether the model got it. */
interface Outcome {
  readonly heard: readonly string[];
  readonly forModel: number;
  readonly waits: boolean;
}

/** Brings a call into a state, and nothing is waiting to be read out by the test. */
type IntoState = (setting: Setting) => Promise<QuestionCall>;

async function outcomeOf(into: IntoState, setting: Setting, said: string): Promise<Outcome> {
  const call = await into(setting);
  call.heard();
  const asked = call.asked.length;
  await call.pass(FIRST_START_MS);
  await call.speak(said);
  await call.pass(500);
  call.expectNothing(said);
  const heard = call.heard();
  const forModel = call.asked.length - asked;
  const waits = call.gate() !== 'none';
  await call.silence(5_000);
  call.expectNothing(`${said}, and the silence after it`);
  return { heard, forModel, waits };
}

/** The states in which these words go the way another sentence goes. */
const AS_ANOTHER: readonly {
  readonly title: string;
  readonly into: IntoState;
  /** Whether the state has a confirmation that waits. */
  readonly waits: boolean;
  /** Only one kind of question has the state. */
  readonly only?: 'draft';
}[] = [
  {
    title: 'with no confirmation waiting',
    waits: false,
    into: async (setting) => {
      const call = new QuestionCall(setting);
      await call.linked();
      // The first words on a bill have to come late enough. These are, so the next ones are used.
      await call.answer(TOTAL_QUESTION);
      await call.hearOut();
      return call;
    },
  },
  {
    title: 'after the question was answered with a no',
    waits: false,
    into: async (setting) => {
      const call = await armed(setting);
      await call.answer('No.');
      await call.hearOut();
      return call;
    },
  },
  {
    title: 'once the call has said that it still cannot tell',
    waits: true,
    // A tracker that is told of every end never comes to that line, so the one that knows none does.
    into: (setting) =>
      askingInVain(
        setting.tracker === 'scripted' ? { ...setting, tracker: 'fail-closed' } : setting,
      ),
  },
  {
    title: 'while the bill cannot be checked',
    waits: true,
    only: 'draft',
    into: async (setting) => {
      const call = await armed(setting);
      call.fakes.register.setAvailability('stale');
      await call.pass(0);
      await call.hearOut();
      return call;
    },
  },
  {
    title: 'while the request waits unread, because the bill cannot be checked',
    waits: true,
    only: 'draft',
    into: async (setting) => {
      const call = await armed(setting);
      call.fakes.register.setAvailability('stale');
      await call.press('7');
      await call.hearOut();
      return call;
    },
  },
  {
    title: 'with a question back of the call open',
    waits: true,
    into: async (setting) => {
      const call = await armed(setting);
      call.reply('Is it the green one?', answerWith({ kind: 'clarify' }));
      call.reply('The tea.', answerWith({ kind: 'clarify' }));
      await call.answer('The tea.');
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
      await call.hearOut();
      return call;
    },
  },
  {
    title: 'in the keypad menu',
    waits: false,
    into: (setting) => afterKeys(setting, ['#']),
  },
  {
    title: 'while a quantity is typed',
    waits: false,
    into: (setting) => afterKeys(setting, ['#', '1', '1']),
  },
  {
    title: 'after star paused speech and ended the question',
    waits: false,
    into: async (setting) => {
      const call = await armed(setting);
      await call.press('*');
      await call.hearOut();
      expect(call.session.paused()).toBe(true);
      return call;
    },
  },
  {
    title: 'while speech is paused, with a question that was asked by key and heard',
    waits: true,
    into: async (setting) => {
      const call = await afterKeys(
        setting,
        setting.kind === 'draft' ? ['*', '#', '1', '2'] : ['*', '6'],
      );
      await call.untilArmed();
      expect(call.session.paused()).toBe(true);
      expect(call.session.gate.pending()?.subject.kind).toBe(setting.kind);
      return call;
    },
  },
];

/**
 * These keys were pressed one after another, on a call with its bill and nothing waiting, and each
 * line was heard. For an offer to withdraw, the request is on the screen.
 */
async function afterKeys(setting: Setting, keys: readonly string[]): Promise<QuestionCall> {
  let call = new QuestionCall(setting);
  if (setting.kind === 'withdrawal') {
    call = await armed(setting);
    await call.answer('No.');
  } else {
    await call.linked();
    await call.answer(TOTAL_QUESTION);
  }
  await call.hearOut();
  expect(call.gate()).toBe('none');
  for (const key of keys) {
    await call.press(key);
    await call.hearOut();
  }
  return call;
}

describe.each(titledSettings())(
  '[T06][F05] %s: where these words are nothing special',
  (_t, setting) => {
    it.each(
      AS_ANOTHER.filter(({ only }) => only === undefined || only === setting.kind).map(
        (state) => [state.title, state] as const,
      ),
    )(
      '[T06][F05] %s they go the way of any other sentence, and send, withdraw and cancel nothing',
      async (_when, { into, waits }) => {
        const other = await outcomeOf(into, setting, OTHER_WORDS);
        expect(other.heard).not.toContain(SAY_YES_OR_NO);
        expect(other.heard).not.toContain(ONE_MOMENT);
        expect(other.waits).toBe(waits);
        for (const said of A_FEW) {
          expect(await outcomeOf(into, setting, said), said).toEqual(other);
        }
      },
    );
  },
);

describe.each(titledSettings())(
  '[T06][F05] %s: where the question can be answered again',
  (_t, setting) => {
    it('[T06][F05] once the question was read again after a question back, "right" is meant for it: "Please say yes or no." and the question', async () => {
      const call = await armed(setting);
      call.reply('The tea.', answerWith({ kind: 'clarify' }));
      await call.answer('The tea.');
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
      await call.press('7');
      expect(call.heard()).toEqual([call.question]);
      await call.untilArmed();
      const asked = call.asked.length;
      await call.answer('Right.');
      expect(call.heard()).toEqual([SAY_YES_OR_NO, call.question]);
      expect(call.asked).toHaveLength(asked);
      call.expectNothing();
    });

    it('[T06][F05] with a 1 that is held while the words before it are with the model: none of these words sends, withdraws or cancels anything', async () => {
      for (const said of A_FEW) {
        const call = await armed(setting);
        call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_500));
        await call.answer(TOTAL_QUESTION);
        await call.pass(300);
        await call.press('1');
        await call.speak(said);
        await call.pass(500);
        call.expectNothing(said);
        await call.silence(3_000);
        call.expectNothing(`${said}, and the silence after it`);
        expect(call.gate(), `${said}: the question still waits`).not.toBe('none');
      }
    });

    if (setting.tracker === 'event') {
      it('[T06][F05] after three interrupted readings, when the call has stopped reading: the same, and nothing done', async () => {
        for (const said of A_FEW) {
          const call = await asking(setting);
          for (let cut = 0; cut < 3; cut += 1) {
            await untilSomethingIsSaid(call);
            await call.player.startPlaying({ pass: call.pass });
            await call.player.cutBySound({ pass: call.pass });
          }
          await untilSomethingIsSaid(call);
          expect(call.heard().at(-1)).toMatch(/^The message was interrupted three times/);
          await call.hearOut();
          const asked = call.asked.length;
          await call.speak(said);
          expect(call.heard(), said).toEqual([SAY_YES_OR_NO, call.question]);
          expect(call.asked, said).toHaveLength(asked);
          call.expectNothing(said);
          expect(call.gate(), said).not.toBe('none');
        }
      });
    }

    if (setting.kind === 'withdrawal') {
      it('[T06][F05] while the bill cannot be checked: an offer to withdraw says nothing of the bill, so it is asked again all the same', async () => {
        for (const said of A_FEW) {
          const call = await armed(setting);
          call.fakes.register.setAvailability('stale');
          await call.pass(0);
          await call.hearOut();
          await call.untilArmed();
          call.heard();
          const asked = call.asked.length;
          await call.answer(said);
          expect(call.heard(), said).toEqual([SAY_YES_OR_NO, call.question]);
          expect(call.asked, said).toHaveLength(asked);
          call.expectNothing(said);
        }
      });
    }
  },
);

describe.each(titledSettings())('[T06][F05] %s: one after another, on one call', (_t, setting) => {
  it('[T06][F05] every entry in a row, at once after the one before it, does nothing; then a no cancels', async () => {
    const call = await armed(setting);
    const asked = call.asked.length;
    for (const entry of LISTENING_WORDS) {
      if (call.gate() === 'none') break;
      await call.speak(entry);
      call.expectNothing(entry);
    }
    expect(call.asked).toHaveLength(asked);
    expect(call.asked).toContain(ASK_FOR_ONE);
    expect(call.gate()).not.toBe('none');
    await call.words('No.');
    expect(call.gate()).toBe('none');
    call.expectNothing('the no');
  });
});
