import type { BasketView, Question } from '../../../services/facade.js';
import { createSpokenFacts } from '../../session/facts/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { HOW_TO_CHANGE } from '../../templates/reading/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { createAlertsDialog } from '../alerts/index.js';
import { createDraftDialog } from '../draft/index.js';
import { createGuidedMenu } from '../guided/index.js';
import { createHelpDialog } from '../help/index.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import { createPairingDialog } from '../pairing/index.js';
import { createPauseDialog } from '../pause/index.js';
import { createReadingDialog } from '../reading/index.js';
import { createResolver } from '../resolve/index.js';
import { createSoloDialog } from '../solo/index.js';
import {
  lineChangeKey,
  type CreateConversation,
  type DialogDeps,
  type Resolution,
  type Resolver,
} from '../types.js';
import { createWelcomeMenu, estimatedSpeakingMs } from '../welcome/index.js';
import {
  NO_VIEW,
  createConversationFlow,
  mayAskCashier,
  type ConversationParts,
} from './conversation.js';
import { createKeyPlaces } from './key-places.js';
import { recordListener, type NoticeListener } from './notice-listeners.js';
import { watchScans } from './solo-scans.js';

export { createConversationFlow, type ConversationParts } from './conversation.js';
export type { NoticeListener } from './notice-listeners.js';

/** What speech gets when the resolver could not be built: the recovery prompt, with no model. */
const RESOLVER_UNAVAILABLE: Resolution = Object.freeze({ kind: 'recover', reason: 'unavailable' });

/** A part of the call that could not be built: logged with fixed words, and the call goes on. */
function notBuilt(deps: DialogDeps, step: 'resolver' | 'spokenFacts'): void {
  try {
    deps.logger.warn({ event: 'conversationFailed', step }, 'the conversation failed at a step');
  } catch {
    // A failing log line never stops the call.
  }
}

/**
 * The resolver of the call. Building it subscribes to the query facade; if that fails, speech gets
 * the recovery prompt and the keypad, which needs no model, works as before.
 */
function resolverFor(deps: DialogDeps): Resolver {
  try {
    return createResolver(deps);
  } catch {
    notBuilt(deps, 'resolver');
    return Object.freeze({
      resolve: () => Promise.resolve(RESOLVER_UNAVAILABLE),
      reset: () => undefined,
    });
  }
}

/**
 * The notice listeners of the call: its record of spoken facts (`session/facts`), one for each
 * call. The record gets the call's clock and timers, a read of the bill, and the words it may say,
 * from the templates and helpers the dialogs use; it gets no facade, no consent gate and no way to
 * end the call. Its words for an answer leave out that the cashier can be asked for an offer while a
 * request of the caller is open, or when that cannot be read (`mayAskCashier`). If it cannot be
 * built, the call has no listener and goes on without one.
 */
function listenersFor(deps: DialogDeps): readonly NoticeListener[] {
  try {
    const { clock, scheduler, logger, facades } = deps;
    const record = createSpokenFacts({
      clock,
      scheduler,
      logger,
      view: () => {
        try {
          return facades.query.view();
        } catch {
          return NO_VIEW;
        }
      },
      words: Object.freeze({
        // Only words about discounts say what the cashier can be asked for. Whether they may is read
        // as each correction is worded, as for an answer.
        answer: (view: BasketView, question: Question): string =>
          queryAnswer(
            view,
            question,
            question.field !== 'discount' || mayAskCashier(facades.request),
          ),
        feedLoss: () => sessionPrompts.feedLoss(),
      }),
      lineChangeKey,
      speakingMs: estimatedSpeakingMs,
    });
    return Object.freeze([recordListener(record)]);
  } catch {
    notBuilt(deps, 'spokenFacts');
    return Object.freeze([]);
  }
}

/**
 * The dialog modules of one call, each built once. The draft dialog and the resolver hear the
 * call's facades from the moment they are built; alerts start following the basket only once the
 * call has one. The call's key places (`key-places.ts`) are built here too, and shared by the
 * conversation and the pause dialog. The pairing dialog takes the staffed path until the link, and
 * the outcomes dialog gives the words for every other announcement (`conversation.ts`, "Modes"
 * and "Messages"). The solo dialog is told of nothing unless the call enters a solo demo. The
 * answers to its signals also tell help whether more items are to come (`solo-scans.ts`). The
 * reading of the bill (`reading/`) begins as the call gets its basket. The alerts dialog asks it how
 * much is read, since it says nothing of its own while every item is. The call's record of spoken
 * facts is the one part that hears the query facade's notices through the conversation as a listener,
 * and it is told of each line the call says; from these it says that the register's source turned
 * stale, and corrects a value that was stale as it was said (`conversation.ts`, "Notices" and "The
 * record of spoken facts").
 */
export function conversationParts(deps: DialogDeps): ConversationParts {
  const keyPlaces = createKeyPlaces();
  // After its first total the caller is told once that they can ask, and how to hear less.
  const reading = createReadingDialog(deps, { afterFirstTotal: HOW_TO_CHANGE });
  const soloScans = watchScans(deps.facades);
  return Object.freeze({
    welcome: createWelcomeMenu(deps),
    resolver: resolverFor(deps),
    draft: createDraftDialog(deps),
    guided: createGuidedMenu(deps),
    alerts: createAlertsDialog(deps, reading),
    help: createHelpDialog(deps),
    pause: createPauseDialog(deps, keyPlaces.pause),
    keyPlaces,
    pairing: createPairingDialog(deps),
    outcomes: createOutcomesDialog(deps),
    solo: createSoloDialog({ ...deps, facades: soloScans.facades }),
    soloScans,
    reading,
    noticeListeners: listenersFor(deps),
  });
}

/**
 * The conversation of one call: it routes every key, digit entry and turn to one dialog module,
 * over the call's facades, which arrive in its dependencies (where tests put the fake facades).
 */
export const createConversation: CreateConversation = (deps) =>
  createConversationFlow(deps, conversationParts(deps));
