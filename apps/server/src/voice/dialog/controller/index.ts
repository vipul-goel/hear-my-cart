import { createAlertsDialog } from '../alerts/index.js';
import { createDraftDialog } from '../draft/index.js';
import { createGuidedMenu } from '../guided/index.js';
import { createHelpDialog } from '../help/index.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import { createPairingDialog } from '../pairing/index.js';
import { createPauseDialog } from '../pause/index.js';
import { createResolver } from '../resolve/index.js';
import type { CreateConversation, DialogDeps, Resolution, Resolver } from '../types.js';
import { createWelcomeMenu } from '../welcome/index.js';
import { createConversationFlow, type ConversationParts } from './conversation.js';
import { createKeyPlaces } from './key-places.js';

export { createConversationFlow, type ConversationParts } from './conversation.js';
export type { NoticeListener } from './notice-listeners.js';

/** What speech gets when the resolver could not be built: the recovery prompt, with no model. */
const RESOLVER_UNAVAILABLE: Resolution = Object.freeze({ kind: 'recover', reason: 'unavailable' });

/**
 * The resolver of the call. Building it subscribes to the query facade; if that fails, speech gets
 * the recovery prompt and the keypad, which needs no model, works as before.
 */
function resolverFor(deps: DialogDeps): Resolver {
  try {
    return createResolver(deps);
  } catch {
    try {
      deps.logger.warn(
        { event: 'conversationFailed', step: 'resolver' },
        'the conversation failed at a step',
      );
    } catch {
      // A failing log line never stops the call.
    }
    return Object.freeze({
      resolve: () => Promise.resolve(RESOLVER_UNAVAILABLE),
      reset: () => undefined,
    });
  }
}

/**
 * The dialog modules of one call, each built once. The draft dialog and the resolver hear the
 * call's facades from the moment they are built; alerts start following the basket only once the
 * call has one. The call's key places (`key-places.ts`) are built here too, and shared by the
 * conversation and the pause dialog. The pairing dialog takes the staffed path until the link, and
 * the outcomes dialog gives the words for every other announcement (`conversation.ts`, "Modes"
 * and "Messages"). No part hears the query facade's notices through the conversation yet: the
 * list of notice listeners is empty (`conversation.ts`, "Notices").
 */
export function conversationParts(deps: DialogDeps): ConversationParts {
  const keyPlaces = createKeyPlaces();
  return Object.freeze({
    welcome: createWelcomeMenu(deps),
    resolver: resolverFor(deps),
    draft: createDraftDialog(deps),
    guided: createGuidedMenu(deps),
    alerts: createAlertsDialog(deps),
    help: createHelpDialog(deps),
    pause: createPauseDialog(deps, keyPlaces.pause),
    keyPlaces,
    pairing: createPairingDialog(deps),
    outcomes: createOutcomesDialog(deps),
    noticeListeners: Object.freeze([]),
  });
}

/**
 * The conversation of one call: it routes every key, digit entry and turn to one dialog module,
 * over the call's facades, which arrive in its dependencies (where tests put the fake facades).
 */
export const createConversation: CreateConversation = (deps) =>
  createConversationFlow(deps, conversationParts(deps));
