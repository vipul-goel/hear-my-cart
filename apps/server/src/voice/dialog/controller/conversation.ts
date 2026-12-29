import type { Request, RequestStatus } from '@hear-my-cart/contracts';

import type {
  BasketNotice,
  BasketView,
  CallMessage,
  CallStanding,
  Question,
  SoloSignal,
  SoloSignalRefusal,
  Unsubscribe,
} from '../../../services/facade.js';
import { statedByStatus, statedFrom, type SaidLine } from '../../session/facts/index.js';
import {
  type CallFlow,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConsumedKeyResult,
  type FlowSession,
  type SessionPrompts,
  type SpeechPriority,
  type SpeechTurn,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../../session/types.js';
import { reviewTotalWords, withTotalNow } from '../../templates/outcomes/index.js';
import { queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { readbackStoppedTryAgain, sessionPrompts } from '../../templates/session-prompts.js';
import { DTMF_KEYS, type DtmfKey } from '../../twilio/types.js';
import { draftRefusalText } from '../draft/spoken.js';
import type { WaitingStage, WaitingSubject } from '../draft/waiting.js';
import { NOTHING_TO_REPEAT, helpWords } from '../help/words.js';
import { contextInputs, keypad } from '../keypad/index.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import type {
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomesDialog,
  OutcomeWords,
} from '../outcomes/types.js';
import { createPairingDialog } from '../pairing/index.js';
import type { PairingDialog, PairingKeyAction, PairingStep } from '../pairing/types.js';
import { statedByRefusal } from '../resolve/index.js';
import { createSoloDialog, type SoloDialog } from '../solo/index.js';
import {
  recoveryText,
  refusalText,
  resolutionText,
  type WaitingConfirmation,
} from '../resolve/spoken.js';
import { callCommand, codeReply, laneReply, welcomeChoice } from '../spoken/index.js';
import {
  NO_ACTION_PROMPT_INTERVAL_MS,
  type AlertsDialog,
  type CallMode,
  type DialogDeps,
  type DraftDialog,
  type GuidedKeyAction,
  type GuidedMenu,
  type GuidedStep,
  type HelpDialog,
  type KeyAction,
  type KeyActionKind,
  type KeyTable,
  type KeypadContext,
  type PauseDialog,
  type ProposedChange,
  type Resolution,
  type Resolver,
  type WelcomeStep,
} from '../types.js';
import { estimatedSpeakingMs, type WelcomeMenu } from '../welcome/index.js';
import {
  createKeyPlaces,
  withoutStatusKeyView,
  type KeyPlace,
  type KeyPlaces,
} from './key-places.js';
import type { NoticeListener } from './notice-listeners.js';
import { nothingPending, startWaitingLine } from './waiting-line.js';
import { watchSessions, type RenderedLine, type SentAnswer } from './watched-session.js';
import {
  CASHIER_FINISHES,
  SAY_AGAIN,
  SOLO_NOT_STARTED,
  keypadMenuSpeech,
  linkedLine,
  noActionWords,
  soloRefusalText,
} from './words.js';

/*
 * The conversation of one call (docs/FEATURES.md, sections 5 and 6; docs/TRD.md, sections 9 and
 * 10). It keeps where the call stands (its keypad context and mode) and routes every key, digit
 * entry, speech turn and consent report to exactly one dialog module, over the call's facades; the
 * notices of the call's query facade go to its notice listeners (see "Notices"). It states no fact
 * itself: every word is a template filled from the facades when it is sent.
 *
 * Keys. A key the consent gate and a digit entry did not take is looked up in the key table of the
 * context (`keypad.resolve`). A key with an action goes to the one module that owns the action. A key
 * with no action gets one short fixed prompt, at most once in `NO_ACTION_PROMPT_INTERVAL_MS`, worded
 * from the context's own table so that what it says about 0 is true there; at the welcome the welcome
 * menu says it, so that the time it takes to say counts before the choices are said again. A prompt
 * withdrawn before it was sent does not count (see "Lines that name keys"). A silent key does
 * nothing: 8 and 9 on a staffed call, and the digits the gate takes without acting on them.
 * In the linked call:
 * - 0 help and 7 repeat: the help dialog, but for a 7 that gets the request's status instead (see
 *   "The repeat after a request's outcome"); 3, 4 and 5: the total, the latest
 *   changes and the discounts, from the query templates; star: the pause dialog; the hash key: the
 *   guided menu.
 * - The hash key reaches the call while a confirmation is pending only once the readback's replays
 *   have stopped (the gate keeps it until then). The confirmation is then ended as cancelled through
 *   the gate first, and the guided menu opens only when that end has been reported, after the draft
 *   dialog has said that nothing was sent: the menu's own line is the last thing the caller hears
 *   before pressing a key (docs/FEATURES.md, section 6.1: each menu says its keys aloud). Nothing can
 *   act on the ended draft in between: the end is reported before any later key is taken.
 * - 6: first any outcome that was interrupted and kept is said again (docs/TRD.md, section 9.2: an
 *   interrupted outcome is replayed "on keys 6 and 7"); the speech queue releases kept outcomes only
 *   through `repeat`, which also queues the last answer again, so that answer is taken back at once
 *   (6 asks for the status, not the last answer). Then the status of the latest request, from the
 *   status template, and, while the open request is still unapproved, the draft dialog's offer to
 *   withdraw it, which the consent gate reads. When the kept outcome is about the latest request,
 *   the caller hears it, then the status of the same request.
 * - 8 and 9 in a solo demo: the solo signals, passed to the session facade from here. What the
 *   simulated cashier then does is announced; a refusal is said here. 8 on a checkout that is
 *   already marked ready says the review total again, as it was announced. A caller who says that
 *   they are finished gets what 8 does (see "A caller who is finished"), and the solo dialog gives
 *   the signal of 9 by itself some seconds after a request was received (`solo/`).
 * - The keys of the two confirmation contexts (send, cancel, repeat the readback, withdraw, keep the
 *   request) belong to the consent gate. One that reaches the call flow anyway does nothing: a
 *   request is sent or withdrawn only from the draft dialog's `consented`.
 * On the staffed path before the link (see "Modes"): 1 and 2 at the store and lane readback go to
 * the pairing dialog. In the code entry the digit entry takes every digit and star before the call
 * flow sees them, and hands over a full code, which goes to the pairing dialog too, and so do the
 * reports that it cleared a partial code after its idle time (`digitsCleared`) and that star cleared
 * it (`digitsRestarted`), which takes back the digits said before as well. The hash key is no
 * key of that entry: it reaches the call flow, which gives it the prompt for a key with no action,
 * and the digits and their idle time stay as they are. No key reaches the welcome menu on the path:
 * the path's contexts have key tables of their own, and a key with no action there gets the
 * conversation's own prompt.
 *
 * The repeat after a request's outcome. A request's outcome is a line queued for the announcements
 * `requestStatus`, `receiptOutstanding` and `approvedWaiting` (`REQUEST_OUTCOMES`). It is no answer,
 * so the last answer is an older one. When the last line the call said is such an outcome, 7 and a
 * repeat asked for in speech with nothing pending say the request's status in place of the last
 * answer, or of "There is nothing to repeat yet." (`repeatLast`, `statusAgain`). They also say it,
 * whatever was said last, in place of an answer that said "Nothing was sent." as it was last said,
 * when a request was sent after it was said (`WatchedSessions.sentSinceNothingSent`, `consented`).
 * Any other answer is said again as ever, also when a request was sent since.
 * - The last line said is the last one, of any priority, whose rendering through the view of the
 *   session gave words, leaving out the lines of the keypad menu, the line that it was left among
 *   them (`WatchedSessions.lastSaid`): after an alert, a safety line or another answer said since, a
 *   repeat is as ever. The lines of the consent gate and of the session itself do not pass through
 *   the view. The readback of a draft counts all the same: once a draft was made, the line said last
 *   before it is not the last thing said (`propose`), and a repeat is as ever until an outcome of a
 *   request is said after that, the same one said again included.
 * - The line is said only while the latest request can be read, so that it never says that no
 *   request was sent: when it cannot be read as the input comes, the repeat is as ever, but for an
 *   answer that said "Nothing was sent." before a send, which is not said again; and when it cannot
 *   be read as the line is worded, the line says nothing.
 * - The outcomes the queue kept are said first, as for 6. Then comes one answer, the status line of
 *   6, worded as it is sent, with no offer to withdraw. When a request's outcome said between the
 *   input and that line, one released by it or another, had the same words, alone or followed by
 *   the total it owed or why there is none (`withTotalNow`), the line says nothing, so that one
 *   repeat never says them twice. That is decided as the line is first worded, and not when it is
 *   said again.
 * - The line holds for the context, as the last answer said again does (see "Lines that name
 *   keys"). Once said, it is the last answer, and a repeat says it again as any other.
 * - 6, and the status asked for in speech, take the line back if it has not been sent yet, once
 *   their own line is queued, so that the status is not said twice.
 * - While an answer queued before the input may still be waiting, the repeat gets no line of its
 *   own, as ever.
 *
 * Speech. Speech goes to the resolver only in open conversation: when the context's input is
 * conversation (the linked call and the two confirmation contexts) and the turn arrived in that
 * mode. It never goes before a mode is chosen (the welcome menu answers it), on the staffed path
 * before the link (the pairing dialog answers it), in the keypad menu (a menu of keys,
 * docs/FEATURES.md, section 6.4: it says to use the keys and gives the menu's keys, and the menu
 * stays where it was), or while the call has no basket (a fixed line). At the welcome, in the code
 * entry and at the store and lane readback the closed lists of `spoken/` read the words here, and
 * the dialog is handed what they gave, never the words (`routeSpeech`).
 * The resolver's answer acts only through the turn (`turn.act`), so an answer for a turn a key, an
 * interruption, a pause or the end of the call invalidated does nothing. Each resolution goes to one
 * module: a question to the query templates, the status as 6, a change to the draft dialog (which
 * reads it back through the consent gate), a watch or an alert setting to the alerts dialog, help
 * and repeat to the help dialog, and a question back, a refusal or the recovery prompt to the
 * resolver's own words. Help and a repeat asked for while a confirmation is pending, or while the
 * gate cannot be read in the context of one, are said here instead, as one line worded as it is
 * sent (below).
 *
 * Words begun before the basket. As the call enters the linked call, on the cashier's accept or as
 * its solo demo starts, the session is told that speech starts afresh
 * (`InputModes.speechStartsAfresh`). An utterance that the caller had begun by then was for the
 * welcome or the staffed path. The session hands words over marked (`SpeechTurn.begunBefore`) unless
 * they certainly began after the link, so words that did begin after it can be marked too: those that
 * come quickly with no early report that the caller began to speak, and those with a sound that was
 * no speech before or just after the link. A marked turn is routed nowhere, in whatever
 * context it arrives: no closed list and no dialog reads its words, the resolver is not asked, and
 * "I'm finished." in it finishes nothing. The caller hears one fixed line that asks for it again
 * and names no key, and the gate is told at once that the turn was worked out. The words said again
 * are then used. Only when a sentence ended in the first moment after the link (the guard window) can
 * the one after it be marked too, as when two were begun before the link: then the caller is asked
 * for each. When the session fails as it is told, the next words are treated the same, since it is
 * not known whether they were begun before; a session that has no such step marks nothing.
 *
 * A caller who is finished. A short whole sentence that says so ("I'm finished.", `callCommand`) is
 * read here before the resolver is asked, so that it works while the model is down; the resolver
 * gives the same for other words (`finish`). With no confirmation pending both do one thing
 * (`callerFinished`): in a solo demo exactly what 8 does, its refusals and their lines included,
 * and on a staffed call nothing but a fixed line that the cashier finishes the checkout: no signal
 * and no command. While a confirmation is pending, or the gate cannot be read, the sentence goes to
 * the resolver as any other, and the caller hears the refusal of an unsupported request: it
 * finishes, sends, cancels and withdraws nothing.
 *
 * While a request is open, a question back that the resolver marks as belonging to a change is not
 * asked (`askBack`): the caller hears at once the draft dialog's line that a request is already
 * open, and the resolver forgets the question (docs/FEATURES.md, F05).
 * While a confirmation is pending, the recovery prompt and the line after two questions back are
 * worded by the state the confirmation is in when they are sent, as the draft dialog gives it
 * (`DraftDialog.waiting`, `recoveryText`): they offer only keys that act then, never 1 or 0, and
 * the hash key only once the replays have stopped. A refusal is followed, in the same line, by
 * what is still waiting and the keys that act on it in that state (`refusalText`): 1, 2 and 7
 * while armed; 7, 2 and the hash key once the replays have stopped; nothing more while it is being
 * read. That holds for the resolver's refusals and for the open-request line said in place of a
 * question back, and the draft dialog does the same for its refusal of a change; not for the fixed
 * line said while the call has no basket, when no request could be sent. It holds only once the
 * speech turn the refusal answers is known, as the line is sent, to have been reported to the gate
 * as worked out (`refusalWaiting`, `DraftDialog.answers`): in answer to a turn that was not,
 * because a step failed while it was handled, the refusal is said alone, in any state, since the
 * gate may still hold the confirmation for that turn, and a 1 would then not count. The draft
 * dialog's refusal of a change chosen by key answers no speech turn. Said again by a later repeat
 * asked for in speech, each of these lines answers that repeat's turn instead, and so does the
 * draft dialog's line for a held 1 (`answerAsSaid`, `DraftDialog.answers`). The line that the call
 * cannot help loses "Press 0 for help." while a confirmation is pending, in any state, since 0 does
 * nothing then. A draft whose reading was not read, as the bill could not be checked, with no
 * reading of it said since (a reading lost to the caller's speech before it was sent is not said),
 * is worded as still being read, also once the replays have stopped, since the gate then tries the
 * reading again by itself once the caller has spoken; so is an offer whose request no longer
 * stands as offered, since any key the gate takes ends it. With none pending these lines are as
 * ever. If the gate cannot be read as they are sent, the keypad context stands in for it: in a
 * confirmation context they take the words for that confirmation still being read, which name no
 * key that might not act, and in any other the words for none pending. A pending confirmation the
 * draft dialog gives nothing for is worded as still being read too. Each is one line, worded as it
 * is sent: a confirmation that ended before then is not named, and a repeat of the line words it
 * again. The questions back are worded the same either way. With none pending, the recovery prompt,
 * the line after two questions back, the refusal of an unsupported request and the open-request
 * line name keys of the linked call, so each is withdrawn if the call enters the keypad menu before
 * it is sent (see "Lines that name keys").
 * Help asked for while a confirmation is pending is one line too, worded as it is sent by the same
 * state (`giveHelp`): the help words over only the keys of the confirmation's context that act in
 * that state (`ACTING_BY_STAGE`): 1, 2, 7 and star while armed (the gate keeps the hash key until
 * the replays stop); 2, 7, star and the hash key once the replays have stopped (the gate then drops
 * every 1; docs/FEATURES.md, section 6.5); 2 and star while it is being read, the only keys sure
 * to act as it says then. If the gate cannot be read as it is sent, a confirmation context gets the
 * words for that confirmation still being read, and any other context its own help. A
 * confirmation that ended before then is not named: the line is the help of the context the call
 * is in then. A repeat asked for in speech while a confirmation is pending gets the same line, not
 * the last answer again: armed or stopped, it names 7, the key that reads the request again, or
 * for a draft while the bill cannot be checked, tries to (below).
 * Asked for in speech, the line names 1 only once its turn is known, as the line is sent, to have
 * been reported to the gate as worked out: while armed, in answer to a turn that was not, it names
 * 2, 7 and star (`ARMED_UNREPORTED`), since the gate may still hold the confirmation for that turn,
 * and a 1 would then not count. The other states are worded the same either way. Said again by a
 * later repeat asked for in speech, the line answers that repeat's turn the same way
 * (`answerAsSaid`).
 * Whether the line is said is decided by one read of the gate as the words are routed. If the gate
 * cannot be read then, which is a failed step, the keypad context stands in for it, as above: in a
 * confirmation context help and a spoken repeat get the same line, worded as it is sent; in any
 * other they go to the help dialog. Asked for in speech, the turn is then not reported, so the line
 * names no 1 even if the confirmation is armed by the time it is sent. With none pending as the
 * words are routed, help goes to the help dialog, as ever, and a spoken repeat is answered as 7.
 * Where a line names 7 for a draft waiting for its key, it says what a 7 does as the line is sent.
 * While the call cannot check the bill then (its view is not available: the condition under which
 * a reading of the draft renders to no words), a 7 gets the words said in place of the readback, so
 * the line says "7 to try again" in place of the words for hearing the request again, and nothing
 * else in it changes. That holds for the refusals and the open-request line, the recovery prompt,
 * the line after two questions back, help and a spoken repeat, the keypad menu's keys said in
 * answer to speech in a draft's confirmation context, and the line that stops the replays, which
 * the consent gate says from the prompts this conversation hands the session (`prompts`). Each
 * reads the view as it is sent, before the gate where it reads the gate too, since reading the view
 * can end the confirmation. The lines of an offer to withdraw are the same either way.
 *
 * The consent gate holds a pending confirmation from each final utterance until the call has worked
 * out the words (docs/TRD.md, section 9.4). The gate is told (`gate.understood`) about a turn that
 * is still current when its answer comes only if the turn counts as worked out, and `workedOut`
 * alone decides which turns count: a turn answered here, at once, without the resolver, and a turn
 * the resolver answered with anything but `abandoned`, a question back that the call asks, or the
 * recovery prompt (for any reason, the line after two questions back included); each only when no
 * step failed while the controller handled the turn, as it arrived or while its answer was acted
 * on. A failed step is one whose failure is logged: by the controller (`conversationFailed`), or by
 * the draft dialog (`draftDialogFailed`), which counts what it logs (`DraftDialog.failures`), as
 * when a step of drafting a change or offering a withdrawal for the turn fails. A failure that is
 * not logged, such as a read of the view that fails and is answered in its place, is no failed
 * step. A question back that is not asked, because the open-request line is said in its place,
 * counts. A failure logged for another input while the model answers does not count, and neither
 * does one logged as a line is worded when it is sent. A current turn that counts is reported as it
 * arrives if it was answered at once, and otherwise inside the turn's action, once its resolution
 * has been routed. A current turn that does not count is not reported, so its hold lasts until the
 * first 1, a reading of the readback again, the end of the confirmation, or a later turn that is
 * worked out, such as the caller's answer to the question; and no line that the controller or the
 * draft dialog says in answer to it names 1 for a confirmation waiting for its key (`mayNameOne`),
 * also when the line is an earlier answer that a repeat asked for in speech says again
 * (`answerAsSaid`), with one exception: the menu's keys said in answer to speech heard in menu
 * mode while the call is in the context of a confirmation (`routeSpeech`) name that context's
 * keys, 1 among them, in any state. Such a line is a line of the keypad menu, which 7 and a repeat
 * asked for in speech do not say again (see "Lines that name keys"), but after a call to the speech
 * queue that throws, or a send that fails; a copy that the speech queue sends again after a
 * platform error names the same keys.
 * A turn that is no longer current when its answer comes is reported all the same; the gate
 * ignores it.
 *
 * Lines that name keys. The speech queue renders a line only when it sends it, and keys and speech
 * handled before then can move the call: open the keypad menu, start or end a confirmation, take
 * up a mode. A line that names keys is said in one of four ways.
 * - Worded as it is sent: the lines above that the confirmation pending then words, the draft
 *   dialog's line for a held 1, and the lead of the keypad menu's item line, which the menu words
 *   as it is sent. In every line that names 7 for a draft, the words for 7 are worded as the line
 *   is sent, by the bill then (above), also in a line held for a place. So are seven kinds of line
 *   that end with a sentence naming a key, or asking for the answer to a question, each of them a
 *   fact the caller must hear: each is said with that sentence only while the call is still in the
 *   place the sentence was queued for, and otherwise without it, every other sentence said in order,
 *   word for word. The kinds, and the place:
 *   - the welcome, which carries the call's disclosure: its last two sentences, the choices, while
 *     the welcome menu has not been stopped and has not said goodbye, and the call is not on the
 *     staffed path (`WelcomeMenu`, `enterPairing`);
 *   - the solo start line, which carries the call's disclosure too: its last sentence, which names
 *     0 for help, while the call is in the linked call (`enterLinked`);
 *   - "Connected.": its last sentence, which names 0 for help, in the same place;
 *   - the store and lane readback: its question, while the call is at the readback. The pairing
 *     dialog words it, by where it stands as the line is sent (`pairing/`). When 1 is accepted
 *     before it is sent, the caller still hears the store and the lane, first. It is withdrawn only
 *     on a way back to the welcome (below);
 *   - the pause message: "Press star to resume.", while speech is paused and the call is outside
 *     the keypad menu (the pause dialog, told of each star through the key places);
 *   - a line of the outcomes dialog whose last sentence names a key, said as an outcome: that
 *     sentence, in the place the dialog gives for the line (`sayOutcome`). A request's status is
 *     not such a line: none names a key;
 *   - the draft dialog's lines that end with "Press 6 for its status.": its refusal of a send
 *     while a request is open, its refusals of a withdrawal that name 6, and its ends of an offer
 *     to withdraw that name 6, each said for a consent or the end of a confirmation, for which the
 *     dialog is handed the session through `places.statusView`. Its other refusals of a send or
 *     of a withdrawal, and its other lines about the end of a confirmation, name no key.
 *   For the draft dialog's lines the place is outside the keypad menu and a draft's readback
 *   (`status`), an offer to withdraw that waits included; when the keypad menu is open as the place
 *   is taken, the place is the menu where it stood, and any move of the menu leaves it. So the end
 *   of an offer that the hash key stopped to open the menu is said whole, since the menu opens as
 *   that end is handled. A line of the outcomes dialog takes the place it gives: the linked call,
 *   as the solo start line does; the pause, as the pause message does; or `status`.
 *   For every kind but two, the welcome, whose choices follow the welcome menu as it is whenever
 *   the welcome is sent, and the store and lane readback, whose question follows the pairing dialog
 *   the same way, the place is taken once the input that queued the line has been handled
 *   (`key-places.ts`): a key, a digit entry or the end of a partial code, a speech turn as it
 *   arrives and as its answer is acted on, a message, a notice, a consent, the end of a
 *   confirmation. So the moves of that input itself do not count, and an input on its own keeps
 *   the whole line. A refusal of a withdrawal, queued when the request facade answers, takes the
 *   place of the consent that asked for it, so an input handled after the consent counts also
 *   when it came before the refusal was queued. A call that has left the place and come back
 *   before the line is first sent says the line without its sentence. A line said again (by 7 or
 *   a repeat asked for in speech, also in place of a line of the keypad menu, as a kept outcome
 *   released, or as a copy that the speech queue sends again after a platform error) is worded as
 *   the call stands then. A fault in the check, or in taking the place, gives the line without that
 *   sentence, since nothing says then that the key does what it says; one in wrapping the session
 *   for the draft dialog hands it a view whose answers never carry "Press 6 for its status."
 *   (`withoutStatusKeyView`), so that the consent or the end still reaches it. A fault of the key
 *   places that reaches the conversation there is logged (`conversationPlaceFailed`) and is no
 *   failed step (`keySentence`, `statusSession`).
 *   The solo dialog's line after a resolved request invites "I'm finished" or, while speech is
 *   paused, names star and 8. Neither "I'm finished" nor 8 gives a review total in the keypad menu
 *   or while a confirmation waits, and the line states no fact the caller must hear: it has a check
 *   of the linked call as the kinds above have, and is said whole or, when the check gives false or
 *   there would be no review total as it is sent, not at all (`solo/`).
 * - Withdrawn if the call leaves the place it was queued for before it is sent (`withdraw`). The
 *   controller hands every dialog one view of the session (`watched-session.ts`; for a consent or
 *   the end of a confirmation, the draft dialog gets it wrapped by `places.statusView`), which
 *   tells it the ids the queue gave back for the lines a dialog queued while it watched, also
 *   when the dialog threw (a call to the speech queue that throws gives back none, below), and it
 *   places each such line with what the line holds for (`Holds`):
 *   - help with nothing pending, the last answer said again (7, or a repeat asked for in speech
 *     with nothing pending), and the prompt for a key with no action, the welcome's included: the
 *     context they were queued in. The last answer said again holds for it whatever it repeats,
 *     and so do an earlier answer said in place of a line of the keypad menu (below) and the
 *     status said for a repeat after a request's outcome (`statusAgain`).
 *     The prompt holds for its context, not for a place in the keypad menu: after 5 then 2 in the
 *     item list it is still true, and said;
 *   - the keypad menu's lines (an item, the action menu, the quantity prompt, the range prompt) and
 *     the menu's keys said in answer to speech: the place where the menu stood. They are withdrawn
 *     once the menu moves: to another item, another menu, a change for the readback, or the linked
 *     call. A step that left the menu open but got no id for its line, as when the call to the
 *     speech queue threw, counts as a move too (`guidedStep`). The quantity prompt said again for a
 *     quantity entry, and the range prompt, keep the place. Each is a line of the menu, and so is
 *     the prompt for a key with no action queued while the menu is open, though it holds for its
 *     context (above). 7 and a repeat asked for in speech do not say these lines again outside the
 *     menu, but after a call to the speech queue that throws, or a send that fails (below). The
 *     lines that close the menu name no key and are said, unless the step that queued them threw
 *     (`guidedStep`). One of them, "You have left the keypad menu.", said for 0 in the item list,
 *     is passed over by 7 and a repeat asked for in speech as a line of the menu is; the others
 *     are said again as any answer is;
 *   - the line that the review total waits, the recovery prompt, the line after two questions
 *     back, the refusal of an unsupported request, and the two lines that a request is already
 *     open (said in place of a question back, and the draft dialog's refusal of a change): until
 *     the call enters the keypad menu. Otherwise they stay, an offer to withdraw opened by 6
 *     included, and those the confirmation words are worded by it as they are sent;
 *   - the pairing dialog's lines: the context the step that queued them leads to, whether the step
 *     was taken for a key, a code, the end of a partial code, speech, a message or a timer of the
 *     dialog (`pairingStep`);
 *   - but for the line of its step to the readback, which is the store and lane readback itself:
 *     until the call is back at the welcome or in the code entry. It stays as the call goes on to
 *     the wait, to the linked call and anywhere from there, so that no call is connected to a store
 *     and a lane it was not told.
 *   The welcome menu withdraws its own choices and its lines for speech once the call enters its
 *   linked call (`WelcomeMenu.stop`) or the staffed path (`WelcomeMenu.staffedPathEntered`, from
 *   `enterPairing`). The draft dialog drops its own lines about a key when their confirmation
 *   ends, and its line said in place of a reading once a later reading starts; the gate drops its
 *   own lines when it closes.
 * - Not said at all. 7, or a repeat asked for in speech with nothing pending, handled while an
 *   answer queued before it may still be waiting to be sent (`WatchedSessions.answerWaiting`), gets
 *   no line of its own: the line said again, or "There is nothing to repeat yet.", is withdrawn at
 *   once (`repeatLast`). Handled once they have all been sent, outside the keypad menu, and not
 *   answered with a request's status, it does not say a line of the menu again, nor the line that
 *   the menu was left, which is marked as one (`guidedStep`): when the last answer sent is such a
 *   line, the line said again is taken back at once, and in its place the call says the last answer sent from
 *   outside the menu, worded as it is sent and held for the context as a line said again is, or
 *   "There is nothing to repeat yet." when it has sent none (`repeatLast`). That answer is the last
 *   one sent that is not marked as a line of a menu and was queued while no keypad menu was open, or
 *   closed one, or is an answer of the outcomes dialog, such as the review total announced while
 *   the menu is open (`watched-session.ts`): most often the last answer before the menu
 *   opened, which can be a line about how an earlier request ended, such as the line that it was
 *   cancelled when the hash key ended its readback to open the menu. A prompt for a key with no
 *   action, queued while the menu is open, is a line of the menu too (`noAction`), since the 0 it
 *   names does not act as it says outside the menu. A call to the speech queue can throw once the
 *   queue has queued or dropped a line, and then gives back nothing: a line it queued is neither
 *   counted as waiting (`WatchedSessions.answerWaiting`), marked, placed nor taken back, so the
 *   line said again for a repeat whose call threw is left to be said, held for no context, also
 *   when it is a line of the menu. So a line whose `say` threw is taken by the view as it was noted
 *   when queued (`watched-session.ts`): a line of the menu is not taken for one, and a repeat can
 *   say it again; queued while no keypad menu was open, as the item line is when the hash key opens
 *   the menu, it can be taken once sent for the last answer sent from outside the menu, which a
 *   later repeat can say in place of a line of the menu; and a line that closed the menu, or the
 *   review total, queued while it was open, is not taken for that answer. A take-back that fails,
 *   as the queue's `cancel` throws, is logged, and the line of the menu said again holds for the
 *   context, with nothing in its place; the speech queue's `cancel` drops the line before anything
 *   in it can throw, so that line is gone by then. After a send that fails, the view takes the line
 *   the queue dropped for the last answer sent, while the queue keeps its earlier one
 *   (`watched-session.ts`). If the dropped line is no line of the menu and the kept one is, a
 *   repeat says that line of the menu again. If the dropped line is a line of the menu and the kept
 *   one is not, a repeat says the last answer sent from outside the menu in place of the kept one,
 *   which is skipped when it is another line. A dropped line from outside the menu is also taken
 *   for the last answer sent from outside the menu, so a later repeat can say it in place of a line
 *   of the menu, worded as it is sent then, though its own send failed. The draft dialog's line for
 *   a key the gate discarded is withdrawn, if it has not been sent yet, once the gate starts a
 *   later reading of that confirmation, for a 7 or as a re-prompt (`followKeyLines`): the reading
 *   names the keys that act then.
 * - Said as it was queued, wherever the call has moved by then: a copy that the speech queue sends
 *   again after a platform error, which the queue makes on its own, of a line of fixed words. The
 *   queue renders every copy again as it sends it, so a copy of a line worded as it is sent, the
 *   seven kinds above among them, is worded as the call stands when the copy is sent (above).
 * A withdrawn line was never sent: it is not the last answer that a repeat says again, nothing is
 * logged as sent for it, and a withdrawn prompt for a key with no action gives back the time of
 * the prompt before it. When each input comes after every line queued before it was sent, none of
 * those lines is left for the input to withdraw. Lines are still withdrawn then in two ways: a line
 * queued while an input is handled, which the same input takes back or moves away from before it
 * is sent, as when a step of the keypad menu throws (`guidedStep`), or when 6, the status asked for
 * in speech, or a repeat after a request's outcome takes back the last answer that releasing the
 * kept outcomes queued again (`replayKeptOutcomes`); and a line still waiting when the call moves
 * with no input, as when a confirmation's time runs out. A withdrawal by the controller that fails
 * is logged (`conversationWithdrawFailed`) and changes nothing else: it is no failed step, so it
 * decides nothing about whether a turn is reported to the gate. The one exception is the take-back
 * in `replayKeptOutcomes`: a queue that throws there is a failed step (`replay`), as before.
 *
 * Messages. The controller hears the call's messages from the session facade. Its listener reads,
 * queues speech, and moves or ends the call only as a step of the pairing dialog or the outcomes
 * dialog's words say; it takes no step through a facade, since a delivery may run inside a
 * register step. Each announcement has exactly one module that gives words for it
 * (`wiring/subscriptions.ts` lists every listener):
 * - `pairingLinked` and `pairingNotCompleted` go to the pairing dialog, as a step of the staffed
 *   path (see "Modes");
 * - every other announcement goes to the outcomes dialog (`outcomes/`), which gives the lines to
 *   say and queues nothing itself. Each line is queued here, in order (`sayOutcome`), at the
 *   priority the dialog gives and under its coalescing key when it has one: an outcome about a
 *   register write to a line uses `lineChangeKey(lineId, version)`, the key an alert about the
 *   same write uses, so the call says that change once. Each is worded as it is sent, from the
 *   view read then, with its last sentence said only while the call is in the place the dialog
 *   gives for it (see "Lines that name keys"). An answer among them, such as the review total, is
 *   no line of the keypad menu, also when the menu is open as it is queued. When the words say so,
 *   the call then ends (`endCall`; see "The end of the call"). A fault while the dialog gives its
 *   words is a failed step (`message`), and nothing is said for that announcement;
 * - the end of the lane (`laneEnded`) ends the call after its words, which say so; when they fail,
 *   the call still ends, with nothing said of the conversation's own, since the outcomes dialog is
 *   the one speaker of the lane's end. After the words, also when they fail, and at the end of the
 *   link, alerts stop following and the resolver forgets what it remembered.
 * The draft dialog hears the same messages, to end a confirmation that one of them overtakes.
 *
 * Notices. The controller hears the notices of the call's query facade too
 * (`notice-listeners.ts`). It subscribes once, as the call starts, as it does to the messages, and
 * the subscription ends as the call ends; one that cannot be made, or ended, is a failed step
 * (`noticeSubscribe`, `noticeUnsubscribe`), and the call goes on. Each notice is handed, inside the
 * handling of the notice (`places.during`), as a message is, to every notice listener the
 * conversation was built with, in their order, with the view of the session the flow was started
 * with, the one every dialog is handed: from the start of the call until it is over, in whatever
 * context the call is, and never before or after. A listener that throws is logged with fixed
 * words, nothing of the notice (`noticeListenerFailed`); that is no failed step, and the listeners
 * after it still get the notice. The lines a listener queues are its own: never placed, never
 * withdrawn here, also when a read of the view inside a step of a dialog delivers the notice, as
 * they are never taken for that step's lines (`handOut`). So a listener queues no line that names
 * a key (see "Lines that name keys"): nothing would withdraw it once the call has left the place
 * where the key does what it says. The route says nothing itself, and never throws into the
 * facade's delivery. The conversation is built with one listener (`conversationParts`), the call's
 * record of spoken facts (below), which queues the feed-loss notice when the register's source turns
 * stale, and one correction of a value that was stale as it was said: at the priority of an alert,
 * or of an answer while speech is paused. The draft dialog, the alerts dialog and the resolver
 * subscribe to the query facade themselves.
 *
 * The record of spoken facts (`session/facts/types.ts`). A notice listener that has the methods is
 * also told of each line the call says, and that the call is over (`notice-listeners.ts`); the
 * record takes both.
 * - A line (`said`): each time a line queued through the view of the session is rendered to words,
 *   in the same step, before the queue hands the words to the socket (`watched-session.ts`, "What
 *   is told of each rendering"; `tellSaid`). It is told with the call's clock, with what its words
 *   state when the line says so, and with a read of the view for that moment, which is made only if
 *   the listener asks. The lines that say what they state: the answer to a question about the bill
 *   (`answer`), the request's status (`sayStatus`, `statedByStatus`), the resolver's refusals
 *   (`sayResolution`, `statedByRefusal`), the earlier answer said again in place of a line of the
 *   keypad menu, as it was first queued (`repeatLast`), and the lines of the outcomes, alerts,
 *   guided and draft dialogs that are queued with it (`Utterance.states`). The words are never read
 *   for it.
 * - The end (`stop`): once, as the call ends, after the subscription to the notices.
 * A listener that throws at either is logged as for a notice, with the method's name, and the line
 * is said as it was rendered; so is a line that fails to say what it states, which is then told as
 * stating nothing. Neither is a failed step.
 *
 * The end of the call. The call ends itself after the words that end it: the outcomes dialog's
 * words for the end of the lane and for a completed checkout, the solo dialog's closing words once
 * the quiet after the review total is over (`endCall`), and the welcome menu's goodbye. The end is
 * asked through the view of the session (`watched-session.ts`, "The end of the call"), which from
 * then on drops every line that the speech queue would send after those words while they wait, from
 * the conversation and from every dialog that queues through the view: a line as urgent as the
 * least urgent of those words, or less. All of them end with an answer, so an answer and an alert
 * are dropped, while a safety line and an outcome are handed on, since the queue sends them before
 * a waiting answer: so is the status of a request that the lane's end expired, which arrives after
 * the announcement in the same step. The view's `repeat` repeats nothing then: 7 and a repeat asked
 * for in speech get the line that there is nothing to repeat, or the request's status after its
 * outcome, an answer, which is dropped, and 6 releases no kept outcome that way
 * (`replayKeptOutcomes`), since the queue releases them itself as it ends the call. Each line the
 * view drops leaves one log line of fixed words, with its priority (`conversationLineDropped`).
 * Once the queue has sent the end of the call, it drops every later line itself, with no log line:
 * a safety line or an outcome handed on then, and a copy it would send again after a platform
 * error, are not said and leave no trace. Inputs and messages are still routed until the call is
 * over; only what they would say after those words is dropped.
 *
 * Modes. The demo chosen at the welcome, by speech or with 1, starts a solo demo through the session
 * facade; once it has started the call is in the linked context of a solo demo. A code from the
 * cashier chosen there, by speech or with 2, hands the call to the pairing dialog (`pairing/`), with
 * the code when the caller said it at once, and so do these inputs of the staffed path until the
 * link: a full code from the code entry, the reports that the code entry cleared a partial code after
 * its idle time and that star cleared it, in the code entry alone (`digitsCleared`,
 * `digitsRestarted`), 1 and 2 at the store and lane readback, caller speech in the three pairing
 * contexts, which never reaches the model, the bare fact that the caller is active, and the pairing
 * announcements. In the readback and the wait every other key gets the prompt for a key with no
 * action, but 8 and 9, which a staffed call ignores silently. Each step of the dialog, one that its
 * own timer asks for included, says where the call goes (`PairingStep`): nowhere; the code entry,
 * with nothing typed in it, the readback or the wait for the cashier, as a staffed call; the linked
 * call of a staffed checkout, whose first line is said here (`enterLinked`); or back to the welcome
 * menu, with no mode. The welcome menu is stopped only as the call enters its linked call, or as the
 * call ends, so that it can still say the choices again: a mode that cannot be taken up, and a
 * staffed path that leads back to the welcome, are said by the welcome menu (`offerAgain`), with the
 * choices after the reason, so that both lines count before the choices are said again. As the call
 * enters the code entry, the readback or the wait, the welcome menu is told instead
 * (`enterPairing`): it withdraws its lines that offer the choice still waiting, and neither says the
 * choices again nor says goodbye while the call is on the path.
 *
 * The solo dialog (`solo/`). Once the call is in a solo demo, and only then, this dialog is told
 * that it started, of each announcement that the outcomes dialog words, but the lane's end, once
 * that dialog's lines are queued, and of each input of the caller. That includes the bare fact that
 * the caller is active (`callerActive`), which the session gives for an input that reaches the
 * conversation in no other way, such as speech that has begun, speech while speech interpretation is
 * paused, or a digit of an entry that is not complete: it is passed on to this dialog and to the
 * pairing dialog (`callerActed`), and at the welcome to the welcome menu, and the conversation does
 * nothing else with it. The words the solo dialog gives are queued as the outcomes dialog's lines
 * are, and can end the call (`sayWords`). A line it gives while it hears of a request's outcome
 * belongs to that outcome: 7 after it gives the request's status (see "The repeat after a request's
 * outcome"). It takes no key: 8 and 9 go to the session facade from here, once it has been told of
 * the input, and it is told when the simulated cashier took a 9 (`reviewBegan`). By itself it takes
 * one step through a facade, from its own timer: the signal of 9, some seconds after a request was
 * received, for which it asks whether the caller's words are still being worked out
 * (`SoloCall.workingOut`). It is also told each time the review total was just said with its repeat
 * offer on a checkout marked ready, its total stated (`reviewTotalSaid`), and counts from there the
 * quiet that ends the call. That is decided from the words rendered and the view they were worked
 * out from, whatever asked for them, and told in the same step, once the time they take to say
 * counts (`spokenBy`). Telling it changes nothing of the line, and a dialog that throws there is a
 * failed step, as at its other steps. It is stopped once, as the basket goes or the call ends, and
 * is then told nothing more.
 *
 * When the lines said have been spoken (`spokenBy`). It is an estimate from their words, one line
 * after the other, until the call's playback tracker reports one of them as finished
 * (`CallFlow.lineSent`): that line and every line said before it are then over, and the lines said
 * after it count, by their estimates, from that moment. Each line's place is its own, also among
 * lines sent in one step, as it is kept as the line is sent. An utterance that is none of these
 * lines, such as a readback or a notice of the session itself, is not counted, and as it finishes it
 * can only move the time on: the lines said after it count from then, and nothing before it is
 * taken as over for it. There is one exception: whatever is sent first after a line whose send
 * failed stands for that line, also a readback or a notice, and its report takes all before it as
 * over. That is safe: the lost line was never heard, and a whole quiet still follows the report. A
 * report of a line older than one already finished changes nothing, and a line that was cut off
 * counts whole until a later one has finished. After each other report the solo dialog is told that
 * the time may have changed (`lineFinished`), and the conversation does nothing else with it.
 * On a phone call only the event tracker can report a line as finished, from the platform's events
 * about speech, whose values are still assumed; with the fail-closed tracker, the default, the
 * estimate stands. A call typed at a terminal has reports.
 *
 * The wait for an answer (`waiting-line.ts`). When the resolver has not answered a turn within
 * WAITING_LINE_AFTER_MS, the caller hears "One moment." once, while that turn is still current and
 * no confirmation is pending. It is no line of the conversation (`FlowSpeechQueue.sayAside`): the view
 * notes nothing of it, so 7 and a spoken repeat never say it, no notice listener is told of it, and
 * it is not placed. For `spokenBy` it counts as any utterance that is none of these lines. The wait
 * also ends when the resolver gives the turn up while the turn stays current, as it does when what
 * the view can give changes or when it is told to forget: no answer would follow the line then.
 *
 * The line nobody heard. An answer, a refusal or the recovery prompt can be cut off by the caller's
 * voice before any of it was heard: the caller spoke again into the silence. The session says when
 * that is certain (`FlowSpeechQueue.cutUnheard`); in any doubt nothing here applies. When the
 * caller's new words then ask for nothing new (`asksNothingNew`), and no confirmation is pending,
 * the last answer is said again first (`sayUnheard`), worded as it is sent, as a repeat is, and then
 * the line for the new words as ever: the recovery prompt, the refusal or the question back takes
 * its own place, counts as it always does and is what 7 says next. A lost failure line that is the
 * same as the line for the new words is said once, as that line. Only the last answer is kept, and
 * only for the next words worked out: when they are a question or any other task, that is answered,
 * and the line is left behind; a key leaves it behind too. While a confirmation is pending the
 * consent gate reads its own words again, and the lines are as ever. A question back is never said
 * again this way: the caller's next words would be read as its answer.
 * The line may be out of date, or told already. So it is not said when, since it was first sent, the
 * call has said an outcome or a safety line (the session then no longer reports it as unheard), a
 * correction of a value, or any line that states a question that the line stated (`noteStated`).
 * The answer to a request to follow a line is not said after any alert, which may have told the end
 * of that watch. That is looked at as the line is about to be sent, since an outcome can wait ahead
 * of it. "One moment." changes nothing, nor does an alert about something else for any other line.
 * Before a lost status of a request the outcomes that the queue kept are said, and the status is then
 * left out like any line before an outcome. What lines state, and which alerts were said, is known
 * only with a listener that takes lines, as the conversation is built (see "The record of spoken
 * facts").
 *
 * No method throws, and no listener or method calls the intent provider except through the
 * resolver. Log lines carry fixed words only: never a key, a digit, a transcript or spoken text.
 */

/** The dialog modules one conversation routes between, built once per call. */
export interface ConversationParts {
  readonly welcome: WelcomeMenu;
  readonly resolver: Resolver;
  readonly draft: DraftDialog;
  readonly guided: GuidedMenu;
  readonly alerts: AlertsDialog;
  readonly help: HelpDialog;
  readonly pause: PauseDialog;
  /**
   * Where the call stands for the lines that end with a sentence naming a key (`key-places.ts`),
   * shared with the pause dialog. Without it the conversation keeps its own, and the pause dialog
   * it was not handed to says its whole message.
   */
  readonly keyPlaces?: KeyPlaces;
  /** The staffed path until the link (see "Modes"). Without it the conversation builds its own. */
  readonly pairing?: PairingDialog;
  /**
   * The words for every announcement but the two about pairing (see "Messages"). Without it the
   * conversation builds its own.
   */
  readonly outcomes?: OutcomesDialog;
  /**
   * What a call says and does only in a solo demo (see "Modes"). Without it the conversation builds
   * its own.
   */
  readonly solo?: SoloDialog;
  /**
   * The parts of the call that hear the query facade's notices with the call's session
   * (`notice-listeners.ts`), each notice handed to them in this order (see "Notices"); those that
   * take them also get each line the call says, and the end of the call (see "The record of spoken
   * facts"). Without it, none.
   */
  readonly noticeListeners?: readonly NoticeListener[];
}

const TOTAL: Question = Object.freeze({ field: 'total' });
const LATEST_CHANGES: Question = Object.freeze({ field: 'changes' });
const ALL_DISCOUNTS: Question = Object.freeze({ field: 'discount' });

const CLOSED: GuidedStep = Object.freeze({ kind: 'closed' });
const ABANDONED: Resolution = Object.freeze({ kind: 'abandoned' });
const UNSUPPORTED: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unsupported',
  item: null,
});

/** The request states a withdrawal is offered in: before the cashier approved. */
const UNAPPROVED: ReadonlySet<RequestStatus> = new Set<RequestStatus>([
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
]);

/**
 * The announcements whose lines are a request's outcome: said last, they have 7 and a repeat asked
 * for in speech say the request's status (see "The repeat after a request's outcome").
 */
const REQUEST_OUTCOMES: ReadonlySet<OutcomeAnnouncement['kind']> = new Set<
  OutcomeAnnouncement['kind']
>(['requestStatus', 'receiptOutstanding', 'approvedWaiting']);

/** The announcement of a checkout marked ready, for a review total that is said again. */
const REVIEW_TOTAL: OutcomeAnnouncement = Object.freeze({ kind: 'basketReady' });

/**
 * A line of the outcomes dialog or the solo dialog as it was said, such as a request's outcome: its
 * words, and the view they were worked out from.
 */
interface SaidOutcome {
  readonly words: string;
  readonly view: BasketView;
}

/** The view when it cannot be read: words from it state no fact about the bill. */
export const NO_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });

const GUIDED_CONTEXTS: ReadonlySet<KeypadContext> = new Set<KeypadContext>([
  'guidedItems',
  'guidedAction',
  'guidedQuantity',
]);

const CONFIRMATION_CONTEXTS: ReadonlySet<KeypadContext> = new Set<KeypadContext>([
  'draftConfirmation',
  'withdrawalConfirmation',
]);

/** The staffed path before the link: the pairing dialog takes the call's input there. */
const PAIRING_CONTEXTS: ReadonlySet<KeypadContext> = new Set<KeypadContext>([
  'pairingCode',
  'pairingReadback',
  'pairingWait',
]);

/**
 * What the keys of a confirmation context do that help names, in each state the confirmation can
 * be in as help is said (`WaitingStage`):
 * - armed (a reading heard to the end, and the guard window passed): 1, 2, 7 and star. The gate
 *   keeps the hash key until the replays have stopped. In answer to a speech turn not known to have
 *   been reported to the gate as worked out, 2, 7 and star (`ARMED_UNREPORTED`);
 * - stopped (three interrupted readbacks, and none in flight): 2, 7, star and the hash key. The
 *   gate drops every 1;
 * - reading (every other state): 2 and star, the only keys sure to act as help says in each such
 *   state. A reading queued before help and still being read as help is sent is said before it,
 *   and one queued after help, while help waits to be sent, can only come after it; while a replay
 *   is on its way, or no reading has had words since one had none, the gate tries the reading
 *   again by itself once the caller has spoken, unless the confirmation ends first. Every reading
 *   that is said names 1, 2 and 7, and the words said in its place while the bill cannot be
 *   checked name 7 and 2; an offer whose request no longer stands as offered ends at any key the
 *   gate takes. A reading whose send failed was not said, though the gate takes it as being read.
 * 2 cancels a draft or keeps the request an offer would withdraw, and star pauses, in every state.
 */
const ACTING_BY_STAGE: Readonly<Record<WaitingStage, ReadonlySet<KeyActionKind>>> = Object.freeze({
  armed: new Set<KeyActionKind>([
    'send',
    'withdraw',
    'cancel',
    'keepRequest',
    'repeatReadback',
    'pause',
  ]),
  stopped: new Set<KeyActionKind>([
    'cancel',
    'keepRequest',
    'repeatReadback',
    'pause',
    'guidedMenu',
  ]),
  reading: new Set<KeyActionKind>(['cancel', 'keepRequest', 'pause']),
});

/**
 * Armed, in answer to a speech turn not known, as help is said, to have been reported to the gate
 * as worked out: the gate may still hold the confirmation for that turn, and the first 1 would then
 * send or withdraw nothing. 2, 7 and star.
 */
const ARMED_UNREPORTED: ReadonlySet<KeyActionKind> = new Set<KeyActionKind>([
  'cancel',
  'keepRequest',
  'repeatReadback',
  'pause',
]);

/** The same key table with only the keys whose actions are named. */
function onlyActions(table: KeyTable, acting: ReadonlySet<KeyActionKind>): KeyTable {
  const keys: Partial<Record<DtmfKey, KeyAction>> = {};
  for (const key of DTMF_KEYS) {
    const action = table.keys[key];
    if (action !== undefined && acting.has(action.kind)) keys[key] = action;
  }
  return Object.freeze({ ...table, keys: Object.freeze(keys) });
}

/** The keypad context of a confirmation, by what waits for its key. */
function confirmationContext(subject: Confirmation['subject']['kind']): KeypadContext {
  return subject === 'draft' ? 'draftConfirmation' : 'withdrawalConfirmation';
}

/** A read of the consent gate that failed: told apart from a read that found nothing pending. */
const UNREADABLE = 'unreadable';

/**
 * A turn that was not left to the resolver: the controller answered it here, at once, or a step
 * failed before the resolver took it.
 */
const AT_ONCE = 'atOnce';

/**
 * Whether a speech turn counts as worked out: only then is the consent gate told
 * (`gate.understood`) about a turn that is still current when its answer comes, so that a
 * confirmation the turn holds no longer waits for it (docs/TRD.md, section 9.4). This is the only
 * place that decides it.
 *
 * `answer` is the resolver's resolution, or `AT_ONCE` for a turn that was not left to the resolver.
 * `failed` says whether a step logged a failure while the controller handled the turn, as it
 * arrived or while its answer was acted on: a step of the controller's own (`conversationFailed`),
 * or one of the draft dialog's (`draftDialogFailed`), which counts what it logs
 * (`DraftDialog.failures`). A failure that is not logged is no failed step. `askedBack` says
 * whether the call asked the caller the question back of a `clarify` resolution; it did not when a
 * request is open and the open-request line was said in its place (`askBack`).
 *
 * Two cases count, each only when nothing failed: a turn answered here, at once (the welcome, the
 * keypad menu, a call with no basket, a caller who is finished, speech after the end), and a turn
 * the resolver answered with anything but these:
 * - `abandoned`: the resolver dropped the words;
 * - a question back the call asked ("How many should remain?", "Which coffee do you mean ...?",
 *   "Do you mean ...?"): the caller's answer is still to come, and a 1 may be that answer;
 * - the recovery prompt, for any reason, the line after two questions back included: the words
 *   were not understood.
 * A question back that was not asked, because the open-request line was said in its place, counts,
 * and so do a refusal, an answer about the bill or the status, a change, a watch, the alerts, help
 * and a spoken repeat. The words after a refusal offer a 1 only in answer to a turn that was
 * reported, and that 1 counts at once, unless the caller has spoken again since. The words of a
 * turn that does not count were not worked out: a confirmation the turn holds waits on, until the
 * first 1, a reading of the readback again, the end of the confirmation, or a later turn that
 * counts, such as the caller's answer to the question.
 */
function workedOut(
  answer: Resolution | typeof AT_ONCE,
  failed: boolean,
  askedBack = false,
): boolean {
  if (failed) return false;
  if (answer === AT_ONCE) return true;
  switch (answer.kind) {
    case 'abandoned':
    case 'recover':
      return false;
    case 'clarify':
      return !askedBack;
    default:
      return true;
  }
}

/** What the controller learnt as a speech turn arrived. Set once the arrival is over. */
interface Arrival {
  /** True when a step logged a failure while the turn arrived. */
  failed: boolean;
}

/** An answer as it was last said (see "The line nobody heard"). */
interface StatedAnswer {
  /** The questions about the bill that its words answered (`Utterance.states`). */
  readonly states: readonly Question[];
  /** True once a later line has corrected a value, or answered one of those questions. */
  overtaken: boolean;
  /** True once any alert has been said since. It may have told the end of a watch. */
  alerted: boolean;
}

/**
 * True when two resolutions get the same failure line with nothing pending: the recovery prompt, or
 * the refusal of an unsupported request.
 */
function sameFailureLine(one: Resolution, other: Resolution): boolean {
  if (one.kind === 'recover' && other.kind === 'recover') {
    return (one.reason === 'clarificationLimit') === (other.reason === 'clarificationLimit');
  }
  return (
    one.kind === 'refuse' &&
    other.kind === 'refuse' &&
    one.reason === 'unsupported' &&
    other.reason === 'unsupported'
  );
}

/**
 * The answer to a speech turn the controller acts on, as each line queued for it that reads its
 * answer as it is sent (`answerAsSaid`) is worded by it: such a line names 1 for a waiting
 * confirmation only once the turn whose answer it has is known to have been reported to the gate
 * as worked out. The line has this answer until a repeat asked for in speech goes to the last
 * answer again after the line was first worded, and from then the answer of the latest such
 * repeat. Other lines, the menu's keys said in answer to speech among them, read no answer.
 */
interface Answer {
  /**
   * True once the gate was told that the turn was worked out, false once it is known that it was
   * not; null while the answer is still being acted on.
   */
  reported: boolean | null;
}

/**
 * True when a line may name 1 for a confirmation waiting for its key: it answers no speech turn,
 * or one the gate was told was worked out. Otherwise the gate may still hold the confirmation for
 * that turn, and a 1 would then not count.
 */
function mayNameOne(answer: Answer | null): boolean {
  return answer === null || answer.reported === true;
}

/**
 * The confirmation waiting for its key as a refusal words what still waits after it: as it stands
 * when a 1 may be named (`mayNameOne`), and otherwise as being read, so that the refusal is said
 * alone.
 */
function refusalWaiting(
  answer: Answer | null,
  waiting: WaitingConfirmation | null,
): WaitingConfirmation | null {
  if (waiting === null || mayNameOne(answer)) return waiting;
  return { ...waiting, stage: 'reading' };
}

/**
 * How long a line that names keys holds, by the keys it names (see "Lines that name keys" above):
 * - `context`: the keys of the keypad context it was queued in. Help and the last answer said
 *   again with nothing pending, or an earlier answer said in place of a line of the keypad menu,
 *   when not withdrawn at once (`repeatLast`), the status said for a repeat after a request's
 *   outcome (`statusAgain`), and the prompt for a key with no action, with what the welcome menu
 *   queued before it threw. Withdrawn once the call leaves that context;
 * - `position`: the keys of the keypad menu where the menu stood: an item, the action menu, the
 *   quantity prompt, the range prompt, and the menu's keys said in answer to speech. Withdrawn once
 *   the menu moves to another place, or the call leaves the menu's context; what a step of the
 *   menu queued before it threw, at once (`guidedStep`). Each is a line of the menu, which 7 and a
 *   repeat asked for in speech do not say again outside the menu (`repeatLast`), but after a call
 *   to the speech queue that throws, or a send that fails;
 * - `menu`: keys of the linked call that the keypad menu does not offer (6 for the status, the hash
 *   key, 0 for help). The line that the review total waits, the recovery prompt, the line after two
 *   questions back, the refusal of an unsupported request, and the two lines that a request is
 *   already open (said in place of a question back, and the draft dialog's refusal of a change),
 *   with what the draft dialog queued for a change before it threw (`propose`). Withdrawn once the
 *   call enters the keypad menu;
 * - `connection`: the store and lane readback, which names its keys only if the call is still at the
 *   readback as it is sent. Kept in the wait and from the link on; withdrawn once the call is back
 *   at the welcome or in the code entry.
 * A line whose call to the speech queue threw is not placed: no id came back for it.
 */
type Holds = 'context' | 'position' | 'menu' | 'connection';

/** A line that names keys, queued and perhaps not sent yet, with what it holds for. */
interface Placed {
  readonly id: UtteranceId;
  /** The keypad context the call was in when the line was queued. */
  readonly context: KeypadContext;
  readonly holds: Holds;
  /**
   * For the prompt for a key with no action: when it was queued, and when the prompt before it
   * was, which a withdrawal gives back.
   */
  readonly prompt?: NoActionMark;
}

interface NoActionMark {
  readonly at: number;
  readonly before: number | null;
}

/**
 * True when the draft dialog refused a change because a request is open, read without trusting the
 * shape of what it returned. A result that cannot be read is no such refusal, and no failed step.
 */
function refusedAsOpen(made: unknown): boolean {
  try {
    if (typeof made !== 'object' || made === null) return false;
    const { ok, error } = made as { readonly ok?: unknown; readonly error?: unknown };
    return ok === false && error === 'requestOpen';
  } catch {
    return false;
  }
}

/**
 * True when the draft dialog made a draft and asked for its readback, read without trusting the
 * shape of what it returned. A result that cannot be read is no such draft, and no failed step.
 */
function draftMade(made: unknown): boolean {
  try {
    if (typeof made !== 'object' || made === null) return false;
    return (made as { readonly ok?: unknown }).ok === true;
  } catch {
    return false;
  }
}

/** Builds the call flow of one call over its dialog modules. */
export function createConversationFlow(deps: DialogDeps, parts: ConversationParts): CallFlow {
  const { facades, logger, clock, scheduler } = deps;
  const { welcome, resolver, draft, guided, alerts, help, pause } = parts;
  const pairing = parts.pairing ?? createPairingDialog(deps);
  const outcomes = parts.outcomes ?? createOutcomesDialog(deps);
  const solo = parts.solo ?? createSoloDialog(deps);
  /** The notice listeners, as the conversation was built with them (see "Notices"). */
  const listeners: readonly NoticeListener[] = Object.freeze([...(parts.noticeListeners ?? [])]);
  const inputs = contextInputs(deps.config.timing);
  /**
   * Where the call stands for the lines that end with a sentence naming a key (`key-places.ts`):
   * told every move of the context and of the keypad menu, and run around the handling of every
   * input (`places.during`), so that each such line takes its place once its input is handled.
   */
  const places = parts.keyPlaces ?? createKeyPlaces();

  let context: KeypadContext = 'welcome';
  /** Null until a mode is chosen. */
  let mode: CallMode | null = null;
  /** When the prompt for a key with no action was last queued. */
  let lastNoActionAt: number | null = null;
  /** The confirmation the hash key ended: the keypad menu opens once that end is reported. */
  let menuAfterEnd: ConfirmationId | null = null;
  /**
   * The one view of the session used for every step here and handed to every dialog module,
   * wrapped by `places.statusView` for the draft dialog's consent and end of a confirmation
   * (`watched-session.ts`): the session itself, which also tells the conversation the ids of the
   * lines a dialog queued while the conversation watched, whether an answer queued earlier may
   * still be waiting to be sent, and whether the last answer sent is a line of the keypad menu,
   * with the last answer sent from outside the menu, which line was said last, of any priority,
   * leaving out the lines of the menu, and whether a request was sent since the answer a repeat
   * would say told that nothing was (`repeatLast`), but for a line whose call to the speech queue
   * threw, which gives back no id, and a line whose send failed or was refused, which the view
   * takes for sent (see "Lines that name keys"). It reads whether the menu is open, by the keypad context, as each answer is
   * queued. Once the end of the call was asked through it, it drops each line that would be said
   * after the words that end the call, and each such line leaves one log line of fixed words, with
   * its priority (see "The end of the call"). It tells of each line as it is rendered to words, for
   * the listeners that take them (`tellSaid`).
   */
  const watched = watchSessions(
    () => GUIDED_CONTEXTS.has(context),
    (priority) => {
      try {
        logger.info(
          { event: 'conversationLineDropped', priority },
          'a line queued after the end of the call was asked was dropped',
        );
      } catch {
        // A failing log line never stops the call.
      }
    },
    (line) => {
      tellSaid(line);
    },
  );
  /**
   * The lines that name keys and may not have been sent yet, each with what it holds for: each is
   * withdrawn once the call has left the place it was queued for (`withdraw`).
   */
  let placed: Placed[] = [];
  /**
   * The draft dialog's lines for keys the gate discarded, with the confirmation they were said
   * for: each is withdrawn, if it has not been sent yet, once the gate starts a later reading of
   * that confirmation (`followKeyLines`).
   */
  let discarded: { readonly confirmation: ConfirmationId; readonly ids: UtteranceId[] } | null =
    null;
  /** The view of the session the flow was started with: the same object for the whole call. */
  let held: FlowSession | null = null;
  let stopHearing: Unsubscribe | null = null;
  /** Ends the subscription to the query facade's notices (see "Notices"). */
  let stopNotices: Unsubscribe | null = null;
  let begun = false;
  let over = false;
  /**
   * How many failures the controller has logged. With the draft dialog's own count it is read as
   * the controller starts and ends each part of its work on a speech turn (the turn's arrival, and
   * the action on its answer: `stepFailures`), so a failure counts only for the turn being handled
   * when it was logged.
   */
  let failures = 0;
  /** The answer to a speech turn the controller is acting on now, inside the turn's action. */
  let acting: Answer | null = null;
  /**
   * The last turn whose repeat, asked for in speech, went to the last answer again (`sayAgain`):
   * the answer to that turn, and how many such turns there have been (`answerAsSaid`).
   */
  let spokenRepeat: { readonly answer: Answer | null; readonly count: number } = {
    answer: null,
    count: 0,
  };
  /** The render functions of the lines queued for a request's outcome (`REQUEST_OUTCOMES`). */
  const requestOutcomes = new WeakSet<() => string>();
  /**
   * Each request's outcome said since the last 7, or spoken repeat, that queued the request's
   * status (`statusAgain`): null before the first such line is queued, and once the latest one is
   * first rendered. A line withdrawn or dropped before it is rendered leaves them here, read by
   * nothing, until the next such line starts afresh.
   */
  let outcomesSince: SaidOutcome[] | null = null;
  /**
   * The status line that the last 7, or spoken repeat, after a request's outcome queued, sent or
   * not (`statusAgain`), until 6 or the status asked for in speech takes it back (`requestStatus`).
   */
  let statusRepeated: UtteranceId | null = null;
  /**
   * How many lines had been said when the last draft was made (`propose`): until another is said,
   * the readback came after the last of them, though the view does not see the readback
   * (`saidOutcomeLast`). Null before the first draft.
   */
  let saidBeforeReadback: number | null = null;
  /** The resolution each line of the resolver's own words was queued for, by its render function. */
  const saidFor = new WeakMap<() => string, Resolution>();
  /** The render functions of the lines with a request's status (`sayStatus`). */
  const statusLines = new WeakSet<() => string>();
  /** The answer that a later turn has settled, by its id: it is not said again as unheard. */
  let settledAnswer: UtteranceId | null = null;
  /** What the last answer said stated, and whether a later line has overtaken it (`noteStated`). */
  let answerStated: StatedAnswer | null = null;
  /** The same of the answer that is being said again as unheard, until it has been sent. */
  let unheardStated: StatedAnswer | null = null;
  /** Ends the wait for "One moment." of the latest question. Calling it again does nothing. */
  let stopWaiting: () => void = () => undefined;
  /** The latest turn the resolver took, until its answer was acted on (`SoloCall.workingOut`). */
  let withResolver: Turn | null = null;
  /** True from the start of the call's solo demo until its basket goes or the call ends. */
  let soloOn = false;
  /** True while the solo dialog hears of a request's outcome (see "The solo dialog"). */
  let soloHearsOutcome = false;
  /**
   * True when the session failed as it was told that speech starts afresh, until the next words:
   * whether they were begun before is then not known, and they are not used (see "Words begun before
   * the basket").
   */
  let afreshUnknown = false;
  /**
   * The clock time by which every line said so far through the view of the session has been spoken:
   * by the estimate of `estimatedSpeakingMs`, counted from the last line reported as finished where
   * one was (see "When the lines said have been spoken").
   */
  let spokenBy = 0;
  /**
   * How long the lines said so far take to say, all together, by the same estimate. A line's place
   * among them is this time as the line was sent, so what has been added since is the lines after it.
   */
  let saidMs = 0;
  /** `saidMs` as the latest line reported as finished was sent. */
  let finishedMs = 0;
  /**
   * True from a line being said until the next utterance is sent (`lineSent`), which is that line,
   * or, when its send failed, whatever is sent after it, also a readback or a notice of the session:
   * the exception in "When the lines said have been spoken".
   */
  let saidUnsent = false;
  /** The words of the line that `saidUnsent` is about; null once an utterance was sent. */
  let unsentWords: string | null = null;
  /**
   * The line of the outcomes dialog or the solo dialog rendered last, until `tellSaid` takes it in
   * the same step, for the review total (`reviewTotalSaid`). One that gave no words stays here until
   * the next line is said, and matches no words.
   */
  let lastWorded: SaidOutcome | null = null;

  /* Logging: fixed words only. */

  const log = (fields: Readonly<Record<string, string>>, message: string): void => {
    try {
      logger.info(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const failed = (step: string): void => {
    failures += 1;
    try {
      logger.warn({ event: 'conversationFailed', step }, 'the conversation failed at a step');
    } catch {
      // A failing log line never stops the call.
    }
  };

  /** Runs one module's step; a module that throws is logged and passed by. */
  const guard = (step: string, work: () => void): void => {
    try {
      work();
    } catch {
      failed(step);
    }
  };

  /**
   * How many failures the draft dialog has logged (`draftDialogFailed`, `DraftDialog.failures`): 0
   * for a dialog that does not count them, or whose count cannot be read. Reading it is no step of
   * the dialog.
   */
  const dialogFailures = (): number => {
    try {
      const count: unknown = draft.failures?.count;
      return typeof count === 'number' ? count : 0;
    } catch {
      return 0;
    }
  };

  /**
   * Every failure logged so far that fails a speech turn when it is logged while the controller
   * handles the turn: the controller's own, and the draft dialog's.
   */
  const stepFailures = (): number => failures + dialogFailures();

  /**
   * Tells the draft dialog about the answer to a speech turn (`DraftDialog.answers`), and about a
   * repeat asked for in speech that goes to the last answer again, not one answered with help
   * (`again`, from `sayAgain`). Telling it is no step of the turn: a dialog that does not take it,
   * or cannot, is passed by and nothing is logged; its lines are then worded as if each turn were
   * reported, or, without `again`, a line said again by the turn it was first said for.
   */
  const tellDialog = (tell: (answers: NonNullable<DraftDialog['answers']>) => void): void => {
    try {
      const answers = draft.answers;
      if (answers !== undefined) tell(answers);
    } catch {
      // Telling the dialog is no step of the turn.
    }
  };

  /**
   * The answer a line queued for a speech turn is worded by, each time the queue renders it to send
   * it: `own`, the answer to the turn it was queued for (null for help by key, which answers no
   * speech turn), the first time; at any later time, once a repeat asked for in speech has gone to
   * the last answer again since, rather than to help (`sayAgain`), the answer to the turn of the
   * latest such repeat, which the line may then be said again for. 7 asks in no speech turn and
   * moves nothing here: it reaches the controller only while nothing is pending, so a line it says
   * again is sent before the reading of any confirmation opened since, and either answer words it
   * the same.
   */
  const answerAsSaid = (own: Answer | null): (() => Answer | null) => {
    let firstAt: number | null = null;
    return () => {
      if (firstAt === null) {
        firstAt = spokenRepeat.count;
        return own;
      }
      return spokenRepeat.count > firstAt ? spokenRepeat.answer : own;
    };
  };

  /* Reading the facades. */

  const viewNow = (): BasketView => {
    try {
      return facades.query.view();
    } catch {
      return NO_VIEW;
    }
  };

  /**
   * Whether the call can check the bill with this view: the condition under which a reading of a
   * draft renders with words (`DraftDialog`). A view whose availability cannot be read cannot check
   * it. Logs nothing, and is no step.
   */
  const availableOf = (view: BasketView): boolean => {
    try {
      return view.available;
    } catch {
      return false;
    }
  };

  /**
   * Whether the call can check the bill now, read as a line that names 7 for a draft is sent, so
   * that the line says what a 7 does then: "7 to try again" while it cannot. Reading the view can
   * end the confirmation (a view made whole again may show the line changed), so a line that also
   * reads the confirmation reads this first.
   */
  const billCheckable = (): boolean => availableOf(viewNow());

  const latestRequest = (): Request | null => {
    try {
      return facades.request.latest();
    } catch {
      return null;
    }
  };

  const openRequest = (): Request | null => {
    try {
      return facades.request.open();
    } catch {
      return null;
    }
  };

  const standing = (): CallStanding['state'] | null => {
    try {
      return facades.session.standing().state;
    } catch {
      return null;
    }
  };

  /* Speech, input and the consent gate. */

  /**
   * Queues a line, and gives its id. A queue that throws is a failed step, and gives null; a queue
   * that gives back anything but a string gives null too, with no failed step. `states` says what
   * the words state (`Utterance.states`), for a line that says so; `verifiedAt` goes on as it is.
   */
  const say = (
    target: FlowSession,
    render: () => string,
    states?: Utterance['states'],
    priority: SpeechPriority = 'answer',
    coalesceKey?: string,
    verifiedAt?: number,
  ): UtteranceId | null => {
    try {
      const id = target.speech.say({
        priority,
        render,
        ...(coalesceKey === undefined ? {} : { coalesceKey }),
        ...(states === undefined ? {} : { states }),
        ...(verifiedAt === undefined ? {} : { verifiedAt }),
      });
      return typeof id === 'string' ? id : null;
    } catch {
      failed('say');
      return null;
    }
  };

  /* Lines that name keys: placed as they are queued, withdrawn once their place is left. */

  /** Places lines just queued in the context the call is in now. */
  const place = (ids: readonly UtteranceId[], holds: Holds, prompt?: NoActionMark): void => {
    for (const id of ids) {
      placed.push(prompt === undefined ? { id, context, holds } : { id, context, holds, prompt });
    }
  };

  const placeOne = (id: UtteranceId | null, holds: Holds): void => {
    if (id !== null) place([id], holds);
  };

  /** A withdrawal that failed: logged with fixed words, and no failed step of any turn. */
  const notWithdrawn = (): void => {
    try {
      logger.warn(
        { event: 'conversationWithdrawFailed' },
        'a line for a place the call has left could not be withdrawn',
      );
    } catch {
      // A failing log line never stops the call.
    }
  };

  /**
   * Key places that failed as a line was queued, or as the draft dialog was about to be handed its
   * session: logged with fixed words, and no failed step of any turn, since the line is still said
   * and the step still taken.
   */
  const placesFailed = (): void => {
    try {
      logger.warn(
        { event: 'conversationPlaceFailed' },
        'the place of a line that names a key could not be taken',
      );
    } catch {
      // A failing log line never stops the call.
    }
  };

  /**
   * The check of one line queued now for `at` (`KeyPlaces.line`). When the key places fail, as the
   * line is queued or as the check is run, the line is said without its sentence that names a key.
   */
  const keySentence = (at: KeyPlace): (() => boolean) => {
    let check: () => boolean;
    try {
      check = places.line(at);
    } catch {
      placesFailed();
      return () => false;
    }
    return () => {
      try {
        return check();
      } catch {
        placesFailed();
        return false;
      }
    };
  };

  /**
   * The session as the draft dialog is handed it for a consent or the end of a confirmation
   * (`KeyPlaces.statusView`). When the key places fail, a view whose answers never carry "Press 6
   * for its status." (`withoutStatusKeyView`), so that the consent or the end still reaches the
   * dialog.
   */
  const statusSession = (target: FlowSession): FlowSession => {
    try {
      return places.statusView(target);
    } catch {
      placesFailed();
      return withoutStatusKeyView(target);
    }
  };

  /**
   * Withdraws one line at once, if it has not been sent yet. False when the queue threw, which is
   * logged (`notWithdrawn`): the line may still be said.
   */
  const takeBack = (target: FlowSession, id: UtteranceId): boolean => {
    try {
      target.speech.cancel(id);
      return true;
    } catch {
      notWithdrawn();
      return false;
    }
  };

  /**
   * Withdraws every placed line `leaves` names, if it has not been sent yet: the queue drops it,
   * and it is never said, never the last answer for a repeat, and never logged as sent. A prompt
   * for a key with no action that is withdrawn gives back the time of the prompt before it, unless
   * a later prompt was queued since, so that the interval counts as if it had never been queued;
   * the newest lines go first, so that each prompt gives back the time of the one before it. A
   * withdrawal that fails (the queue throws) is logged and changes nothing else: the line may still
   * be said, and the interval stands.
   */
  const withdraw = (target: FlowSession, leaves: (line: Placed) => boolean): void => {
    if (placed.length === 0) return;
    const kept: Placed[] = [];
    for (let index = placed.length - 1; index >= 0; index -= 1) {
      const line = placed[index];
      if (line === undefined) continue;
      if (!leaves(line)) {
        kept.unshift(line);
        continue;
      }
      let dropped = false;
      try {
        dropped = target.speech.cancel(line.id) === true;
      } catch {
        notWithdrawn();
      }
      const { prompt } = line;
      if (dropped && prompt !== undefined && lastNoActionAt === prompt.at) {
        lastNoActionAt = prompt.before;
      }
    }
    placed = kept;
  };

  /**
   * Forgets the placed lines once the queue has nothing left to send: each has been sent or
   * dropped, and none can be withdrawn any more. A queue that cannot be read is passed by, and the
   * lines stay placed.
   */
  const forgetSent = (target: FlowSession): void => {
    if (placed.length === 0) return;
    try {
      if (target.speech.waiting() === 0) placed = [];
    } catch {
      // The lines stay placed: withdrawing a line already sent drops nothing.
    }
  };

  /** Tells the gate that the turn was worked out. True when the gate was told. */
  const understood = (target: FlowSession, turn: Turn): boolean => {
    try {
      target.gate.understood(turn);
      return true;
    } catch {
      failed('understood');
      return false;
    }
  };

  /** Sets the call's input to the input of a context: a menu, open conversation or a digit entry. */
  const applyInput = (target: FlowSession, next: KeypadContext): void => {
    try {
      const input = inputs[next];
      if (input.kind === 'mode') target.input.setMode(input.mode);
      else target.input.collect(input.collection);
    } catch {
      failed('input');
    }
  };

  /**
   * Moves to a context. The input changes only with the context, so no entry is cut short, but for a
   * code entry that the pairing dialog begins afresh (`followPairing`). Every placed line that holds
   * for the context left, or for a place of the keypad menu, is withdrawn, and on entering the
   * keypad menu so is every placed line that names keys the menu does not offer. The store and lane
   * readback is withdrawn only on entering the welcome or the code entry. The key places are told of
   * the move (`places.entered`).
   */
  const enter = (target: FlowSession, next: KeypadContext): void => {
    if (next === context) return;
    context = next;
    places.entered(next);
    const intoMenu = GUIDED_CONTEXTS.has(next);
    withdraw(target, (line) => {
      switch (line.holds) {
        case 'context':
          return line.context !== next;
        case 'position':
          return true;
        case 'menu':
          return intoMenu;
        case 'connection':
          return next === 'welcome' || next === 'pairingCode';
      }
    });
    applyInput(target, next);
  };

  /**
   * One read of the gate's pending confirmation: null when none is pending, and `UNREADABLE` when
   * the gate cannot be read, which is a failed step, logged here once.
   */
  const readGate = (target: FlowSession): Confirmation | null | typeof UNREADABLE => {
    try {
      return target.gate.pending();
    } catch {
      failed('gate');
      return UNREADABLE;
    }
  };

  /** Enters the confirmation context of a confirmation the gate holds, or leaves one that ended. */
  const followGate = (target: FlowSession, pending: Confirmation | null): void => {
    if (pending !== null) {
      if (GUIDED_CONTEXTS.has(context)) {
        guard('guided', () => {
          guided.close();
        });
      }
      enter(target, confirmationContext(pending.subject.kind));
      return;
    }
    if (CONFIRMATION_CONTEXTS.has(context)) enter(target, 'linked');
  };

  /**
   * Enters the confirmation context of the pending confirmation, or leaves one that ended. A gate
   * that cannot be read leaves the context as it is.
   */
  const syncFromGate = (target: FlowSession): void => {
    const pending = readGate(target);
    if (pending !== UNREADABLE) followGate(target, pending);
  };

  /**
   * The draft dialog's lines about a key the gate consumed (`gateKey`), as the gate reports it. A
   * line for a key the gate discarded is kept with the confirmation it was said for. When the gate
   * starts a later reading of that confirmation, for a 7 (`repeating`) or as a re-prompt
   * (`reprompted`), each such line still waiting is withdrawn: the reading follows, and it names
   * the keys that act then, as the draft dialog drops its own line said in place of a reading. The
   * line for a held 1 is worded as it is sent, and is not kept. What the gate did is taken from
   * its report alone; the gate is not read for it.
   */
  const followKeyLines = (
    target: FlowSession,
    result: ConsumedKeyResult,
    pending: Confirmation | null,
    keyed: readonly UtteranceId[],
  ): void => {
    try {
      if (result === 'repeating' || result === 'reprompted') {
        const kept = discarded;
        discarded = null;
        if (kept === null || pending === null || kept.confirmation !== pending.id) return;
        for (const id of kept.ids) takeBack(target, id);
        return;
      }
      if (result !== 'discarded' || pending === null || keyed.length === 0) return;
      if (discarded?.confirmation === pending.id) discarded.ids.push(...keyed);
      else discarded = { confirmation: pending.id, ids: [...keyed] };
    } catch {
      // A report that cannot be read keeps and withdraws nothing.
    }
  };

  /* The basket. */

  const startAlerts = (target: FlowSession): void => {
    guard('alerts', () => {
      alerts.start(target);
    });
  };

  /** A step of the solo dialog, taken only while the call is in a solo demo. */
  const inSolo = (work: () => void): void => {
    if (soloOn) guard('solo', work);
  };

  /**
   * The caller pressed a key or said something, for the two dialogs with times that this puts off
   * (`PairingDialog.callerActive`, `SoloDialog.input`).
   */
  const callerActed = (): void => {
    guard('pairing', () => {
      pairing.callerActive();
    });
    inSolo(() => {
      solo.input();
    });
  };

  /** The solo dialog is told that the call entered its demo (`SoloDialog.started`). */
  const startSoloDialog = (target: FlowSession): void => {
    soloOn = true;
    inSolo(() => {
      solo.started({
        session: target,
        spokenBy: () => spokenBy,
        workingOut: () => withResolver?.isCurrent() === true,
        say: (words) => {
          inSolo(() => {
            places.during(() => {
              sayWords(target, words, soloHearsOutcome);
            });
          });
        },
      });
    });
  };

  /** The solo dialog hears of an announcement whose own lines are queued (`SoloDialog.heard`). */
  const soloHeard = (announcement: OutcomeAnnouncement): void => {
    soloHearsOutcome = REQUEST_OUTCOMES.has(announcement.kind);
    inSolo(() => {
      solo.heard(announcement);
    });
    soloHearsOutcome = false;
  };

  /**
   * `words` were just said. When they are the review total with its repeat offer, on a checkout
   * marked ready and with the total stated, the solo dialog is told (`SoloDialog.reviewTotalSaid`).
   * Decided from those words and the view they came from: nothing is read again.
   */
  const reviewTotalSaid = (worded: SaidOutcome | null, words: string): void => {
    inSolo(() => {
      if (worded === null || worded.words !== words) return;
      const { view } = worded;
      if (!view.available || view.state !== 'READY') return;
      if (statedFrom(view, TOTAL).length === 0 || words !== reviewTotalWords(view, true)) return;
      solo.reviewTotalSaid();
    });
  };

  /** The solo dialog stops, once. From then on it is told nothing and says nothing. */
  const stopSoloDialog = (): void => {
    if (!soloOn) return;
    soloOn = false;
    guard('solo', () => {
      solo.stop();
    });
  };

  /**
   * The basket is gone: alerts stop following it, nothing remembered about it is kept, and the solo
   * dialog stops.
   */
  const basketEnded = (): void => {
    stopWaiting();
    stopSoloDialog();
    guard('alerts', () => {
      alerts.stop();
    });
    guard('resolver', () => {
      resolver.reset();
    });
  };

  /**
   * The call can hear about its basket: the linked call of a mode, and its first line. The first
   * line names 0 for help: it is said with that sentence only while the call is still in the
   * linked call it was queued in (`keySentence`), and otherwise as its first sentence alone
   * (`linkedLine`).
   */
  const enterLinked = (target: FlowSession, next: CallMode): void => {
    mode = next;
    // Words that the caller has begun by now were for the welcome or the staffed path: the session
    // marks words as it hands them over, unless they certainly began after this (see "Words begun
    // before the basket").
    try {
      target.input.speechStartsAfresh?.();
    } catch {
      failed('speechStartsAfresh');
      afreshUnknown = true;
    }
    guard('welcome', () => {
      welcome.stop();
    });
    enter(target, 'linked');
    startAlerts(target);
    const namesKeys = keySentence('linked');
    say(target, () => linkedLine(next, namesKeys()));
    log({ event: 'conversationLinked', mode: next }, 'the conversation reached its basket');
    if (next === 'solo') startSoloDialog(target);
  };

  /* The welcome. */

  /**
   * The mode chosen could not be taken up, or the staffed path led back to the welcome: the welcome
   * menu says why, then the choices, and waits again. The menu says both, so that the time they
   * take to say counts before the next repeat.
   */
  const offerAgain = (target: FlowSession, reason: string): void => {
    guard('welcome', () => {
      welcome.offerAgain(reason, target);
    });
  };

  /** The demo chosen at the welcome: a solo demo, started through the session facade. */
  const startSolo = (target: FlowSession): void => {
    let started = false;
    try {
      started = facades.session.startSolo().ok;
    } catch {
      failed('startSolo');
    }
    // A call whose facades already hold its own solo demo goes on with that demo.
    if (started || standing() === 'solo') {
      enterLinked(target, 'solo');
      return;
    }
    log({ event: 'soloNotStarted' }, 'the solo demo did not start');
    offerAgain(target, SOLO_NOT_STARTED);
  };

  /* The staffed path. */

  /**
   * Moves a staffed call into a context of the staffed path before the link, then tells the welcome
   * menu, which withdraws its lines that offer the choice still waiting and waits for no choice while
   * the call is on the path, but is not stopped, so that it can still offer the choices if the path
   * leads back (`WelcomeMenu.staffedPathEntered`). It is told again at each move between the code
   * entry, the readback and the wait, which changes nothing more. A welcome menu that throws is a
   * failed step, and the call is on the path all the same.
   */
  const enterPairing = (target: FlowSession, next: KeypadContext): void => {
    mode = 'staffed';
    enter(target, next);
    guard('welcome', () => {
      welcome.staffedPathEntered();
    });
  };

  /**
   * Takes the call where a step of the pairing dialog leads (`PairingStep`): into the code entry,
   * the readback or the wait for the cashier, as a staffed call; into the linked call of a staffed
   * checkout (`enterLinked`); or back to the welcome menu with no mode, which says the step's
   * reason as it was queued, then the choices (`offerAgain`). `stay` moves nothing. A step to the
   * code entry from within it starts the digit entry afresh, so nothing typed is left in it.
   */
  const followPairing = (target: FlowSession, step: PairingStep): void => {
    switch (step.kind) {
      case 'stay':
        return;
      case 'code':
        if (context === 'pairingCode') applyInput(target, 'pairingCode');
        else enterPairing(target, 'pairingCode');
        return;
      case 'readback':
        enterPairing(target, 'pairingReadback');
        return;
      case 'wait':
        enterPairing(target, 'pairingWait');
        return;
      case 'linked':
        enterLinked(target, 'staffed');
        return;
      case 'welcome':
        mode = null;
        enter(target, 'welcome');
        offerAgain(target, step.reason);
        return;
      default:
        throw new Error('The pairing dialog gave back a step this conversation does not know.');
    }
  };

  /**
   * Runs one step of the pairing dialog and takes the call where it leads (`followPairing`). Each
   * line the dialog queued while it took the step holds for the context the step leads to: still
   * waiting once the call leaves that context, it is withdrawn (see "Lines that name keys"). The
   * line of a step to the readback holds longer, through the wait and the link (`Holds`). A step
   * that throws, or that gives back anything but one of the step kinds, is a failed step: the call
   * stays where it was, or where following the step had taken it before it failed, and the lines
   * hold for that context.
   */
  const pairingStep = (target: FlowSession, work: () => PairingStep): void => {
    const asked = watched.watch(work);
    const lines = [...asked.queued.said, ...asked.queued.keyed];
    let holds: Holds = 'context';
    if (asked.threw) failed('pairing');
    else {
      try {
        if (asked.result.kind === 'readback') holds = 'connection';
        followPairing(target, asked.result);
      } catch {
        failed('pairing');
      }
    }
    place(lines, holds);
  };

  /**
   * A step that a timer of the pairing dialog asks for (`PairingStart.byTimer`): taken and placed as
   * its other steps are, and none once the call is over.
   */
  const pairingByTimer = (target: FlowSession, work: () => PairingStep): void => {
    if (over) return;
    places.during(() => {
      pairingStep(target, work);
    });
  };

  /**
   * A code from the cashier chosen at the welcome, with the code when the caller said it at once: the
   * pairing dialog takes the staffed path from here (see "Modes").
   */
  const chooseStaffed = (target: FlowSession, code: string | undefined): void => {
    const byTimer = (work: () => PairingStep): void => {
      pairingByTimer(target, work);
    };
    pairingStep(target, () =>
      pairing.start(target, code === undefined ? { byTimer } : { byTimer, code }),
    );
  };

  /** Takes the call where a step of the welcome menu leads: nowhere until a mode is chosen. */
  const followWelcome = (target: FlowSession, step: WelcomeStep): void => {
    if (step.kind !== 'chosen') return;
    if (step.mode === 'solo') startSolo(target);
    else chooseStaffed(target, step.code);
  };

  /* Keys. */

  /**
   * The fixed prompt for a key with no action: at most once in the interval, true in context. It
   * holds for the context it is queued in: withdrawn once the call leaves it, which gives back the
   * time of the prompt before it (`withdraw`). A welcome menu that throws is a failed step, and the
   * interval does not start; what it queued before it threw holds for the welcome all the same.
   * Queued while the keypad menu is open, the prompt is also a line of the menu, marked as the
   * menu's own lines are (`WatchedSessions.markMenuLines`), which 7 and a repeat asked for in
   * speech do not say again outside the menu (`repeatLast`), but after a call to the speech queue
   * that throws, or a send that fails. A call to the speech queue that throws as the prompt is
   * queued gives back no id: the prompt is then neither marked nor placed, and the interval has
   * started all the same.
   */
  const noAction = (target: FlowSession): void => {
    const now = clock.now();
    const before = lastNoActionAt;
    const due = before === null || now - before >= NO_ACTION_PROMPT_INTERVAL_MS;
    const words = noActionWords(keypad.table(context, mode));
    if (context === 'welcome') {
      // At the welcome a key shows the caller is there. The welcome menu says the prompt, so that
      // the time it takes to say counts before the choices are said again; after the goodbye
      // nothing more is said.
      const asked = watched.watch(() => welcome.otherKey(due ? words : null, target));
      if (asked.threw) {
        failed('welcome');
        place(asked.queued.said, 'context');
        return;
      }
      const step: WelcomeStep = asked.result;
      if (due && step.kind === 'waiting') {
        lastNoActionAt = now;
        place(asked.queued.said, 'context', { at: now, before });
      }
      return;
    }
    if (!due) return;
    lastNoActionAt = now;
    const id = say(target, () => words);
    if (id === null) return;
    if (GUIDED_CONTEXTS.has(context)) watched.markMenuLines(target, [id]);
    place([id], 'context', { at: now, before });
  };

  /**
   * The answer to one question, worded as it is sent. The line says what the answer states of the
   * bill (`statedFrom`), which is nothing when its words only say why the fact cannot be given.
   */
  const answer = (target: FlowSession, question: Question): void => {
    let shown = NO_VIEW;
    say(
      target,
      () => {
        shown = viewNow();
        return queryAnswer(shown, question);
      },
      () => statedFrom(shown, question),
    );
  };

  /**
   * Says the interrupted outcomes kept for replay. The speech queue releases them through `repeat`,
   * which also queues the last answer again; that copy is taken back before it is sent. Once the
   * end of the call was asked, the view's `repeat` gives null and releases nothing, and the queue
   * releases them itself as it ends the call (see "The end of the call").
   */
  const replayKeptOutcomes = (target: FlowSession): void => {
    try {
      const repeated = target.speech.repeat();
      if (repeated !== null) target.speech.cancel(repeated);
    } catch {
      failed('replay');
    }
  };

  /**
   * One line with the status of the latest request, queued now and worded as it is sent.
   *
   * `said` is given for a repeat alone (`statusAgain`). That line renders to no words, and nothing
   * is said for it, whenever the latest request cannot be read, since the words for no request say
   * that none was sent. `said` gives the outcomes already said that the line does not say again; it
   * is asked at the line's first rendering alone. When one of them had the status's words, the line
   * renders to no words then too. So it does when those words were followed by the total that the
   * outcome owed, or why there was none, from the view that outcome was worded from
   * (`withTotalNow`), as the bill may have changed since. Any other sentence after them makes other
   * words: "The register confirmed your request." can begin the outcome of an earlier request.
   *
   * The line says what its words state of the bill (`statedByStatus`), from the request and the
   * view they were worked out from.
   */
  const sayStatus = (
    target: FlowSession,
    said: (() => readonly SaidOutcome[]) | null = null,
  ): UtteranceId | null => {
    let rendered = false;
    let shown: { readonly request: Request | null; readonly view: BasketView } | null = null;
    const worded = (): string => {
      const again = rendered;
      rendered = true;
      const request = latestRequest();
      const view = viewNow();
      shown = { request, view };
      const status = requestStatusAnswer(request, view);
      if (said === null) return status;
      const already = again ? [] : said();
      if (request === null) return '';
      const heard = already.some(
        (outcome) =>
          outcome.words === status || outcome.words === withTotalNow(status, outcome.view),
      );
      return heard ? '' : status;
    };
    statusLines.add(worded);
    return say(target, worded, () =>
      shown === null ? [] : statedByStatus(shown.request, shown.view),
    );
  };

  /**
   * 6, or the status asked for in speech: the outcomes the queue kept, the status, then the offer
   * to withdraw the request. The status line of an earlier repeat that has not been sent yet is
   * taken back (`statusAgain`), so that the status is not said twice; only once this line is
   * queued, so that a speech queue that gives no id for this line leaves the earlier one to be
   * said.
   */
  const requestStatus = (target: FlowSession): void => {
    replayKeptOutcomes(target);
    const id = sayStatus(target);
    if (id !== null && statusRepeated !== null) {
      takeBack(target, statusRepeated);
      statusRepeated = null;
    }
    const open = openRequest();
    if (open === null || !UNAPPROVED.has(open.status)) return;
    guard('offer', () => {
      draft.offerWithdrawal(open, target);
    });
    syncFromGate(target);
  };

  /**
   * A signal to the simulated cashier in a solo demo, with the words for its refusal: for 8 and 9,
   * and for a caller who says that they are finished (`callerFinished`).
   */
  const soloSignal = (target: FlowSession, signal: SoloSignal): void => {
    let refusal: SoloSignalRefusal | null;
    try {
      const result = facades.session.soloSignal(signal);
      refusal = result.ok ? null : result.error;
    } catch {
      failed('soloSignal');
      return;
    }
    // What the simulated cashier does next is announced, and said from the announcement.
    if (refusal === null) {
      if (signal === 'advance') {
        inSolo(() => {
          solo.reviewBegan?.();
        });
      }
      return;
    }
    log({ event: 'soloSignalRefused', reason: refusal }, 'the simulated cashier did nothing');
    if (refusal === 'alreadyReady') {
      // Nothing is announced for it, so the review total is said again here.
      guard('soloSignal', () => {
        outcomeHeard(target, REVIEW_TOTAL);
        soloHeard(REVIEW_TOTAL);
      });
      return;
    }
    const words = soloRefusalText(refusal);
    if (words === null) return;
    const id = say(target, () => words);
    // The line that the review total waits names 6, which the keypad menu does not offer.
    if (refusal === 'requestOpen') placeOne(id, 'menu');
  };

  /**
   * The caller says that they are finished, with no confirmation pending: in a solo demo what 8
   * does. On a staffed call the cashier finishes the checkout, and the caller is told just that
   * (see "A caller who is finished").
   */
  const callerFinished = (target: FlowSession): void => {
    if (mode === 'solo') soloSignal(target, 'reviewTotal');
    else say(target, () => CASHIER_FINISHES);
  };

  /**
   * A change, to the draft dialog. Its line that a request is already open names 6, which the
   * keypad menu does not offer: it holds until the call enters the menu. Only a throw of the
   * dialog's own step is a failed step; then any line it queued before it threw may be that line,
   * and each holds the same way. When a draft was made, its readback was asked for: the line said
   * last until now is no longer the last thing said (`saidOutcomeLast`). A refused change leaves
   * that as it is.
   */
  const propose = (target: FlowSession, change: ProposedChange): void => {
    const made = watched.watch(() => draft.propose(change, target));
    if (made.threw) failed('propose');
    else if (draftMade(made.result)) saidBeforeReadback = watched.saidCount(target);
    if (made.threw || refusedAsOpen(made.result)) place(made.queued.said, 'menu');
    syncFromGate(target);
  };

  /** Follows a step of the guided menu: one of its contexts, the linked call, or a change. */
  const follow = (target: FlowSession, step: GuidedStep): void => {
    switch (step.kind) {
      case 'menu':
        enter(target, step.context);
        return;
      case 'closed':
        enter(target, 'linked');
        return;
      case 'change':
        enter(target, 'linked');
        propose(target, step.change);
        return;
    }
  };

  /**
   * One step of the guided menu, then where it leads (`follow`). The lines the step queued while
   * the menu stays open are lines of the menu (`WatchedSessions.markMenuLines`), and hold for the
   * place it now stands at: once the menu has moved to another place, the lines placed for the
   * place before are withdrawn. A quantity entry that the menu answers with its prompt again, or its
   * range prompt, keeps its place (`entry`), so the lines before it are kept. The lines that close
   * the menu name no key and are not placed, and they count as answers from outside the menu, also
   * when queued while it was open (`WatchedSessions.markClosingLines`), but for the line that the
   * menu was left, said for 0 in the item list (`leave`), which is marked as a line of the menu, so
   * that 7 and a repeat asked for in speech pass over it (`repeatLast`). A step that throws is a
   * failed step, and closes the menu: the lines it queued before it threw held for a place in the
   * menu, are lines of the menu whatever they are, and are withdrawn with the call in the linked
   * call. A line whose call to the speech queue threw is neither marked, placed nor withdrawn here,
   * whatever it is: no id came back for it (see "Lines that name keys"). A step that left the menu
   * open but whose line came back with no id (`Queued.lost`) counts as a move all the same, so the
   * lines placed for the place before are withdrawn; a step that asked for no line is none. Each
   * move of the menu that withdraws the lines placed before it is told to the key places too
   * (`places.menuMoved`), as `enter` tells them of each move to another context.
   */
  const guidedStep = (
    target: FlowSession,
    step: () => GuidedStep,
    by: 'key' | 'entry' | 'leave' = 'key',
  ): void => {
    const taken = watched.watch(step);
    const queued = taken.queued.said;
    if (taken.threw) {
      failed('guided');
      watched.markMenuLines(target, queued);
      guard('guided', () => {
        guided.close();
      });
      follow(target, CLOSED);
      place(queued, 'position');
      withdraw(target, (line) => line.holds === 'position');
      return;
    }
    const next = taken.result;
    if (next.kind === 'menu' || by === 'leave') watched.markMenuLines(target, queued);
    else watched.markClosingLines(target, queued);
    follow(target, next);
    if (next.kind !== 'menu') return;
    // A step that asked the queue for no line did not move the menu: an action that does not fit
    // where the menu stands. One whose line came back with no id may have moved it.
    if (queued.length === 0 && taken.queued.lost === 0) return;
    const samePlace = by === 'entry' && next.context === 'guidedQuantity';
    if (!samePlace) {
      withdraw(target, (line) => line.holds === 'position');
      places.menuMoved();
    }
    place(queued, 'position');
  };

  /** The gate's pending confirmation; none when the gate cannot be read (`readGate`). */
  const pendingNow = (target: FlowSession): Confirmation | null => {
    const pending = readGate(target);
    return pending === UNREADABLE ? null : pending;
  };

  /**
   * The hash key: the keypad menu. While a confirmation is pending (the gate leaves the hash key
   * to the call then only once its replays have stopped), the confirmation is ended as cancelled
   * first and the menu opens once that end has been reported (`confirmationEnded`), after the draft
   * dialog's words about it.
   */
  const keypadMenu = (target: FlowSession): void => {
    const pending = pendingNow(target);
    if (pending !== null) {
      menuAfterEnd = pending.id;
      try {
        target.gate.end('cancelled');
      } catch {
        failed('gate');
        menuAfterEnd = null;
      }
      if (menuAfterEnd !== null) {
        syncFromGate(target);
        return;
      }
    }
    guidedStep(target, () => guided.open(target));
  };

  /**
   * The confirmation pending now, as a line said now speaks of it (the recovery prompt, a refusal,
   * and help or a spoken repeat while a confirmation waits): what waits, the item its request is
   * for, and the state it is in, as the draft dialog gives it (`DraftDialog.waiting`). Null when
   * none is pending. Read as the line is sent. When the gate cannot be read, the failure is logged
   * once and the keypad context decides, as it names the confirmation last known to be pending: in
   * a confirmation context, that confirmation as still being read, with no item, so that the line
   * names no key that might not act; in any other, none. A pending confirmation the draft dialog
   * gives nothing for is worded as still being read, for the same reason. It reads only: the gate's
   * `pending`, and the draft dialog's `waiting`.
   */
  const waitingNow = (target: FlowSession): WaitingConfirmation | null => {
    const pending = readGate(target);
    if (pending === UNREADABLE) {
      if (!CONFIRMATION_CONTEXTS.has(context)) return null;
      return {
        subject: context === 'draftConfirmation' ? 'draft' : 'withdrawal',
        stage: 'reading',
      };
    }
    if (pending === null) return null;
    let waiting: WaitingConfirmation | null;
    try {
      waiting = draft.waiting(target);
    } catch {
      failed('waiting');
      waiting = null;
    }
    return waiting ?? { subject: pending.subject.kind, stage: 'reading' };
  };

  /**
   * The words of a help line that was queued while a confirmation was pending, or while the gate
   * could not be read in a confirmation context (`giveHelp`), worded as the line is sent, by the
   * confirmation as `waitingNow` gives it then. `queued` is the key table of the context the line
   * was queued in; a table of another context is read here. `answer` is the speech turn the line
   * answers as it is sent (`answerAsSaid`): the turn it was queued for, or null for help by key,
   * until a repeat asked for in speech goes to the last answer again after the line was first
   * worded, and from then the turn of the latest such repeat.
   * - Still pending: the help words over the keys of its confirmation context that act in the state
   *   it is in (`ACTING_BY_STAGE`): 1, 2, 7 and star while armed, or 2, 7 and star while armed in
   *   answer to a speech turn not known by then to have been reported to the gate as worked out,
   *   since a 1 might not count (`mayNameOne`, `ARMED_UNREPORTED`); 2, 7, star and the hash key
   *   once the replays have stopped; 2 and star while it is being read. A draft whose reading was
   *   not read, as the bill could not be checked, with no reading of it said since (a reading lost
   *   to the caller's speech before it was sent is not said), is being read, also once the replays
   *   have stopped, and so is an offer whose request no longer stands as offered.
   * - The gate cannot be read: in a confirmation context, the words for that confirmation still
   *   being read; in any other, that context's help.
   * - None pending: the confirmation has ended, and is not named. The line is the help of the
   *   context the call is in then; a confirmation context the call has not left yet counts as the
   *   linked call, which `syncFromGate` enters once it sees that nothing is pending.
   * What star does follows whether speech is paused as the line is sent. What 7 does for a draft
   * follows whether the call can check the bill then (`billCheckable`), read before the gate:
   * "7 to try again" while it cannot. A repeat of the line words it again; a repeat asked for in
   * speech, in answer to the repeat's own turn.
   */
  const helpAsSent = (target: FlowSession, queued: KeyTable, answer: Answer | null): string => {
    const checkable = billCheckable();
    const waiting = waitingNow(target);
    let shown: KeypadContext;
    if (waiting !== null) shown = confirmationContext(waiting.subject);
    else shown = CONFIRMATION_CONTEXTS.has(context) ? 'linked' : context;
    const table = shown === queued.context ? queued : keypad.table(shown, mode);
    if (waiting === null) return helpWords(table, target.paused(), checkable);
    const armedWithoutOne = waiting.stage === 'armed' && !mayNameOne(answer);
    const named = armedWithoutOne ? ARMED_UNREPORTED : ACTING_BY_STAGE[waiting.stage];
    return helpWords(onlyActions(table, named), target.paused(), checkable);
  };

  /**
   * Help, by key or in speech. With no confirmation pending, the help dialog says the keys of the
   * context. While one is pending, help is one line queued here and worded as it is sent
   * (`helpAsSent`), by the state the confirmation is in then, as the draft dialog gives it: the
   * same help words over only the keys that act in that state (`ACTING_BY_STAGE`), so that it
   * names no key that does not act as it says when it is said (docs/FEATURES.md, section 6.5).
   * Help asked for in speech names 1 only once the turn whose answer the line has is known to have
   * been reported to the gate as worked out (`mayNameOne`). The line has its own turn's answer
   * until a repeat asked for in speech goes to the last answer again after the line was first
   * worded, whether or not that repeat says this line, also when it gets no line of its own
   * (`repeatLast`); from then, each time the line is worded, it has the answer of the latest such
   * repeat (`answerAsSaid`).
   *
   * A repeat asked for in speech comes here too, with `otherwise`: while a confirmation is pending
   * it gets this same line, not the last answer again (armed or stopped, the line names 7, the key
   * that reads the request again, or for a draft while the bill cannot be checked, tries to); with
   * none pending, `otherwise` runs in place of the help dialog.
   *
   * Whether the line is said, for help and for that repeat, is decided here alone, by one read of
   * the gate as the words are routed (`readGate`), which then enters or leaves a confirmation
   * context as `syncFromGate` does. A gate that cannot be read then is a failed step, so a turn
   * whose words these are is not reported as worked out, and the keypad context stays as it is and
   * decides, as it names the confirmation last known to be pending: in a confirmation context, the
   * same line, worded by `helpAsSent` as it is sent; in any other, as with none pending.
   *
   * The key table of the context is read as the line is queued, outside any guard, as before: a
   * table that cannot be read is a failure of the step, and nothing is said.
   */
  const giveHelp = (target: FlowSession, otherwise?: () => void): void => {
    const pending = readGate(target);
    if (pending !== UNREADABLE) followGate(target, pending);
    const asLine = pending === UNREADABLE ? CONFIRMATION_CONTEXTS.has(context) : pending !== null;
    if (asLine) {
      const queued = keypad.table(context, mode);
      const answer = answerAsSaid(acting);
      say(target, () => helpAsSent(target, queued, answer()));
      return;
    }
    if (otherwise !== undefined) {
      otherwise();
      return;
    }
    // The help dialog's line holds for the context it says the keys of.
    const { queued } = watched.watch(() => {
      guard('help', () => {
        help.help(context, mode, target);
      });
    });
    place(queued.said, 'context');
  };

  /**
   * True when the last line the call said, as the view of the session knows it, leaving out the
   * lines of the keypad menu, is a request's outcome (see "The repeat after a request's outcome"),
   * and no draft was made since it was said: the readback of one came after it, and does not pass
   * through the view (`propose`).
   */
  const saidOutcomeLast = (target: FlowSession): boolean => {
    const last = watched.lastSaid(target);
    if (last === null || watched.saidCount(target) === saidBeforeReadback) return false;
    return requestOutcomes.has(last);
  };

  /**
   * 7, or a repeat asked for in speech, after a request's outcome, or in place of an answer that
   * told, before a request was sent, that nothing was: the outcomes the queue kept, as for 6, then
   * the status of the latest request as it is when the line is sent, in place of the last answer
   * (see "The repeat after a request's outcome"). The line makes no offer, opens no
   * confirmation and takes no step through a facade. When a request's outcome said between this
   * input and the line had the same words, with or without the total it owed, or the latest request
   * cannot be read as the line is worded, the line says nothing (`sayStatus`). It holds for the
   * context, as the last answer said again does, and is taken back by a 6 that comes before it is
   * sent (`requestStatus`).
   */
  const statusAgain = (target: FlowSession): void => {
    const heard: SaidOutcome[] = [];
    outcomesSince = heard;
    replayKeptOutcomes(target);
    const id = sayStatus(target, () => {
      if (outcomesSince === heard) outcomesSince = null;
      return heard;
    });
    statusRepeated = id;
    placeOne(id, 'context');
  };

  /**
   * 7, or a repeat asked for in speech with nothing pending: the last answer again, through the
   * help dialog, which is asked every time but the first case below, so that the queue also
   * releases the outcomes it kept (`SpeechQueue.repeat`).
   * - When every answer queued before it has been sent (`WatchedSessions.answerWaiting`), and the
   *   last line said is a request's outcome (`saidOutcomeLast`) and the latest request can be read
   *   now, or the answer it would say told that nothing was sent before a request was sent
   *   (`WatchedSessions.sentSinceNothingSent`), the request's status in place of that answer
   *   (`statusAgain`). In every other case:
   * - When every answer queued before it has been sent (`WatchedSessions.answerWaiting`), the line
   *   said again holds for the context it was asked for in, whatever it repeats, and is withdrawn
   *   once the call leaves that context; "There is nothing to repeat yet." names no key and stays.
   * - In that case, outside the keypad menu, a line of the menu is not said again, and neither is
   *   the line that the menu was left, marked as one (`guidedStep`): when the last answer sent is
   *   so marked (`WatchedSessions.lastSentIsMenuLine`), the line said again is taken back
   *   at once, and the last answer sent from outside the menu
   *   (`WatchedSessions.lastSentOutsideMenu`) is queued in its place, after the outcomes released,
   *   by its own render function: it is worded as it is sent, as a line said again is, the answer
   *   it reads included (`answerAsSaid`), and it holds for the context the same way. When no answer
   *   from outside the menu has been sent, the line in its place is "There is nothing to repeat
   *   yet.", which names no key and stays. A take-back that fails, as the queue's `cancel` throws,
   *   is logged, and the line said again holds for the context, with nothing queued in its place;
   *   the speech queue's `cancel` drops the line before anything in it can throw, so that line is
   *   gone by then. After a send that fails, the view and the queue can disagree about which answer
   *   was sent last, and a line of the menu can then be said again (see "Lines that name keys"), as
   *   it can after a call to the speech queue that throws (below).
   * - While an answer queued before it may still be waiting to be sent, it gets no line of its own:
   *   the line said again, or "There is nothing to repeat yet.", is withdrawn at once. The last
   *   answer is then a line of a place the call may have left, and the answers still waiting are
   *   what the caller hears next. A line said again that cannot be withdrawn is logged and holds
   *   for the context, as above.
   * - A call to the speech queue that throws once the queue has queued its line gives back no id,
   *   and the line is neither counted as waiting, marked, placed nor taken back: the line said
   *   again for a repeat whose call threw is left to be said, held for no context, also when it is
   *   a line of the menu. A line of the menu whose `say` threw is not taken for one, so a repeat
   *   can say it again; queued while no keypad menu was open, as the item line is when the hash key
   *   opens the menu, it can be taken once sent for the last answer sent from outside the menu, and
   *   said by a later repeat in place of a line of the menu (see "Lines that name keys").
   */
  const repeatLast = (target: FlowSession): void => {
    const behind = watched.answerWaiting(target);
    if (
      !behind &&
      (watched.sentSinceNothingSent(target) ||
        (saidOutcomeLast(target) && latestRequest() !== null))
    ) {
      statusAgain(target);
      return;
    }
    const { queued } = watched.watch(() => {
      guard('repeat', () => {
        help.repeat(target);
      });
    });
    if (behind) {
      for (const id of queued.repeated) {
        if (!takeBack(target, id)) place([id], 'context');
      }
      for (const id of queued.said) takeBack(target, id);
      return;
    }
    const menuLineAgain =
      queued.repeated.length > 0 &&
      !GUIDED_CONTEXTS.has(context) &&
      watched.lastSentIsMenuLine(target);
    if (!menuLineAgain) {
      place(queued.repeated, 'context');
      return;
    }
    for (const id of queued.repeated) {
      if (!takeBack(target, id)) {
        place([id], 'context');
        return;
      }
    }
    const earlier = watched.lastSentOutsideMenu(target);
    if (earlier === null) {
      say(target, () => NOTHING_TO_REPEAT);
      return;
    }
    placeOne(say(target, earlier.render, earlier.states), 'context');
  };

  /**
   * A repeat asked for in speech that `giveHelp` does not answer with help: the last answer again,
   * or the request's status in its place, through `repeatLast` as 7. The turn is recorded,
   * and the draft dialog told (`answers.again`), before `repeatLast` runs, so also when the line
   * said again is withdrawn at once or there is nothing to repeat. From now until the next such
   * turn, each line that reads its answer as it is sent and was first worded before now takes this
   * turn's answer whenever it is worded again (`answerAsSaid`): help said as one line, the
   * resolver's refusal, the open-request line, and, as the draft dialog is told, its refusal of a
   * change and its line for a held 1. Said again for this turn, such a line names 1 for a
   * confirmation waiting for its key only once this turn is known to have been reported to the gate
   * as worked out. Other lines read no answer. The menu's keys said in answer to speech heard in
   * menu mode while the call was in the context of a confirmation (`routeSpeech`) name that
   * context's keys, 1 among them, in any state; they are a line of the keypad menu, which this
   * repeat does not say again (`repeatLast`), but after a call to the speech queue that throws, or
   * a send that fails. Recording it is no step of the turn.
   */
  const sayAgain = (target: FlowSession): void => {
    spokenRepeat = { answer: acting, count: spokenRepeat.count + 1 };
    tellDialog((answers) => {
      answers.again?.();
    });
    repeatLast(target);
  };

  /** A key with an action: to the one module that owns it. */
  const act = (target: FlowSession, action: KeyAction): void => {
    switch (action.kind) {
      case 'repeatChoices':
      case 'chooseMode':
        followWelcome(target, welcome.act(action, target));
        return;
      case 'help':
        giveHelp(target);
        return;
      case 'total':
        answer(target, TOTAL);
        return;
      case 'latestChanges':
        answer(target, LATEST_CHANGES);
        return;
      case 'discounts':
        answer(target, ALL_DISCOUNTS);
        return;
      case 'requestStatus':
        requestStatus(target);
        return;
      case 'repeat':
        repeatLast(target);
        return;
      case 'pause':
        guard('pause', () => {
          pause.toggle(target);
        });
        syncFromGate(target);
        return;
      case 'guidedMenu':
        keypadMenu(target);
        return;
      case 'chooseItem':
      case 'nextItem':
      case 'back':
      case 'chooseAction': {
        const guidedAction: GuidedKeyAction = action;
        // 0 in the item list leaves the menu; in the action menu it goes back to the list.
        const leaves = action.kind === 'back' && context === 'guidedItems';
        guidedStep(target, () => guided.act(guidedAction, target), leaves ? 'leave' : 'key');
        return;
      }
      case 'soloSignal':
        soloSignal(target, action.signal);
        return;
      case 'send':
      case 'cancel':
      case 'repeatReadback':
      case 'withdraw':
      case 'keepRequest':
        // The consent gate's keys. Only the gate's `consented` sends or withdraws anything.
        log({ event: 'consentKeyNotActed' }, 'a confirmation key reached the call flow');
        return;
      case 'connect':
      case 'reject': {
        const pairingKey: PairingKeyAction = action;
        pairingStep(target, () => pairing.act(pairingKey, target));
        return;
      }
      case 'quantityDigit':
      case 'endQuantity':
      case 'codeDigit':
      case 'clearCode':
        // A digit entry takes these keys before the call flow sees them. The hash key in a code
        // entry has no action, and gets the prompt for such a key.
        return;
    }
  };

  /* Speech. */

  /** True when the context and the turn are both open conversation: only then is the model asked. */
  const forModel = (turn: SpeechTurn): boolean => {
    const input = inputs[context];
    return turn.mode === 'conversation' && input.kind === 'mode' && input.mode === 'conversation';
  };

  const noBasket = (): boolean => {
    const view = viewNow();
    return !view.available && view.reason === 'notLinked';
  };

  /**
   * The resolver's own words for a resolution, as one line. The recovery prompt and a refusal read
   * the gate as they are sent, to be worded by the confirmation pending then (`waitingNow`): the
   * recovery prompt offers only keys that act then (`recoveryText`), and a refusal is followed by
   * what is still waiting, with only those keys (`refusalText`), but only once the speech turn it
   * answers is known to have been reported to the gate as worked out; otherwise it is said alone
   * (`refusalWaiting`). Said again for a later repeat asked for in speech, the refusal answers that
   * repeat's turn (`answerAsSaid`). A question back is worded without it. The view is read first,
   * since reading it can end the confirmation; it also decides the words for 7 of a draft still
   * waiting: "7 to try again" while the bill cannot be checked (`availableOf`). A refusal says what
   * its words state of the bill, from that same view (`statedByRefusal`); a question back and the
   * recovery prompt state nothing.
   */
  const sayResolution = (target: FlowSession, resolution: Resolution): void => {
    const answer = answerAsSaid(acting);
    let shown = NO_VIEW;
    const worded = (): string => {
      const view = viewNow();
      shown = view;
      const checkable = availableOf(view);
      const reads = resolution.kind === 'recover' || resolution.kind === 'refuse';
      const now = reads ? waitingNow(target) : null;
      const waiting = resolution.kind === 'refuse' ? refusalWaiting(answer(), now) : now;
      // Every resolution routed here has words of its own. Any other gets the recovery prompt.
      return (
        resolutionText(view, resolution, waiting, checkable) ??
        recoveryText('unavailable', waitingNow(target), checkable)
      );
    };
    saidFor.set(worded, resolution);
    const id = say(target, worded, () =>
      resolution.kind === 'refuse'
        ? statedByRefusal(shown, resolution.reason, resolution.item)
        : [],
    );
    // With nothing pending, the recovery prompt and the line after two questions back name the hash
    // key and 0 for help, and the refusal of an unsupported request names 0 for help: keys the
    // keypad menu does not offer as they say.
    const namesLinkedKeys =
      resolution.kind === 'recover' ||
      (resolution.kind === 'refuse' && resolution.reason === 'unsupported');
    if (namesLinkedKeys) placeOne(id, 'menu');
  };

  /** True when the resolver marks the resolution as a question back that belongs to a change. */
  const aboutChange = (resolution: Resolution): boolean => {
    try {
      return resolver.asksAboutChange?.(resolution) === true;
    } catch {
      failed('question');
      return false;
    }
  };

  /**
   * A question back. While a request is open, one that belongs to a change is not asked: the
   * caller hears at once that a request is already open, in the draft dialog's words, followed in
   * the same line by what still waits for its key as it stands when the line is sent, such as the
   * offer to withdraw that request (`draftRefusalText`), once the speech turn is known to have been
   * reported to the gate as worked out, and alone otherwise (`refusalWaiting`); said again for a
   * later repeat asked for in speech, the line answers that repeat's turn (`answerAsSaid`); and the
   * resolver forgets the question, so the next words are never read as its answer
   * (docs/FEATURES.md, F05).
   * The resolver's mark is asked first, and only for a marked question is it read whether a request
   * is open: here, as the answer is acted on, from the request facade, the same open request the
   * draft facade refuses a draft for. A read that fails is a failed step, and the question is
   * asked: no request is said to be open that the facade did not show. Any other question back is
   * asked, and so is every one while no request is open. True when the question was asked.
   */
  const askBack = (target: FlowSession, resolution: Resolution): boolean => {
    let open = false;
    if (aboutChange(resolution)) {
      try {
        open = facades.request.open() !== null;
      } catch {
        failed('request');
      }
    }
    if (!open) {
      sayResolution(target, resolution);
      return true;
    }
    guard('question', () => {
      resolver.forgetQuestion?.(resolution);
    });
    const answer = answerAsSaid(acting);
    const id = say(target, () => {
      // The view first, since reading it can end the confirmation; it also decides the words for
      // 7 of a draft still waiting.
      const view = viewNow();
      const checkable = availableOf(view);
      const waiting = refusalWaiting(answer(), waitingNow(target));
      return draftRefusalText(view, 'requestOpen', null, waiting, checkable);
    });
    // The line names 6, which the keypad menu does not offer.
    placeOne(id, 'menu');
    return false;
  };

  /** True while the session reports that nobody heard this utterance. False when it cannot tell. */
  const unheardStill = (target: FlowSession, id: UtteranceId): boolean => {
    try {
      return target.speech.cutUnheard?.(id) === true;
    } catch {
      return false;
    }
  };

  /**
   * The last answer, when the caller's voice surely cut it off before any of it was heard, no later
   * turn has settled it, and it is no question back (see "The line nobody heard"). Null otherwise,
   * and when the session cannot tell. The answer given is settled from now on.
   */
  const takeUnheard = (target: FlowSession): SentAnswer | null => {
    const last = watched.lastAnswer(target);
    if (last === null || last.id === settledAnswer) return null;
    if (saidFor.get(last.render)?.kind === 'clarify' || !unheardStill(target, last.id)) return null;
    settledAnswer = last.id;
    return last;
  };

  /**
   * True when a resolution shows that the caller's words asked for nothing the call can take up: an
   * unsupported request, a failure, or "Which item do you mean?" with no item to offer, unless it is
   * about a change. The line after two questions back is no such failure: it is said as ever.
   */
  const asksNothingNew = (resolution: Resolution): boolean => {
    switch (resolution.kind) {
      case 'recover':
        return resolution.reason !== 'clarificationLimit';
      case 'refuse':
        return resolution.reason === 'unsupported';
      case 'clarify': {
        const { question } = resolution;
        return (
          question.kind === 'whichItem' && question.items.length === 0 && !aboutChange(resolution)
        );
      }
      default:
        return false;
    }
  };

  /**
   * Queues an unheard answer again, before the line for the new words, worded from the state as it is
   * sent, as a repeat is. It holds for the context, as a line said again does. As it is first
   * worded, it renders to no words when a later line has settled or overtaken it. Before a status the
   * outcomes that the queue kept are released, so one cut off with it goes first and settles it. Not
   * `statusAgain`: 7 goes there only after an outcome or a request sent since, and either has settled
   * the lost line by then. Nothing is queued for a failure line that is the same as the one this
   * resolution gets. Whatever happens to it, it is not said again as unheard after that.
   */
  const sayUnheard = (target: FlowSession, resolution: Resolution, unheard: SentAnswer): void => {
    const before = saidFor.get(unheard.render);
    if (before !== undefined && sameFailureLine(before, resolution)) return;
    const stated = answerStated;
    const overtaken = (): boolean =>
      stated !== null && (stated.overtaken || (unheard.aboutWatch && stated.alerted));
    if (overtaken()) return;
    if (statusLines.has(unheard.render)) replayKeptOutcomes(target);
    unheardStated = stated;
    let checked = false;
    const worded = (): string => {
      if (checked) return unheard.render();
      checked = true;
      if (unheardStated === stated) unheardStated = null;
      if (overtaken() || !unheardStill(target, unheard.id)) return '';
      const words = unheard.render();
      if (words !== '') {
        log({ event: 'unheardLineSaidAgain' }, 'a line that nobody heard is said again');
      }
      return words;
    };
    const id = say(target, worded, unheard.states);
    placeOne(id, 'context');
    if (id !== null) settledAnswer = id;
  };

  /**
   * One resolution to one module. True when the call asked the caller a question back for it,
   * which `workedOut` weighs. An answer that nobody heard is said again here, ahead of the line for
   * words that ask for nothing new, while no confirmation is pending; any other resolution but an
   * abandoned one leaves it behind (see "The line nobody heard").
   */
  const route = (target: FlowSession, resolution: Resolution): boolean => {
    const unheard = resolution.kind === 'abandoned' ? null : takeUnheard(target);
    if (unheard !== null && nothingPending(target) && asksNothingNew(resolution)) {
      sayUnheard(target, resolution, unheard);
    }
    switch (resolution.kind) {
      case 'query':
        answer(target, resolution.question);
        return false;
      case 'status':
        requestStatus(target);
        return false;
      case 'change':
        propose(target, resolution.change);
        return false;
      case 'watch': {
        const { lineId } = resolution;
        const { queued } = watched.watch(() => {
          guard('watch', () => {
            alerts.watch(lineId, target);
          });
        });
        watched.markWatchLines(target, queued.said);
        return false;
      }
      case 'stopWatch':
        guard('watch', () => {
          alerts.stopWatch(target);
        });
        return false;
      case 'alerts': {
        // Only the kinds the request named: with neither, the alerts dialog says how they stand.
        const change: { repeats?: boolean; discounts?: boolean } = {};
        if (typeof resolution.repeats === 'boolean') change.repeats = resolution.repeats;
        if (typeof resolution.discounts === 'boolean') change.discounts = resolution.discounts;
        guard('alerts', () => {
          alerts.set(change, target);
        });
        return false;
      }
      case 'help':
        giveHelp(target);
        return false;
      case 'repeat':
        // While a confirmation is pending, or the gate cannot be read in the context of one, the
        // words of help; otherwise the last answer again, in answer to this turn.
        giveHelp(target, () => {
          sayAgain(target);
        });
        return false;
      case 'finish':
        // While a confirmation is pending, or when that cannot be told, it finishes nothing.
        if (nothingPending(target)) callerFinished(target);
        else sayResolution(target, UNSUPPORTED);
        return false;
      case 'clarify':
        return askBack(target, resolution);
      case 'refuse':
      case 'recover':
        sayResolution(target, resolution);
        return false;
      case 'abandoned':
        return false;
    }
  };

  /**
   * Acts on a resolution through its turn. Inside the turn's action, once the resolution has been
   * routed, the gate is told the turn has been worked out if it counts (`workedOut`): a failure
   * logged before the answer came (`failedBefore`: as the turn arrived, or the resolver's own) or
   * while routing, the draft dialog's own included (`stepFailures`), keeps it from counting, and so
   * does a question back asked or the recovery prompt. While the resolution is routed, each line
   * queued for it that reads its answer as it is sent takes the turn's answer (`answerAsSaid`):
   * help said as one line, for help or a spoken repeat, the resolver's refusal and the open-request
   * line (`acting`), and the draft dialog's refusal of a change, as the dialog is told of the
   * answer (`DraftDialog.answers`). A spoken repeat that goes to the last answer again gives the
   * turn's answer to each such line first worded before it, the draft dialog's line for a held 1
   * included, for every later wording (`sayAgain`). A line keeps the answer it took until it is
   * worded after a later such repeat. Such a line names 1 for a waiting confirmation only once it
   * is known that the gate was told about the turn whose answer it has. The menu's keys said in
   * answer to speech heard in menu mode in the context of a confirmation (`routeSpeech`) read no
   * answer: they name that context's keys, 1 among them, whatever the gate was told. They are a
   * line of the keypad menu, which a spoken repeat does not say again (`repeatLast`), but after a
   * call to the speech queue that throws, or a send that fails. A turn that is no longer current,
   * so that its action does not run, is reported all the same. If `act` throws, a step has failed
   * on the turn, and the turn is not reported after that.
   */
  const finishTurn = (
    target: FlowSession,
    live: Turn,
    resolution: Resolution,
    failedBefore: boolean,
  ): void => {
    places.during(() => {
      actOnTurn(target, live, resolution, failedBefore);
    });
  };

  /** `finishTurn`'s work, inside the handling of the answer (`places.during`). */
  const actOnTurn = (
    target: FlowSession,
    live: Turn,
    resolution: Resolution,
    failedBefore: boolean,
  ): void => {
    let ran = false;
    try {
      ran = live.act(() => {
        const before = stepFailures();
        const answer: Answer = { reported: null };
        acting = answer;
        tellDialog((answers) => {
          answers.begin();
        });
        let askedBack = false;
        try {
          if (!over) askedBack = route(target, resolution);
        } catch {
          failed('route');
        } finally {
          acting = null;
          const failedNow = failedBefore || stepFailures() !== before;
          const reported = workedOut(resolution, failedNow, askedBack) && understood(target, live);
          answer.reported = reported;
          tellDialog((answers) => {
            answers.end(reported);
          });
        }
      });
    } catch {
      failed('turn');
      return;
    }
    // A turn that is no longer current did nothing; the gate ignores it, and is told all the same.
    if (!ran) understood(target, live);
  };

  /**
   * Hands a turn to the resolver. False when the resolver did not take it. Its answer is acted on
   * through `finishTurn`; an answer that fails is a failure of this turn. While the answer is on its
   * way the caller may hear "One moment." (see "The wait for an answer").
   */
  const resolveTurn = (target: FlowSession, turn: SpeechTurn, arrival: Arrival): boolean => {
    const live = turn.turn;
    let pending: Promise<Resolution>;
    try {
      pending = resolver.resolve({ utterance: turn.text, signal: live.signal });
    } catch {
      failed('resolve');
      return false;
    }
    const stop = startWaitingLine(scheduler, target, live);
    stopWaiting = stop;
    withResolver = live;
    const answered = (resolution: Resolution, failedBefore: boolean): void => {
      finishTurn(target, live, resolution, failedBefore);
      if (withResolver === live) withResolver = null;
    };
    void pending.then(
      (resolution) => {
        stop();
        answered(resolution, arrival.failed);
      },
      () => {
        stop();
        failed('resolve');
        answered(ABANDONED, true);
      },
    );
    return true;
  };

  /**
   * Routes one final utterance. True when the resolver took it: whether the gate is told is then
   * decided when its answer comes (`finishTurn`). False when the turn was answered here, at once,
   * or the resolver did not take it.
   */
  const routeSpeech = (target: FlowSession, turn: SpeechTurn, arrival: Arrival): boolean => {
    syncFromGate(target);
    const begunBefore = turn.begunBefore === true || afreshUnknown;
    afreshUnknown = false;
    if (begunBefore) {
      // Not certain to have begun after the call reached its basket: the words may have been for the
      // welcome or the staffed path. None of them is read here, by a closed list or by the model, and
      // nothing is done for them: the caller is asked to say it again.
      log({ event: 'speechBegunBefore' }, 'words begun before the basket were not used');
      say(target, () => SAY_AGAIN);
      return false;
    }
    if (PAIRING_CONTEXTS.has(context)) {
      // The staffed path before the link: the pairing dialog's answer. The speech never reaches the
      // model, and the dialog gets only what the closed lists read in it.
      const { text } = turn;
      pairingStep(target, () => {
        if (context === 'pairingCode') return pairing.spokenCode(codeReply(text), target);
        if (context === 'pairingReadback') return pairing.spokenAnswer(laneReply(text), target);
        return pairing.speech(target);
      });
      return false;
    }
    if (context === 'welcome' || mode === null) {
      // Before a mode is chosen: the welcome menu's answer, in the same way.
      guard('welcome', () => {
        followWelcome(target, welcome.choose(welcomeChoice(turn.text), target));
      });
      return false;
    }
    if (!forModel(turn)) {
      // The keypad menu takes keys only: speech there is not for the model (section 6.4). The menu
      // stays where it was, and its keys are said again: the line holds for that place, and is
      // marked as a line of the menu wherever it is said, a confirmation context included
      // (`repeatLast`), unless no id comes back to place or mark it by, as when the call to the
      // speech queue throws. In a draft's confirmation, what 7 does follows the bill as the line is
      // sent: "7 to try again" while it cannot be checked. Any other context's words read no view.
      const table = keypad.table(context, mode);
      const id = say(target, () => {
        const checkable = table.context !== 'draftConfirmation' || billCheckable();
        return keypadMenuSpeech(table, target.paused(), checkable);
      });
      if (id !== null) watched.markMenuLines(target, [id]);
      placeOne(id, 'position');
      return false;
    }
    if (noBasket()) {
      // No basket to ask about: a fixed line, and the model is never asked. No request could be
      // sent either, so the line names nothing still waiting.
      say(target, () => refusalText(viewNow(), 'unavailable', null));
      return false;
    }
    if (callCommand(turn.text) === 'finished' && nothingPending(target)) {
      // The caller is finished: the model is not asked (see "A caller who is finished"). It ends
      // the task, so a question back that still waits is not answered by the next words, and an
      // answer that nobody heard is left behind.
      takeUnheard(target);
      guard('resolver', () => {
        resolver.endTask?.();
      });
      callerFinished(target);
      return false;
    }
    return resolveTurn(target, turn, arrival);
  };

  /* Messages. */

  /**
   * Queues one line of the outcomes dialog (see "Messages"): at its priority and under its
   * coalescing key, worded as it is sent from the view read then. A line whose last sentence names
   * a key has its own check of the place it gives (`keySentence`), taken once the message has been
   * handled, and run each time the line is rendered: as it is sent, and as a kept outcome is said
   * again. A line of a request's outcome (`ofRequest`) is kept as one, with its words and the view
   * they came from each time it is rendered, for a later repeat (`repeatLast`). An answer, such as
   * the review total, is no line of the keypad menu also when the menu is open as it is queued: it
   * counts as an answer from outside the menu (`WatchedSessions.markClosingLines`), which a repeat
   * can say again once the menu has closed. The words of each rendering are left, with their view,
   * for `tellSaid` (`lastWorded`).
   */
  const sayOutcome = (target: FlowSession, line: OutcomeLine, ofRequest: boolean): void => {
    const namesKey = line.place === undefined ? null : keySentence(line.place);
    const { render } = line;
    const worded = (): string => {
      let view = NO_VIEW;
      const words = render(namesKey === null || namesKey(), () => {
        view = viewNow();
        return view;
      });
      lastWorded = { words, view };
      if (ofRequest) outcomesSince?.push(lastWorded);
      return words;
    };
    if (ofRequest) requestOutcomes.add(worded);
    const { states, priority, coalesceKey, verifiedAt } = line;
    const id = say(target, worded, states, priority, coalesceKey, verifiedAt);
    if (id !== null && line.priority === 'answer') watched.markClosingLines(target, [id]);
  };

  /**
   * Asks the session to end the call, as the outcomes dialog's words say, once they are queued,
   * through the view, given the priorities of those words (`closing`; none when no words were
   * given): from then on the view drops every line that would be said after them (see "The end of
   * the call"). When the words play relative to the end of the call is the session's to decide.
   */
  const endCall = (target: FlowSession, closing: readonly SpeechPriority[]): void => {
    try {
      watched.endAfter(target, closing);
    } catch {
      failed('end');
    }
  };

  /**
   * An announcement for the outcomes dialog: its lines, queued in order, then the end of the call
   * when the words say so. A fault while the dialog gives its words is thrown on, to `heard`.
   */
  const outcomeHeard = (target: FlowSession, announcement: OutcomeAnnouncement): void => {
    sayWords(target, outcomes.heard(announcement), REQUEST_OUTCOMES.has(announcement.kind));
  };

  /** The words of the outcomes dialog or the solo dialog: the lines, then the end if they say so. */
  const sayWords = (target: FlowSession, words: OutcomeWords, ofRequest: boolean): void => {
    const closing: SpeechPriority[] = [];
    for (const line of words.lines) {
      sayOutcome(target, line, ofRequest);
      closing.push(line.priority);
    }
    if (words.then === 'end') endCall(target, closing);
  };

  /**
   * The call's messages (see "Messages"). It reads, queues speech, and moves or ends the call only
   * as a pairing step or the outcomes dialog's words say: a delivery may be inside a register step.
   */
  const hear = (message: CallMessage): void => {
    places.during(() => {
      heard(message);
    });
  };

  /** `hear`'s work, inside the handling of the message (`places.during`). */
  const heard = (message: CallMessage): void => {
    const target = held;
    if (over || target === null) return;
    try {
      if (message.kind === 'link') {
        if (message.link === null) basketEnded();
        return;
      }
      const { announcement } = message;
      if (announcement.kind === 'pairingLinked' || announcement.kind === 'pairingNotCompleted') {
        pairingStep(target, () => pairing.heard(announcement, target));
        return;
      }
      if (announcement.kind !== 'laneEnded') {
        outcomeHeard(target, announcement);
        soloHeard(announcement);
        return;
      }
      // The end of the lane: its words, then the basket is gone, also when the words fail. A call
      // whose words for it failed still ends, with nothing said of the conversation's own: the
      // outcomes dialog is the one speaker of the lane's end.
      let worded = false;
      try {
        outcomeHeard(target, announcement);
        worded = true;
      } finally {
        if (!worded) endCall(target, []);
        basketEnded();
      }
    } catch {
      failed('message');
    }
  };

  /* Notices. */

  /**
   * A listener that threw: logged with fixed words, nothing of the notice or the line. It is no
   * failed step, so it decides nothing about whether a turn is reported to the gate. `at` names
   * what was being done when it was not a notice: a line told (`said`), what a line states asked of
   * the line itself (`states`), or the end of the call (`stop`).
   */
  const listenerFailed = (at?: 'said' | 'states' | 'stop'): void => {
    try {
      logger.warn(
        { event: 'noticeListenerFailed', ...(at === undefined ? {} : { step: at }) },
        'a listener of the basket notices failed',
      );
    } catch {
      // A failing log line never stops the call.
    }
  };

  /**
   * `noticed`'s work: every listener, in order, with the view of the session held for the call. The
   * listeners run in a watch of their own (`WatchedSessions.watch`), whose ids nothing reads: a
   * notice that a read of the view delivers inside a step of a dialog leaves the lines a listener
   * queues out of that step's lines, so they are neither placed nor withdrawn with them.
   */
  const handOut = (notice: BasketNotice): void => {
    const target = held;
    if (over || target === null) return;
    watched.watch(() => {
      for (const listener of listeners) {
        try {
          listener.noticed(notice, target);
        } catch {
          listenerFailed();
        }
      }
    });
  };

  /**
   * A notice of the call's query facade (see "Notices"), handed out inside the handling of the
   * notice (`places.during`), as a message is. Nothing of it throws into the facade's delivery.
   * When what the view can give changes, the resolver gives up the question it is working out, so
   * the wait for its answer ends (see "The wait for an answer").
   */
  const noticed = (notice: BasketNotice): void => {
    if (notice.kind === 'availability') stopWaiting();
    try {
      places.during(() => {
        handOut(notice);
      });
    } catch {
      // The route never throws into the query facade's delivery.
    }
  };

  /**
   * What a line just rendered means for an answer that nobody heard (see "The line nobody heard").
   * The answer is overtaken by a correction, which is the one alert queued without a coalescing key
   * (`session/facts/record.ts`), and by a line that states one of the questions it stated: the same
   * field of the same line of the bill, or of the bill as a whole. An answer about a watch is so by
   * any alert (`sayUnheard`). Outcomes and safety lines need no mark here: the session settles every
   * earlier line as it sends one.
   */
  const noteStated = (line: RenderedLine, stated: readonly Question[]): void => {
    const correction = line.priority === 'alert' && !line.keyed;
    for (const answered of [answerStated, unheardStated]) {
      if (answered === null) continue;
      const again = answered.states.some((one) =>
        stated.some((other) => other.field === one.field && other.lineId === one.lineId),
      );
      if (correction || again) answered.overtaken = true;
      if (line.priority === 'alert') answered.alerted = true;
    }
    if (line.priority === 'answer') {
      answerStated = { states: stated, overtaken: false, alerted: false };
    }
  };

  /**
   * A line just rendered to words. The time it takes to say is counted (`spokenBy`), the solo dialog
   * is told when it is the review total (`reviewTotalSaid`), and then the line is told to every
   * listener that takes lines, in their order (see "The record of spoken facts"). It runs inside the
   * rendering, straight after the line's own render function, and nothing here reads or changes the
   * view unless a listener calls `SaidLine.view`. What the line states is asked once, for all of
   * them; each gets an object of its own, whose view reads nothing more once its own `said` has
   * returned or thrown, before the next listener is told. With no listener that takes lines, nothing
   * is asked of the line. Nothing thrown here reaches the rendering (`watched-session.ts`).
   */
  const tellSaid = (line: RenderedLine): void => {
    const { priority, words, states } = line;
    const at = clock.now();
    const takes = estimatedSpeakingMs(words);
    spokenBy = Math.max(spokenBy, at) + takes;
    saidMs += takes;
    saidUnsent = true;
    unsentWords = words;
    const worded = lastWorded;
    lastWorded = null;
    reviewTotalSaid(worded, words);
    if (over || listeners.every((listener) => listener.said === undefined)) return;
    let stated: readonly Question[] = [];
    try {
      stated = states?.() ?? [];
    } catch {
      listenerFailed('states');
    }
    noteStated(line, stated);
    for (const listener of listeners) {
      if (listener.said === undefined) continue;
      let telling = true;
      const view = (): BasketView => (telling ? viewNow() : NO_VIEW);
      try {
        listener.said(Object.freeze<SaidLine>({ priority, words, states: stated, at, view }));
      } catch {
        listenerFailed('said');
      } finally {
        telling = false;
      }
    }
  };

  /**
   * An utterance was reported as finished (see "When the lines said have been spoken"): the one sent
   * when the lines said took `upTo` (`saidMs`), which was one of them when `counted`.
   */
  const lineFinished = (upTo: number, counted: boolean): void => {
    if (over || upTo < finishedMs) return;
    const by = clock.now() + saidMs - upTo;
    if (counted) finishedMs = upTo;
    spokenBy = counted ? by : Math.max(spokenBy, by);
    inSolo(() => {
      solo.lineFinished?.();
    });
  };

  /**
   * What waits for its key as the line that stops the replays is sent: the gate's pending
   * confirmation, read here without a log, since this read is no step of any turn; null when none
   * is pending. When the gate cannot be read, the keypad context stands in for it, as in
   * `waitingNow`: a draft's confirmation context counts as a draft, an offer's as an offer, and any
   * other as none.
   */
  const stoppedSubject = (): WaitingSubject | null => {
    const target = held;
    if (target === null) return null;
    try {
      const pending = target.gate.pending();
      return pending === null ? null : pending.subject.kind;
    } catch {
      if (!CONFIRMATION_CONTEXTS.has(context)) return null;
      return context === 'draftConfirmation' ? 'draft' : 'withdrawal';
    }
  };

  /**
   * The line that stops the replays after three interrupted readbacks, worded as the gate sends it
   * (the session reads it from `prompts` then). While the call can check the bill, or while what
   * waits is not a draft, it is the session prompts' own line, word for word. For a draft while the
   * bill cannot be checked, a 7 gets the words said in place of a reading, so the line says "7 to
   * try again" (`readbackStoppedTryAgain`). The view is read first, since reading it can end the
   * confirmation, then what waits (`stoppedSubject`).
   */
  const stoppedLine = (): string => {
    if (billCheckable()) return sessionPrompts.readbackStopped();
    return stoppedSubject() === 'draft'
      ? readbackStoppedTryAgain()
      : sessionPrompts.readbackStopped();
  };

  /**
   * The session prompts of this call: the session prompts' own lines, except the line that stops
   * the replays, which is worded as it is sent (`stoppedLine`). One object for the whole call.
   */
  const prompts: SessionPrompts = Object.freeze({
    ...sessionPrompts,
    readbackStopped: (): string => stoppedLine(),
  });

  /**
   * The handling of each input of the call flow. `flow` runs each inside `places.during`, so that
   * a line naming a key that it queues takes its place once the input has been handled (see "Lines
   * that name keys").
   */
  const handling = {
    started(session: FlowSession): void {
      if (begun || over) return;
      begun = true;
      const target = watched.viewOf(session);
      held = target;
      try {
        stopHearing = facades.session.onMessage(hear);
      } catch {
        failed('subscribe');
      }
      try {
        stopNotices = facades.query.onNotice(noticed);
      } catch {
        failed('noticeSubscribe');
      }
      applyInput(target, 'welcome');
      guard('welcome', () => {
        welcome.start(target);
      });
    },

    key(key: DtmfKey, session: FlowSession): void {
      if (over) return;
      callerActed();
      try {
        const target = watched.viewOf(session);
        forgetSent(target);
        syncFromGate(target);
        const resolved = keypad.resolve(context, mode, key);
        if (resolved.kind === 'action') act(target, resolved.action);
        else if (resolved.kind === 'noAction') noAction(target);
        // A silent key does nothing at all.
      } catch {
        failed('key');
      }
    },

    digitsCollected(entry: CollectedDigits, session: FlowSession): void {
      if (over) return;
      callerActed();
      try {
        const target = watched.viewOf(session);
        forgetSent(target);
        if (context === 'pairingCode' && entry.mode === 'codeDigits') {
          // A full code, handed over on its last digit: the pairing dialog's (see "Modes").
          const { digits } = entry;
          pairingStep(target, () => pairing.code(digits, target));
          return;
        }
        if (context !== 'guidedQuantity' || entry.mode !== 'quantityDigits') return;
        guidedStep(target, () => guided.quantity(entry, target), 'entry');
      } catch {
        failed('digits');
      }
    },

    digitsCleared(session: FlowSession): void {
      if (over) return;
      try {
        const target = watched.viewOf(session);
        forgetSent(target);
        // A partial code cleared after the entry's idle time: the pairing dialog's, in the code
        // entry alone (see "Modes").
        if (context !== 'pairingCode') return;
        pairingStep(target, () => pairing.cleared(target));
      } catch {
        failed('digits');
      }
    },

    digitsRestarted(session: FlowSession): void {
      // Star cleared a digit entry: only what was said in the code entry is left to take back.
      if (over || context !== 'pairingCode') return;
      try {
        const target = watched.viewOf(session);
        pairingStep(target, () => pairing.restarted(target));
      } catch {
        failed('digits');
      }
    },

    speech(turn: SpeechTurn, session: FlowSession): void {
      const target = watched.viewOf(session);
      if (!over) callerActed();
      // The turn's arrival: every failure logged from here to the end of this method counts for it,
      // the draft dialog's own included.
      const before = stepFailures();
      const arrival: Arrival = { failed: false };
      let taken = false;
      try {
        if (!over) forgetSent(target);
        taken = !over && routeSpeech(target, turn, arrival);
      } catch {
        failed('speech');
      }
      arrival.failed = stepFailures() !== before;
      if (!taken && workedOut(AT_ONCE, arrival.failed)) understood(target, turn.turn);
    },

    /**
     * The draft dialog is handed the session through `places.statusView`, so that a line it says
     * for this consent that names 6, then or when the request facade answers, is said with that
     * sentence only while the call is in the place it holds for, taken once this consent has been
     * handled; when the key places fail, the line never has that sentence (`statusSession`).
     *
     * The view is told of a request sent by this consent: the latest request is another one than
     * before it. When it cannot be read after the consent, or could not before, a send is assumed,
     * so that no repeat says an earlier "Nothing was sent." (`repeatLast`); if nothing was sent
     * after all, the line that says so comes after the consent, and is repeated.
     */
    consented(confirmation: Confirmation, session: FlowSession): void {
      if (over) return;
      const target = watched.viewOf(session);
      const forStatus = statusSession(target);
      const before = latestRequest();
      guard('consent', () => {
        draft.consented(confirmation, forStatus);
      });
      if (confirmation.subject.kind === 'draft') {
        const after = latestRequest();
        if (after === null || after.requestId !== before?.requestId) watched.requestSent(target);
      }
      syncFromGate(target);
    },

    /** The draft dialog is handed the session as for a consent (`statusSession`). */
    confirmationEnded(
      confirmation: Confirmation,
      reason: ConfirmationEndReason,
      session: FlowSession,
    ): void {
      if (over) return;
      const target = watched.viewOf(session);
      const forStatus = statusSession(target);
      guard('ending', () => {
        draft.confirmationEnded(confirmation, reason, forStatus);
      });
      syncFromGate(target);
      // The hash key ended this confirmation: the keypad menu opens now, after the words about it.
      if (menuAfterEnd !== null && menuAfterEnd === confirmation.id) {
        menuAfterEnd = null;
        guidedStep(target, () => guided.open(target));
      }
    },

    gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void {
      if (over) return;
      callerActed();
      const target = watched.viewOf(session);
      const { queued } = watched.watch(() => {
        guard('gateKey', () => {
          draft.gateKey(result, pending, target);
        });
      });
      followKeyLines(target, result, pending, queued.keyed);
      syncFromGate(target);
    },
  };

  const flow: CallFlow = {
    prompts,

    started(session: FlowSession): void {
      places.during(() => {
        handling.started(session);
      });
    },

    key(key: DtmfKey, session: FlowSession): void {
      places.during(() => {
        handling.key(key, session);
      });
    },

    digitsCollected(entry: CollectedDigits, session: FlowSession): void {
      places.during(() => {
        handling.digitsCollected(entry, session);
      });
    },

    digitsCleared(session: FlowSession): void {
      places.during(() => {
        handling.digitsCleared(session);
      });
    },

    digitsRestarted(session: FlowSession): void {
      places.during(() => {
        handling.digitsRestarted(session);
      });
    },

    speech(turn: SpeechTurn, session: FlowSession): void {
      places.during(() => {
        handling.speech(turn, session);
      });
    },

    consented(confirmation: Confirmation, session: FlowSession): void {
      places.during(() => {
        handling.consented(confirmation, session);
      });
    },

    confirmationEnded(
      confirmation: Confirmation,
      reason: ConfirmationEndReason,
      session: FlowSession,
    ): void {
      places.during(() => {
        handling.confirmationEnded(confirmation, reason, session);
      });
    },

    gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void {
      places.during(() => {
        handling.gateKey(result, pending, session);
      });
    },

    /**
     * The bare fact that the caller is active, for the dialogs whose times it puts off alone (see "The
     * solo dialog"). It is no input that the conversation handles, so it is not run inside
     * `places.during`. The keys and the speech that the welcome menu is given start its wait again
     * themselves, so it is told only here.
     */
    callerActive(): void {
      if (over) return;
      callerActed();
      if (context !== 'welcome') return;
      guard('welcome', () => {
        welcome.callerActive();
      });
    },

    /**
     * An utterance was sent: the pairing dialog is told the words of the line it is, and its place
     * among the lines said is kept for the report that it has finished (`lineFinished`). Neither is
     * an input, so neither is run inside `places.during`. The pairing dialog is told only when the
     * words sent, as the session gives them, are those of the line rendered last: a line whose send
     * failed is not taken as sent when another utterance, such as a notice of the session, goes out
     * after it. A session that gives no words tells the pairing dialog nothing.
     */
    lineSent(sent?: string): () => void {
      const words = unsentWords;
      unsentWords = null;
      if (words !== null && sent === words) {
        guard('pairing', () => {
          pairing.lineSent(words);
        });
      }
      const upTo = saidMs;
      const counted = saidUnsent;
      saidUnsent = false;
      return () => {
        lineFinished(upTo, counted);
      };
    },

    ended(): void {
      if (over) return;
      over = true;
      // The welcome menu and the pairing dialog stop first, with any timer they hold; then
      // everything that follows the basket stops, the notices are no longer heard, the record of
      // spoken facts stops, and the query facade ends every subscription to it.
      guard('welcome', () => {
        welcome.stop();
      });
      guard('pairing', () => {
        pairing.stop();
      });
      stopSoloDialog();
      guard('alerts', () => {
        alerts.stop();
      });
      guard('resolver', () => {
        resolver.reset();
      });
      guard('guided', () => {
        guided.close();
      });
      const stop = stopHearing;
      stopHearing = null;
      guard('unsubscribe', () => {
        stop?.();
      });
      const stopNoticed = stopNotices;
      stopNotices = null;
      guard('noticeUnsubscribe', () => {
        stopNoticed?.();
      });
      for (const listener of listeners) {
        try {
          listener.stop?.();
        } catch {
          listenerFailed('stop');
        }
      }
      guard('close', () => {
        facades.query.close();
      });
      log({ event: 'conversationEnded' }, 'the conversation ended');
    },
  };
  return Object.freeze(flow);
}
