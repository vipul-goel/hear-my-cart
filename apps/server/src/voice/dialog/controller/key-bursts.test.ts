import type { Sku } from '@hear-my-cart/contracts';
import { afterEach, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import { codePrompt } from '../../templates/pairing/index.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { ANSWER_KEYS, draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type { DtmfKey } from '../../twilio/types.js';
import {
  draftEndedText,
  draftRefusalText,
  keyResultText,
  statusSentence,
  withdrawalEndedText,
} from '../draft/spoken.js';
import type { WaitingSubject } from '../draft/waiting.js';
import {
  BILL_UNAVAILABLE,
  MENU_LEFT,
  NO_ITEMS,
  actionLine,
  quantityPrompt,
  quantityRangePrompt,
  type ItemLead,
} from '../guided/index.js';
import { SPOKEN_HELP, helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { REMOVAL } from '../resolve/relative.js';
import { recoveryText, refusalText } from '../resolve/spoken.js';
import type { CallMode, KeypadContext, Resolution } from '../types.js';
import { estimatedSpeakingMs, notUnderstoodAtWelcome } from '../welcome/index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  answerArrives,
  askQuantity,
  chooseCoffee,
  coalesceMs,
  cutIn,
  draftRemoval,
  feedLossLine,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  openMenu,
  pendingOf,
  pressKey,
  pressKeys,
  repromptLine,
  saidWithin,
  sendRemoval,
  stageOf,
  stopReplays,
  stoppedLine,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { readyRefused, statusNow } from './menu-repeat-support.js';
import {
  WELCOME_SILENCE_MS,
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';
import {
  CONNECTED,
  REVIEW_TOTAL_WAITS,
  SOLO_NOT_STARTED,
  SOLO_STARTED,
  keypadMenuSpeech,
  linkedLine,
  noActionWords,
} from './words.js';

/*
 * Keys and speech that arrive before the call has sent the lines of the inputs before them
 * (docs/FEATURES.md, sections 6.1, 6.2, 6.4 and 6.6). A line that names a key is said only if what
 * it says still holds when it is sent:
 *
 * - Help, by 0 or asked for in speech, the keys asked for in speech, and a repeat, each asked for
 *   in the linked call with nothing waiting for a key, are not said once the call has entered
 *   another context: the item list by the hash key, the offer to withdraw by 6, or the readback of
 *   a spoken change. In the linked call they are said, and the keys word what star does by
 *   whether speech is paused as they are sent. Help asked for in speech says what the caller can
 *   say, and the keys instead once speech is paused as it is sent.
 * - 7 in the linked call, and a repeat asked for in speech with nothing waiting for a key, get no
 *   line at all while a line queued before them at the answer priority, for an earlier input or the
 *   welcome, has not been sent: neither the last answer again nor "There is nothing to repeat yet."
 *   The lines queued before them are said as they would be. The help dialog is still asked to
 *   repeat, so an outcome that the caller cut into, kept to be said again, is said at once, before
 *   those lines. The welcome and the solo start line carry the call's disclosure and are never
 *   withdrawn, so they are said even once the call has moved to the keypad menu, without their
 *   sentences that name keys once the call has left the place those keys act in.
 * - While a confirmation waits for its key, the line for a key the consent gate took without acting
 *   on it (a key while the reading is in flight, or once the replays have stopped) is not said if
 *   the gate starts a later reading of that confirmation before the line is sent: for a 7, or as a
 *   re-prompt when the call cannot tell whether the reading in flight finished. A 1 that did not
 *   count because words of the caller were open has the gate say so and read the confirmation again,
 *   both once, whatever key follows it at once. Once that reading is heard to the end, each key it
 *   names does what it says.
 * - The prompt for a key with no action is not said once the call has left the context it was
 *   queued in (the linked call, the item list, the action menu or the welcome). The 10 seconds
 *   between two such prompts are then counted as if it had never been queued.
 * - The keypad menu's lines (an item, the action menu, the quantity prompt, the range prompt, and
 *   the menu's keys said in answer to speech) are not said once the menu has moved from the place
 *   they were queued for: another item, another menu, a readback, or the linked call. The quantity
 *   prompt said again keeps its place. The lines that close the menu are said, unless the step of
 *   the menu that queued them failed: no line that a failed step queued is said, and the call is
 *   back in the linked call (key-lines-faults.test.ts).
 * - An item line that would say that the list went back to the first item, or that the item left
 *   the bill, says the item plainly when the menu line before it was not said either.
 * - The welcome's choices, and its lines for speech and for a key with no action, are not said once
 *   a mode is taken up. The welcome itself and the reason a mode could not be taken up are always
 *   said, the welcome without its two sentences of choices if a mode was taken up before it was
 *   sent.
 * - The line that the review total waits, the recovery prompt, the line after two questions back,
 *   the refusal of an unsupported request and the two lines that a request is already open (said
 *   in place of a question back, and the draft dialog's refusal of a change) are not said once the
 *   keypad menu is opened; otherwise they are worded as they are sent. While a confirmation waits,
 *   each of these lines but the first is followed by its question read again, so the hash key opens
 *   no menu then.
 * - Nothing is logged as sent for a line that is not said, and no line is dropped as empty: after
 *   every test, each call made here is checked for both.
 *
 * Each test gives its inputs with nothing run between them: no timer of the call runs, so no line
 * queued for the first input has been sent when the next one arrives. Speech the model would
 * answer goes to a test resolver, whose answer is acted on before the next input, still with no
 * timer run, unless the test says that the next input comes while the words are still being worked
 * out. A test may change what the playback tracker answers between two inputs, which runs nothing
 * of the call. Each test then checks the whole list of lines sent, built from the exported words
 * and templates. The calls are those of the conversation tests: instant coffee (two packets), rice,
 * bread and tea (one each) on the bill.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const records = h.capture.records();
    const empty = records.filter((record) => record.event === 'speechRenderEmpty');
    expect(empty, 'lines dropped as empty').toEqual([]);
    const logged = records.filter((record) => record.event === 'speechSent');
    expect(logged.length, 'lines logged as sent, one for each line sent').toBe(h.said().length);
  }
});

/** Keeps the call for the checks after the test. */
function followed(h: ConversationHarness): ConversationHarness {
  callsOfThisTest.push(h);
  return h;
}

/** A new call once the welcome has been sent: unpaired, or with facades linked to a lane. */
async function newCall(start: 'unpaired' | 'linked' = 'unpaired'): Promise<ConversationHarness> {
  const h = followed(conversationHarness({ start }));
  await h.settle();
  expect(h.fresh(), 'the welcome').toEqual([welcome()]);
  return h;
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/** The linked call of a solo demo (1 at the welcome) or of a staffed checkout (2 at the welcome). */
async function linkedCall(mode: CallMode): Promise<Call> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h: followed(h), resolver, mode };
}

/** The same call with a request open: the removal of instant coffee, sent and not yet approved. */
async function requestOpenCall(mode: CallMode): Promise<Call> {
  const c = await linkedCall(mode);
  await sendRemoval(c.h);
  return c;
}

/** A staffed call whose draft or offer to withdraw waits for its key, once its replays stopped. */
async function stoppedCall(subject: WaitingSubject): Promise<Call> {
  const c = await linkedCall('staffed');
  if (subject === 'draft') {
    const facts = await draftRemoval(c.h);
    await stopReplays(c.h, () => draftReadback(facts));
  } else {
    await sendRemoval(c.h);
    await offerWithdrawal(c.h);
    const item = lineOf(c.h, COFFEE).item;
    await stopReplays(c.h, () => withdrawOffer(item));
  }
  return c;
}

/** Lets the call's timers run: every line sent for the inputs given since the last check. */
async function heard(h: ConversationHarness): Promise<string[]> {
  await h.settle();
  return h.fresh();
}

/**
 * A new call whose speech goes to a test resolver: before anything is sent, or once the welcome
 * has been sent. Words that come before the first line of the demo is sent are used.
 */
async function newCallHeard(welcomeSent: boolean): Promise<Pick<Call, 'h' | 'resolver'>> {
  const resolver = wordsResolver();
  const h = followed(
    conversationHarness({
      parts: (real) => ({ ...real, resolver }),
      spokenOnBasket: true,
    }),
  );
  if (welcomeSent) {
    await h.settle();
    expect(h.fresh(), 'the welcome').toEqual([welcome()]);
  }
  return { h, resolver };
}

/**
 * A staffed call whose playback tracker can stop knowing whether any line finished, as on a live
 * call, and know again: in between it answers that it cannot tell.
 */
async function trackedCall(): Promise<{
  readonly h: ConversationHarness;
  readonly loseTrack: () => void;
  readonly regainTrack: () => void;
}> {
  let lost = false;
  const h = await staffedCall({
    track: (scripted) => ({
      ...scripted,
      answer: (id) => (lost ? 'unknown' : scripted.answer(id)),
    }),
  });
  return {
    h: followed(h),
    loseTrack: () => {
      lost = true;
    },
    regainTrack: () => {
      lost = false;
    },
  };
}

/** Brings a staffed call to what waits for its key, while it is being read. */
async function readingNow(h: ConversationHarness, subject: WaitingSubject): Promise<void> {
  if (subject === 'draft') {
    await draftRemoval(h);
    return;
  }
  await sendRemoval(h);
  await offerWithdrawal(h);
}

/**
 * The caller says words that the resolver answers with `resolution`, and the answer is acted on.
 * No timer runs, so nothing queued for it has been sent.
 */
async function says(
  c: Pick<Call, 'h' | 'resolver'>,
  resolution: Resolution,
  words = 'Can you help me with this?',
): Promise<void> {
  c.resolver.next = resolution;
  c.h.speak(words);
  await answerArrives();
}

/**
 * The lane announces that it ended the call's link, and with it any confirmation pending: the call
 * says the words to pair again and ends. The announcement is delivered alone, so the link is kept.
 */
function laneEnds(h: ConversationHarness): void {
  h.fakes.pairing.deliver({
    kind: 'announcement',
    announcement: { kind: 'laneEnded', reason: 'laneCancelled' },
  });
}

/** The log records of every line sent so far. */
function sentRecords(h: ConversationHarness): Record<string, unknown>[] {
  return h.capture.records().filter((record) => record.event === 'speechSent');
}

/**
 * Gives `input` at the moment the welcome's silence runs out, `silenceMs` from now: the choices are
 * queued for the silence, and the input comes before they are sent. A timer set for the same moment
 * after the silence's own runs between the two.
 */
async function atTheSilence(
  h: ConversationHarness,
  silenceMs: number,
  input: () => void,
): Promise<void> {
  let given = false;
  h.scheduler.schedule(silenceMs, () => {
    given = true;
    input();
  });
  await h.settle(silenceMs);
  expect(given, 'the input was given as the silence ran out').toBe(true);
}

/* ------------------------------------------------------------------------------------------ *
 * What the caller says, and the words the call says
 * ------------------------------------------------------------------------------------------ */

const MODES: readonly CallMode[] = ['solo', 'staffed'];

const HELP: Resolution = Object.freeze({ kind: 'help' });
const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });
const TIMED_OUT: Resolution = Object.freeze({ kind: 'recover', reason: 'timeout' });
const TWO_QUESTIONS_BACK: Resolution = Object.freeze({
  kind: 'recover',
  reason: 'clarificationLimit',
});
const UNSUPPORTED: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unsupported',
  item: null,
});

/** "Remove the instant coffee.": a spoken change, as the resolver hands it back. */
function spokenRemoval(h: ConversationHarness): Resolution {
  return { kind: 'change', change: { lineId: lineOf(h, COFFEE).lineId, proposal: REMOVAL } };
}

/** "How many should remain?": a question back that belongs to a change. */
function howManyRemain(item: SpokenItem): Resolution {
  return { kind: 'clarify', question: { kind: 'howManyRemain', item } };
}

/**
 * Help asked for in speech: by a sentence the call settles itself, for which the model is not
 * asked, and in words that only the model reads.
 */
const SPOKEN_HELPS: readonly {
  readonly how: string;
  readonly resolution: Resolution;
  readonly words: string;
}[] = [
  { how: '"Help.", which the call settles itself', resolution: UNSUPPORTED, words: 'Help.' },
  { how: 'help as the model reads it', resolution: HELP, words: 'What are my options here?' },
];

/** The keys of the linked call, as 0 gives them. */
function linkedHelp(mode: CallMode, paused = false): string {
  return helpWords(keypad.table('linked', mode), paused);
}

/** The first line of the linked call: the solo start line, or "Connected.". */
function firstLine(mode: CallMode): string {
  return mode === 'solo' ? SOLO_STARTED : CONNECTED;
}

/** The prompt for a key with no action in a context. */
function noActionIn(context: KeypadContext, mode: CallMode | null = 'staffed'): string {
  return noActionWords(keypad.table(context, mode));
}

/** The keypad menu's answer to speech in one of its contexts, on a staffed call. */
function menuKeys(context: KeypadContext): string {
  return keypadMenuSpeech(keypad.table(context, 'staffed'), false);
}

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** The readback of the draft the call holds now. */
function readbackNow(h: ConversationHarness, ending?: typeof ANSWER_KEYS): string {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  return draftReadback(facts, ending);
}

/**
 * What the gate reads for what waits for its key: the readback of the draft, or the offer, with its
 * keys when that ending is given.
 */
function readingOf(
  h: ConversationHarness,
  subject: WaitingSubject,
  ending?: typeof ANSWER_KEYS,
): string {
  return subject === 'draft'
    ? readbackNow(h, ending)
    : withdrawOffer(lineOf(h, COFFEE).item, ending);
}

/** The answer to 3: the total of the bill now. */
function totalNow(h: ConversationHarness): string {
  return queryAnswer(h.fakes.query.view(), { field: 'total' });
}

/** The status of the open request, then the offer to withdraw it. */
function statusThenOffer(h: ConversationHarness): string[] {
  return [
    requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
    withdrawOffer(lineOf(h, COFFEE).item),
  ];
}

/** That the quantity entered is the one on the bill already. */
function noChange(h: ConversationHarness): string {
  return draftRefusalText(h.fakes.query.view(), 'noChange', lineOf(h, COFFEE).item);
}

/** The quantity of instant coffee on the bill, then the hash key. */
function quantityOnBill(h: ConversationHarness): string {
  return `${String(lineOf(h, COFFEE).quantity)}#`;
}

/** That a request is already open, as said in answer to speech: the status is asked for in words. */
function requestOpenLine(h: ConversationHarness, item: SpokenItem | null): string {
  return statusSentence(draftRefusalText(h.fakes.query.view(), 'requestOpen', item), 'words');
}

/* ------------------------------------------------------------------------------------------ *
 * Bursts: several keys at once
 * ------------------------------------------------------------------------------------------ */

it("[T12][F03][F04] solo call: 0, the hash key, 1 and 2 at once get only the removal's readback, which names the item", async () => {
  const { h } = await linkedCall('solo');
  const item = lineOf(h, COFFEE).item;
  h.press('0#12');
  const said = await heard(h);
  // The readback's confirmation context: open conversation, with the draft waiting for its key.
  expect(h.inputMode(), 'the input mode').toBe('conversation');
  expect(pendingOf(h).subject.kind, 'what waits for its key').toBe('draft');
  expect(stageOf(h), 'its state').toBe('reading');
  expect(said, 'the lines sent').toEqual([readbackNow(h)]);
  expect(said[0]?.toLowerCase(), 'the readback').toContain(item.spokenName.toLowerCase());
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F03][F04] solo call: 0 and the hash key at once get only the item line, with the opened lead', async () => {
  const { h } = await linkedCall('solo');
  h.press('0#');
  const said = await heard(h);
  // The item list: a menu, with nothing waiting for a key.
  expect(h.inputMode(), 'the input mode').toBe('menu');
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(said, 'the lines sent').toEqual([opened(h)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F03][F04] solo call: 1 and the hash key at once get only the item line; 5 in the item list then gets the prompt to leave the menu with 0', async () => {
  const { h } = await linkedCall('solo');
  h.press('1#');
  const said = await heard(h);
  expect(h.inputMode(), 'the input mode').toBe('menu');
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(said, 'the lines sent').toEqual([opened(h)]);
  expect(await pressKey(h, '5'), 'a key with no action').toEqual([
    noActionIn('guidedItems', 'solo'),
  ]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F01] welcome: 0 and 1 at once get only the solo start line', async () => {
  const h = await newCall();
  h.press('01');
  const said = await heard(h);
  // The linked call: open conversation, and the welcome's silence no longer runs.
  expect(h.inputMode(), 'the input mode').toBe('conversation');
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(said, 'the lines sent').toEqual([SOLO_STARTED]);
  expect(await saidWithin(h, AFTER_MS + WELCOME_SILENCE_MS)).toEqual([]);
});

it('[F04] staffed call: the hash key, 1 and 1 at once get only the quantity prompt', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#11');
  const said = await heard(h);
  // The quantity entry: every key goes to the entry.
  expect(h.inputMode(), 'the input mode').toBe('quantityDigits');
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(said, 'the lines sent').toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/* Each key that a line left by a burst names does what the line says, in a call of its own. */

for (const key of ['1', '2', '7'] as const) {
  const does = { '1': 'sends the request', '2': 'cancels it', '7': 'has it read again' }[key];
  it(`[T06][F04] solo call, after 0, the hash key, 1 and 2 at once: once the readback is heard to the end, ${key} ${does}, as it says`, async () => {
    const { h } = await linkedCall('solo');
    const item = lineOf(h, COFFEE).item;
    h.press('0#12');
    const readback = readbackNow(h);
    expect(await heard(h), 'the lines sent').toContain(readback);
    await hearToTheEnd(h);
    const said = [...(await pressKey(h, key)), ...(await saidWithin(h, coalesceMs(h)))];
    if (key === '1') {
      const sent = h.fakes.request.open();
      expect(sent, 'the request sent').not.toBeNull();
      expect(said).toEqual([requestStatusAnswer(sent, h.fakes.query.view())]);
    } else if (key === '2') {
      expect(said).toEqual([draftEndedText('cancelled', item)]);
      expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      expect(h.fakes.request.open(), 'the request sent').toBeNull();
    } else {
      expect(said).toEqual([readback]);
      expect(stageOf(h), 'the readback is being read again').toBe('reading');
    }
  });
}

for (const first of ['0', '1'] as const) {
  const probes: readonly {
    readonly key: DtmfKey;
    readonly does: string;
    readonly words: (h: ConversationHarness) => string[];
    readonly mode: 'menu' | 'conversation';
  }[] = [
    {
      key: '1',
      does: 'chooses the item',
      words: (h) => [actionLine(lineOf(h, COFFEE).item)],
      mode: 'menu',
    },
    {
      key: '2',
      does: 'moves to the next item',
      words: (h) => [itemLineOf(h, 'plain', RICE)],
      mode: 'menu',
    },
    { key: '0', does: 'leaves the menu', words: () => [MENU_LEFT], mode: 'conversation' },
  ];
  for (const probe of probes) {
    it(`[F04] solo call, after ${first} and the hash key at once: ${probe.key} ${probe.does}, as the item line says`, async () => {
      const { h } = await linkedCall('solo');
      h.press(`${first}#`);
      expect(await heard(h), 'the lines sent').toContain(opened(h));
      expect(await pressKey(h, probe.key)).toEqual(probe.words(h));
      expect(h.inputMode(), 'the input mode').toBe(probe.mode);
    });
  }
}

it('[T12][F01][F03] welcome, after 0 and 1 at once: 0 gives help, as the solo start line says', async () => {
  const h = await newCall();
  h.press('01');
  expect(await heard(h), 'the lines sent').toContain(SOLO_STARTED);
  expect(await pressKey(h, '0')).toEqual([linkedHelp('solo')]);
});

it('[F04] staffed call, after the hash key, 1 and 1 at once: one, then the hash key, is read back, as the quantity prompt says', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#11');
  expect(await heard(h), 'the lines sent').toContain(quantityPrompt(lineOf(h, COFFEE).item));
  const said = await pressKeys(h, '1#');
  expect(said).toEqual([readbackNow(h)]);
  expect(pendingOf(h).subject.kind, 'what waits for its key').toBe('draft');
});

it('[F04] staffed call, after the hash key, 1 and 1 at once: the hash key alone gets the quantity prompt again', async () => {
  const { h } = await linkedCall('staffed');
  const prompt = quantityPrompt(lineOf(h, COFFEE).item);
  h.press('#11');
  expect(await heard(h), 'the lines sent').toContain(prompt);
  expect(await pressKey(h, '#')).toEqual([prompt]);
  expect(h.inputMode(), 'the input mode').toBe('quantityDigits');
});

/* ------------------------------------------------------------------------------------------ *
 * Help and a repeat in the linked call, then an input before they are sent
 * ------------------------------------------------------------------------------------------ */

it('[T12][F03] staffed call: 0, then the hash key before help is sent: only the item line', async () => {
  const { h } = await linkedCall('staffed');
  h.press('0#');
  expect(await heard(h)).toEqual([opened(h)]);
});

it('[T12][F03] staffed call: the keys asked for in speech, then the hash key before they are sent: only the item line', async () => {
  const c = await linkedCall('staffed');
  await says(c, UNSUPPORTED, 'What can I press?');
  c.h.press('#');
  expect(await heard(c.h)).toEqual([opened(c.h)]);
});

it.each(SPOKEN_HELPS)(
  '[T12][F03] staffed call: $how, then the hash key before help is sent: only the item line',
  async ({ resolution, words }) => {
    const c = await linkedCall('staffed');
    await says(c, resolution, words);
    c.h.press('#');
    expect(await heard(c.h)).toEqual([opened(c.h)]);
  },
);

it('[T12][F03] staffed call with a request open: 0, then 6 before help is sent: only the status and the offer to withdraw', async () => {
  const { h } = await requestOpenCall('staffed');
  h.press('06');
  expect(await heard(h)).toEqual(statusThenOffer(h));
  expect(pendingOf(h).subject.kind, 'what waits for its key').toBe('withdrawal');
});

it('[T12][F03] staffed call with a request open: the keys asked for in speech, then 6 before they are sent: only the status and the offer to withdraw', async () => {
  const c = await requestOpenCall('staffed');
  await says(c, UNSUPPORTED, 'What can I press?');
  c.h.press('6');
  expect(await heard(c.h)).toEqual(statusThenOffer(c.h));
});

it.each(SPOKEN_HELPS)(
  '[T12][F03] staffed call with a request open: $how, then 6 before help is sent: only the status and the offer to withdraw',
  async ({ resolution, words }) => {
    const c = await requestOpenCall('staffed');
    await says(c, resolution, words);
    c.h.press('6');
    expect(await heard(c.h)).toEqual(statusThenOffer(c.h));
    expect(pendingOf(c.h).subject.kind, 'what waits for its key').toBe('withdrawal');
  },
);

it('[T12][F03] staffed call: 0, then a spoken change before help is sent: only the readback', async () => {
  const c = await linkedCall('staffed');
  c.h.press('0');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
  expect(pendingOf(c.h).subject.kind, 'what waits for its key').toBe('draft');
});

it('[T12][F03] staffed call: the keys asked for in speech, then a spoken change before they are sent: only the readback', async () => {
  const c = await linkedCall('staffed');
  await says(c, UNSUPPORTED, 'What can I press?');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
});

it.each(SPOKEN_HELPS)(
  '[T12][F03] staffed call: $how, then a spoken change before help is sent: only the readback',
  async ({ resolution, words }) => {
    const c = await linkedCall('staffed');
    await says(c, resolution, words);
    await says(c, spokenRemoval(c.h), 'Remove the coffee.');
    expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
    expect(pendingOf(c.h).subject.kind, 'what waits for its key').toBe('draft');
  },
);

it('[T12][F03] staffed call: 7, then the hash key before the repeat is sent: only the item line', async () => {
  const { h } = await linkedCall('staffed');
  h.press('7#');
  expect(await heard(h)).toEqual([opened(h)]);
});

it('[T12][F03] staffed call: a spoken repeat, then the hash key before it is sent: only the item line', async () => {
  const c = await linkedCall('staffed');
  await says(c, REPEAT, 'Say that again.');
  c.h.press('#');
  expect(await heard(c.h)).toEqual([opened(c.h)]);
});

it('[T12][F03] staffed call with a request open: 7, then 6 before the repeat is sent: only the status and the offer to withdraw', async () => {
  const { h } = await requestOpenCall('staffed');
  h.press('76');
  expect(await heard(h)).toEqual(statusThenOffer(h));
});

it('[T12][F03] staffed call with a request open: a spoken repeat, then 6 before it is sent: only the status and the offer to withdraw', async () => {
  const c = await requestOpenCall('staffed');
  await says(c, REPEAT, 'Say that again.');
  c.h.press('6');
  expect(await heard(c.h)).toEqual(statusThenOffer(c.h));
});

/* After the status of the request, the repeat above is that status. Once why the cashier's Ready was
 * refused has been said after it, the repeat is the last answer again, "Connected.". */

it("[T12][F03] staffed call with a request open and the cashier's Ready refused for it: 7, then 6 before the last answer is sent again: only the status and the offer to withdraw", async () => {
  const { h } = await requestOpenCall('staffed');
  await readyRefused(h);
  h.press('76');
  expect(await heard(h)).toEqual(statusThenOffer(h));
});

it("[T12][F03] staffed call with a request open and the cashier's Ready refused for it: a spoken repeat, then 6 before the last answer is sent again: only the status and the offer to withdraw", async () => {
  const c = await requestOpenCall('staffed');
  await readyRefused(c.h);
  await says(c, REPEAT, 'Say that again.');
  c.h.press('6');
  expect(await heard(c.h)).toEqual(statusThenOffer(c.h));
});

it('[T12][F03] staffed call: 7, then a spoken change before the repeat is sent: only the readback', async () => {
  const c = await linkedCall('staffed');
  c.h.press('7');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
});

it('[T12][F03] staffed call: a spoken repeat, then a spoken change before it is sent: only the readback', async () => {
  const c = await linkedCall('staffed');
  await says(c, REPEAT, 'Say that again.');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
});

for (const mode of MODES) {
  const at = `${mode} call`;

  it(`[T12][F03] ${at}: 0, then star before help is sent: help, worded as speech is paused, then the pause message`, async () => {
    const { h } = await linkedCall(mode);
    h.press('0*');
    expect(await heard(h)).toEqual([linkedHelp(mode, true), SPEECH_PAUSED]);
  });

  it(`[T12][F03] ${at}: the keys asked for in speech, then star before they are sent: the keys, worded as speech is paused, then the pause message`, async () => {
    const c = await linkedCall(mode);
    await says(c, UNSUPPORTED, 'What can I press?');
    c.h.press('*');
    expect(await heard(c.h)).toEqual([linkedHelp(mode, true), SPEECH_PAUSED]);
  });

  it.each(SPOKEN_HELPS)(
    `[T12][F03] ${at}: $how, then star before help is sent: nothing said would be taken up any more, so help is the keys, worded as speech is paused, then the pause message`,
    async ({ resolution, words }) => {
      const c = await linkedCall(mode);
      await says(c, resolution, words);
      c.h.press('*');
      expect(await heard(c.h)).toEqual([linkedHelp(mode, true), SPEECH_PAUSED]);
    },
  );

  it.each(SPOKEN_HELPS)(
    `[T12][F03] ${at}: $how, and no input before help is sent: what the caller can say, with no key, once`,
    async ({ resolution, words }) => {
      const c = await linkedCall(mode);
      await says(c, resolution, words);
      expect(await heard(c.h)).toEqual([mode === 'solo' ? SPOKEN_HELP.solo : SPOKEN_HELP.staffed]);
    },
  );

  it(`[T12][F03] ${at}, paused: 0, then star before help is sent: help, worded as speech is on, then the line that it is on again`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
    h.press('0*');
    expect(await heard(h)).toEqual([linkedHelp(mode, false), SPEECH_RESUMED]);
  });

  it(`[T12][F03] ${at}: 7, then star before the repeat is sent: the first line again, without its sentence about what to ask, as speech is paused when it is sent, then the pause message`, async () => {
    const { h } = await linkedCall(mode);
    h.press('7*');
    expect(await heard(h)).toEqual([linkedLine(mode, false), SPEECH_PAUSED]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * 7 and a spoken repeat while a line queued before them waits to be sent
 * ------------------------------------------------------------------------------------------ */

it("[T12][F01][F03] a new call: 1, 7 and the hash key before anything is sent: the welcome and the solo start line, which carry the call's disclosure, are never withdrawn and are said though the call has moved to the keypad menu; 7 gets no line while they wait; then the item line", async () => {
  const h = followed(conversationHarness());
  h.press('17#');
  expect(await heard(h)).toEqual([
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call.',
    'This is a solo demo, and the cashier is simulated.',
    opened(h),
  ]);
});

for (const mode of MODES) {
  const key = mode === 'solo' ? '1' : '2';
  const at = mode === 'solo' ? 'welcome sent' : 'welcome of a call linked to its lane, sent';
  const first = mode === 'solo' ? 'the solo start line' : '"Connected."';

  it(`[T12][F01][F03] ${at}: ${key} and 7 at once get only ${first}, not the welcome again; 7 alone, once that line is sent, says it again`, async () => {
    const h = await newCall(mode === 'solo' ? 'unpaired' : 'linked');
    h.press(`${key}7`);
    expect(await heard(h), 'the lines sent').toEqual([firstLine(mode)]);
    expect(await pressKey(h, '7'), '7 alone').toEqual([firstLine(mode)]);
  });
}

it('[T12][F01][F03] a new call: 1, then a spoken repeat before anything is sent: the welcome and the solo start line, and no line that there is nothing to repeat yet', async () => {
  const c = await newCallHeard(false);
  c.h.press('1');
  await says(c, REPEAT, 'Say that again.');
  expect(await heard(c.h)).toEqual([
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call.',
    SOLO_STARTED,
  ]);
});

it('[T12][F01][F03] welcome sent: 1, then a spoken repeat before the solo start line is sent: only the solo start line, not the welcome again', async () => {
  const c = await newCallHeard(true);
  c.h.press('1');
  await says(c, REPEAT, 'Say that again.');
  expect(await heard(c.h)).toEqual([SOLO_STARTED]);
});

for (const mode of MODES) {
  const at = `${mode} call`;

  it(`[T12][F03] ${at}: 3 and 7 at once get only the total, not the first line again`, async () => {
    const { h } = await linkedCall(mode);
    h.press('37');
    expect(await heard(h)).toEqual([totalNow(h)]);
  });

  it(`[T12][F03] ${at}: 3, then a spoken repeat before the total is sent: only the total, not the first line again`, async () => {
    const c = await linkedCall(mode);
    c.h.press('3');
    await says(c, REPEAT, 'Say that again.');
    expect(await heard(c.h)).toEqual([totalNow(c.h)]);
  });

  it(`[T12][F03] ${at}, paused, with help said: star and 7 at once get only the line that speech is on again, not help again`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
    expect(await pressKey(h, '0'), 'help while speech is paused').toEqual([linkedHelp(mode, true)]);
    h.press('*7');
    expect(await heard(h)).toEqual([SPEECH_RESUMED]);
  });
}

it('[T12][F03][F04] item list, its item line sent: 0 and 7 at once get only the line that the menu was left, not the item line again', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('07');
  expect(await heard(h)).toEqual([MENU_LEFT]);
});

it('[T06][T12][F03][F04] staffed call, the readback of a removal chosen in the action menu being read: 2 and 7 at once get only the line that the request was cancelled, not the action line again', async () => {
  const { h } = await linkedCall('staffed');
  await draftRemoval(h);
  const item = lineOf(h, COFFEE).item;
  h.press('27');
  const said = await heard(h);
  // 2 cancels the draft while it is still being read: nothing is sent.
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(h.fakes.request.open(), 'the request sent').toBeNull();
  expect(said, 'the lines sent').toEqual([draftEndedText('cancelled', item)]);
});

it('[T12][F03] staffed call, with a removal sent from the keypad menu and its status said: 3 and 7 at once get only the total, not the action line again', async () => {
  const { h } = await requestOpenCall('staffed');
  h.press('37');
  expect(await heard(h)).toEqual([totalNow(h)]);
});

/**
 * A staffed call with a request open and help said as its last answer; then a new status of the
 * request, said as an outcome, which the caller cuts into before it finishes: it is kept to be
 * said again. Nothing is said for the cut, and the quiet window after it has not run out, so the
 * outcome is not said again yet.
 */
async function outcomeKeptCall(): Promise<Call & { readonly outcome: string }> {
  const c = await requestOpenCall('staffed');
  const { h } = c;
  expect(await pressKey(h, '0'), 'help, the last answer').toEqual([linkedHelp('staffed')]);
  const open = h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  h.fakes.requests.update(open.requestId, { status: 'DELIVERED' });
  const outcome = requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());
  expect(await heard(h), 'the outcome').toEqual([outcome]);
  h.interrupt();
  expect(await heard(h), 'what is said for the cut').toEqual([]);
  return { ...c, outcome };
}

it('[T12][F03][F08] staffed call, an outcome cut into and kept to be said again: 3 and 7 at once get the outcome, then the total, and no line of its own for the 7, though the help dialog is asked to repeat; nothing is said after them', async () => {
  const { h, outcome } = await outcomeKeptCall();
  h.freshCalls();
  h.press('37');
  // Sent at once, before the quiet window after the cut runs out, as 7 has the outcome said: before
  // the total, which was queued first, since an outcome goes before an answer.
  expect(await heard(h), 'the lines sent').toEqual([outcome, totalNow(h)]);
  expect(h.freshCalls(), 'the dialog modules the keys reached').toEqual(['help.repeat']);
  expect(await saidWithin(h, AFTER_MS), 'the lines sent after them').toEqual([]);
});

it('[T12][F03][F08] staffed call, an outcome cut into and kept to be said again: 3, then a spoken repeat before the total is sent: the outcome, then the total, and no line of its own for the repeat, though the help dialog is asked to repeat; nothing is said after them', async () => {
  const c = await outcomeKeptCall();
  c.h.freshCalls();
  c.h.press('3');
  await says(c, REPEAT, 'Say that again.');
  expect(await heard(c.h), 'the lines sent').toEqual([c.outcome, totalNow(c.h)]);
  // "Say that again." is on the closed list, so the words are settled without the resolver.
  expect(c.h.freshCalls(), 'the dialog modules the inputs reached').toEqual(['help.repeat']);
  expect(await saidWithin(c.h, AFTER_MS), 'the lines sent after them').toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The prompt for a key with no action, then an input before it is sent
 * ------------------------------------------------------------------------------------------ */

it('[T12][F03] staffed call: 1, then the hash key before its prompt is sent: only the item line', async () => {
  const { h } = await linkedCall('staffed');
  h.press('1#');
  expect(await heard(h)).toEqual([opened(h)]);
});

it('[T12][F03] staffed call with a request open: 1, then 6 before its prompt is sent: only the status and the offer to withdraw', async () => {
  const { h } = await requestOpenCall('staffed');
  h.press('16');
  expect(await heard(h)).toEqual(statusThenOffer(h));
});

it('[T12][F03] staffed call: 1, then a spoken change before its prompt is sent: only the readback', async () => {
  const c = await linkedCall('staffed');
  c.h.press('1');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  expect(await heard(c.h)).toEqual([readbackNow(c.h)]);
});

for (const mode of MODES) {
  it(`[T12][F03] ${mode} call: 1, then star before its prompt is sent: the prompt, then the pause message`, async () => {
    const { h } = await linkedCall(mode);
    h.press('1*');
    expect(await heard(h)).toEqual([noActionIn('linked', mode), SPEECH_PAUSED]);
  });
}

it('[T12][F04] item list: 5, then 1 before its prompt is sent: only the action line', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('51');
  expect(await heard(h)).toEqual([actionLine(lineOf(h, COFFEE).item)]);
});

it('[T12][F04] item list: 5, then 0 before its prompt is sent: only the line that the menu was left', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('50');
  expect(await heard(h)).toEqual([MENU_LEFT]);
});

it('[T12][F04] item list: 5, then 2 before its prompt is sent: the prompt still holds in the item list, then the next item', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('52');
  expect(await heard(h)).toEqual([noActionIn('guidedItems'), itemLineOf(h, 'plain', RICE)]);
});

it("[T12][F04] item list: 5, then speech before its prompt is sent: the prompt, then the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('5');
  h.speak('Remove the coffee.');
  expect(await heard(h)).toEqual([noActionIn('guidedItems'), menuKeys('guidedItems')]);
});

it('[T12][F04] action menu: 7, then 0 before its prompt is sent: only the item line', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('70');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', COFFEE)]);
});

it('[T12][F04] action menu: 7, then 1 before its prompt is sent: only the quantity prompt', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('71');
  expect(await heard(h)).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
});

for (const key of ['2', '3', '4'] as const) {
  it(`[T12][F04] action menu: 7, then ${key} before its prompt is sent: only the readback`, async () => {
    const { h } = await linkedCall('staffed');
    await chooseCoffee(h);
    h.press(`7${key}`);
    expect(await heard(h)).toEqual([readbackNow(h)]);
  });
}

it("[T12][F04] action menu: 7, then speech before its prompt is sent: the prompt, then the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('7');
  h.speak('Remove it.');
  expect(await heard(h)).toEqual([noActionIn('guidedAction'), menuKeys('guidedAction')]);
});

it('[T12][F04] action menu: 7, then 5 before its prompt is sent: the prompt once, as the second key comes within 10 seconds', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('75');
  expect(await heard(h)).toEqual([noActionIn('guidedAction')]);
});

it('[T12][F01] welcome: 3, then 1 before its prompt is sent: only the solo start line', async () => {
  const h = await newCall();
  h.press('31');
  expect(await heard(h)).toEqual([SOLO_STARTED]);
});

it('[T12][F01] welcome of a call linked to its lane: 3, then 2 before its prompt is sent: only "Connected."', async () => {
  const h = await newCall('linked');
  h.press('32');
  expect(await heard(h)).toEqual([CONNECTED]);
});

it('[T12][F01] welcome: 3, then 0 before its prompt is sent: the prompt, then the choices', async () => {
  const h = await newCall();
  h.press('30');
  expect(await heard(h)).toEqual([noActionIn('welcome', null), welcomeChoices()]);
});

it('[T12][F01] welcome: 3, then speech before its prompt is sent: the prompt, then the line for speech', async () => {
  const h = await newCall();
  h.press('3');
  h.speak('What is my total?');
  expect(await heard(h)).toEqual([noActionIn('welcome', null), notUnderstoodAtWelcome()]);
});

it('[T12][F01] welcome: 3, then 2 on a new call before its prompt is sent: only the prompt for the code', async () => {
  const h = await newCall();
  h.press('32');
  expect(await heard(h)).toEqual([codePrompt()]);
});

it('[T12][F01] welcome of a call linked to its lane: 3, then 1 before its prompt is sent: the prompt, that the solo demo could not start, then the choices', async () => {
  const h = await newCall('linked');
  h.press('31');
  expect(await heard(h)).toEqual([noActionIn('welcome', null), SOLO_NOT_STARTED, welcomeChoices()]);
});

/* ------------------------------------------------------------------------------------------ *
 * The keypad menu's answer to speech, then a key before it is sent
 * ------------------------------------------------------------------------------------------ */

it("[F04] item list: speech, then 1 before the menu's keys are sent: only the action line", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.speak('Remove the coffee.');
  h.press('1');
  expect(await heard(h)).toEqual([actionLine(lineOf(h, COFFEE).item)]);
});

it("[F04] item list: speech, then 2 before the menu's keys are sent: only the next item", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.speak('Remove the coffee.');
  h.press('2');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', RICE)]);
});

it("[F04] item list: speech, then 0 before the menu's keys are sent: only the line that the menu was left", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.speak('Remove the coffee.');
  h.press('0');
  expect(await heard(h)).toEqual([MENU_LEFT]);
});

it("[T12][F04] item list: speech, then 5 before the menu's keys are sent: the menu's keys, then the prompt for a key with no action", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.speak('Remove the coffee.');
  h.press('5');
  expect(await heard(h)).toEqual([menuKeys('guidedItems'), noActionIn('guidedItems')]);
});

it("[F04] action menu: speech, then 0 before the menu's keys are sent: only the item line", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.speak('Remove it.');
  h.press('0');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', COFFEE)]);
});

it("[F04] action menu: speech, then 1 before the menu's keys are sent: only the quantity prompt", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.speak('Remove it.');
  h.press('1');
  expect(await heard(h)).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
});

for (const key of ['2', '3', '4'] as const) {
  it(`[F04] action menu: speech, then ${key} before the menu's keys are sent: only the readback`, async () => {
    const { h } = await linkedCall('staffed');
    await chooseCoffee(h);
    h.speak('Remove it.');
    h.press(key);
    expect(await heard(h)).toEqual([readbackNow(h)]);
  });
}

it("[T12][F04] action menu: speech, then 7 before the menu's keys are sent: the menu's keys, then the prompt for a key with no action", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.speak('Remove it.');
  h.press('7');
  expect(await heard(h)).toEqual([menuKeys('guidedAction'), noActionIn('guidedAction')]);
});

it("[F04] quantity entry: speech, then the hash key alone before the menu's keys are sent: the menu is where it was, so its keys, then the quantity prompt again", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.speak('Two.');
  h.press('#');
  expect(await heard(h)).toEqual([
    menuKeys('guidedQuantity'),
    quantityPrompt(lineOf(h, COFFEE).item),
  ]);
});

it("[F04] quantity entry: speech, then one hundred and the hash key before the menu's keys are sent: its keys, then the range prompt", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.speak('Two.');
  h.press('100#');
  expect(await heard(h)).toEqual([
    menuKeys('guidedQuantity'),
    quantityRangePrompt(lineOf(h, COFFEE).item),
  ]);
});

it("[F04] quantity entry: speech, then one and the hash key before the menu's keys are sent: only the readback", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.speak('Two.');
  h.press('1#');
  expect(await heard(h)).toEqual([readbackNow(h)]);
});

it("[F04] quantity entry: speech, then 0 and the hash key before the menu's keys are sent: only the readback of the removal", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.speak('Two.');
  h.press('0#');
  expect(await heard(h)).toEqual([readbackNow(h)]);
});

it("[F04] quantity entry: speech, then the quantity on the bill and the hash key before the menu's keys are sent: only that nothing would change", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.speak('Two.');
  h.press(quantityOnBill(h));
  expect(await heard(h)).toEqual([noChange(h)]);
});

/* ------------------------------------------------------------------------------------------ *
 * The keypad menu's lines, then a key before they are sent
 * ------------------------------------------------------------------------------------------ */

interface LeadCase {
  readonly lead: ItemLead;
  /** The item the line is for, and the item after it on the bill. */
  readonly at: Sku;
  readonly next: Sku;
  /** Brings a staffed call to the item list and queues the line; nothing is sent for it yet. */
  readonly queue: (h: ConversationHarness) => Promise<void>;
}

const LEAD_CASES: readonly LeadCase[] = [
  {
    lead: 'opened',
    at: COFFEE,
    next: RICE,
    queue: (h) => {
      h.press('#');
      return Promise.resolve();
    },
  },
  {
    lead: 'plain',
    at: RICE,
    next: BREAD,
    queue: async (h) => {
      await openMenu(h);
      h.press('2');
    },
  },
  {
    lead: 'wrapped',
    at: COFFEE,
    next: RICE,
    queue: async (h) => {
      await openMenu(h);
      for (const sku of [RICE, BREAD, TEA]) {
        expect(await pressKey(h, '2'), 'the next item').toEqual([itemLineOf(h, 'plain', sku)]);
      }
      h.press('2');
    },
  },
  {
    lead: 'gone',
    at: RICE,
    next: BREAD,
    queue: async (h) => {
      await openMenu(h);
      h.fakes.register.setQuantity(COFFEE, 0);
      await saidWithin(h, AFTER_MS);
      h.press('1');
    },
  },
];

for (const { lead, at, next, queue } of LEAD_CASES) {
  const line = `the item line with the ${lead} lead`;

  it(`[F04] item list, ${line}, then 1 before it is sent: only the action line`, async () => {
    const { h } = await linkedCall('staffed');
    await queue(h);
    h.press('1');
    expect(await heard(h)).toEqual([actionLine(lineOf(h, at).item)]);
  });

  it(`[F04] item list, ${line}, then 2 before it is sent: only the next item`, async () => {
    const { h } = await linkedCall('staffed');
    await queue(h);
    h.press('2');
    expect(await heard(h)).toEqual([itemLineOf(h, 'plain', next)]);
  });

  it(`[F04] item list, ${line}, then 0 before it is sent: only the line that the menu was left`, async () => {
    const { h } = await linkedCall('staffed');
    await queue(h);
    h.press('0');
    expect(await heard(h)).toEqual([MENU_LEFT]);
  });

  it(`[T12][F04] item list, ${line}, then 5 before it is sent: the line, then the prompt for a key with no action`, async () => {
    const { h } = await linkedCall('staffed');
    await queue(h);
    h.press('5');
    expect(await heard(h)).toEqual([itemLineOf(h, lead, at), noActionIn('guidedItems')]);
  });

  it(`[F04] item list, ${line}, then speech before it is sent: the line, then the menu's keys`, async () => {
    const { h } = await linkedCall('staffed');
    await queue(h);
    h.speak('Remove the coffee.');
    expect(await heard(h)).toEqual([itemLineOf(h, lead, at), menuKeys('guidedItems')]);
  });
}

it('[F04] action menu: 1 in the item list, then 0 before the action line is sent: only the item line', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('10');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', COFFEE)]);
});

it('[F04] action menu: 1 in the item list, then 1 before the action line is sent: only the quantity prompt', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('11');
  expect(await heard(h)).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
});

for (const key of ['2', '3', '4'] as const) {
  it(`[F04] action menu: 1 in the item list, then ${key} before the action line is sent: only the readback`, async () => {
    const { h } = await linkedCall('staffed');
    await openMenu(h);
    h.press(`1${key}`);
    expect(await heard(h)).toEqual([readbackNow(h)]);
  });
}

it('[T12][F04] action menu: 1 in the item list, then 7 before the action line is sent: the action line, then the prompt for a key with no action', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('17');
  expect(await heard(h)).toEqual([actionLine(lineOf(h, COFFEE).item), noActionIn('guidedAction')]);
});

it("[F04] action menu: 1 in the item list, then speech before the action line is sent: the action line, then the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('1');
  h.speak('Remove it.');
  expect(await heard(h)).toEqual([actionLine(lineOf(h, COFFEE).item), menuKeys('guidedAction')]);
});

it('[F04] quantity entry: 1 in the action menu, then the hash key alone before the quantity prompt is sent: the prompt said again keeps its place, so both are said', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  const prompt = quantityPrompt(lineOf(h, COFFEE).item);
  h.press('1#');
  expect(await heard(h)).toEqual([prompt, prompt]);
});

it('[F04] quantity entry: 1 in the action menu, then one hundred and the hash key before the quantity prompt is sent: the prompt, then the range prompt', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  const item = lineOf(h, COFFEE).item;
  h.press('1100#');
  expect(await heard(h)).toEqual([quantityPrompt(item), quantityRangePrompt(item)]);
});

it('[F04] quantity entry: 1 in the action menu, then one and the hash key before the quantity prompt is sent: only the readback', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('11#');
  expect(await heard(h)).toEqual([readbackNow(h)]);
});

it('[F04] quantity entry: 1 in the action menu, then 0 and the hash key before the quantity prompt is sent: only the readback of the removal', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('10#');
  expect(await heard(h)).toEqual([readbackNow(h)]);
});

it('[F04] quantity entry: 1 in the action menu, then the quantity on the bill and the hash key before the quantity prompt is sent: only that nothing would change', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press(`1${quantityOnBill(h)}`);
  expect(await heard(h)).toEqual([noChange(h)]);
});

it("[F04] quantity entry: 1 in the action menu, then speech before the quantity prompt is sent: the prompt, then the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('1');
  h.speak('Two.');
  expect(await heard(h)).toEqual([
    quantityPrompt(lineOf(h, COFFEE).item),
    menuKeys('guidedQuantity'),
  ]);
});

it('[F04] quantity entry: 1 in the action menu, then star before the quantity prompt is sent: the prompt, as star clears the entry without a word', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('1*');
  expect(await heard(h)).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
  expect(h.inputMode(), 'the input mode').toBe('quantityDigits');
});

it('[F04] quantity entry: one hundred and the hash key, then the hash key alone before the range prompt is sent: the range prompt, then the quantity prompt', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  const item = lineOf(h, COFFEE).item;
  h.press('100##');
  expect(await heard(h)).toEqual([quantityRangePrompt(item), quantityPrompt(item)]);
});

it('[F04] quantity entry: one hundred and the hash key, then one and the hash key before the range prompt is sent: only the readback', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.press('100#1#');
  expect(await heard(h)).toEqual([readbackNow(h)]);
});

it('[F04] quantity entry: one hundred and the hash key, then the quantity on the bill and the hash key before the range prompt is sent: only that nothing would change', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.press(`100#${quantityOnBill(h)}`);
  expect(await heard(h)).toEqual([noChange(h)]);
});

it("[F04] quantity entry: one hundred and the hash key, then speech before the range prompt is sent: the range prompt, then the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  h.press('100#');
  h.speak('Two.');
  expect(await heard(h)).toEqual([
    quantityRangePrompt(lineOf(h, COFFEE).item),
    menuKeys('guidedQuantity'),
  ]);
});

it('[F04] item list: 0, then the hash key before the line that the menu was left is sent: that line, then the item line', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('0#');
  expect(await heard(h)).toEqual([MENU_LEFT, opened(h)]);
});

it('[F04] item list: with the bill unreadable, 1, then the hash key before anything is sent: that the bill cannot be read, twice', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.fakes.register.setAvailability('stale');
  expect(await saidWithin(h, 0), 'what is said as the bill becomes unreadable').toEqual([
    feedLossLine(),
  ]);
  h.press('1#');
  expect(await heard(h)).toEqual([BILL_UNAVAILABLE, BILL_UNAVAILABLE]);
});

it('[F04] item list: with every item gone from the bill, 1, then the hash key before anything is sent: that there are no items, twice', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  for (const sku of [COFFEE, RICE, BREAD, TEA]) h.fakes.register.setQuantity(sku, 0);
  await saidWithin(h, AFTER_MS);
  h.press('1#');
  expect(await heard(h)).toEqual([NO_ITEMS, NO_ITEMS]);
});

/* ------------------------------------------------------------------------------------------ *
 * The welcome's lines, then an input before they are sent
 * ------------------------------------------------------------------------------------------ */

/** When the welcome's silence runs out on a new call, from the moment the welcome was sent. */
const FIRST_SILENCE_MS = estimatedSpeakingMs(welcome()) + WELCOME_SILENCE_MS;

it('[F01] welcome of a call linked to its lane: 0, then 2 before the choices are sent: only "Connected."', async () => {
  const h = await newCall('linked');
  h.press('02');
  expect(await heard(h)).toEqual([CONNECTED]);
});

it('[F01] welcome: 0, then 0 before the choices are sent: the choices, twice', async () => {
  const h = await newCall();
  h.press('00');
  expect(await heard(h)).toEqual([welcomeChoices(), welcomeChoices()]);
});

it('[T12][F01] welcome: 0, then 3 before the choices are sent: the choices, then the prompt for a key with no action', async () => {
  const h = await newCall();
  h.press('03');
  expect(await heard(h)).toEqual([welcomeChoices(), noActionIn('welcome', null)]);
});

it('[F01] welcome: 0, then speech before the choices are sent: the choices, then the line for speech', async () => {
  const h = await newCall();
  h.press('0');
  h.speak('What is my total?');
  expect(await heard(h)).toEqual([welcomeChoices(), notUnderstoodAtWelcome()]);
});

it('[F01] welcome: 0, then 2 on a new call before the choices are sent: only the prompt for the code', async () => {
  const h = await newCall();
  h.press('02');
  expect(await heard(h)).toEqual([codePrompt()]);
});

it('[F01] welcome of a call linked to its lane: 0, then 1 before the choices are sent: the choices, that the solo demo could not start, then the choices', async () => {
  const h = await newCall('linked');
  h.press('01');
  expect(await heard(h)).toEqual([welcomeChoices(), SOLO_NOT_STARTED, welcomeChoices()]);
});

it('[F01] welcome: 1 as the silence brings the choices again, before they are sent: only the solo start line', async () => {
  const h = await newCall();
  await atTheSilence(h, FIRST_SILENCE_MS, () => {
    h.press('1');
  });
  expect(h.fresh()).toEqual([SOLO_STARTED]);
});

it('[F01] welcome of a call linked to its lane: 2 as the silence brings the choices again, before they are sent: only "Connected."', async () => {
  const h = await newCall('linked');
  await atTheSilence(h, FIRST_SILENCE_MS, () => {
    h.press('2');
  });
  expect(h.fresh()).toEqual([CONNECTED]);
});

it('[F01] welcome: 2 on a new call, then 1 before the prompt for the code is sent: the prompt for the code, and nothing for the 1, a digit of the code', async () => {
  const h = await newCall();
  h.press('21');
  expect(await heard(h)).toEqual([codePrompt()]);
});

it('[F01] welcome of a call linked to its lane: 1, then 2 before the choices after the reason are sent: the reason, then "Connected."', async () => {
  const h = await newCall('linked');
  h.press('12');
  expect(await heard(h)).toEqual([SOLO_NOT_STARTED, CONNECTED]);
});

it('[F01] welcome: speech, then 1 before the line for speech is sent: only the solo start line', async () => {
  const h = await newCall();
  h.speak('What is my total?');
  h.press('1');
  expect(await heard(h)).toEqual([SOLO_STARTED]);
});

it('[F01] welcome of a call linked to its lane: speech, then 2 before the line for speech is sent: only "Connected."', async () => {
  const h = await newCall('linked');
  h.speak('What is my total?');
  h.press('2');
  expect(await heard(h)).toEqual([CONNECTED]);
});

it('[F01] welcome: speech, then 0 before the line for speech is sent: the line for speech, then the choices', async () => {
  const h = await newCall();
  h.speak('What is my total?');
  h.press('0');
  expect(await heard(h)).toEqual([notUnderstoodAtWelcome(), welcomeChoices()]);
});

/* ------------------------------------------------------------------------------------------ *
 * Lines that the keypad menu makes untrue, then an input before they are sent
 * ------------------------------------------------------------------------------------------ */

it('[F06] solo call with a request open: 8, then the hash key before the line that the review total waits is sent: only the item line', async () => {
  const { h } = await requestOpenCall('solo');
  h.press('8#');
  expect(await heard(h)).toEqual([opened(h)]);
});

it('[F05][F06] solo call with a request open: 8, then 6 before the line that the review total waits is sent: that line, then the status and the offer to withdraw', async () => {
  const { h } = await requestOpenCall('solo');
  h.press('86');
  expect(await heard(h)).toEqual([REVIEW_TOTAL_WAITS, ...statusThenOffer(h)]);
});

interface ResolverLine {
  readonly what: string;
  readonly ids: string;
  readonly resolution: Resolution;
  /** The line as it is worded when a confirmation waits for its answer as it is sent: alone. */
  readonly words: (h: ConversationHarness) => string;
  /** Whether the question read again after it has its keys: from the second failure in a row. */
  readonly withKeys: boolean;
}

const RESOLVER_LINES: readonly ResolverLine[] = [
  {
    what: 'the recovery prompt',
    ids: '[T12][F04]',
    resolution: TIMED_OUT,
    words: () => recoveryText('timeout', 'waiting'),
    withKeys: false,
  },
  {
    what: 'the line after two questions back',
    ids: '[T12][F04]',
    resolution: TWO_QUESTIONS_BACK,
    words: () => recoveryText('clarificationLimit', 'waiting'),
    // It counts as the second in a row, whatever came before it.
    withKeys: true,
  },
  {
    what: 'the refusal of an unsupported request',
    ids: '[F04]',
    resolution: UNSUPPORTED,
    words: (h) => refusalText(h.fakes.query.view(), 'unsupported', null, 'waiting'),
    withKeys: false,
  },
];

for (const { what, ids, resolution, words, withKeys } of RESOLVER_LINES) {
  it(`${ids} staffed call: ${what}, then the hash key before it is sent: only the item line`, async () => {
    const c = await linkedCall('staffed');
    await says(c, resolution);
    c.h.press('#');
    expect(await heard(c.h)).toEqual([opened(c.h)]);
  });

  it(`${ids} staffed call: ${what}, then a spoken change before it is sent: the line, worded for the readback being read, then the readback`, async () => {
    const c = await linkedCall('staffed');
    await says(c, resolution);
    await says(c, spokenRemoval(c.h), 'Remove the coffee.');
    expect(await heard(c.h)).toEqual([words(c.h), readbackNow(c.h)]);
  });

  it(`${ids} staffed call with a request open: ${what}, then 6 before it is sent: the line, worded for the offer being read, then the status and the offer to withdraw`, async () => {
    const c = await requestOpenCall('staffed');
    await says(c, resolution);
    c.h.press('6');
    expect(await heard(c.h)).toEqual([words(c.h), ...statusThenOffer(c.h)]);
  });

  for (const subject of ['draft', 'withdrawal'] as const) {
    const waiting = subject === 'draft' ? 'draft' : 'offer';
    it(`${ids} ${waiting}, stopped: ${what}, then the hash key before it is sent: the line, then the question read again${withKeys ? ' with its keys' : ''}, for which the key came too early; once the caller cuts that reading off too, the hash key ends the confirmation, then the item line`, async () => {
      const c = await stoppedCall(subject);
      const item = lineOf(c.h, COFFEE).item;
      await says(c, resolution);
      c.h.press('#');
      const question = readingOf(c.h, subject, withKeys ? ANSWER_KEYS : undefined);
      expect(await heard(c.h)).toEqual([words(c.h), question]);
      expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([keyResultText('early', subject)]);
      expect(await cutIn(c.h)).toEqual([stoppedLine(c.h)]);
      c.h.press('#');
      const ended =
        subject === 'draft'
          ? draftEndedText('cancelled', item)
          : withdrawalEndedText('cancelled', true);
      expect(await heard(c.h)).toEqual([ended, opened(c.h)]);
      expect(c.h.inputMode(), 'the input mode').toBe('menu');
    });
  }
}

/** With a request open, a question back about a change: the open-request line in its place. */
async function askBackWithRequestOpen(c: Call): Promise<void> {
  c.resolver.marksQuestions = true;
  await says(c, howManyRemain(lineOf(c.h, COFFEE).item));
}

it('[F05] staffed call with a request open: the open-request line in place of a question back, then the hash key before it is sent: only the item line', async () => {
  const c = await requestOpenCall('staffed');
  await askBackWithRequestOpen(c);
  c.h.press('#');
  expect(await heard(c.h)).toEqual([opened(c.h)]);
});

it('[F05] staffed call with a request open: the open-request line in place of a question back, then 6 before it is sent: the line, then the status and the offer to withdraw', async () => {
  const c = await requestOpenCall('staffed');
  await askBackWithRequestOpen(c);
  c.h.press('6');
  expect(await heard(c.h)).toEqual([requestOpenLine(c.h, null), ...statusThenOffer(c.h)]);
});

it('[F05] offer, stopped: the open-request line in place of a question back, then the hash key before it is sent: the line, then the offer read again, for which the key came too early; once the caller cuts that reading off too, the hash key ends the offer, then the item line', async () => {
  const c = await stoppedCall('withdrawal');
  await askBackWithRequestOpen(c);
  c.h.press('#');
  expect(await heard(c.h)).toEqual([requestOpenLine(c.h, null), readingOf(c.h, 'withdrawal')]);
  expect(await saidWithin(c.h, coalesceMs(c.h))).toEqual([keyResultText('early', 'withdrawal')]);
  expect(await cutIn(c.h)).toEqual([stoppedLine(c.h)]);
  c.h.press('#');
  expect(await heard(c.h)).toEqual([withdrawalEndedText('cancelled', true), opened(c.h)]);
  expect(c.h.inputMode(), 'the input mode').toBe('menu');
});

it('[F05] staffed call with a request open: a spoken change gets that a request is open; the hash key before that is sent: only the item line', async () => {
  const c = await requestOpenCall('staffed');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  c.h.press('#');
  expect(await heard(c.h)).toEqual([opened(c.h)]);
});

it('[F05] staffed call with a request open: a spoken change gets that a request is open; 6 before that is sent: the line, then the status and the offer to withdraw', async () => {
  const c = await requestOpenCall('staffed');
  await says(c, spokenRemoval(c.h), 'Remove the coffee.');
  c.h.press('6');
  const item = lineOf(c.h, COFFEE).item;
  expect(await heard(c.h)).toEqual([requestOpenLine(c.h, item), ...statusThenOffer(c.h)]);
});

/* ------------------------------------------------------------------------------------------ *
 * A line not said is gone: never repeated, never counted, never logged
 * ------------------------------------------------------------------------------------------ */

/**
 * A staffed call after the hash key, 1 and 2 at once, the readback heard to the end and 1 sending
 * the request: its status is said and heard to the end, and nothing waits for a key.
 */
async function sentAtOnce(): Promise<Call> {
  const c = await linkedCall('staffed');
  c.h.press('#12');
  expect(await heard(c.h), 'the lines sent').toContain(readbackNow(c.h));
  await hearToTheEnd(c.h);
  const said = await pressKey(c.h, '1');
  const sent = c.h.fakes.request.open();
  if (sent === null) throw new Error('expected the request open');
  expect(said, 'the status of the request sent').toEqual([
    requestStatusAnswer(sent, c.h.fakes.query.view()),
  ]);
  c.h.tracker.finish();
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  return c;
}

/** "Say that again.", which the test resolver answers as a repeat: every line sent for it. */
async function askedAgain(c: Call): Promise<string[]> {
  c.resolver.next = REPEAT;
  c.h.speak('Say that again.');
  return heard(c.h);
}

it('[T12][F03] staffed call: after the hash key, 1 and 2 at once, the readback heard to the end and 1 sending the request, whose status is said last, 7 says that status again', async () => {
  const { h } = await sentAtOnce();
  expect(await pressKey(h, '7')).toEqual([statusNow(h)]);
});

it('[T12][F03] staffed call: after the hash key, 1 and 2 at once, the readback heard to the end and 1 sending the request, whose status is said last, a spoken repeat says that status again', async () => {
  const c = await sentAtOnce();
  expect(await askedAgain(c)).toEqual([statusNow(c.h)]);
});

it("[T12][F03] staffed call: after the hash key, 1 and 2 at once, the readback heard to the end and 1 sending the request, whose status is no answer, then the cashier's Ready refused as that request is open, 7 says the line heard before the menu", async () => {
  const { h } = await sentAtOnce();
  await readyRefused(h);
  expect(await pressKey(h, '7')).toEqual([CONNECTED]);
});

it("[T12][F03] staffed call: after the hash key, 1 and 2 at once, the readback heard to the end and 1 sending the request, whose status is no answer, then the cashier's Ready refused as that request is open, a spoken repeat says the line heard before the menu", async () => {
  const c = await sentAtOnce();
  await readyRefused(c.h);
  expect(await askedAgain(c)).toEqual([CONNECTED]);
});

it('[T14][F08] staffed call: after the hash key, 1 and 2 at once, and the lane ending the readback: the call says the words to pair again and ends, with nothing sent and no confirmation waiting, and 7 after the end gets nothing said', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#12');
  expect(await heard(h), 'the lines sent').toContain(readbackNow(h));
  laneEnds(h);
  expect(await heard(h), 'what is said as the lane ends').toEqual([
    'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.',
  ]);
  expect(
    h.types().filter((type) => type === 'end'),
    'the end of the call',
  ).toHaveLength(1);
  expect(h.types().at(-1), 'the last message').toBe('end');
  expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(await pressKey(h, '7'), 'what 7 says after the end').toEqual([]);
});

it('[T12][F03][F04] staffed call: 1 and the hash key at once, then 5 in the item list within 10 seconds: its prompt is said, as the prompt for 1 never was', async () => {
  const { h } = await linkedCall('staffed');
  h.press('1#');
  expect(await heard(h), 'the lines sent').toContain(opened(h));
  expect(await pressKey(h, '5')).toEqual([noActionIn('guidedItems')]);
});

it("[T12][F01][F03] welcome: 3 and 1 at once, then 1 in the linked call within 10 seconds: its prompt is said, as the welcome's prompt never was", async () => {
  const h = await newCall();
  h.press('31');
  expect(await heard(h), 'the lines sent').toContain(SOLO_STARTED);
  expect(await pressKey(h, '1')).toEqual([noActionIn('linked', 'solo')]);
});

it("[T12][F04] item list: 5 and 1 at once, then 7 in the action menu within 10 seconds: its prompt is said, as the item list's prompt never was", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.press('51');
  expect(await heard(h), 'the lines sent').toContain(actionLine(lineOf(h, COFFEE).item));
  expect(await pressKey(h, '7')).toEqual([noActionIn('guidedAction')]);
});

it("[T12][F04] action menu: 7 and 0 at once, then 5 in the item list within 10 seconds: its prompt is said, as the action menu's prompt never was", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  h.press('70');
  expect(await heard(h), 'the lines sent').toContain(itemLineOf(h, 'plain', COFFEE));
  expect(await pressKey(h, '5')).toEqual([noActionIn('guidedItems')]);
});

it('[T12][F03][F04] staffed call: the prompt for 1 sent, then the hash key, then 5 in the item list within 10 seconds: no second prompt', async () => {
  const { h } = await linkedCall('staffed');
  expect(await pressKey(h, '1'), 'the prompt for 1').toEqual([noActionIn('linked')]);
  expect(await pressKey(h, '#'), 'the item line').toEqual([opened(h)]);
  expect(await pressKey(h, '5')).toEqual([]);
});

it('[T12][F01] welcome: 0 and 3 at once stay at the welcome: the choices, the prompt, and the choices again once the silence after both has run', async () => {
  const h = await newCall();
  const prompt = noActionIn('welcome', null);
  h.press('03');
  expect(await heard(h)).toEqual([welcomeChoices(), prompt]);
  const silence =
    estimatedSpeakingMs(welcome()) +
    estimatedSpeakingMs(welcomeChoices()) +
    estimatedSpeakingMs(prompt) +
    WELCOME_SILENCE_MS;
  expect(await saidWithin(h, silence - 1)).toEqual([]);
  expect(await saidWithin(h, 1)).toEqual([welcomeChoices()]);
});

it('[F01] welcome: speech and 0 at once stay at the welcome: the line for speech, the choices, and the choices again once the silence after both has run', async () => {
  const h = await newCall();
  h.speak('What is my total?');
  h.press('0');
  expect(await heard(h)).toEqual([notUnderstoodAtWelcome(), welcomeChoices()]);
  const silence =
    estimatedSpeakingMs(welcome()) +
    estimatedSpeakingMs(notUnderstoodAtWelcome()) +
    estimatedSpeakingMs(welcomeChoices()) +
    WELCOME_SILENCE_MS;
  expect(await saidWithin(h, silence - 1)).toEqual([]);
  expect(await saidWithin(h, 1)).toEqual([welcomeChoices()]);
});

it('[T12][F03][F04] solo call: 0, the hash key, 1 and 2 at once log one line as sent, the readback', async () => {
  const { h } = await linkedCall('solo');
  const before = sentRecords(h).length;
  h.press('0#12');
  await heard(h);
  const logged = sentRecords(h).slice(before);
  expect(
    logged.map((record) => record.gate),
    'the lines logged as sent, each marked whether the gate sent it',
  ).toEqual([true]);
});

it('[F01] welcome: 0 and 1 at once log one line as sent, the solo start line', async () => {
  const h = await newCall();
  const before = sentRecords(h).length;
  h.press('01');
  expect(await heard(h), 'the lines sent').toContain(SOLO_STARTED);
  const logged = sentRecords(h).slice(before);
  expect(logged.length, 'the lines logged as sent').toBe(1);
});

/* ------------------------------------------------------------------------------------------ *
 * The lead of an item line after a menu line that was not said
 * ------------------------------------------------------------------------------------------ */

it('[F04] staffed call: the hash key and four 2s at once get only the first item, with no lead, as the last item was not said', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#2222');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', COFFEE)]);
});

it('[F04] item list at bread: two 2s at once get only the first item, with no lead, as tea was not said', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  expect(await pressKey(h, '2'), 'rice').toEqual([itemLineOf(h, 'plain', RICE)]);
  expect(await pressKey(h, '2'), 'bread').toEqual([itemLineOf(h, 'plain', BREAD)]);
  h.press('22');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', COFFEE)]);
});

it('[F04] item list at tea, said: 2 gets the first item with the lead that the list went back to it', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  for (const sku of [RICE, BREAD, TEA]) {
    expect(await pressKey(h, '2'), 'the next item').toEqual([itemLineOf(h, 'plain', sku)]);
  }
  h.press('2');
  expect(await heard(h)).toEqual([itemLineOf(h, 'wrapped', COFFEE)]);
});

it('[F04] staffed call: the hash key, instant coffee leaving the bill, then 1, all at once, get only rice, with no lead, as instant coffee was not said', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#');
  h.fakes.register.setQuantity(COFFEE, 0);
  h.press('1');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', RICE)]);
});

it('[F04] staffed call: the hash key and 1, instant coffee leaving the bill, then 0, all at once, get only rice, with no lead, as the action line was not said', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#1');
  h.fakes.register.setQuantity(COFFEE, 0);
  h.press('0');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', RICE)]);
});

it('[F04] item list at instant coffee, said: instant coffee leaving the bill, then 1 at once, get rice with the lead that the item left the bill', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.fakes.register.setQuantity(COFFEE, 0);
  h.press('1');
  expect(await heard(h)).toEqual([itemLineOf(h, 'gone', RICE)]);
});

for (const { when, change } of [
  {
    when: 'removed and scanned again, then 1 at once, get',
    change: (h: ConversationHarness) => {
      h.fakes.register.setQuantity(COFFEE, 0);
      h.fakes.register.scan(COFFEE);
      h.press('1');
    },
  },
  {
    when: 'removed, then 1, then scanned again before the line is sent, get',
    change: (h: ConversationHarness) => {
      h.fakes.register.setQuantity(COFFEE, 0);
      h.press('1');
      h.fakes.register.scan(COFFEE);
    },
  },
]) {
  it(`[F04] item list at instant coffee, said: instant coffee ${when} rice with the lead that the item was removed and added again`, async () => {
    const { h } = await linkedCall('staffed');
    await openMenu(h);
    change(h);
    const words = `That item was removed and added again. Back to the first item. ${itemLineOf(h, 'plain', RICE)}`;
    expect(await heard(h)).toEqual([words]);
    expect(await pressKey(h, '1'), 'rice is chosen').toEqual([actionLine(lineOf(h, RICE).item)]);
    expect(h.fakes.calls, 'what the facades were asked').toEqual([]);
  });
}

it('[F04] staffed call: the hash key, instant coffee removed and scanned again, then 1, all at once, get only rice, with no lead, as instant coffee was not said', async () => {
  const { h } = await linkedCall('staffed');
  h.press('#');
  h.fakes.register.setQuantity(COFFEE, 0);
  h.fakes.register.scan(COFFEE);
  h.press('1');
  expect(await heard(h)).toEqual([itemLineOf(h, 'plain', RICE)]);
});

/* ------------------------------------------------------------------------------------------ *
 * A confirmation read again before the line for a key the gate took is sent
 * ------------------------------------------------------------------------------------------ */

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];

/** The keys a reading names. */
const NAMED_KEYS = ['1', '2', '7'] as const;
type NamedKey = (typeof NAMED_KEYS)[number];

function doesOf(subject: WaitingSubject, key: NamedKey): string {
  if (key === '7') return 'has it read again';
  if (subject === 'draft') return key === '1' ? 'sends the request' : 'cancels it';
  return key === '1' ? 'withdraws the request' : 'keeps it';
}

/** Every request the call sent or withdrew so far, in order, as the facades were asked. */
function requestSteps(h: ConversationHarness): string[] {
  return h.trace.filter((entry) => entry.startsWith('facade request.'));
}

/**
 * The reading in flight is heard to the end; then `key` does what the reading says: 1 sends the
 * request or withdraws it, once; 2 cancels the draft or keeps the request; 7 has it read again.
 */
async function keyDoesAsItSays(
  h: ConversationHarness,
  subject: WaitingSubject,
  key: NamedKey,
  reading: string,
): Promise<void> {
  await hearToTheEnd(h);
  const said = [...(await pressKey(h, key)), ...(await saidWithin(h, coalesceMs(h)))];
  if (key === '7') {
    expect(said, 'the lines sent').toEqual([reading]);
    expect(stageOf(h), 'it is being read again').toBe('reading');
    return;
  }
  expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  if (subject === 'draft' && key === '1') {
    const sent = h.fakes.request.open();
    expect(sent, 'the request sent').not.toBeNull();
    expect(h.fakes.requests.sent(), 'the requests sent').toHaveLength(1);
    expect(said, 'the lines sent').toEqual([requestStatusAnswer(sent, h.fakes.query.view())]);
  } else if (subject === 'draft') {
    expect(said, 'the lines sent').toEqual([draftEndedText('cancelled', lineOf(h, COFFEE).item)]);
    expect(h.fakes.request.open(), 'the request sent').toBeNull();
  } else if (key === '1') {
    const latest = h.fakes.request.latest();
    expect(latest?.status, 'the request').toBe('WITHDRAWN');
    const withdrawals = requestSteps(h).filter((step) => step === 'facade request.withdraw');
    expect(withdrawals, 'the withdrawals').toHaveLength(1);
    expect(said, 'the lines sent').toEqual([requestStatusAnswer(latest, h.fakes.query.view())]);
  } else {
    expect(said, 'the lines sent').toEqual([withdrawalEndedText('cancelled', true)]);
    expect(h.fakes.request.open(), 'the request, still open').not.toBeNull();
  }
}

for (const subject of SUBJECTS) {
  const waiting = subject === 'draft' ? 'draft' : 'offer';
  const reading = subject === 'draft' ? 'readback' : 'offer';

  for (const key of NAMED_KEYS) {
    const does = doesOf(subject, key);

    it(`[T06][F05] ${waiting}, stopped: 3 and 7 at once get only the ${reading} read again, with no line for the 3; once it is heard to the end, ${key} ${does}, as it says`, async () => {
      const { h } = await stoppedCall(subject);
      const words = readingOf(h, subject);
      h.press('37');
      expect(await saidWithin(h, AFTER_MS), 'the lines sent').toEqual([words]);
      await keyDoesAsItSays(h, subject, key, words);
    });

    it(`[T06][F05] ${waiting}, being read: 3, then 7 once the call cannot tell whether the reading finished, at once: the re-prompt and the ${reading} read again, with no line for the 3; once it is heard to the end, ${key} ${does}, as it says`, async () => {
      const { h, loseTrack, regainTrack } = await trackedCall();
      await readingNow(h, subject);
      const words = readingOf(h, subject);
      h.press('3');
      loseTrack();
      h.press('7');
      expect(await saidWithin(h, AFTER_MS), 'the lines sent').toEqual([
        repromptLine(subject),
        words,
      ]);
      regainTrack();
      await keyDoesAsItSays(h, subject, key, words);
    });
  }
}

/** Words the call drops: it says nothing for them, and never tells the gate it worked them out. */
const DROPPED: Resolution = Object.freeze({ kind: 'abandoned' });

/** The line for a 1 that did not count because words of the caller were open: the question follows. */
const NOT_COUNTED: Readonly<Record<WaitingSubject, string>> = Object.freeze({
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
});

for (const subject of SUBJECTS) {
  const waiting = subject === 'draft' ? 'draft' : 'offer';
  const reading = subject === 'draft' ? 'readback' : 'offer';

  it(`[T06][F05] ${waiting}, heard to the end, then words the call is still working out: 1 and 7 at once get the line that the 1 did not count, with no keys, then the ${reading} read again, once; once it is heard to the end, a fresh 1 ${doesOf(subject, '1')}, once`, async () => {
    const c = await linkedCall('staffed');
    await readingNow(c.h, subject);
    await hearToTheEnd(c.h);
    const words = readingOf(c.h, subject);
    const steps = requestSteps(c.h);
    // The keys come before the answer to the words: the gate holds the first 1.
    c.resolver.next = DROPPED;
    c.h.speak('Hmm.');
    c.h.press('17');
    expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([
      NOT_COUNTED[subject],
      words,
    ]);
    expect(requestSteps(c.h), 'requests sent or withdrawn for that 1').toEqual(steps);
    await keyDoesAsItSays(c.h, subject, '1', words);
  });
}
