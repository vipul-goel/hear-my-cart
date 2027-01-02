import type { LineId, Request, RequestStatus } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type {
  BasketNotice,
  BasketView,
  CallMessage,
  CallStanding,
  OpenQuestion,
  Question,
  SoloSignal,
  SoloSignalRefusal,
  TopicToRaise,
  Unsubscribe,
} from '../../../services/facade.js';
import { statedByStatus, statedFrom, type SaidLine } from '../../session/facts/index.js';
import { MAX_OUTCOME_REPLAYS } from '../../session/queue/index.js';
import { fastestSpeakingMs } from '../../session/speaking-time.js';
import {
  SPEAKING_AT_MOST_MS,
  type CallFlow,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConfirmationSubject,
  type ConsumedKeyResult,
  type FlowSession,
  type LinesCut,
  type PendingAnswerResult,
  type ReadAgainReason,
  type SessionPrompts,
  type SpeechPriority,
  type SpeechTurn,
  type Turn,
  type Utterance,
  type UtteranceId,
} from '../../session/types.js';
import { reviewTotalWords, withTotalNow } from '../../templates/outcomes/index.js';
import { STATUS_FALLBACK, queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import { NO_DATA } from '../../templates/query/open.js';
import {
  BILL_LOST_WHILE_ASKED,
  READ_EVERY_ITEM,
  readyWords,
} from '../../templates/reading/index.js';
import {
  READBACK_STOPPED,
  readbackStoppedTryAgain,
  sessionPrompts,
} from '../../templates/session-prompts.js';
import type { DtmfKey } from '../../twilio/types.js';
import type { AlertsTold } from '../alerts/index.js';
import { NOTHING_SENT, draftRefusalText, statusSentence } from '../draft/spoken.js';
import {
  stoppedChoices,
  waitingChoices,
  waitingKeys,
  type WaitingSubject,
} from '../draft/waiting.js';
import { canDoNow, spokenHelpText, type HelpState } from '../help/spoken-help.js';
import { NOTHING_TO_REPEAT, SPOKEN_HELP, helpWords } from '../help/words.js';
import { contextInputs, keypad } from '../keypad/index.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import type {
  OutcomeAnnouncement,
  OutcomeLine,
  OutcomesDialog,
  OutcomeWords,
  ReadyUnheard,
} from '../outcomes/types.js';
import { createPairingDialog } from '../pairing/index.js';
import type { PairingDialog, PairingKeyAction, PairingStep } from '../pairing/types.js';
import type { ReadingDialog, ReadingLevel, ReadingPlace } from '../reading/index.js';
import { statedByRefusal } from '../resolve/index.js';
import { createSoloDialog, type SoloDialog } from '../solo/index.js';
import { recoveryText, refusalText, resolutionText, type FailureForm } from '../resolve/spoken.js';
import {
  callCommand,
  codeReply,
  goOnReply,
  laneReply,
  readsItemsAlone,
  saysStop,
  showsListening,
  welcomeChoice,
  yesNo,
  type CallCommand,
} from '../spoken/index.js';
import {
  NO_ACTION_PROMPT_INTERVAL_MS,
  type AlertsDialog,
  type Beside,
  type CallMode,
  type CashierAsk,
  type DialogDeps,
  type DraftDialog,
  type GuidedKeyAction,
  type GuidedMenu,
  type GuidedStep,
  type HelpDialog,
  type KeyAction,
  type KeypadContext,
  type OfferDropped,
  type PauseDialog,
  type ProposedChange,
  type Resolution,
  type Resolver,
  type WelcomeStep,
} from '../types.js';
import { estimatedSpeakingMs, type WelcomeMenu } from '../welcome/index.js';
import { createHeardBy } from './heard-by.js';
import {
  JUST_ANSWERED_MS,
  cameOfSending,
  createJustAnswered,
  type AfterAnswer,
} from './just-answered.js';
import {
  createKeyPlaces,
  statusSayingView,
  withoutStatusKeyView,
  type KeyPlace,
  type KeyPlaces,
  type StatusSaid,
  type StatusSaying,
} from './key-places.js';
import { createLostQuestion } from './lost-question.js';
import type { NoticeListener } from './notice-listeners.js';
import {
  ALL_RIGHT,
  WITHOUT_THE_CONDITION,
  besideWords,
  billVersion,
  nextPart,
  openAnswers,
  type ListPlace,
  type OpenAnswerLine,
} from './open-answers.js';
import type { SoloScans } from './solo-scans.js';
import { confirmationPending, nothingPending, startWaitingLine } from './waiting-line.js';
import {
  watchSessions,
  type InPlace,
  type RenderedLine,
  type SentAnswer,
} from './watched-session.js';
import { createWordlessSound } from './wordless-sound.js';
import {
  ALREADY_SENT,
  ALREADY_SENT_MAY_WITHDRAW,
  CASHIER_FINISHES,
  SAY_AGAIN,
  SOLO_NOT_STARTED,
  didNotCatch,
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
 * - 0 help and 7 repeat: the help dialog, but for a 7 that gets the last line of the reading again
 *   (see "The reading of the bill") or the request's status instead (see "The repeat after a
 *   request's outcome"); 3, 4 and 5: the total, the latest changes and the discounts, from the query
 *   templates; star: the pause dialog; the hash key: the guided menu.
 * - The hash key reaches the call while a confirmation is pending only once the readback's replays
 *   have stopped (the gate keeps it until then). The confirmation is then ended as cancelled through
 *   the gate first, and the guided menu opens only when that end has been reported, after the draft
 *   dialog has said that nothing was sent, or withdrawn: the menu's own line is the last thing the
 *   caller hears before pressing a key (docs/FEATURES.md, section 6.1: each menu says its keys
 *   aloud). Nothing can act on the ended draft in between: the end is reported before any later key
 *   is taken.
 * - 6: first any outcome that was interrupted and kept is said again (docs/TRD.md, section 9.2: an
 *   interrupted outcome is replayed "on keys 6 and 7"); the speech queue releases kept outcomes only
 *   through `repeat`, which also queues the last answer again, so that answer is taken back at once
 *   (6 asks for the status, not the last answer). Then the status of the latest request, from the
 *   status template, and, while the open request is still unapproved, the draft dialog's offer to
 *   withdraw it, which the consent gate reads. When the kept outcome is about the latest request,
 *   the caller hears it, then the status of the same request.
 * - 8 and 9 in a solo demo: the solo signals, passed to the session facade from here. What the
 *   simulated cashier then does is announced; a refusal is said here. 8 on a checkout that is
 *   already marked ready says the review total again, as it was announced. 8 while the simulated
 *   cashier still has items to scan says that the rest is scanned first, and the solo dialog is told
 *   (`SoloDialog.finishWanted`): it has the rest scanned and then gives the signal of 8 itself. A
 *   caller who says that they are finished gets what 8 does (see "A caller who is finished"), and the
 *   solo dialog gives the signal of 9 by itself some seconds after a request was received (`solo/`).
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
 * when a request was sent after it was said (`WatchedSessions.sentSinceNothingSent`, `consented`),
 * and in place of an answer that said that a request was not withdrawn, once that request is no
 * longer the open one, was approved, or cannot be read (`WatchedSessions.noLongerTrue`). That is
 * asked again each time such a line is worded, a copy sent after a platform error included: the
 * status is then said in its place, or nothing when the request cannot be read or its outcome was
 * said last (`statusInPlace`). Any other answer is said again as ever, also when a request was sent
 * since.
 * - The last line said is the last one, of any priority, whose rendering through the view of the
 *   session gave words, leaving out the lines of the keypad menu, the line that it was left among
 *   them (`WatchedSessions.lastSaid`): after an alert, a safety line or another answer said since, a
 *   repeat is as ever. The lines of the consent gate and of the session itself do not pass through
 *   the view. The readback of a draft counts all the same: once a draft was made, the line said last
 *   before it is not the last thing said (`propose`), and a repeat is as ever until an outcome of a
 *   request is said after that, the same one said again included.
 * - The line is said only while the latest request can be read, so that it never says that no
 *   request was sent: when it cannot be read as the input comes, the repeat is as ever, but for an
 *   answer that said "Nothing was sent." before a send, or that a request was not withdrawn, which is
 *   not said again; and when it cannot be read as the line is worded, the line says nothing.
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
 * module: a question to the query templates, one to three open questions there too (see "Open
 * questions"), the status as 6, a change to the draft dialog (which reads it back through the consent
 * gate), a watch or an alert setting to the alerts dialog, a repeat to the help dialog, help to the
 * words for what the caller can say (`spokenHelp`), and a question back, a refusal or the recovery
 * prompt to the resolver's own words. What a sentence held beside its request is said before that (see
 * "What stands beside a request"). Help, a repeat and the status that the resolver reads get what the
 * same wish gets from the closed list (see "Commands by voice").
 * For some words of open conversation the resolver is not asked. A clear yes or no to the pending
 * confirmation does not come here as speech at all (see "Spoken answers"). A bare yes or no right
 * after it (see "Right after an answer"), the yes and the no to "Shall I go on?" (see "Shall I go
 * on"), the short sentences that steer the call itself (see "Commands by voice") and "okay" while a
 * confirmation waits (see "Okay to a question that waits") are read from the closed lists here.
 *
 * Open questions (`sayOpenAnswers`, `open-answers.ts`). The answers to the one to three questions of a
 * sentence are one line, in the order asked, each in the query templates' words, and worded as the
 * line is sent, from the view and the latest request read then. What closes two answers about what the
 * total would be is said once, after the last of them. When the sentence held more, the line
 * says that the call answers three at a time. It states what its answers state of the bill, a status
 * among them included, and is an answer in every other respect: it sets the row of failures back, the
 * question of a confirmation that waits is read again after it, and 7 says it again as things stand
 * then. A status asked for among the questions offers nothing to withdraw: 6 and a question about the
 * status alone do. An answer about an offer, to an open question, to a question about one fact and to
 * 5, says that the caller can ask the cashier for it only while no request of theirs is open as the
 * line is sent (`mayAskCashier`).
 *
 * What stands beside a request (`besideLine`). A sentence can hold questions, or further requests,
 * beside the request that is taken up (`Beside`). They are one line, before anything the request leads
 * to: the answers, as above, and then which requests are still to be asked, each by the name of its
 * item only while the view gives that item as the line is sent. Then the change, the question back,
 * the refusal or the recovery prompt goes the way it goes when it was said alone. So nothing said
 * before it decides anything: not what waits, not what counts as an answer to it, not whether the turn
 * counts as worked out, not the row of failures, and not which question is read again. The line asks
 * nothing, and no request but the first is drafted for it. After answers, the recovery prompt says
 * that it did not catch the rest.
 *
 * A condition on a request (`proposeWithoutCondition`). A request that the caller tied to a condition
 * is drafted without it, since no cashier is told of one. Right before the readback the caller hears
 * that the condition is not passed on: as the last sentence of the line above, or, with no such line,
 * as an aside (`FlowSpeechQueue.sayAside`), and after the line that names a request the new one
 * replaced. The sentence belongs to that first readback: it has no words when none follows, as when
 * the change is refused or the bill cannot be checked, and a repeat and every later reading leave it
 * out. It asks nothing and names no key. The gate is not told of it: an answer said during it comes
 * too early, as one during the readback does, and a yes that counts sends the request as it was read.
 *
 * Shall I go on (`listLeft`, `wentOn`). An answer whose list has more to give ends by asking whether
 * to go on, when nothing waits for an answer as the line is sent and a yes said next would be taken up
 * (`mayAskToGoOn`). Otherwise, and for every list of a sentence but the last, it says that there is
 * more on the list, and asks nothing. The question is always the last sentence of its line, and the
 * line is marked as a question of the call's own, as a question back is (see "Spoken answers"). Two
 * other lines ask such a question under the same conditions: the reading of a long bill, after its
 * first items (`goOnFrom`), and the review total, which on a call that reads its bill ends by asking
 * whether to read every item (`sayOutcome`).
 * - Where the list goes on is kept as the line is sent: the question, the place in the list, and which
 *   lines the bill had, in which versions. It is gone with the next thing the caller says or presses,
 *   but for a yes or a no that is still about a confirmation and gets no words (see "Two questions,
 *   one yes"), with a confirmation that comes to wait, and with the end of the link or of the call. A
 *   repeat of the line words it anew, and what is kept is then that line's.
 * - The caller's next words are read from a closed list (`goOnReply`), and only with nothing waiting: a
 *   clear yes gets the next part, and a clear no gets "All right.". Of the whole bill, "read every
 *   item" and "keep reading" are a yes too, and set nothing then. After a no to the whole bill, the
 *   reading leaves out what it had still to read of it. Anything else, and everything when
 *   the caller's voice surely cut off the line before any of it was heard, goes the way of any other
 *   words. The gate is never offered these words, and nothing is drafted, sent or withdrawn for them.
 * - When the lines of the bill have changed since, a place in the old list says nothing about the new
 *   one: the call says that the bill has changed, and gives the list from its start.
 *
 * Commands by voice. A short whole sentence on the closed list of `callCommand` is settled here
 * without the model, in the linked call and in the two confirmation contexts, so that it works
 * while the model is out of reach (`settleCommand`). The keypad menu and a paused call take none.
 * - "Which keys": with nothing waiting, the words that 0 gives there (`giveKeys`); while a
 *   confirmation waits, its question with the keys that answer it.
 * - "Help", "What can I say?": what the caller can say, with no key, worded as the line is sent
 *   (`spokenHelp`). With nothing waiting it follows the state of the bill (`spokenHelpText`): what can
 *   be asked and done now, with items that are on the bill as its examples, or that there are none,
 *   or that the bill cannot be checked. While a confirmation waits it is one of the fixed lines of
 *   `SPOKEN_HELP`, and the question is then read again. Once the gate has said that it still cannot
 *   tell whether that question was heard, the line offers the no and the bill, since no yes can count
 *   before a reading has been heard to its end, and no question follows. While a request waits and
 *   the bill cannot be checked, the line offers the no alone: its question cannot be read, and a
 *   question about the bill would get no fact.
 *   While speech is paused as the line is sent, it is the keys of the place, as 0 gives them.
 *   The line holds for where it was asked for (see "Lines that name keys").
 * - "Repeat": with nothing waiting, the last answer again, as for 7; while a confirmation waits,
 *   what a 7 reads, and no line of its own.
 * - "Status": what 6 does, the offer to withdraw included. A question that waited is read again
 *   after it, unless a new offer took its place. It ends the resolver's task, as the status that
 *   the resolver reads does; help, a repeat and the keys leave a question back waiting.
 * - "Stop listening": what star does where it pauses speech, a waiting confirmation included.
 * - "I'm finished": see "A caller who is finished". "Cancel" is left to the resolver.
 * - "Read every item", "only the totals", "stop reading": how much of the bill is read aloud from
 *   then on (`setReading`), also when it was so already. The same wish read by the resolver comes to
 *   the same. It ends the resolver's task, as a setting of the alerts does, and a question that
 *   waited is read again after the line: it sends, withdraws and cancels nothing.
 *   A caller who has every item read already, and says "read every item" with an item on the bill,
 *   wants the bill (`wantsBillNow`): it is read out, as to "read the whole bill", and nothing is set.
 *   Words about what is to come, such as "from now on" or "keep reading", are the setting still.
 * - "What did I miss": what the caller was not told yet, from the reading's own account
 *   (`ReadingDialog.sayWhatIsLeft`), at every setting. Otherwise as for a setting.
 * While the gate cannot be read, each is left to the resolver. With nothing waiting, each sets the
 * call's failures in a row back to none.
 *
 * "Stop" alone (`saysStop`, `stopSaid`). The caller's voice has ended the line that was being said,
 * and that is all that is wanted: nothing is said, and nothing is set. When that line was one of the
 * reading, it is not read again, and after a line with items nor are the others that are left by then
 * (`ReadingDialog.stopped`); the total, and what is scanned after that, is read as ever. To a
 * confirmation that waits "stop" is a no, which the gate takes before the words come here; to "Shall I
 * go on?" it is a no (`wentOn`); and after a question back it is left to the resolver, as the answer
 * to that question.
 *
 * When a line names a key. A line names a key when it says "press" with a key, "star", "the hash
 * key" or a digit as a key. What a line is about is fixed as it is queued: the key or the words
 * that the call was handling then, or neither, for what the call says by itself (`Origin`,
 * `handledAs`); whether speech is paused is read as the line is sent.
 * - In answer to a key: the words with their keys.
 * - In answer to speech, or said by the call itself: no key. The two sentences that have a form in
 *   words are said in it (`sentenceForm`): "You can ask for its status." for "Press 6 for its
 *   status.", and "Say repeat to hear it again." for "Press 7 to hear it again.". The lines about
 *   a refused Ready or End and the review total are the call's own, also after 8 and when 7 says
 *   them again. Any other line said again goes by what asked for it again (`askedAgain`).
 * - While speech is paused as the line is sent: the keys, whoever asked.
 * The only lines that name a key to a caller who speaks are: the lines for words the call could
 * not take up, from the second in a row on (see "Failures in a row"); the answer to "which keys";
 * the question of a confirmation, and the line in place of a reading of it while the bill cannot be
 * checked (`readbackWithheld`), from the second answer in a row that came to nothing, which the gate
 * and the draft dialog count; the line after three interrupted readings (`prompts`); the keypad
 * menu's answer to speech; and the pause message. Of these the lines about a confirmation say the
 * words first and then the keys, as does the line for a key while a request waits unread
 * (`unreadKeyText`).
 *
 * Failures in a row. From the link on the call counts, in one row, the words it could not take up
 * with nothing waiting (`failureCounted`): a recovery prompt for any reason, the refusal of an
 * unsupported request, the refusal of words that could not all be used, words begun before the
 * basket, and a sound that no words follow. Every other refusal was understood, and is none. The
 * number is taken as the turn is acted on, so a line said again keeps its words. The first in a row
 * asks for the words again, or says what the call can do now (`canDoNow`) and how to ask for help,
 * and names no key; from the second on the line names the keypad options (`failureForm`). The line
 * after two questions back on one task names them in any case and counts as the second at least. Every
 * other turn that was worked out, a question back of the call included, every command by voice, the
 * yes and the no to "Shall I go on?", a spoken answer that the gate took and every key that acted set
 * the row back to none (`noFailure`); a key with no action, words that
 * were dropped and a turn with no basket do not. While a confirmation waits the call counts
 * nothing: a failure then counts for that confirmation alone, and the row is at none when a
 * confirmation opens and when it ends, so no utterance counts in both. The welcome and the staffed
 * path keep their own counts.
 * The row of a confirmation is the draft dialog's (`DraftDialog.asking`), and it words the question.
 * It goes by the same rule for questions back: one sets it back to none, asked or not, and the line
 * after two of them counts as the second at least, so the question after that line has its keys.
 * Once the gate has given up on that question (`Confirmation.gaveUp`) none is read by itself, so the
 * recovery prompt and the two refusals that count as failures go by that row themselves
 * (`failureWords`), the answers that failed before the giving up included. The first in the row asks
 * for the words again, or says how to ask for help, and names no key; from the second on, and always
 * after two questions back, the line ends with how to hear the question again and how to say no, in
 * words and by key.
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
 * (`callerFinished`): in a solo demo exactly what 8 does, its refusals and their lines included, the
 * line that the rest is scanned first among them, and on a staffed call nothing but a fixed line that
 * the cashier finishes the checkout: no signal and no command. While a confirmation is pending, or
 * the gate cannot be read, the sentence goes to the resolver as any other, and the caller hears the
 * refusal of an unsupported request, and then the question that is pending (see "The question
 * again"): it finishes, sends, cancels and withdraws nothing.
 *
 * While a request is open, a question back that the resolver marks as belonging to a change is not
 * asked (`askBack`): the caller hears at once the draft dialog's line that a request is already
 * open, and the resolver forgets the question (docs/FEATURES.md, F05).
 * While a confirmation is pending, an answer says nothing of what waits and names none of its keys:
 * not after a refusal, not after the open-request line, and not after an answer about the bill. In its
 * place the question of the confirmation is read again right after most of them (see "The question
 * again"). The recovery prompt, the line after two questions back and the refusals of an unsupported
 * request and of words that could not all be used are worded as they are sent (`failureWords`): while
 * a confirmation waits then they are said alone, with no key and nothing to do next, since the
 * question follows. The exception to all of this is a confirmation whose question the gate has given
 * up on: none follows then, and these lines go by the question's own row of failures (see "Failures
 * in a row"). With none waiting they go by their place in the call's row, and one that names keys is
 * withdrawn if the call enters the keypad menu before it is sent (see "Lines that name keys"). If the
 * gate cannot be read as such a line is sent, the keypad context stands in for it: in a confirmation
 * context the line is said alone.
 * Help while a confirmation is pending is one fixed line that says how the question can be
 * answered and names no key, whatever state the confirmation is in, and the question is read again
 * after it. A repeat then gets no line of its own: the turn is reported with the reason that a 7
 * has, and the gate reads the question again. When the gate could not be read as the words were
 * routed, which is a failed step, the turn is not reported: help is said alone, a repeat says
 * nothing, and the gate's own hold has the question read again before a 1 can count.
 * Where a line names 7 for a draft that still waits, it says what a 7 does as the line is sent.
 * While the call cannot check the bill then (its view is not available: the condition under which
 * a reading of the draft renders to no words), a 7 gets the words said in place of the readback, so
 * the line says "try again" in place of the words for hearing the request again, and nothing else
 * in it changes. That holds for the keypad menu's keys said in answer to speech in a draft's
 * confirmation context, for the lines that name 7 once the gate has given up on the question
 * (`failureWords`), and for the line that stops the replays, which the consent gate says from
 * the prompts this conversation hands the session (`prompts`): the conversation words that line
 * itself, by what waits, a request or an offer, and with the words before the keys unless speech
 * is paused; the keypad test flow keeps the session's own words. Each reads the view as it is
 * sent, before the gate where it reads the gate too, since reading the view can end the
 * confirmation.
 *
 * The consent gate holds a pending confirmation from each final utterance until the call has worked
 * out the words (docs/TRD.md, section 9.4). The gate is told (`gate.understood`) about a turn that
 * is still current when its answer comes only if the turn counts as worked out, and `workedOut`
 * alone decides which turns count: a turn answered here, at once, without the resolver, and a turn
 * the resolver answered with anything but `abandoned`, a question back that the call asks, the
 * refusal of words that could not all be used, or the recovery prompt (for any reason, the line after
 * two questions back included), whatever was answered beside it; each only when no step failed while
 * the controller handled the turn, as it arrived or while its answer was acted on. A failed step is
 * one whose failure is logged: by the controller (`conversationFailed`), or by
 * the draft dialog (`draftDialogFailed`), which counts what it logs (`DraftDialog.failures`), as
 * when a step of drafting a change or offering a withdrawal for the turn fails. A failure that is
 * not logged, such as a read of the view that fails and is answered in its place, is no failed
 * step. A question back that is not asked, because the open-request line is said in its place,
 * counts. A failure logged for another input while the model answers does not count, and neither
 * does one logged as a line is worded when it is sent. A current turn that counts is reported as it
 * arrives if it was answered at once, and otherwise inside the turn's action, once its resolution
 * has been routed. Words that asked for nothing the call can take up, and a caller who asks for the
 * question, are reported whatever `workedOut` would say of them, the recovery prompt and a failed step
 * included: nothing can be sent before the new reading was heard, so nothing is left to hold (see
 * "The question again").
 * A current turn that does not count is not reported, so its hold lasts until the readback is read
 * again, for a 1 among others, the confirmation ends, or a later turn is worked out, such as the
 * caller's answer to the question (`ConsentGate.heard`); and no line that the controller says in
 * answer to it names a key of the confirmation, with one exception:
 * the menu's keys said in answer to speech heard in menu mode while the call is in the context of a
 * confirmation (`routeSpeech`) name that context's keys, 1 among them, in any state. Such a line is a
 * line of the keypad menu, which 7 and a repeat asked for in speech do not say again (see "Lines that
 * name keys"), but after a call to the speech queue that throws, or a send that fails; a copy that
 * the speech queue sends again after a platform error names the same keys.
 * A turn that is no longer current when its answer comes is reported all the same; the gate
 * ignores it.
 *
 * Spoken answers. A clear yes or no to the pending confirmation is the consent gate's to take. The
 * session offers it to the gate first, so the words come here neither as speech nor in any other way,
 * and no model sees them. What the gate made of them comes as a report (`gateAnswer`), right after the
 * consent or the end of the confirmation if there was one, and nothing is sent, withdrawn or cancelled
 * for it here. Whatever the result, it is an input of the caller, as a key is: the times that an input
 * puts off are told of it, the solo dialog's among them (`inputCame`), an answer that nobody heard is
 * left behind, and the draft dialog is told, which words the next reading by it
 * (`DraftDialog.gateAnswer`). For a yes that did not count, the gate itself says so and reads the
 * question again.
 * A question back that the call asks is marked as one as it is queued (`Utterance.asksBack`). While it
 * is the last line sent, a clear yes that the caller certainly began after it is the answer to it:
 * that yes is never offered to the gate and comes here as speech, for the resolver. "Shall I go on?"
 * is marked the same way, though it is asked only with nothing waiting. The review total says of each
 * wording whether it asks (`sayOutcome`), since that is not known as it is queued. The words that a
 * question back answers are not reported, so their hold stands as it is asked. Only a reading of the
 * readback in a silence can have ended that hold by then, when the model took so long that the call
 * read the question again while it was still at the words; the session then has the confirmation held
 * by the turn again as the question back is queued. Either way the confirmation is held as the
 * question back is asked: until that hold ends, a 1 sends and withdraws nothing. The gate then says so
 * and reads the question of the confirmation again, and only an answer after that reading can count.
 * So the mark can lead a yes away from the gate and have a confirmation
 * held, and do nothing else. A clear no goes to the gate all the same and cancels what waits. The
 * draft dialog's line then names the request that is gone, and as at every no that cancels, the
 * resolver ends its task (`Resolver.endTask`), so that a question back still open is not answered by
 * the next words.
 *
 * A question back ends with a confirmation. As soon as a confirmation is opened, by words or by keys
 * (a readback of any request, an offer of the call, an offer to withdraw), a question that the
 * resolver asked back before it is over, whatever becomes of that confirmation: the resolver ends its
 * task (`noteWaiting`). Words such as "the filter one", said after that confirmation was answered,
 * cancelled or left to lapse, are then not the answer to "Which coffee do you mean?" any more, and
 * draft nothing. The question can be asked anew and answered then.
 *
 * The question again. While a confirmation is pending, the caller's words have its question read again
 * as a new reading, by the gate (`askAgain`, `ConsentGate.understood` with a reason), after whatever
 * the call says to them. The turn is reported with the reason, and the draft dialog is told first,
 * since it words the reading (`DraftDialog.asking`). It is so in every state: a confirmation that was
 * armed waits for the new reading to be heard to its end before anything can be sent or withdrawn.
 * The question comes once for the same words, and not once the gate reads no more of its own accord,
 * but for the last two of these.
 * - Words that asked for nothing the call can take up (`nothingToTakeUp`): an unsupported request, a
 *   caller who is finished, words that could not all be used, words the resolver could not make out or
 *   failed on, and the line after two questions back. It is so also when the sentence held a question
 *   that was answered. The line that says so is said first, and then the question, whatever else
 *   happened. The draft dialog counts it as an answer that came to nothing, after two questions back
 *   as the second in a row at least. It does so also where no question follows, and the line goes by
 *   that count there (see "Failures in a row"). So it is for "okay" and its like, which the resolver
 *   does not get (see "Okay to a question that waits").
 * - Words that were understood and got their answer, while the same confirmation went on waiting
 *   (`questionAfter`): an answer about the bill, any other refusal, a refused change (but see below),
 *   the line that a request is already open, the status without a new offer, a watch and its end, an
 *   alert setting, and help, from the closed list or read by the resolver. The answer is said
 *   first, and then the question. No failed answer is counted any more.
 * - "Which keys" on the closed list: the question with the keys that answer it, and no line before it.
 * - A repeat, on the closed list or read by the resolver: what a 7 reads, and no line before it.
 * For these two a question back that is still open stays open, and nothing counts as an answer that
 * came to nothing; the resolver is not asked for the words on the closed list.
 * These have no question read again: a question back that the call asks, whose answer is still to
 * come, though no failed answer is counted any more after it either; words the resolver dropped; a
 * change refused because the checkout is closed or the call is not connected to one; a turn that a
 * step failed on, but for the first kind; and a new draft or a new offer, whose own reading is on its
 * way. After such a refused change the request that waits could not be sent either, so its question
 * would ask for an answer that is not taken: the caller hears the refusal alone, the turn is reported
 * with no reason, and the confirmation stays as it was. What the gate reads of its own accord comes
 * as ever: a reading that the caller's words cut into, when the wait after them ends, and the question
 * of an armed confirmation, after a silence.
 * A line that the call says by itself, such as a receipt or the outcome of a request, has none read
 * either: a silence after it does (`SessionPrompts`). A yes counts only while the question is the last
 * thing the call has said, which is the gate's to check; otherwise the caller hears the question
 * again. Some lines do not come there, since the speech queue holds them until nothing is pending any
 * more (`session/queue/speech-queue.ts`): an alert, a correction of a value already said, a line of the
 * reading, and the two lines of the next section. While the gate cannot be read, a correction and
 * those two lines are said.
 * While the gate cannot be read, no words have the question read again: they go to the resolver, and
 * `workedOut` alone decides whether the turn is reported.
 *
 * Lines that wait for an answer. Two lines of the outcomes dialog are said by the call itself and can
 * wait: the review total, unless the caller's own key or words brought it (`askedForTotal`), and the
 * line that an edit withdrew it (`OutcomeLine.byItself`). `sayOutcome` hands them to the queue with that
 * mark, and the queue holds them while a confirmation is pending and sends them after what is said to
 * its end. A register can take its time to answer a consent to withdraw: everything held waits for that
 * answer too, for a few seconds at most (`consented`). The dialog is told that its line waits, and
 * decides as the line is worded what is left to say of it. So that nothing is said twice, the
 * conversation keeps what every other line said from then on (`saidSince`), and tells the dialog which
 * of its sentences were among that. A line counts only when it was not cut off: when it was reported as
 * finished, or a line after it was, or when the caller did nothing until it was over by the estimate.
 * In any doubt it does not count, and the sentence is said.
 *
 * The line at Ready that was cut off (`reviewCut`). A line that was cut off has told nothing, and a
 * shopper who only listens has no other way to learn that the basket is ready. So on a call that reads
 * its bill the review total said last, also one that the caller's own key or words brought, is said
 * again by itself when it was cut off before its end or refused.
 * - Whether it was: as the playback tracker reports it. Where the session can only name every line that
 *   was not reported as finished, one that was over by the estimate by then was heard. Once it was
 *   heard to its end, a repeat of it that is cut off does not bring it back.
 * - When: once the caller is quiet, what they said is worked out and answered, and nothing else holds
 *   the reading of the bill (`ReadingDialog.sayFirst`), before anything of the reading. It is then a
 *   line that the call says by itself, so a question holds it too.
 * - In which words: from the bill as it is then, without what another line has told since, as a line that
 *   had to wait; and none when the basket is not ready any more. An edit after a cut is told by the line
 *   that the review total no longer stands, since the caller may have heard that there was one; after a
 *   refusal it is not.
 * - Not at all once the caller has answered its offer with a yes or a no (`wentOn`), has said "stop", or
 *   has had it repeated, unless that one is cut off too, and not once another review total was said. It
 *   is said again `MAX_OUTCOME_REPLAYS` times at most, as the outcome of a request is.
 * - A no is an answer to the offer only when that can have been reached as the line was cut off: when the
 *   words before it have had the least time they take (`fastestSpeakingMs`) since the line can have
 *   begun. An earlier no, or one after a refusal, gets "All right." and answers nothing else: the line
 *   comes again with its offer, and the items that are left are still read. They are read too after an
 *   early no to a line that was heard before without a total, and so without an offer, though that line
 *   does not come again. A yes has the whole bill read at any time, and the line does not come again
 *   after it.
 *
 * The final bill (`reviewUnheard`). The cashier can complete the checkout before the shopper has heard
 * the line at Ready: while it waits for the answer to a question, while it waits to be said again after a
 * cut, or after the last of its repeats was cut off too. So that nobody is sent away without it, the
 * outcomes dialog then says the final bill before the closing words (`ReadyUnheard`), and is told which of
 * its sentences were told since.
 * - The line counts as not heard once it had to wait, or was cut off or refused (`reviewCut`), until its
 *   words are given again, for whatever reason. Words that give no total, because the bill cannot be
 *   read as they are worded, do not count as that, whatever brought them: the final bill stays due after
 *   them, and becomes due unless the total was heard before.
 * - A yes, a no or a "stop" shows that it was heard only when the words before its offer, which end with
 *   the total, were over by the estimate as it was cut off (`estimatedSpeakingMs`, from the same moment).
 *   That is a later limit than the one for what a no answers, since the two mistakes differ: a line that
 *   comes again after a real no is a nuisance, and a total that is left out is never heard. In between,
 *   the answer ends the line, and the final bill is still due.
 * - A line that was not cut off was heard, and so was one that the playback tracker reports as finished,
 *   however soon that is by either limit.
 * - When the whole bill that a yes before that limit had read was heard to its end, with its total, and
 *   the bill is still the same, nothing is left to say (`billHeard`). What counts is the part that ends
 *   with the total, also when the yes that asked for it cut off the part before. When that part is still
 *   being said as the checkout is completed, it goes on to its end, so it counts too.
 * - On a call that does not read its bill nothing is known of a cut, so only a line that had to wait
 *   counts there. When the checkout is cancelled or reset, or the lane's session ends, the closing words
 *   come alone.
 *
 * What was not told yet (`ReadingDialog.untold`). The cashier can complete the checkout before the reading
 * has told all that is on the bill, as after quick scans. While every item is read, what is left of the
 * items is then said before the final bill and the closing words, in the reading's own sentences and as
 * lines of the words that end the call (`outcomeHeard`): a line of the reading would be dropped there. It
 * is worded as the announcement comes, as the final bill is, since the bill cannot be read any more as
 * the lines are sent. What is being said at that moment counts as told. The outcome of a request that
 * still waits to be said has told nothing, and from then on names no item and no amount, so its change is
 * among these lines. A fault leaves them out, and nothing else. Cancelled, reset or ended otherwise, a
 * checkout has none.
 *
 * Two questions, one yes. The review total can follow right after the answer to a confirmation, and it
 * asks a question of its own. A yes never counts for both, and never for the wrong one:
 * - nothing is asked while a confirmation waits, and a confirmation that comes to wait ends the
 *   question of the list (`followGate`), so a yes that reaches the gate is the confirmation's alone;
 * - the session says whether the caller certainly began to speak after the question that was sent last
 *   (`SpeechTurn.begunAfterQuestion`). If so, a yes answers that question, also right after another
 *   answer, and so does a no after a no (`answersList`). A no after a consent still hears how the
 *   request stands;
 * - otherwise a bare yes or no within `JUST_ANSWERED_MS` of the end of a confirmation, whatever ended
 *   it, may have been meant for that one (`mayBeForConfirmation`), and reads no bill. It goes the way of
 *   any words after a confirmation (see "Right after an answer"). When that leaves it without words,
 *   the question of the list still waits, and the next yes answers it.
 *
 * Okay to a question that waits (`askForYesOrNo`). People say "okay", "sure" or "right" to show that
 * they listen, so none of them is a yes. While a confirmation waits, a whole sentence of that closed
 * list (`showsListening`) gets "Please say yes or no." and then the question again, as an answer that
 * came to nothing, and the model is not asked: it could only answer as if the caller had asked for
 * something else. Such words go to the resolver, as any others do, where they are not about the
 * question or no yes could count: with nothing waiting, or a gate that cannot be read; once the gate
 * has given up on what waits; for a request while the bill cannot be checked; and while a question
 * back of the call is the last line said.
 *
 * Right after an answer (`just-answered.ts`). For a short time after the answer that settled a
 * confirmation, given by key or in speech, with nothing pending and nothing else from the caller in
 * between, a bare yes or no is about that answer, unless it answers a question that the call has
 * asked since (see "Two questions, one yes"), and the resolver is not asked (`rightAfterAnswer`). The
 * same answer once more gets no words, but for a no whose line was never heard (below). A no after a
 * consent hears how the request stands, worded as the line is sent (`sayAfterAnswer`): that it can
 * still be withdrawn only while that is so. After a send that was refused, either hears that nothing
 * was sent, and after a consent to withdraw that was refused or failed, either hears how the request
 * stands, or that this cannot be told: the caller's own words may have cut off the line that said so.
 * What came of a consent to withdraw is told by the draft dialog (`DraftDialog.consented`). Until then
 * a yes gets no words, since the line that says it is still to come. A bare yes after a no is speech
 * as any other, and so is a bare no when it cannot be told whether the consent sent a request. Nothing
 * is sent, withdrawn or cancelled for any of them.
 * A no after a no, or after a 2, gets the line that told of the cancelling again (`sayCancelAgain`)
 * when the session is certain that nobody heard any of it, nothing is pending, and it is still the
 * last answer sent. It is the same line, worded as it is sent. That of an offer to withdraw is said
 * only while its request is still open and unapproved; otherwise the status of the latest request is
 * said in its place (`statusInPlace`). That holds for each such no, for as long after the
 * cancelling as for any answer: the line said again does not make that time longer. In any doubt,
 * or once a part of the line was heard, such a no gets no words.
 *
 * Lines that name keys. The speech queue renders a line only when it sends it, and keys and speech
 * handled before then can move the call: open the keypad menu, start or end a confirmation, take
 * up a mode. A line that names keys is said in one of four ways.
 * - Worded as it is sent: the lines above that the confirmation pending then words, and the lead of
 *   the keypad menu's item line, which the menu words as it is sent. In every line that names 7 for a
 *   draft, the words for 7 are worded as the line is sent, by the bill then (above), also in a line
 *   held for a place. So are six kinds of line that end with a sentence naming a key, or asking for
 *   the answer to a question, each of them a fact the caller must hear: each is said with that
 *   sentence only while the call is still in the place the sentence was queued for, and otherwise
 *   without it, every other sentence said in order, word for word. The kinds, and the place:
 *   - the welcome, which carries the call's disclosure: its last two sentences, the choices, while
 *     the welcome menu has not been stopped and has not said goodbye, and the call is not on the
 *     staffed path (`WelcomeMenu`, `enterPairing`);
 *   - "Connected.", on a call that does not read its bill: its last sentence, which says what to ask,
 *     while the call is in the linked call and speech is not paused (`enterLinked`). On a call that
 *     does, the line is that one word. The solo start line has no such sentence;
 *   - the store and lane readback: its question, while the call is at the readback. The pairing
 *     dialog words it, by where it stands as the line is sent (`pairing/`). When 1 is accepted
 *     before it is sent, the caller still hears the store and the lane, first. It is withdrawn only
 *     on a way back to the welcome (below);
 *   - the pause message: "Press star to resume.", while speech is paused and the call is outside
 *     the keypad menu (the pause dialog, told of each star through the key places);
 *   - a line of the outcomes dialog whose last sentence names a key, said as an outcome: that
 *     sentence, in the place the dialog gives for the line (`sayOutcome`). A request's status is
 *     not such a line: none names a key;
 *   - the draft dialog's lines that end with how to get the status, "Press 6 for its status." or
 *     "You can ask for its status." (see "When a line names a key"): its refusal of a send while a
 *     request is open, its refusals of a withdrawal and its ends of an offer to withdraw that end
 *     so, each said for a consent or the end of a confirmation, for which the dialog is handed the
 *     session through `places.statusView`. Its other refusals of a send or of a withdrawal, and
 *     its other lines about the end of a confirmation, name no key.
 *   For the draft dialog's lines the place is outside the keypad menu and a draft's readback
 *   (`status`), an offer to withdraw that waits included; when the keypad menu is open as the place
 *   is taken, the place is the menu where it stood, and any move of the menu leaves it. So the end
 *   of an offer that the hash key stopped to open the menu is said whole, since the menu opens as
 *   that end is handled. A line of the outcomes dialog takes the place it gives: the linked call,
 *   as "Connected." does; the pause, as the pause message does; or `status`.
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
 *   - help with nothing pending, by 0, by "which keys" or asked for in speech, which names no key
 *     but says what can be said there, the last answer said again (7, or a repeat asked for in
 *     speech with nothing pending), and the prompt for a key with no action, the welcome's
 *     included: the context they were queued in, so that none of them is said in the keypad menu,
 *     or before the question of a request or an offer that has come to wait since. The last
 *     answer said again holds for it whatever it repeats,
 *     and so do an earlier answer said in place of a line of the keypad menu (below), the
 *     status said for a repeat after a request's outcome (`statusAgain`) and a line of the reading
 *     of the bill said again (`readAgain`).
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
 *   - the line that the review total waits, the two lines that a request is already open (said in
 *     place of a question back, and the draft dialog's refusal of a change), the recovery prompt,
 *     the line after two questions back, the refusals of an unsupported request and of words that
 *     could not all be used, and the line for
 *     words that were not caught, in both its forms, which say what to say or press in the linked
 *     call, and help asked for in speech while a confirmation waits, which says how to answer
 *     it: until the call enters the keypad menu. Otherwise they stay, an offer to withdraw opened
 *     by 6 included, and those that go by a waiting confirmation are worded by it as they are
 *     sent;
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
 *   later reading of that confirmation, for a 7, as a re-prompt (`followKeyLines`), for a yes that
 *   did not count (`gateAnswer`), or for words that have the question read again (`askAgain`): the
 *   caller is asked again then, and the key no longer matters.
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
 * context the call is, and never before or after. The reading of the bill hears each notice before
 * them, and says nothing inside it. A listener that throws is logged with fixed
 * words, nothing of the notice (`noticeListenerFailed`); that is no failed step, and the listeners
 * after it still get the notice. The lines a listener queues are its own: never placed, never
 * withdrawn here, also when a read of the view inside a step of a dialog delivers the notice, as
 * they are never taken for that step's lines (`handOut`). So a listener queues no line that names
 * a key (see "Lines that name keys"): nothing would withdraw it once the call has left the place
 * where the key does what it says. The route says nothing itself, and never throws into the
 * facade's delivery. The conversation is built with one listener (`conversationParts`), the call's
 * record of spoken facts (below), which queues the feed-loss notice when the register's source turns
 * stale, and one correction of a value that was stale as it was said: at the priority of an alert,
 * or of an answer while speech is paused, and marked as what it is (`Utterance.corrects`). The draft
 * dialog, the alerts dialog and the resolver subscribe to the query facade themselves.
 *
 * The record of spoken facts (`session/facts/types.ts`). A notice listener that has the methods is
 * also told of each line the call says, and that the call is over (`notice-listeners.ts`); the
 * record takes both.
 * - A line (`said`): each time a line queued through the view of the session is rendered to words,
 *   in the same step, before the queue hands the words to the socket (`watched-session.ts`, "What
 *   is told of each rendering"; `tellSaid`). It is told with the call's clock, with what its words
 *   state when the line says so, and with a read of the view for that moment, which is made only if
 *   the listener asks. The alerts dialog is told after the listeners what the line states, and asks
 *   for that only while an announcement of its own waits (`AlertsTold`): one that a confirmation held
 *   back leaves out what was told meanwhile. The lines that say what they state: the answer to a
 *   question about the bill (`answer`), the answers to open questions, alone or beside a request
 *   (`sayOpenAnswers`, `besideLine`), the request's status (`sayStatus`, `statedByStatus`), the
 *   resolver's refusals (`sayResolution`, `statedByRefusal`), the earlier answer said again in place
 *   of a line of the keypad menu, as it was first queued (`repeatLast`), and the lines of the
 *   outcomes, alerts, guided and draft dialogs and of the reading that are queued with it
 *   (`Utterance.states`). The words are never read for it.
 * - The end of such a line: what `said` gave back is called when the line is reported as finished,
 *   while the call reads every item (`tellHeard`). The shopper has heard the value then, and the
 *   reading tells the new one once it changes, so nothing is left to correct.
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
 * over; only what they would say after those words is dropped. The reading of the bill stops as the
 * end is asked.
 *
 * Modes. The demo chosen at the welcome, by speech or with 1, starts a solo demo through the session
 * facade; once it has started the call is in the linked context of a solo demo, whose bill is open
 * and empty until the simulated cashier scans its items (`solo/scans.ts`). A code from the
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
 * The reading of the bill (`reading/`). From the first line of the linked call on, the bill is read
 * out without being asked for: what is on it, then each change as it comes, and the total once
 * nothing more is written to it for a while (docs/FEATURES.md, F03). What is said and when is decided
 * there. The conversation starts it (`startReading`), answers what it asks (`ReadingCall`), and tells
 * it of everything that it goes by:
 * - each notice of the bill (see "Notices");
 * - each line that the call says, with what it states (`tellSaid`), and each utterance sent, the
 *   gate's and the session's own included, with the report that it has finished or was cut off
 *   (`lineSent`, `linesCut`). So a fact that an answer or an outcome gave is not read out as well,
 *   and what a line that was cut off held is said again;
 * - the caller's voice (`callerActive`) and each input, words or a key (`inputCame`), for which the
 *   reading stops and after which it waits for quiet;
 * - that something it may have waited for is over (`changed`): the caller's words were acted on, or
 *   the call left the keypad menu. It finds out the rest by looking.
 * Its lines go through the view as those of every dialog do. They come last in the speech queue, which
 * hands none of them on while a confirmation is pending or the gate cannot be read, so nothing is
 * read out between a question and its yes. The conversation neither places nor withdraws them, but for
 * a line said again: when the last line said is one of the reading, 7 and a repeat asked for in speech
 * with nothing pending say that line, worded afresh, in place of the last answer (`readAgain`). The
 * pause of speech does not stop the reading, and the resolver has no part in it. It stops once, as
 * the basket goes, as the end of the call is asked or as the call ends.
 *
 * The solo dialog (`solo/`). Once the call is in a solo demo, and only then, this dialog is told
 * that it started, of each announcement that the outcomes dialog words, but the lane's end, once
 * that dialog's lines are queued, and of each input of the caller. A spoken answer to a pending
 * confirmation is one, whatever the gate made of it (`gateAnswer`). So is the bare fact that
 * the caller is active (`callerActive`), which the session gives for an input that reaches the
 * conversation in no other way, such as speech that has begun, speech while speech interpretation is
 * paused, or a digit of an entry that is not complete: it is passed on to this dialog and to the
 * pairing dialog (`callerActed`), and at the welcome to the welcome menu, and the conversation does
 * nothing else with it. The words the solo dialog gives are queued as the outcomes dialog's lines
 * are, and can end the call (`sayWords`). A line it gives while it hears of a request's outcome
 * belongs to that outcome: 7 after it gives the request's status (see "The repeat after a request's
 * outcome"). It takes no key: 8 and 9 go to the session facade from here, once it has been told of
 * the input, and it is told when the simulated cashier took a 9 (`reviewBegan`). By itself it takes
 * three steps through a facade, each from its own timer: the signal for the next scan, when the
 * caller can hear about the next item; the signal of 8, once all is scanned for a caller who was
 * finished before that; and the signal of 9, some seconds after a request was received. For each it
 * asks whether the caller's words are still being worked out (`SoloCall.workingOut`). For the scans
 * it is told more: with the bare fact that the caller is active, that words may still come
 * (`SoloDialog.input`); that the call took up an input, wherever a failure is no longer counted
 * (`noFailure`, `takenUp`); that a caller was finished before the last scan (`finishWanted`); and that
 * a change was asked for or a confirmation waits, after which that caller is not finished any more
 * (`notFinished`). Whether the reading of the bill has nothing left to say (`SoloCall.readingOver`) it
 * asks before the next scan and before the call ends. It is also told each time the review total was
 * just said with its last sentence, the offer to read every item or to say the total again, on a
 * checkout marked ready, its total stated by it or by a line said while it waited for an answer
 * (`reviewTotalSaid`), and counts from there the quiet that ends the call. That is decided from the
 * words rendered and the view they were worked out from, whatever asked for them, and told in the same
 * step, once the time they take to say counts (`spokenBy`). When the review total queued last has no
 * words as it is sent, the dialog is told that none is to come (`reviewTotalDropped`). Telling it
 * changes nothing of the line, and a dialog that throws there is a failed step, as at its other
 * steps. It is stopped once, as the basket goes or the call ends, and is then told nothing more.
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
 * the time may have changed (`lineFinished`). The reading of the bill hears of it first, and the
 * listeners that the line was told to, so that the solo dialog finds what is left to read as it
 * stands then. On a call that reads its bill, the scans of a demo go by a time of their own, for
 * which a line that was cut off is over at the cut (`heard-by.ts`). This time takes that one over as
 * the line at Ready is cut off, so that the quiet that ends a demo counts from the one said again.
 * On a phone call only the event tracker can report a line as finished, from the platform's events
 * about speech; with the fail-closed tracker, the default, the estimate stands. A call typed at a
 * terminal has reports.
 *
 * The wait for an answer (`waiting-line.ts`). When the resolver has not answered a turn within
 * WAITING_LINE_AFTER_MS, the caller hears "One moment." once, while that turn is still current and
 * no confirmation is pending. It is no line of the conversation (`FlowSpeechQueue.sayAside`): the view
 * notes nothing of it, so 7 and a spoken repeat never say it, no notice listener is told of it, and
 * it is not placed. For `spokenBy` it counts as any utterance that is none of these lines. The wait
 * also ends when the resolver gives the turn up while the turn stays current, as it does when what
 * the view can give changes (see "A question that was lost with the bill") or when it is told to
 * forget: no answer would follow the line then.
 *
 * A question that was lost with the bill (`lost-question.ts`). When what the view can give changes, as
 * the register's feed is lost or comes back, the resolver gives up the question it is working out.
 * The caller then hears one line for it, at once and once (`questionLost`): that the bill cannot be
 * checked right now, or, when it can be by the time the line is sent, to say it again. It is not said
 * when the safety line about the loss was said after the question, when the basket has ended, or while
 * a confirmation is pending, whose question the gate has read again. It is an answer, so that 7 says
 * it again, and it counts as no failure, since the caller did nothing wrong. When the change came of a
 * read by the resolver itself, the answer comes, and nothing is said here.
 *
 * A sound with no words (`wordless-sound.ts`). The caller's voice ends a question that the resolver is
 * still working out, since what comes next may replace it. When no words come within a few seconds,
 * and no key, the caller hears one fixed line that asks for it again, once (`noWordsCame`): the
 * question is gone, and without a word both would wait. Nothing is said for it while speech is paused,
 * or while a confirmation is pending: the session then has that question read again. Until the words
 * come or that line is said, the reading of the bill waits as it does for words that are being worked
 * out.
 *
 * The line nobody heard. An answer, a refusal or the recovery prompt can be cut off by the caller's
 * voice before any of it was heard: the caller spoke again into the silence. The session says when
 * that is certain (`FlowSpeechQueue.cutUnheard`); in any doubt nothing here applies. When the
 * caller's new words then ask for nothing new (`asksNothingNew`), and no confirmation is pending,
 * the last answer is said again first (`sayUnheard`), worded as it is sent, as a repeat is, and then
 * the line for the new words as ever. New words that held a question or another request beside the one
 * that was taken up did ask for something new. The recovery prompt, the refusal or the question back takes
 * its own place, counts as it always does and is what 7 says next. A lost failure line that is the
 * same as the line for the new words is said once, as that line. Only the last answer is kept, and
 * only for the next words worked out: when they are a question or any other task, that is answered,
 * and the line is left behind; a key and a spoken answer leave it behind too, but for the line that
 * told of a cancelled confirmation, which a no gets again (see "Right after an answer"). While a
 * confirmation is pending the question of that is read again, and no such line is said. A question
 * back is never said again this way: the caller's next words would be read as its answer.
 * The line may be out of date, or told already. So it is not said when, since it was first sent, the
 * call has said an outcome or a safety line (the session then no longer reports it as unheard), a
 * correction of a value, or any line that states a question that the line stated (`noteStated`).
 * The answer to a request to follow a line is not said after any alert, which may have told the end
 * of that watch. While the call reads every change, no alert tells that, and the answer is not said
 * once the line is no longer followed. All of it is looked at as the line is about to be sent, since
 * an outcome can wait ahead of it. "One moment." changes nothing, nor does an alert about something
 * else for any other line. Before a lost status of a request the outcomes that the queue kept are
 * said, and the status is then left out like any line before an outcome. What lines state, and which
 * alerts were said, is known only with the reading of the bill or a listener that takes lines, as the
 * conversation is built (see "The record of spoken facts").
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
  /** Also told of each line the call says, when it takes that (`tellSaid`). */
  readonly alerts: AlertsDialog & Partial<AlertsTold>;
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
   * Whether the simulated cashier of a solo demo still has items to scan (`solo-scans.ts`), for help.
   * Without it, help goes by nothing more coming.
   */
  readonly soloScans?: Pick<SoloScans, 'moreToCome'>;
  /**
   * The reading of the bill (see "The reading of the bill"). Without it the call reads nothing by
   * itself: "Connected." goes on with what to ask, and a checkout marked ready is told with its total
   * alone.
   */
  readonly reading?: ReadingDialog;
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

/** The question that every line of the bill is the answer to, read out a part at a time. */
const WHOLE_BILL: OpenQuestion = Object.freeze({
  ask: 'line',
  of: 'all',
  items: Object.freeze([]),
  number: 0,
});

/** True when a list is the whole bill read out. */
const isWholeBill = ({ question: { ask, of } }: ListPlace): boolean =>
  ask === WHOLE_BILL.ask && of === WHOLE_BILL.of;

const CLOSED: GuidedStep = Object.freeze({ kind: 'closed' });
const ABANDONED: Resolution = Object.freeze({ kind: 'abandoned' });
const UNSUPPORTED: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unsupported',
  item: null,
});

/** The commands that only a call which reads its bill by itself can take. */
const ABOUT_READING: ReadonlySet<CallCommand> = new Set<CallCommand>([
  'readItems',
  'readTotals',
  'readNothing',
  'whatIsLeft',
]);
/** How much is read after each of the commands that set it. */
const LEVEL_OF = Object.freeze({
  readItems: 'items',
  readTotals: 'totals',
  readNothing: 'nothing',
} as const);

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

/**
 * Of the words that are a no to more of a list (`goOnReply`), those that want what is being said to end:
 * "stop", "no, stop", "that's enough" and "no more". The others are a plain no.
 */
const WANTS_NO_MORE = /\b(?:stop|enough|more)\b/iu;

/** The announcement of a checkout marked ready, for a review total that is said again. */
const REVIEW_TOTAL: OutcomeAnnouncement = Object.freeze({ kind: 'basketReady' });

/**
 * A line of the outcomes dialog or the solo dialog as it was said, such as a request's outcome: its
 * words, and the view they were worked out from.
 */
interface SaidOutcome {
  readonly words: string;
  readonly view: BasketView;
  /** The sentences that it left out, since another line had told them while it waited (`SaidSince`). */
  readonly leftOut: readonly string[];
  /** On the review total of a call that reads its bill: what is kept to say it again once cut off. */
  readonly review?: SaidReview | null;
}

/** A review total as it was said last (see "The line at Ready that was cut off"). */
interface SaidReview {
  /** Its place among the lines said (`saidMs`). */
  upTo: number;
  /** When it is over by the estimate (`heard-by.ts`); never, once it was cut off before that. */
  by: number;
  /** When the offer that ends it can have been reached at the earliest (`fastestSpeakingMs`). */
  offerFrom: number;
  /** When the words before that offer, its total among them, are over (`estimatedSpeakingMs`). */
  toldBy: number;
  /** It was cut off before `offerFrom`, or refused: nobody heard its offer, so a no does not answer it. */
  beforeOffer: boolean;
  /**
   * It was cut off before `toldBy`, or refused: its total may not have been heard, and no answer to the
   * offer shows that it was (see "The final bill").
   */
  untold: boolean;
  /** It was said to its end at least once. */
  heard: boolean;
  /** Its last words were given while the bill could be read, so that they told of it. */
  ofBill: boolean;
  /** Such words were said to their end at least once (see "The final bill"). */
  billHeard: boolean;
  /** The list that its last words asked about; null when they asked nothing. */
  readonly offered: () => ListPlace | null;
  /** It was cut off before its end. `refused`: by the platform, so that nobody heard any of it. */
  readonly cutOff: (refused: boolean) => void;
}

/** A line said while a line of the outcomes dialog waited for the answer to a question. */
interface SaidSince {
  readonly words: string;
  /** Its place among the lines said: how long they take to say up to its end (`saidMs`). */
  readonly upTo: number;
  /** When it is over by the estimate (`spokenBy`), unless it is reported as finished before. */
  readonly by: number;
  finished: boolean;
}

/** The confirmation that was over last: when that was, and what it was for. */
interface ConfirmationOver {
  readonly at: number;
  readonly kind: ConfirmationSubject['kind'];
}

/** The view when it cannot be read: words from it state no fact about the bill. */
export const NO_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });

/**
 * Whether an answer may say that the caller can ask the cashier for an offer, read as its line is
 * worded: only while no request of theirs is open, since the call would refuse another one. When the
 * request cannot be read it may not: an offer that the call might refuse is worse than none. A
 * request that only waits for its yes has not been sent, and one that is closed no longer counts.
 */
export function mayAskCashier(request: Pick<DialogDeps['facades']['request'], 'open'>): boolean {
  try {
    return request.open() === null;
  } catch {
    return false;
  }
}

/** `session` in every part but one: after each aside queued through its speech queue, `then` runs. */
function afterAsides(session: FlowSession, then: () => void): FlowSession {
  const { sayAside } = session.speech;
  if (sayAside === undefined) return session;
  const speech: FlowSession['speech'] = Object.freeze({
    ...session.speech,
    sayAside: (render: () => string): UtteranceId => {
      const id = sayAside(render);
      then();
      return id;
    },
  });
  return Object.freeze({
    ...session,
    speech,
    get ended(): boolean {
      return session.ended;
    },
  });
}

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

/** The keypad context of a confirmation, by what waits for its answer. */
function confirmationContext(subject: Confirmation['subject']['kind']): KeypadContext {
  return subject === 'draft' ? 'draftConfirmation' : 'withdrawalConfirmation';
}

/**
 * A read that failed, of the consent gate or of the call's latest request: told apart from a read
 * that found nothing.
 */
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
 * place that decides it, but for words that asked for nothing the call can take up and for a caller
 * who asks for the question of a pending confirmation: those are reported with that (`askAgain`),
 * whatever this says.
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
 * - the recovery prompt, for any reason, the line after two questions back included, and the refusal
 *   of words that could not all be used (`notAllHeard`): the words were not understood.
 * A question back that was not asked, because the open-request line was said in its place, counts,
 * and so do any other refusal, an answer about the bill or the status, a change, a watch, the alerts,
 * help and a spoken repeat. What the sentence held beside its request (`Beside`) decides nothing: a
 * question answered beside words that were not understood does not make the turn count.
 * After the answer to a turn that counts, the question of a confirmation that
 * waits on is read again, but not after a spoken repeat or a change refused for want of an open
 * checkout (`questionAfter`): such a turn is reported as worked out and no more. The words of a turn
 * that does not count were not worked out: a confirmation the turn holds stays held, as said at
 * `ConsentGate.heard`, until its readback is read again, it ends, or a later turn counts, such as the
 * caller's answer to the question.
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
    case 'refuse':
      return answer.reason !== 'notAllHeard';
    case 'clarify':
      return !askedBack;
    default:
      return true;
  }
}

/**
 * True when a resolution gets a line for words the call could not take up: the recovery prompt, for
 * any reason, and the refusals of an unsupported request and of words that could not all be used
 * (see "Failures in a row"). Every other refusal was understood.
 */
function failedToTakeUp(resolution: Resolution): boolean {
  if (resolution.kind === 'recover') return true;
  if (resolution.kind !== 'refuse') return false;
  return resolution.reason === 'unsupported' || resolution.reason === 'notAllHeard';
}

/**
 * True when the caller's words asked for nothing that the call can take up: it says that it cannot
 * help with them, or that it did not catch them or could not use them all (`failedToTakeUp`). While a
 * confirmation is pending, a caller who says in other words that they are finished is among these,
 * since the call then says the first.
 */
function nothingToTakeUp(resolution: Resolution): boolean {
  return resolution.kind === 'finish' || failedToTakeUp(resolution);
}

/** What a line has beside its words and what they state, for the queue to go by (`Utterance`). */
type LineExtras = {
  readonly [
    Extra in
      'priority' | 'coalesceKey' | 'verifiedAt' | 'asksBack' | 'stillTrue' | 'byItself' | 'heldBack'
  ]?: Utterance[Extra] | undefined;
};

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
 * the refusal of an unsupported request, or that of words that could not all be used.
 */
function sameFailureLine(one: Resolution, other: Resolution): boolean {
  if (one.kind === 'recover' && other.kind === 'recover') {
    return (one.reason === 'clarificationLimit') === (other.reason === 'clarificationLimit');
  }
  return (
    one.kind === 'refuse' &&
    other.kind === 'refuse' &&
    one.reason === other.reason &&
    failedToTakeUp(one)
  );
}

/** True when one of these questions is about how the latest request stands. */
const asksStatus = (questions: readonly OpenQuestion[]): boolean =>
  questions.some(({ ask }) => ask === 'status');

/** What the sentence of a request held beside it; null when it held nothing else. */
function heldBeside(resolution: Resolution): Beside | null {
  switch (resolution.kind) {
    case 'change':
    case 'cashier':
    case 'clarify':
    case 'refuse':
    case 'recover':
      return resolution.beside ?? null;
    default:
      return null;
  }
}

/**
 * How long an offer of the call's own waits in silence, from the moment its message is known to have
 * been played to its end (see "An offer of the call's own").
 */
export const OFFER_LAPSE_MS = 10_000;

/** The topic of the one offer the call makes by itself: a question for the cashier about an item. */
const OFFERED_TOPIC = 'itemQuestion';

/**
 * Said after the line that the call does not have an answer, while a request of the caller is open:
 * no other request can be offered then.
 */
export const REQUEST_STILL_OPEN = 'Your request is still open.';

/**
 * What a line is about, which decides whether it may name a key (see "When a line names a key"): a
 * key of the caller, words of the caller, or nothing of the caller's, when the call says it by
 * itself.
 */
type Origin = 'key' | 'speech' | 'self';

/**
 * The origin of the lines queued for one consent or one end of a confirmation. Those come before
 * the report of the key or the spoken answer that caused them, so the origin is filled in by that
 * report, in the same step, and read only as a line is sent, which is later. One that no report
 * fills in was the call's own: a confirmation whose time ran out, or that the register overtook.
 */
interface OriginHolder {
  by: Origin | null;
}

/**
 * From this many failures in a row, a line for words the call could not take up names the keys: in
 * the call's row, and in that of a question on which the gate has given up.
 */
const KEYS_AFTER_FAILURES = 2;

/**
 * How long a line that names keys holds, by the keys it names (see "Lines that name keys" above):
 * - `context`: the keys of the keypad context it was queued in, or what can be said there. Help,
 *   by 0 or asked for in speech with nothing waiting (`spokenHelp`), and the last answer said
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
 *   key, 0 for help, and those of a question on which the gate has given up), or what to say in
 *   their place, which the menu does not take. The line that the review total waits, the recovery
 *   prompt, the line after two questions back, the refusal of an unsupported request, the line for
 *   words that were not caught in both its forms, help asked for in speech while a confirmation
 *   waits (`spokenHelp`), and the two lines that a request is already open (said in place of a
 *   question back, and the draft dialog's refusal of a change), with what the draft dialog queued
 *   for a change before it threw (`propose`). Withdrawn once the call enters the keypad menu;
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
 * What a routed resolution came to (`route`), where that decides how its turn is reported; null for
 * everything else.
 * - `askedBack`: the call asked the caller a question back, which `workedOut` weighs;
 * - `noCheckout`: a change was refused because the checkout is closed or the call is not connected to
 *   one, so nothing that waits could be sent either, which `questionAfter` weighs.
 */
type CameTo = 'askedBack' | 'noCheckout' | null;

/**
 * Why the draft dialog refused a change, read without trusting the shape of what it returned; null
 * when it refused nothing. A result that cannot be read is no refusal, and no failed step.
 */
function refusalOf(made: unknown): unknown {
  try {
    if (typeof made !== 'object' || made === null) return null;
    const { ok, error } = made as { readonly ok?: unknown; readonly error?: unknown };
    return ok === false ? error : null;
  } catch {
    return null;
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

/** What is kept of an utterance that was sent, for a report that it was cut off (`linesCut`). */
interface SentUtterance {
  /** Its place in the reading of the bill. */
  readonly place: ReadingPlace;
  /** Its place among the lines said (`HeardBy.place`). */
  readonly heardTo: number;
  /** The same by their times (`SaidSince.upTo`); null for an utterance that is none of these lines. */
  readonly upTo: number | null;
}

/** Builds the call flow of one call over its dialog modules. */
export function createConversationFlow(deps: DialogDeps, parts: ConversationParts): CallFlow {
  const { facades, logger, clock, scheduler } = deps;
  const { welcome, resolver, draft, guided, alerts, help, pause, reading } = parts;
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
   * leaving out the lines of the menu, whether a request was sent since the answer a repeat would
   * say told that nothing was, and whether what that answer told of a request no longer holds
   * (`repeatLast`; `statusInPlace` words what is said in its place), but for a line whose call to
   * the speech queue threw, which gives back no id, and a line whose send failed or was refused,
   * which the view takes for sent (see "Lines that name keys"). It reads whether the menu is open,
   * by the keypad context, as each answer is queued. Once the end of the call was asked through it,
   * it drops each line that would be said after the words that end the call, and each such line
   * leaves one log line of fixed words, with its priority (see "The end of the call"). It tells of
   * each line as it is rendered to words, for the listeners that take them (`tellSaid`).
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
    () => statusInPlace(),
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
  /**
   * What the input handled now is: a key, words, or nothing of the caller's (`handledAs`). A line
   * takes it as it is queued (see "When a line names a key").
   */
  let origin: Origin = 'self';
  /**
   * The latest time a line was asked for again: by 7, by a repeat asked for in speech, or for words
   * that came after a line nobody heard. What asked for it, and how many such times there have
   * been (`originAsSaid`).
   */
  let saidAgain: { readonly by: Origin; readonly count: number } = { by: 'self', count: 0 };
  /**
   * The origin of the lines of the latest consent or end of a confirmation, which the report of the
   * key or the spoken answer that caused it fills in (`OriginHolder`).
   */
  let settledBy: OriginHolder | null = null;
  /**
   * The confirmation that the draft dialog ended as it was told of a key (`gateKey`), until that
   * end is reported: its lines answer the key.
   */
  let endedByKey: ConfirmationId | null = null;
  /**
   * How many times in a row, from the link on, the call did not get what the caller said, with no
   * confirmation waiting (see "Failures in a row"). At none while a confirmation waits, which
   * counts its own.
   */
  let failuresInRow = 0;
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
  /** The line of the bill that the caller asked last to be told about; null when they never did. */
  let askedToFollow: LineId | null = null;
  /**
   * Where the list goes on that the last line with open answers asked about; null when it asked
   * nothing, and once that question is over (see "Shall I go on").
   */
  let listLeft: ListPlace | null = null;
  /** The last such place that the reading of the bill gave (`goOnFrom`). */
  let readingList: ListPlace | null = null;
  /** Ends the wait for "One moment." of the latest question. Calling it again does nothing. */
  let stopWaiting: () => void = () => undefined;
  /**
   * The latest turn the resolver took, until its answer was acted on (`SoloCall.workingOut`), or
   * until the caller did something else after it was ended.
   */
  let withResolver: Turn | null = null;
  /** How many safety lines the call has said, and how many it had as that turn was handed on. */
  let safetyLines = 0;
  let safetyBefore = 0;
  /** See "A question that was lost with the bill". */
  const lostQuestion = createLostQuestion(scheduler, (turn) => {
    questionLost(turn);
  });
  /** See "A sound with no words". */
  const wordlessSound = createWordlessSound(scheduler, () => {
    noWordsCame();
  });
  /** See "Right after an answer". */
  const justAnswered = createJustAnswered(clock);
  /** What the confirmation that ended last without consent was for (`noteAnswer`). */
  let endedLast: ConfirmationSubject['kind'] | null = null;
  /**
   * The confirmation that the call saw waiting last (`noteWaiting`); null before the first. Another
   * one was opened since (see "A question back ends with a confirmation").
   */
  let seenWaiting: ConfirmationId | null = null;
  /** True once words were handed to the resolver: before that it can have asked nothing back. */
  let resolverAsked = false;
  /**
   * The line that told that this confirmation was cancelled, by the id it was last queued under
   * (`sayCancelAgain`); null when it ended otherwise, or when no such line was queued.
   */
  let cancelLine: UtteranceId | null = null;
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
   * The same, but that a line that was cut off is over then: for the scans of a demo, and for whether a
   * review total was heard (`reviewCut`).
   */
  const heardLines = createHeardBy(clock);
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
  /** What the notice listeners gave back for that line, to be called once it was heard (`tellHeard`). */
  let unsentEnds: readonly (() => void)[] = [];
  /** Every utterance sent, by what `lineSent` gave back for it. */
  const sentUtterances = new WeakMap<() => void, SentUtterance>();
  /**
   * The line of the outcomes dialog or the solo dialog rendered last, until `tellSaid` takes it in
   * the same step, for the review total (`reviewTotalSaid`). One that gave no words stays here until
   * the next line is said, and matches no words.
   */
  let lastWorded: SaidOutcome | null = null;
  /**
   * For each line of the outcomes dialog that waits for the answer to a question, what was said since
   * and was not cut off before its end (see "Lines that wait for an answer").
   */
  const saidSince = new Set<SaidSince[]>();
  /** How many review totals were queued: the last of them is the one that is still to come. */
  let reviewTotals = 0;
  /** The review total that was said last; null when there is none to be said again. */
  let reviewSaid: SaidReview | null = null;
  /** What was said after it, for when it is said again. */
  let sinceReview: SaidSince[] = [];
  /**
   * What was said since the review total queued last had to wait, was cut off or could tell nothing of the
   * bill; null while it has done none of these, and once its words told of the bill after that or its
   * offer was answered (see "The final bill").
   */
  let reviewUnheard: SaidSince[] | null = null;
  /**
   * The whole bill that the caller had read by a yes to that review total when its total may not have been
   * heard (`SaidReview.untold`): the words of the part that ends with the total, and the bill they are
   * from (`billVersion`). Both are empty until there is such a part; null when there was no such yes.
   */
  let billAfterYes: { readonly words: string; readonly bill: string } | null = null;
  /** True while the simulated cashier is asked for the review total for the caller (`soloSignal`). */
  let askedForTotal = false;
  /** The confirmation that was over last, until the caller's next input (`routeSpeech`). */
  let confirmationOver: ConfirmationOver | null = null;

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

  /* When a line names a key. */

  /** Runs the handling of one input as what it is: a key, words, or the call's own doing. */
  const handledAs = <Result>(by: Origin, work: () => Result): Result => {
    const before = origin;
    origin = by;
    try {
      return work();
    } finally {
      origin = before;
    }
  };

  /** A line is asked for again, by a key or by words: every line said again from now on is its. */
  const askedAgain = (by: Origin): void => {
    saidAgain = { by, count: saidAgain.count + 1 };
  };

  /**
   * What a line is about each time the queue renders it to send it: `own`, read then, the first
   * time; at any later time, once a line was asked for again since (`askedAgain`), what asked for
   * that, since the line is then said again for it. A copy that the speech queue sends by itself
   * keeps what the line had.
   */
  const originAsSaid = (own: () => Origin): (() => Origin) => {
    let firstAt: number | null = null;
    return () => {
      if (firstAt === null) {
        firstAt = saidAgain.count;
        return own();
      }
      return saidAgain.count > firstAt ? saidAgain.by : own();
    };
  };

  /** What a line queued now is about, for each time it is sent: the input handled now. */
  const originNow = (): (() => Origin) => {
    const own = origin;
    return originAsSaid(() => own);
  };

  /**
   * Whether speech is paused, read as a line is sent. When that cannot be told it counts as paused:
   * the line then names the keys, which work either way.
   */
  const pausedNow = (target: FlowSession): boolean => {
    try {
      return target.paused();
    } catch {
      return true;
    }
  };

  /**
   * How a sentence with two forms is said in a line that answers the caller, as the line is sent:
   * with the key while speech is paused and in answer to a key, and otherwise in words.
   */
  const sentenceForm = (target: FlowSession, about: () => Origin): StatusSaid =>
    pausedNow(target) || about() === 'key' ? 'key' : 'words';

  /** The same for each answer queued through a view of the session, by the input handled then. */
  const sayingNow = (target: FlowSession): StatusSaying => {
    return () => {
      const about = originNow();
      return () => sentenceForm(target, about);
    };
  };

  /**
   * The same for the answers of one consent or one end of a confirmation, queued then or when the
   * request facade answers: by the key or the spoken answer that settled it (`OriginHolder`).
   */
  const sayingFor = (target: FlowSession, holder: OriginHolder): StatusSaying => {
    return () => {
      const about = originAsSaid(() => holder.by ?? 'self');
      return () => sentenceForm(target, about);
    };
  };

  /**
   * The gate reports what it did with a key or a spoken answer. When that ended the confirmation
   * (`pending` is null), the consent or the end was reported just before, in the same step: its
   * lines answer that input. Any other report says that no confirmation was settled in this step.
   */
  const settledByInput = (pending: Confirmation | null, by: Origin): void => {
    const holder = settledBy;
    settledBy = null;
    if (pending === null && holder !== null && holder.by === null) holder.by = by;
  };

  /* Failures in a row. */

  /** The caller was understood, or a key acted: the next failure is a first one again. */
  const noFailure = (): void => {
    failuresInRow = 0;
    inSolo(() => {
      solo.takenUp?.();
    });
  };

  /**
   * The call did not get what the caller said, with nothing waiting: counted now, as the words are
   * acted on, and its number in the row given back. The line after two questions back counts as the
   * second at least (`atLeast`).
   */
  const failureCounted = (atLeast = 1): number => {
    failuresInRow = Math.max(atLeast, failuresInRow + 1);
    return failuresInRow;
  };

  /**
   * True when what the gate gave (`readGate`) says that a confirmation waits for its answer. When
   * the gate could not be read, the keypad context decides, as it names the confirmation last known
   * to be pending.
   */
  const waitsBy = (pending: Confirmation | null | typeof UNREADABLE): boolean =>
    pending === UNREADABLE ? CONFIRMATION_CONTEXTS.has(context) : pending !== null;

  /**
   * True when a confirmation waits for its answer now: asked as words are routed, and as a line
   * that goes by it is sent. When the gate cannot be read, the failure is logged once (`waitsBy`).
   */
  const confirmationWaits = (target: FlowSession): boolean => waitsBy(readGate(target));

  /**
   * The form of a line for words the call could not take up, as the line is sent (`FailureForm`).
   * While a confirmation waits then (`waits`), the line is said alone, since the question follows it;
   * where none follows, as the gate has given up on it, `failureWords` decides before this is asked.
   * Else by the number the failure had in the call's row as it was counted (`nth`; null when it was
   * not counted for the call, as it came while a confirmation waited): the first names no key, and
   * every later one names the keys, as does every one while speech is paused.
   */
  const failureForm = (target: FlowSession, waits: boolean, nth: number | null): FailureForm => {
    if (waits) return 'waiting';
    return pausedNow(target) || (nth !== null && nth >= KEYS_AFTER_FAILURES) ? 'later' : 'first';
  };

  /**
   * The number that a failure queued now has in the row of the question that waits (see "Failures in
   * a row"): one more than the answers to it that have come to nothing, since the draft dialog is
   * told of this one only after its line is queued (`askAgain`). It is taken once, as the line is
   * queued, so the line has the same number whether it is sent before or after that, and each time it
   * is said again. With nothing waiting, or when the count cannot be read, the failure is the first.
   * The line after two questions back is the second at least (`atLeast`), and is counted so then.
   * Logs nothing, and is no step.
   */
  const numberForQuestion = (atLeast: number): number => {
    let before: unknown = 0;
    try {
      before = draft.asking?.failedInARow?.();
    } catch {
      // The line is then worded as a first failure is, and names no key.
    }
    return Math.max(atLeast, (typeof before === 'number' && before > 0 ? before : 0) + 1);
  };

  /**
   * The words of a line for words the call could not take up, as the line is sent: `words` gives them
   * in each form. Once the gate has given up on what waits (`Confirmation.gaveUp`) no question
   * follows by itself, so the line is worded by `number`, the failure's number in its row:
   * - the first asks for the words again or says how to ask for help, as with nothing waiting;
   * - from the second on, what the line says while a confirmation waits, and then how to hear the
   *   question again and how to say no, in words and by key (`waitingChoices`);
   * - while speech is paused, the same with the keys alone (`waitingKeys`). A call does not come
   *   there: pausing ends what waits, and paused speech gives the gate nothing to give up for.
   * Everywhere else the form is that of `failureForm`. `shown` is the view of the bill as it was read
   * for this line, before the gate, since reading it can end the confirmation (`billCheckable`).
   * `words` is also told whether anything waits: only with nothing waiting may a line say what else
   * the call can do.
   */
  const failureWords = (
    target: FlowSession,
    shown: BasketView,
    nth: number | null,
    number: number,
    words: (form: FailureForm, waits: boolean) => string,
  ): string => {
    const pending = readGate(target);
    if (pending === null || pending === UNREADABLE || pending.gaveUp !== true) {
      const waits = waitsBy(pending);
      return words(failureForm(target, waits, nth), waits);
    }
    const { kind } = pending.subject;
    const alone = words('waiting', true);
    if (pausedNow(target)) return `${alone} ${waitingKeys(kind, checkableIn(shown))}`;
    if (number < KEYS_AFTER_FAILURES) return words('first', true);
    return `${alone} ${waitingChoices(kind, checkableIn(shown))}`;
  };

  /* Reading the facades. */

  const viewNow = (): BasketView => {
    try {
      return facades.query.view();
    } catch {
      return NO_VIEW;
    }
  };

  /** Whether the bill can be checked in this view. One whose availability cannot be read cannot. */
  const checkableIn = (view: BasketView): boolean => {
    try {
      return view.available;
    } catch {
      return false;
    }
  };

  /**
   * Whether the call can check the bill now, read as a line that names 7 for a draft is sent, so
   * that the line says what a 7 does then: "7 to try again" while it cannot. That is the condition
   * under which a reading of a draft renders with words (`DraftDialog`), so help asked for in
   * speech reads it too: it offers a yes to a draft only while that can be read
   * (`spokenHelpWords`). Reading the view can end the confirmation (a view made whole again may show
   * the line changed), so a line that also reads the confirmation reads this first. Logs nothing, and
   * is no step.
   */
  const billCheckable = (): boolean => checkableIn(viewNow());

  /** The call's latest request; `UNREADABLE` when it cannot be read. Logs nothing. */
  const readLatest = (): Request | null | typeof UNREADABLE => {
    try {
      return facades.request.latest();
    } catch {
      return UNREADABLE;
    }
  };

  const latestRequest = (): Request | null => {
    const latest = readLatest();
    return latest === UNREADABLE ? null : latest;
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
   * the words state (`Utterance.states`), for a line that says so. The extras go on as they are; a
   * line without a priority is an answer.
   */
  const say = (
    target: FlowSession,
    render: () => string,
    states?: Utterance['states'],
    {
      priority = 'answer',
      coalesceKey,
      verifiedAt,
      asksBack = false,
      stillTrue,
      byItself,
      heldBack,
    }: LineExtras = {},
  ): UtteranceId | null => {
    try {
      const id = target.speech.say({
        priority,
        render,
        ...(coalesceKey === undefined ? {} : { coalesceKey }),
        ...(states === undefined ? {} : { states }),
        ...(asksBack === false ? {} : { asksBack }),
        ...(stillTrue === undefined ? {} : { stillTrue }),
        ...(verifiedAt === undefined ? {} : { verifiedAt }),
        ...(byItself === true ? { byItself } : {}),
        ...(heldBack === undefined ? {} : { heldBack }),
      });
      return typeof id === 'string' ? id : null;
    } catch {
      failed('say');
      return null;
    }
  };

  /**
   * Queues a line that is said once, as an aside: 7, a repeat and a copy after a platform error leave
   * it out. With a session that has no asides it is a line that 7 passes over, as the lines of the
   * keypad menu are. Gives its id, or null as `say` does.
   */
  const sayOnce = (target: FlowSession, render: () => string): UtteranceId | null => {
    const { sayAside } = target.speech;
    if (sayAside === undefined) {
      const id = say(target, render);
      if (id !== null) watched.markMenuLines(target, [id]);
      return id;
    }
    try {
      return sayAside(render);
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
   * (`KeyPlaces.statusView`). A sentence about the request's status in a line queued through it is
   * said with the key or in words, by what settled the confirmation (`settledBy`, `sayingFor`).
   * When the key places fail, a view whose answers never carry that sentence
   * (`withoutStatusKeyView`), so that the consent or the end still reaches the dialog.
   */
  const statusSession = (target: FlowSession, holder: OriginHolder): FlowSession => {
    try {
      return places.statusView(target, sayingFor(target, holder));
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

  /**
   * Tells the gate that the turn was worked out and, with a reason, that the question of the pending
   * confirmation is read again for it (`ConsentGate.understood`). True when the gate was told.
   */
  const understood = (target: FlowSession, turn: Turn, then?: ReadAgainReason): boolean => {
    try {
      if (then === undefined) target.gate.understood(turn);
      else target.gate.understood(turn, then);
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
    // An open keypad menu holds the reading of the bill.
    reading?.changed();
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

  /** The confirmation the gate holds now; none when it cannot be read. Logs nothing. */
  const pendingId = (target: FlowSession): ConfirmationId | undefined => {
    try {
      return target.gate.pending()?.id;
    } catch {
      return undefined;
    }
  };

  /**
   * A confirmation waits at the gate. One that the call has not seen waiting before was opened since,
   * by words or by keys: the resolver ends its task, so that a question that it asked back before is
   * not answered by later words (see "A question back ends with a confirmation"). A confirmation that
   * the call has seen already changes nothing, however often it is read again, and a resolver that was
   * never handed any words has no question to forget.
   */
  const noteWaiting = (id: ConfirmationId): void => {
    if (id === seenWaiting) return;
    seenWaiting = id;
    if (!resolverAsked) return;
    guard('resolver', () => {
      resolver.endTask?.();
    });
  };

  /**
   * Enters the confirmation context of a confirmation the gate holds, or leaves one that ended.
   * While one waits, the call counts no failures of its own (see "Failures in a row"), and goes on
   * with no list (see "Shall I go on"), and a question back of the resolver is over (`noteWaiting`).
   */
  const followGate = (target: FlowSession, pending: Confirmation | null): void => {
    if (pending !== null) {
      noteWaiting(pending.id);
      noFailure();
      inSolo(() => {
        solo.notFinished?.();
      });
      // The question that waits is the one to answer now, and no list goes on beside it.
      listLeft = null;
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
   * Withdraws the lines kept for keys the gate discarded, when they were said for this confirmation
   * and still wait: a later reading of it follows, and what is said about it then is that reading's.
   */
  const dropDiscarded = (target: FlowSession, confirmation: ConfirmationId | undefined): void => {
    const kept = discarded;
    discarded = null;
    if (kept === null || kept.confirmation !== confirmation) return;
    for (const id of kept.ids) takeBack(target, id);
  };

  /**
   * The draft dialog's lines about a key the gate consumed (`gateKey`), as the gate reports it. A
   * line for a key the gate discarded is kept with the confirmation it was said for. When the gate
   * starts a later reading of that confirmation, for a 7 (`repeating`), as a re-prompt
   * (`reprompted`) or for a 1 that it held (`held`), each such line still waiting is withdrawn
   * (`dropDiscarded`), as the draft dialog drops its own line said in place of a reading; so it is
   * for a yes that did not count, and for words that have the question read again. What the gate did
   * is taken from its report alone; the gate is not read for it.
   */
  const followKeyLines = (
    target: FlowSession,
    result: ConsumedKeyResult,
    pending: Confirmation | null,
    keyed: readonly UtteranceId[],
  ): void => {
    try {
      if (result === 'repeating' || result === 'reprompted' || result === 'held') {
        dropDiscarded(target, pending?.id);
        return;
      }
      if (result !== 'discarded' || pending === null || keyed.length === 0) return;
      if (discarded?.confirmation === pending.id) discarded.ids.push(...keyed);
      else discarded = { confirmation: pending.id, ids: [...keyed] };
    } catch {
      // A report that cannot be read keeps and withdraws nothing.
    }
  };

  /**
   * What the caller said in this turn has the question of the pending confirmation read again
   * (`ConsentGate.understood`), after whatever is queued by now in answer to it. The draft dialog is
   * told first, since it words the reading (`DraftDialog.asking`). For words that came to nothing it
   * is told the least number they have in the question's row of failures too (`atLeast`), the one
   * that their line went by (`numberForQuestion`). True when the gate was told: the turn is then
   * reported, and needs no other report.
   */
  const askAgain = (
    target: FlowSession,
    turn: Turn,
    reason: ReadAgainReason,
    atLeast = 1,
  ): boolean => {
    guard('askAgain', () => {
      draft.asking?.again(reason, target, atLeast);
    });
    dropDiscarded(target, pendingId(target));
    return understood(target, turn, reason);
  };

  /* Lines that wait for an answer (see the header). */

  /** Takes these out of what was said since, for every line that waits. */
  const forgetSaidSince = (cut: (said: SaidSince) => boolean): void => {
    for (const lines of saidSince) {
      const left = lines.filter((said) => !cut(said));
      lines.splice(0, lines.length, ...left);
    }
  };

  /** The caller did something: whatever was being said may not have been heard to its end. */
  const cutByCaller = (): void => {
    const now = clock.now();
    forgetSaidSince(({ finished, by }) => !finished && by > now);
  };

  /* The final bill (see the header). */

  /** The review total queued last does not count as unheard: it is said, answered, or of no use now. */
  const reviewHeard = (): void => {
    if (reviewUnheard !== null) saidSince.delete(reviewUnheard);
    reviewUnheard = null;
    billAfterYes = null;
  };

  /**
   * The review total queued last had to wait, was cut off, or could tell nothing of the bill. `since`:
   * what was said since.
   */
  const reviewMissed = (since: readonly SaidSince[]): void => {
    if (reviewUnheard !== null) return;
    reviewUnheard = [...since];
    saidSince.add(reviewUnheard);
  };

  /**
   * True when the whole bill that such a yes had read (`billAfterYes`) was not cut off before its total,
   * and the bill is still the one it was read from. Reads the view, so it is asked only as the checkout is
   * completed.
   */
  const billHeard = (): boolean => {
    const read = billAfterYes;
    if (read === null || reviewUnheard?.some(({ words }) => words === read.words) !== true) {
      return false;
    }
    return billVersion(viewNow()) === read.bill;
  };

  /* The line at Ready that was cut off (see the header). */

  /** The review total said last is not said again by itself, whatever becomes of it. */
  const reviewDone = (): void => {
    saidSince.delete(sinceReview);
    reviewSaid = null;
    reading?.sayFirst(null);
  };

  /** This review total was said to its end, in the words that it was given last. */
  const reviewSaidOut = (review: SaidReview): void => {
    review.heard = true;
    if (review.ofBill) review.billHeard = true;
  };

  /**
   * The review total was just said, for whatever reason: it is told, unless it is cut off. `ofBill`: the
   * bill could be read for these words.
   */
  const noteReview = (review: SaidReview, words: string, ofBill: boolean): void => {
    reviewDone();
    if (review.by <= clock.now()) reviewSaidOut(review);
    review.ofBill = ofBill;
    review.upTo = saidMs;
    review.by = heardLines.at();
    // The line can have begun once it was sent and the lines before it were over by the estimate.
    const begun = review.by - estimatedSpeakingMs(words);
    const beforeOffer = words.replace(READ_EVERY_ITEM, '');
    review.offerFrom = begun + fastestSpeakingMs(beforeOffer);
    review.toldBy = begun + estimatedSpeakingMs(beforeOffer);
    review.beforeOffer = false;
    review.untold = false;
    reviewSaid = review;
    sinceReview = [];
    saidSince.add(sinceReview);
  };

  /**
   * The line at this place was cut off. Where no report says what was being played, a line that was
   * over by the estimate was heard. One that was heard before does not come again, but when it could tell
   * nothing of the bill then, and does so now, the final bill is due.
   */
  const reviewCut = (isCut: (upTo: number) => boolean, by: LinesCut['by']): void => {
    const review = reviewSaid;
    if (review === null || !isCut(review.upTo)) return;
    const { heard } = review;
    if (heard && (review.billHeard || !review.ofBill)) return;
    if (by !== 'playback' && by !== 'refused' && review.by <= clock.now()) return;
    // A second report of the same cut comes later, and tells nothing of how far the line had come.
    if (Number.isFinite(review.by)) {
      const now = clock.now();
      review.beforeOffer = by === 'refused' || now < review.offerFrom;
      review.untold = by === 'refused' || now < review.toldBy;
    }
    review.by = Number.POSITIVE_INFINITY;
    if (heard) {
      reviewMissed(sinceReview);
      return;
    }
    // The closing quiet of a demo counts from the line that is said again, not from this one too.
    if (by !== 'refused') spokenBy = Math.min(spokenBy, heardLines.at());
    reviewMissed(sinceReview);
    review.cutOff(by === 'refused');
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
   * (`PairingDialog.callerActive`, `SoloDialog.input`). `wordsToCome` for the bare fact that the
   * caller is active, which words may still follow.
   */
  const callerActed = (wordsToCome: boolean): void => {
    cutByCaller();
    guard('pairing', () => {
      pairing.callerActive();
    });
    inSolo(() => {
      solo.input(wordsToCome);
    });
  };

  /**
   * An input of the caller has come, words or a key: the times that this puts off are told
   * (`callerActed`), the reading of the bill stops for it, and what the caller's voice has ended
   * before it no longer matters (see "A sound with no words"). A list that the call asked about goes
   * on only for this input: words take its place before they are reported here (`handling.speech`),
   * and nothing after them can. A key ends what was being said, before the solo dialog looks at that
   * (`heard-by.ts`).
   */
  const inputCame = (by: 'words' | 'key'): void => {
    if (by === 'key') heardLines.key();
    callerActed(false);
    reading?.caller(by);
    wordlessSound.stop();
    listLeft = null;
    if (withResolver?.isCurrent() === false) withResolver = null;
  };

  /** A confirmation has just been consented to or has ended, whatever ended it. */
  const confirmationIsOver = ({ subject }: Confirmation): void => {
    confirmationOver = { at: clock.now(), kind: subject.kind };
  };

  /**
   * What the gate made of an answer to a confirmation, by key or in speech, for a bare yes or no
   * right after it (see "Right after an answer"). A consent was kept as it was acted on
   * (`consented`). What the confirmation was for is known from its end, reported right before. An
   * answer that ended it in another way, as a yes to a request whose item has changed does, leaves
   * nothing to say to a second one; that second one may still have been meant for it all the same
   * (`mayBeForConfirmation`).
   */
  const noteAnswer = (
    result: ConsumedKeyResult | PendingAnswerResult,
    session: FlowSession,
  ): void => {
    if (result === 'consented') return;
    if (result === 'cancelled' && endedLast !== null) {
      justAnswered.settled(endedLast, { kind: 'cancelled' });
    } else if (nothingPending(session)) justAnswered.forget();
    else forgetAnswer();
  };

  /** The caller did something else: what they do next is not about the confirmation that is over. */
  const forgetAnswer = (): void => {
    justAnswered.forget();
    confirmationOver = null;
  };

  /**
   * The line for words or a sound that the call did not catch, with nothing waiting: a failure,
   * counted now (see "Failures in a row"). In both its forms it holds until the call enters the
   * keypad menu: neither "Please say it again." nor the hash key and 0 for help, which it names
   * from the second in a row on, is true there.
   */
  const sayDidNotCatch = (target: FlowSession): void => {
    const nth = failureCounted();
    const id = say(target, () =>
      didNotCatch(failureForm(target, confirmationWaits(target), nth) === 'later'),
    );
    placeOne(id, 'menu');
  };

  /** No words came after a sound that ended a question (see "A sound with no words"). */
  const noWordsCame = (): void => {
    const target = held;
    if (over || target === null || !nothingPending(target) || target.paused()) return;
    places.during(() => {
      sayDidNotCatch(target);
    });
  };

  /** True while the resolver works out words of the caller that are still current. */
  const resolving = (): boolean => withResolver?.isCurrent() === true;

  /**
   * The resolver has given up this turn, since what the call can tell of its bill changed (see "A
   * question that was lost with the bill"). The words are worked out no longer, so they hold nothing
   * back any more. The line is worded as it is sent: it has no words when the safety line about the
   * loss was said since the question, which is sent before it, and when the bill can be read again by
   * then it asks for the question again. While a confirmation is pending nothing is said here: the
   * gate then has its question read again, or the draft dialog has said why it ended.
   */
  const questionLost = (turn: Turn): void => {
    const target = held;
    if (withResolver === turn) withResolver = null;
    if (!over && target !== null && nothingPending(target)) {
      const before = safetyBefore;
      let first = true;
      places.during(() => {
        say(target, () => {
          const told = first && safetyLines !== before;
          first = false;
          if (told) return '';
          return viewNow().available ? SAY_AGAIN : BILL_LOST_WHILE_ASKED;
        });
      });
    }
    reading?.changed();
  };

  /**
   * Where a yes goes on with the bill that the reading has asked about (`ReadingCall.goOnFrom`). With
   * nothing left to go on with, only a place that the reading gave is taken away.
   */
  const goOnFrom = (from: number | null): void => {
    const before = readingList;
    const view = viewNow();
    readingList =
      from === null || !view.available
        ? null
        : { question: WHOLE_BILL, from, bill: billVersion(view) };
    if (readingList !== null || listLeft === before) listLeft = readingList;
  };

  /** The call can hear about its bill: what is on it is read out, and what comes. */
  const startReading = (target: FlowSession): void => {
    reading?.start({
      session: target,
      workingOut: () => resolving() || wordlessSound.waiting(),
      menuOpen: () => GUIDED_CONTEXTS.has(context),
      mayAsk: () => mayAskToGoOn(target),
      mayOffer: () => mayAskCashier(facades.request),
      goOnFrom,
    });
  };

  /** The solo dialog is told that the call entered its demo (`SoloDialog.started`). */
  const startSoloDialog = (target: FlowSession): void => {
    soloOn = true;
    inSolo(() => {
      solo.started({
        session: target,
        spokenBy: () => spokenBy,
        workingOut: resolving,
        ...(reading === undefined
          ? {}
          : { heardBy: () => heardLines.at(), readingOver: () => reading.over() }),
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
   * The review total from this view, in each form that ends with an offer, to know it by: to say it
   * again, in words or with the key, and to read every item, which only a bill with items gets.
   */
  const reviewTotalsFrom = (view: BasketView): readonly string[] => {
    const again = [reviewTotalWords(view, true, true), reviewTotalWords(view, true, false)];
    if (reading === undefined) return again;
    const items = readyWords(view, 'readItems').text;
    return [
      ...again,
      readyWords(view, 'key7').text,
      ...(items.endsWith(READ_EVERY_ITEM) ? [items] : []),
    ];
  };

  /**
   * `words` were just said. When they are the review total with its offer, to read every item or to
   * say it again, on a checkout marked ready and with the total stated, the solo dialog is told
   * (`SoloDialog.reviewTotalSaid`). Decided from those words and the view they came from: nothing
   * is read again. One that had to wait, and left out what another line had told since, counts too: the
   * shopper has heard it all.
   */
  const reviewTotalSaid = (worded: SaidOutcome | null, words: string): void => {
    inSolo(() => {
      if (worded === null || worded.words !== words) return;
      const { view, leftOut } = worded;
      if (!view.available || view.state !== 'READY') return;
      if (statedFrom(view, TOTAL).length === 0) return;
      const without = (whole: string): string =>
        leftOut.reduce((so, sentence) => so.replace(` ${sentence}`, ''), whole);
      if (reviewTotalsFrom(view).some((whole) => without(whole) === words)) solo.reviewTotalSaid();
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
   * The basket is gone: nothing of it is read, alerts stop following it, nothing remembered about it
   * is kept, no list goes on, and the solo dialog stops.
   */
  const basketEnded = (): void => {
    stopWaiting();
    lostQuestion.stop();
    wordlessSound.stop();
    reading?.stop();
    reviewDone();
    reviewHeard();
    listLeft = null;
    stopSoloDialog();
    guard('alerts', () => {
      alerts.stop();
    });
    guard('resolver', () => {
      resolver.reset();
    });
  };

  /**
   * The call can hear about its basket: the linked call of a mode, and its first line, "Connected." or
   * the solo start line, which the reading of the bill follows. The call's count of failures starts
   * here.
   * Without a reading, the line of a staffed call goes on to say what to ask: only while the call is
   * still in the linked call it was queued in (`keySentence`) and speech is not paused as it is sent,
   * and otherwise the line is its first sentence alone (`linkedLine`).
   */
  const enterLinked = (target: FlowSession, next: CallMode): void => {
    mode = next;
    noFailure();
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
    const saysWhatToAsk = reading === undefined ? keySentence('linked') : () => false;
    say(target, () => {
      const inPlace = saysWhatToAsk();
      return linkedLine(next, inPlace && !pausedNow(target));
    });
    log({ event: 'conversationLinked', mode: next }, 'the conversation reached its basket');
    startReading(target);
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
   * When an answer states a fact of the bill, a question of the caller was answered: told to the
   * draft dialog as the line is sent (`QuestionAsking.answered`). Telling it is no step of the turn: a
   * dialog that cannot take it is passed by.
   */
  const questionAnswered = (states: () => readonly Question[]): void => {
    try {
      if (states().length > 0) draft.asking?.answered();
    } catch {
      // The question is answered all the same.
    }
  };

  /**
   * The answer to one question, worded as it is sent. The line says what the answer states of the
   * bill (`statedFrom`), which is nothing when its words only say why the fact cannot be given. When
   * it states something, the question was answered, and the draft dialog is told so
   * (`questionAnswered`).
   */
  const answer = (target: FlowSession, question: Question): void => {
    let shown = NO_VIEW;
    say(
      target,
      () => {
        shown = viewNow();
        questionAnswered(() => statedFrom(shown, question));
        return queryAnswer(shown, question, mayAskCashier(facades.request));
      },
      () => statedFrom(shown, question),
    );
  };

  /**
   * True when a line with open answers may ask whether to go on with a list, as it is sent: with
   * nothing waiting for an answer, and where a yes said next would be taken up as the answer to it.
   * That is not so while speech is paused, while the keypad menu is open, or once the link or the call
   * has ended. Logs nothing.
   */
  const mayAskToGoOn = (target: FlowSession): boolean =>
    !over && nothingPending(target) && !pausedNow(target) && !GUIDED_CONTEXTS.has(context);

  /**
   * One line with the answers to open questions, worded as it is sent from the view and the latest
   * request read then: `words` gives them, told whether the line may ask to go on with a list
   * (`mayAskToGoOn`), and whether it may tell what the cashier can be asked for (`mayAskCashier`). The
   * view is read first, since reading it can end the confirmation. As the line
   * is sent, where the list goes on is kept (`listLeft`; see "Shall I go on"), and any earlier such
   * place is gone. The line says what its words state of the bill, and when they state something the
   * draft dialog is told that a question was answered, as in `answer`.
   * A line queued with nothing waiting that has more of a list to give by then is marked as a question
   * of the call's own (`Utterance.asksBack`). The mark is set as the line is queued; it can only keep
   * a yes from the gate, so one too many, on a line that ends without its question, sends nothing.
   * `withStatus` says that one of the answers is the status of the latest request.
   */
  const sayOpenAnswers = (
    target: FlowSession,
    withStatus: boolean,
    words: (
      view: BasketView,
      request: Request | null,
      asks: boolean,
      mayAsk: boolean,
    ) => OpenAnswerLine,
  ): void => {
    let said: OpenAnswerLine | null = null;
    const now = (asks: () => boolean): OpenAnswerLine => {
      const view = viewNow();
      return words(view, latestRequest(), asks(), mayAskCashier(facades.request));
    };
    const worded = (): string => {
      const line = now(() => mayAskToGoOn(target));
      said = line;
      listLeft = line.place;
      questionAnswered(() => line.states);
      return line.words;
    };
    if (withStatus) statusLines.add(worded);
    const asksBack = mayAskToGoOn(target) && now(() => true).place !== null;
    say(target, worded, () => said?.states ?? [], { asksBack });
  };

  /**
   * What a sentence held beside its request, as one line before what the request itself leads to:
   * the answers to its questions, and then the requests that were left (`besideWords`). Worded as it
   * is sent. It asks nothing, whatever a list has more to give, and it changes nothing about the
   * request: that is taken up right after by the code that takes it up when it was said alone.
   * `failure` says that the request gets a line for words the call could not take up. The draft dialog
   * is then not told that a question was answered: the request decides what the turn does to the
   * failures in a row, and the row must not be set back after it was counted.
   * `unconditioned` says, as the line is sent, whether it ends with the sentence that a condition is
   * not passed on (`proposeWithoutCondition`).
   * Gives what queues the line, for a line whose place among others is not settled yet.
   */
  const besideLine = (
    target: FlowSession,
    beside: Beside,
    failure: boolean,
    unconditioned: () => boolean = () => false,
  ): (() => UtteranceId | null) => {
    let stated: readonly Question[] = [];
    const worded = (): string => {
      const view = viewNow();
      const mayAsk = mayAskCashier(facades.request);
      const { words, states } = besideWords(view, latestRequest(), beside, mayAsk, unconditioned());
      stated = states;
      if (!failure) questionAnswered(() => states);
      return words;
    };
    if (asksStatus(beside.questions)) statusLines.add(worded);
    return () => say(target, worded, () => stated);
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
    // The checkout is marked ready inside the signal, and the review total is then the caller's.
    askedForTotal = signal === 'reviewTotal';
    try {
      const result = facades.session.soloSignal(signal);
      refusal = result.ok ? null : result.error;
    } catch {
      failed('soloSignal');
      return;
    } finally {
      askedForTotal = false;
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
        outcomeHeard(target, REVIEW_TOTAL, true);
        soloHeard(REVIEW_TOTAL);
      });
      return;
    }
    if (soloRefusalText(refusal) === null) return;
    // The line that the review total waits points to the status: with 6 in answer to 8, and in
    // words for a caller who said that they are finished, as the line is sent.
    const about = originNow();
    const id = say(
      target,
      () => soloRefusalText(refusal, sentenceForm(target, about) === 'words') ?? '',
    );
    // Neither 6 nor the status asked for in speech is offered in the keypad menu.
    if (refusal === 'requestOpen') placeOne(id, 'menu');
    if (refusal === 'stillScanning') {
      inSolo(() => {
        solo.finishWanted?.();
      });
    }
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
   * A change, to the draft dialog. Its line that a request is already open points to the status,
   * with 6 for a change chosen by key and in words for one asked for in speech (`sayingNow`), and
   * the keypad menu offers neither: it holds until the call enters the menu. Only a throw of the
   * dialog's own step is a failed step; then any line it queued before it threw may be that line,
   * and each holds the same way. When a draft was made, its readback was asked for: the line said
   * last until now is no longer the last thing said (`saidOutcomeLast`). A refused change leaves
   * that as it is. Gives back what the change came to, which matters only for one asked for in
   * speech.
   * `gone` runs when the dialog has queued its line that names the request the new one replaces, which
   * comes right before the readback.
   */
  const proposeBy = (
    target: FlowSession,
    make: (session: FlowSession) => unknown,
    gone?: () => void,
  ): CameTo => {
    // Whatever comes of it, a caller who asks for a change is not finished yet.
    inSolo(() => {
      solo.notFinished?.();
    });
    const saying = statusSayingView(target, sayingNow(target));
    let proposing = true;
    const forChange =
      gone === undefined
        ? saying
        : afterAsides(saying, () => {
            // The dialog may keep the view, and what it queues later is no part of this change.
            if (proposing) gone();
          });
    const made = watched.watch(() => make(forChange));
    proposing = false;
    if (made.threw) failed('propose');
    else if (draftMade(made.result)) saidBeforeReadback = watched.saidCount(target);
    const refusal = made.threw ? null : refusalOf(made.result);
    if (made.threw || refusal === 'requestOpen') place(made.queued.said, 'menu');
    syncFromGate(target);
    return refusal === 'basketClosed' || refusal === 'notLinked' ? 'noCheckout' : null;
  };

  /** A change of a line, to the draft dialog (`proposeBy`). */
  const propose = (target: FlowSession, change: ProposedChange, gone?: () => void): CameTo =>
    proposeBy(target, (session) => draft.propose(change, session), gone);

  /**
   * The same for an item of the store to be added, and for a topic for the cashier, that the caller
   * asked for (`DraftDialog.proposeAsk`): the draft dialog makes the draft and has it read back, and
   * every rule of a change holds.
   */
  const proposeAsk = (target: FlowSession, asked: CashierAsk): CameTo =>
    proposeBy(target, (session) => draft.proposeAsk?.(asked, session));

  /* An offer of the call's own. */

  /**
   * The offer that the call has made and that may still wait: the timer of its silence (`wait`), the
   * reading of it that its times are counted for (`reading`) and the place of that reading among the
   * utterances sent (`readTo`, as `sentMs` was then), the timer of the time that this reading is
   * allowed to take while its end is not reported (`allowance`) and when that time is over
   * (`allowedUntil`), whether the next reading is one that the caller brought about (`acted`), whether
   * a sign of the caller's voice has come since the reading that the times are counted for (`signed`),
   * and the reading of it that was sent last, by what `lineSent` gave back for it, until that is
   * reported as played to its end (`last`).
   */
  let offered: {
    readonly target: FlowSession;
    wait: TimerHandle | null;
    reading: object | null;
    readTo: number;
    allowance: TimerHandle | null;
    allowedUntil: number;
    acted: boolean;
    signed: boolean;
    last: (() => void) | null;
  } | null = null;

  /**
   * When the last sign of the caller came that reached the call as the bare fact alone
   * (`CallFlow.callerActive`), by the call's clock; null before the first. The platform's report that
   * the caller is speaking counts for `SPEAKING_AT_MOST_MS` after it, and no longer.
   */
  let callerSignAt: number | null = null;

  /**
   * When every utterance that was sent is over, by the estimate that errs long
   * (`estimatedSpeakingMs`): the lines of the consent gate and of the session count here too, which
   * `spokenBy` never holds. Only the time that a reading of an offer is allowed is taken from it.
   *
   * It is counted from the words, one utterance behind the other, until the call is told more. A
   * report that an utterance was played to its end, or that utterances were cut off, says that
   * these are over and that what was sent after them is said from then on (`utterancesOver`). So
   * lines that were heard long ago are never counted in front of a reading again, and on a call
   * that is told nothing the estimate stands as it is.
   */
  let sentUntil = 0;
  /** How long every utterance sent so far takes to say, by the same estimate. */
  let sentMs = 0;
  /**
   * `sentMs` as the utterance was sent that is known to be over and was sent last of those: it was
   * reported as played to its end, or it was cut off.
   */
  let sentOverMs = 0;
  /** For what `lineSent` gave back for an utterance, its place among those sent: `sentMs` then. */
  const sentPlaces = new WeakMap<() => void, number>();

  /**
   * An utterance is being sent, whoever queued it: the time it takes is counted behind what was sent
   * before it. Gives back when that was over, by the same estimate.
   */
  const utteranceSent = (sent: string | undefined): number => {
    try {
      const takes = sent === undefined ? 0 : estimatedSpeakingMs(sent);
      const before = Math.max(sentUntil, clock.now());
      sentUntil = before + takes;
      sentMs += takes;
      return before;
    } catch {
      return sentUntil;
    }
  };

  /**
   * The utterance at this place (`sentMs` as it was sent) is over, and so is every one that was sent
   * before it: it was reported as played to its end, or it was cut off. What was sent after it is
   * said from now on, and that is all the call still has to say. The reading of an offer among it is
   * allowed its time anew (`offerAllowedAnew`). A place before one that is known to be over tells
   * nothing new.
   */
  const utterancesOver = (upTo: number): void => {
    if (upTo < sentOverMs) return;
    try {
      sentUntil = clock.now() + sentMs - upTo;
    } catch {
      // The estimate stays as it is.
      return;
    }
    sentOverMs = upTo;
    offerAllowedAnew();
  };

  /**
   * Lines were cut off: they are no longer to be said, and neither is what was sent before them.
   * Lines that were sent after them, as the answer to a key is before the platform reports what the
   * key cut off, are still to come. When none of the lines is known here, nothing that was sent so
   * far is taken to be still to come.
   */
  const utterancesCut = (lines: readonly (() => void)[]): void => {
    const places = lines.flatMap((line) => sentPlaces.get(line) ?? []);
    utterancesOver(places.length > 0 ? Math.max(...places) : sentMs);
  };

  /** True while the gate's pending confirmation is an offer of the call's own (`DraftDialog.offer`). */
  const offerPends = (target: FlowSession, words?: string): boolean => {
    try {
      return draft.offer?.pending(target, words) === true;
    } catch {
      return false;
    }
  };

  /** Stops counting the silence after an offer. */
  const stopOfferWait = (): void => {
    const wait = offered?.wait ?? null;
    if (offered !== null) offered.wait = null;
    try {
      wait?.cancel();
    } catch {
      // A timer that cannot be cancelled finds no offer waiting, or counts for the one that waits.
    }
  };

  /** Stops waiting for the report that the latest reading of an offer was played to its end. */
  const stopOfferAllowance = (): void => {
    const allowance = offered?.allowance ?? null;
    if (offered !== null) offered.allowance = null;
    try {
      allowance?.cancel();
    } catch {
      // A timer that cannot be cancelled finds another reading, or no offer, and does nothing.
    }
  };

  /** Forgets the offer: nothing of it is counted any more. It ends nothing. */
  const forgetOffer = (): void => {
    stopOfferWait();
    stopOfferAllowance();
    offered = null;
  };

  /**
   * A confirmation was consented or has ended: when the offer is no longer what the gate holds, its
   * silence is no longer counted.
   */
  const offerOver = (): void => {
    const held = offered;
    if (held === null || offerPends(held.target)) return;
    forgetOffer();
  };

  /**
   * Drops the offer that waits, and nothing else: the draft dialog asks the gate to end it, and only
   * when the gate's pending confirmation is such an offer (`DraftDialog.offer.drop`). It never sends,
   * arms or reads anything, and never asks the request facade.
   */
  const dropOffer = (why: OfferDropped): void => {
    const held = offered;
    if (held === null) return;
    forgetOffer();
    guard('offer', () => {
      draft.offer?.drop(why, held.target);
    });
  };

  /**
   * How much longer the platform's report that the caller is speaking keeps an offer from lapsing, in
   * milliseconds; none when it reports no such thing. The report counts for `SPEAKING_AT_MOST_MS`
   * after the last sign of the caller and no longer, since the report that they have stopped can be
   * lost. The silence of the offer is counted from the moment the report has lost its force, so an
   * offer never waits on a voice that says nothing.
   */
  const speakingKeepsOffer = (target: FlowSession): number => {
    try {
      if (target.paused() || target.input.callerSpeaking?.() !== true) return 0;
      if (callerSignAt === null) return 0;
      return Math.max(0, callerSignAt + SPEAKING_AT_MOST_MS + OFFER_LAPSE_MS - clock.now());
    } catch {
      return 0;
    }
  };

  /**
   * The silence after an offer has lasted its time. While the platform reports that the caller is
   * speaking it is no silence: the words decide. That report holds the offer only for its own time
   * after the caller's last sign (`speakingKeepsOffer`); then the offer lapses as in any silence.
   */
  const offerSilent = (): void => {
    const held = offered;
    if (held === null || over) return;
    held.wait = null;
    if (!offerPends(held.target)) {
      forgetOffer();
      return;
    }
    const kept = speakingKeepsOffer(held.target);
    if (kept > 0) {
      startOfferWait(kept);
      return;
    }
    log({ event: 'offerLapsed' }, 'an offer of the call lapsed in silence');
    handledAs('self', () => {
      dropOffer('silence');
    });
  };

  /** Counts the silence after an offer from now, in place of any count that runs. */
  const startOfferWait = (ms: number = OFFER_LAPSE_MS): void => {
    const held = offered;
    if (held === null || over) return;
    stopOfferWait();
    try {
      held.wait = scheduler.schedule(ms, offerSilent);
    } catch {
      // Without a timer the gate's own expiry ends the offer.
      held.wait = null;
    }
  };

  /**
   * The caller asked to hear the offer again, in words or with the key 7, or gave an answer that did
   * not count, after which the gate asks again. That is no silence, so a count that runs starts
   * again, and the next reading of the offer is one that the caller brought about (`offerRead`).
   */
  const offerActed = (): void => {
    const held = offered;
    if (held === null || over) return;
    held.acted = true;
    if (held.wait !== null) startOfferWait();
  };

  /**
   * A sign of the caller while an offer waits, with no words and no key that the call was given: it
   * is no silence, so the ten seconds are counted from this sign, and that is all. The next reading
   * of the offer is not one that the caller asked for: the gate may read the question again by
   * itself after a sound, and the offer still ends ten seconds after the last sign. While the message
   * may still be playing, by the time it was allowed, the offer is not given up before that time is
   * over. Before the first reading was sent there is nothing to count.
   */
  const offerSigned = (): void => {
    const held = offered;
    if (held === null || over || held.reading === null) return;
    held.signed = true;
    let allowed = 0;
    try {
      allowed = held.allowance === null ? 0 : held.allowedUntil - clock.now();
    } catch {
      allowed = 0;
    }
    startOfferWait(Math.max(OFFER_LAPSE_MS, allowed));
  };

  /**
   * Lines of the call were cut off. When the reading of the offer that was sent last is among them,
   * the caller has not heard the question to its end: the gate reads it again, and that reading is
   * the one that the times are counted for, as after anything that the caller asked for.
   *
   * A reading that was sent before the last one says nothing of it. The platform reports what a key
   * cut off only after the call has answered the key, and by then the question has often been sent
   * again: that reading is the one the times are counted for already, and one that the gate repeats
   * by itself later starts nothing again.
   */
  const offerCut = (lines: readonly (() => void)[]): void => {
    const held = offered;
    if (held === null || over) return;
    if (held.last !== null && lines.includes(held.last)) held.acted = true;
  };

  /**
   * Allows the reading that the times of the offer are counted for this long from now, in place of
   * any time that runs for it. When the time is over and no end of the reading was reported, the
   * silence counts from there, unless a sign of the caller has started the count meanwhile
   * (`offerSigned`).
   */
  const allowOfferReading = (ms: number): void => {
    const held = offered;
    if (held === null) return;
    const { reading } = held;
    stopOfferAllowance();
    try {
      held.allowedUntil = clock.now() + ms;
      held.allowance = scheduler.schedule(ms, () => {
        if (offered !== held || held.reading !== reading) return;
        held.allowance = null;
        // A count that a sign of the caller has started meanwhile goes on as it runs.
        if (!over && offerPends(held.target) && held.wait === null) startOfferWait();
      });
    } catch {
      // Without that timer only a report of the end starts the count, and the gate's own expiry ends
      // an offer that gets none.
      held.allowance = null;
    }
  };

  /**
   * More is known of what the call still has to say (`utterancesOver`), while the time that the
   * reading of the offer is allowed still runs: it is allowed what was sent after the utterance
   * that is over, up to its own end, counted from now. That can be sooner than it was, as when the
   * platform reports that a key cut off the message before it, and later, as when a line before it
   * was played to its end later than its words were estimated to take.
   *
   * A reading that is over itself is allowed nothing here: its end is counted from where that is
   * told (`offerRead`, `offerCut`). Once the time has run out, the count that it started is left as
   * it runs.
   */
  const offerAllowedAnew = (): void => {
    const held = offered;
    if (held === null || over || held.reading === null || held.allowance === null) return;
    if (held.readTo <= sentOverMs) return;
    allowOfferReading(held.readTo - sentOverMs);
  };

  /**
   * An utterance is being sent; `before` is when what was sent before it is over (`utteranceSent`).
   * When it is a reading of the offer that waits, what is given back counts the silence from the
   * moment that reading is reported as played to its end. Null for every other utterance: the gate's
   * own line in a silence, and any other line, leave the count as it runs.
   *
   * The first reading, and every reading that the caller brought about, is the one that the times are
   * counted for: the silence is no longer counted, and only this reading counts from here. The caller
   * brings one about by asking to hear the question again, in words or with the key 7, by an answer
   * that did not count, after which the gate asks again (`offerActed`), and by cutting the message
   * off before its end (`offerCut`). Many calls are never told that a line was played to its end, and
   * an offer that nobody asked for must not wait on that report: the reading is allowed the time that
   * its words take by the estimate that errs long (`estimatedSpeakingMs`), after everything that was
   * sent or said before it and is still to be heard (`utteranceSent`, `spokenBy`), and when no report
   * has come by then the silence counts from there, unless a sign of the caller has started the count
   * meanwhile (`offerSigned`). While that time runs it follows what the call is told of the lines
   * before the reading (`offerAllowedAnew`). A report that comes later counts it again from the report.
   *
   * Any other reading that is sent again is the gate's own, said because it could not tell that the
   * one before was played to its end, or after a sound of the caller that held no words. It starts
   * nothing again: the time allowed and the count go on as they run, so that on a call that is never
   * told the end of a line the offer ends 10 seconds after the time its first reading takes, and after
   * a sound 10 seconds after the caller's last sign. A report that this reading was played to its end
   * counts the silence from there only while no sign of the caller has come since the reading that
   * the times are counted for: after a sign, the silence is counted from that sign alone.
   *
   * The allowance, like the count, only ever leads to the offer being dropped (`offerSilent`): it arms
   * nothing, and no yes and no key counts because of it.
   */
  const offerRead = (sent: string | undefined, before: number): (() => void) | null => {
    const held = offered;
    if (held === null || sent === undefined || !offerPends(held.target, sent)) return null;
    if (held.reading !== null && !held.acted) {
      const repeated = held.reading;
      return () => {
        if (offered !== held || held.reading !== repeated || !offerPends(held.target)) return;
        if (held.signed) return;
        stopOfferAllowance();
        startOfferWait();
      };
    }
    stopOfferWait();
    stopOfferAllowance();
    const reading = {};
    held.reading = reading;
    // Its place among the utterances sent: it has just been counted as one (`utteranceSent`).
    held.readTo = sentMs;
    held.acted = false;
    held.signed = false;
    const latest = (): boolean =>
      offered === held && held.reading === reading && offerPends(held.target);
    try {
      const now = clock.now();
      allowOfferReading(Math.max(spokenBy, before, now) + estimatedSpeakingMs(sent) - now);
    } catch {
      // Without that timer only a report of the end starts the count, and the gate's own expiry ends
      // an offer that gets none.
      held.allowance = null;
    }
    return () => {
      if (!latest()) return;
      stopOfferAllowance();
      startOfferWait();
    };
  };

  /**
   * The question of a sentence that asked one thing, which neither the bill nor the store's list can
   * answer: the topic to offer, or null when no offer is made. None is made:
   * - for any other sentence: more questions, or a question that can be answered;
   * - while a confirmation waits, or when that cannot be told;
   * - while a request of the caller is open, or when that cannot be told;
   * - while the bill cannot be checked, the call has no basket, or the checkout is closed;
   * - while speech is paused.
   * The topic is about the line when the question names exactly one item that has a line on the
   * bill, and about no item in every other case.
   */
  const topicToOffer = (
    target: FlowSession,
    { questions, more }: Pick<Beside, 'questions' | 'more'>,
  ): TopicToRaise | null => {
    const [only] = questions;
    if (only === undefined || questions.length !== 1 || more || only.ask !== 'noData') return null;
    if (draft.offer === undefined || !nothingPending(target) || pausedNow(target)) return null;
    if (!mayAskCashier(facades.request)) return null;
    const view = viewNow();
    if (!view.available || view.state === 'CLOSED') return null;
    const [item] = only.items;
    const line =
      item === undefined || only.items.length !== 1
        ? undefined
        : view.lines.find(
            (candidate) =>
              candidate.quantity > 0 &&
              candidate.item.sku === item.sku &&
              candidate.item.variant === item.variant,
          );
    return { topic: OFFERED_TOPIC, lineId: line?.lineId ?? null };
  };

  /**
   * The same one question while a request of the caller is open: no offer is made, and in place of
   * what the call can tell it says that it does not have the answer and that the request is still
   * open. The second sentence is said only while a request is open as the line is sent. True when the
   * line was queued; false for any other sentence, while a confirmation waits (the answer is then
   * given as ever, and the question that waits is read again), and when no request is open or that
   * cannot be told.
   */
  const lacksAnswerWhileOpen = (
    target: FlowSession,
    { questions, more }: Pick<Beside, 'questions' | 'more'>,
  ): boolean => {
    const [only] = questions;
    if (only === undefined || questions.length !== 1 || more || only.ask !== 'noData') return false;
    if (!nothingPending(target)) return false;
    const open = (): boolean => {
      try {
        return facades.request.open() !== null;
      } catch {
        return false;
      }
    };
    if (!open()) return false;
    say(target, () => (open() ? `${NO_DATA} ${REQUEST_STILL_OPEN}` : NO_DATA));
    return true;
  };

  /**
   * Makes the offer: the draft dialog makes the draft of the topic and opens its confirmation, whose
   * reading says first that the call does not have the answer. True when it was opened. A draft that
   * was refused leaves nothing behind, and the question is then answered as it is without an offer.
   */
  const offer = (target: FlowSession, topic: TopicToRaise): boolean => {
    const opened = watched.watch(() => draft.offer?.open(topic, target) === true);
    if (opened.threw) failed('offer');
    const made = !opened.threw && opened.result;
    if (made) {
      saidBeforeReadback = watched.saidCount(target);
      forgetOffer();
      offered = {
        target,
        wait: null,
        reading: null,
        readTo: 0,
        allowance: null,
        allowedUntil: 0,
        acted: false,
        signed: false,
        last: null,
      };
    }
    syncFromGate(target);
    return made;
  };

  /**
   * A change that the caller tied to a condition: proposed as any other, with the sentence that the
   * condition is not passed on right before the readback (see "A condition on a request"). It is the
   * last sentence of the line with what the sentence held beside the request, or a line of its own
   * with none. A request that this one replaces is named before that line, so the line is queued again
   * once the draft dialog has named it.
   * The sentence is said only while the confirmation that this change opened is still read for the
   * first time as the line is sent: so not when the change was refused, nor when the line is said
   * again after that confirmation is over.
   */
  const proposeWithoutCondition = (
    target: FlowSession,
    change: ProposedChange,
    beside: Beside | null,
  ): CameTo => {
    let opened: ConfirmationId | undefined;
    const readingId = (): ConfirmationId | undefined => {
      try {
        const pending = target.gate.pending();
        return pending?.state === 'reading' ? pending.id : undefined;
      } catch {
        return undefined;
      }
    };
    const unconditioned = (): boolean =>
      billCheckable() && opened !== undefined && readingId() === opened;
    const alone = beside === null || (beside.questions.length === 0 && beside.left.length === 0);
    const queue = alone
      ? () => sayOnce(target, () => (unconditioned() ? WITHOUT_THE_CONDITION : ''))
      : besideLine(target, beside, false, unconditioned);
    const waited = pendingId(target);
    let queued = queue();
    const cameTo = propose(target, change, () => {
      if (queued !== null) takeBack(target, queued);
      queued = queue();
    });
    const readNow = readingId();
    if (readNow !== waited) opened = readNow;
    return cameTo;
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
   * The keys of the context the call is in, said by the help dialog: what 0 gives, and what a
   * caller who asks which keys there are gets with nothing waiting, word for word. The line holds
   * for the context it says the keys of.
   */
  const giveKeys = (target: FlowSession): void => {
    const { queued } = watched.watch(() => {
      guard('help', () => {
        help.help(context, mode, target);
      });
    });
    place(queued.said, 'context');
  };

  /**
   * What help and the first refusal of an unsupported request go by, from this view: with nothing
   * waiting both say what can be said and done as the line is sent (`help/spoken-help.ts`). A view
   * whose availability cannot be read counts as one that gives no facts.
   */
  const helpState = (view: BasketView): HelpState => ({
    view: checkableIn(view) ? view : NO_VIEW,
    mode,
    requestOpen: openRequest() !== null,
    reads: reading?.level() ?? null,
    moreToScan: mode === 'solo' && parts.soloScans?.moreToCome() === true,
  });

  /**
   * The words of help asked for in speech, as the line is sent: what the caller can say where the
   * call stands then, and how to hear the keys. It names no key. While a confirmation waits it is one
   * of the fixed lines of `SPOKEN_HELP`.
   * - A confirmation waits for its answer: that it can be answered, or the bill asked about. Its
   *   question is read again after the line (`questionAfter`).
   * - A request waits while the bill cannot be checked: its question cannot be read then, so no yes
   *   can count, and a question about the bill gets no fact. The line offers the no alone. What
   *   follows is as ever: the line in place of the question, or nothing once the gate has given up.
   *   An offer to withdraw is read without the bill, so its lines are those below.
   * - The gate has given up on what waits (`Confirmation.gaveUp`): no yes can count until a reading
   *   has been heard to its end, so the line offers the no, by what waits, and the bill, and the
   *   gate reads no question after it.
   * - A gate that cannot be read leaves what waits to the keypad context: the line that offers the
   *   no alone for a request while the bill cannot be checked, else the line for a confirmation
   *   that waits, if the context names one, and else the lines below.
   * - With nothing waiting: a line that follows the state of the bill, with examples of items that
   *   are on it now (`spokenHelpText`). While a request is open it offers the status in place of a
   *   change. A call that reads its bill hears how to have less of it read, and a solo demo with no
   *   request open, once its items are scanned, how to end it.
   * While speech is paused as the line is sent, nothing said would be taken up: the line is then
   * the keys of the context, as 0 gives them. The bill is read before the gate, since reading it
   * can end the request (`billCheckable`): help then says what can be said without it.
   */
  const spokenHelpWords = (target: FlowSession): string => {
    if (pausedNow(target)) {
      const shown = CONFIRMATION_CONTEXTS.has(context) ? 'linked' : context;
      return helpWords(keypad.table(shown, mode), true, billCheckable());
    }
    const view = viewNow();
    const pending = readGate(target);
    const requestWaits =
      pending === UNREADABLE ? context === 'draftConfirmation' : pending?.subject.kind === 'draft';
    if (requestWaits && !checkableIn(view)) return SPOKEN_HELP.requestUnchecked;
    if (pending !== UNREADABLE && pending?.gaveUp === true) {
      return requestWaits ? SPOKEN_HELP.gaveUpRequest : SPOKEN_HELP.gaveUpOffer;
    }
    if (confirmationWaits(target)) return SPOKEN_HELP.questionWaits;
    return spokenHelpText(helpState(view));
  };

  /**
   * Help asked for in speech, on the closed list or as the resolver reads it: one line, worded as
   * it is sent (`spokenHelpWords`). The gate is read once as the words are routed, and the call
   * enters or leaves a confirmation context as `syncFromGate` does; a gate that cannot be read then
   * is a failed step, so the turn is not reported as worked out.
   *
   * The line holds for where it was asked for. With nothing waiting, for that context, as the line
   * of the keys does: it is not said once the keypad menu is open, nor once a request or an offer
   * to withdraw has come to wait. While a confirmation waits, until the call enters the keypad
   * menu. A gate that cannot be read leaves that to the keypad context, which names the
   * confirmation last known to wait.
   */
  const spokenHelp = (target: FlowSession): void => {
    const pending = readGate(target);
    if (pending !== UNREADABLE) followGate(target, pending);
    const id = say(target, () => spokenHelpWords(target));
    placeOne(id, CONFIRMATION_CONTEXTS.has(context) ? 'menu' : 'context');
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
   * What is said in place of a line that says that a request was not withdrawn, when that no longer
   * holds as the line is said again (`Utterance.stillTrue`): the status of the latest request, as it
   * is then. Nothing when that request cannot be read, or when the last line said is a request's
   * outcome, which has just told how it stands. Asked while the line is rendered.
   */
  const statusInPlace = (): InPlace => {
    const request = latestRequest();
    if (request === null || held === null || saidOutcomeLast(held)) return { words: '' };
    const view = viewNow();
    return {
      words: requestStatusAnswer(request, view),
      states: () => statedByStatus(request, view),
    };
  };

  /**
   * 7, or a repeat asked for in speech, after a request's outcome, or in place of an answer that
   * told, before a request was sent, that nothing was, or that told of a request that was not
   * withdrawn what no longer holds: the outcomes the queue kept, as for 6, then the status of the
   * latest request as it is when the line is sent, in place of the last answer (see "The repeat
   * after a request's outcome"). The line makes no offer, opens no confirmation and takes no step
   * through a facade. When a request's outcome said between this input and the line had the same
   * words, with or without the total it owed, or the latest request cannot be read as the line is
   * worded, the line says nothing (`sayStatus`). It holds for the context, as the last answer said
   * again does, and is taken back by a 6 that comes before it is sent (`requestStatus`).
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
   * The last line of the reading of the bill again, when it is the last thing that the call has said
   * (`WatchedSessions.lastSaid`): the same items, or the total, worded afresh as the line is sent. The
   * outcomes that the queue kept are released first, as for every repeat. The line holds for the
   * context, as any answer said again does. False when something else was said last.
   */
  const readAgain = (target: FlowSession): boolean => {
    if (reading === undefined) return false;
    const again = watched.watch(() => reading.again(watched.lastSaid(target), target));
    place(again.queued.said, 'context');
    if (again.threw || !again.result) return false;
    replayKeptOutcomes(target);
    return true;
  };

  /**
   * 7, or a repeat asked for in speech with nothing pending: the last answer again, through the
   * help dialog, which is asked every time but the first two cases below, so that the queue also
   * releases the outcomes it kept (`SpeechQueue.repeat`).
   * - When every answer queued before it has been sent (`WatchedSessions.answerWaiting`), and the last
   *   line said is one of the reading of the bill, that line again (`readAgain`).
   * - When every answer queued before it has been sent (`WatchedSessions.answerWaiting`), and the
   *   last line said is a request's outcome (`saidOutcomeLast`) and the latest request can be read
   *   now, or the answer it would say told that nothing was sent before a request was sent
   *   (`WatchedSessions.sentSinceNothingSent`), or told that a request was not withdrawn that is no
   *   longer the open, unapproved one (`WatchedSessions.noLongerTrue`), the request's status in
   *   place of that answer (`statusAgain`). In every other case:
   * - When every answer queued before it has been sent (`WatchedSessions.answerWaiting`), the line
   *   said again holds for the context it was asked for in, whatever it repeats, and is withdrawn
   *   once the call leaves that context; "There is nothing to repeat yet." names no key and stays.
   * - In that case, outside the keypad menu, a line of the menu is not said again, and neither is
   *   the line that the menu was left, marked as one (`guidedStep`): when the last answer sent is
   *   so marked (`WatchedSessions.lastSentIsMenuLine`), the line said again is taken back
   *   at once, and the last answer sent from outside the menu
   *   (`WatchedSessions.lastSentOutsideMenu`) is queued in its place, after the outcomes released,
   *   by its own render function: it is worded as it is sent, as a line said again is, and it
   *   holds for the context the same way. When no answer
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
    if (!behind && readAgain(target)) return;
    if (
      !behind &&
      (watched.sentSinceNothingSent(target) ||
        watched.noLongerTrue(target) ||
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
    const { render, states, asksBack, stillTrue } = earlier;
    placeOne(say(target, render, states, { asksBack, stillTrue }), 'context');
  };

  /**
   * A repeat, by 7 or asked for in speech, with nothing waiting: the last answer again, or the
   * request's status in its place (`repeatLast`). What asked for it is noted first (`askedAgain`),
   * so also when the line said again is withdrawn at once or there is nothing to repeat: a line
   * said again from now on is worded for a key or for words by that, where it has two forms (see
   * "When a line names a key"). Noting it is no step of the turn.
   */
  const sayAgain = (target: FlowSession, by: Origin): void => {
    askedAgain(by);
    repeatLast(target);
  };

  /**
   * Star, or a caller who says "stop listening": the pause dialog pauses speech, or turns it on
   * again, and says so. Pausing ends a confirmation that waits.
   */
  const togglePause = (target: FlowSession): void => {
    guard('pause', () => {
      pause.toggle(target);
    });
    syncFromGate(target);
  };

  /** A key with an action: to the one module that owns it. */
  const act = (target: FlowSession, action: KeyAction): void => {
    switch (action.kind) {
      case 'repeatChoices':
      case 'chooseMode':
        followWelcome(target, welcome.act(action, target));
        return;
      case 'help':
        giveKeys(target);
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
        sayAgain(target, 'key');
        return;
      case 'pause':
        togglePause(target);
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

  /** The least number a failure has in its row: two for the line after two questions back. */
  const leastNumberOf = (resolution: Resolution): number =>
    resolution.kind === 'recover' && resolution.reason === 'clarificationLimit'
      ? KEYS_AFTER_FAILURES
      : 1;

  /**
   * The resolver's own words for a resolution, as one line. The recovery prompt and the refusals of an
   * unsupported request and of words that could not all be used are worded as they are sent
   * (`failureWords`): alone while a confirmation is pending then, since its question is read again
   * right after them (`questionAfter`); once the gate has given up on that question, by the number the
   * failure has in the question's row (`numberForQuestion`); and with nothing pending by the number it
   * had in the call's row as it was counted (`nth`), with what to say at the first and with the keys
   * from the second on. With nothing pending, the first refusal of an unsupported request also says
   * what the call can do now (`canDoNow`), from the same view. Any other refusal is worded the same
   * either way, without the gate. A question back is worded without the
   * gate too, and is marked as one, so that a yes to it is never offered to the gate
   * (`Utterance.asksBack`). The view is read first, since reading it can end the confirmation. A
   * refusal says what its words state of the bill, from that same view (`statedByRefusal`); a
   * question back and the recovery prompt state nothing.
   */
  const sayResolution = (
    target: FlowSession,
    resolution: Resolution,
    nth: number | null = null,
  ): void => {
    const failure = failedToTakeUp(resolution);
    const number = failure ? (nth ?? numberForQuestion(leastNumberOf(resolution))) : 0;
    let shown = NO_VIEW;
    // Every resolution routed here has words of its own. Any other gets the recovery prompt.
    const inForm = (form?: FailureForm, waits = true): string => {
      const canDo = form === 'first' && !waits ? canDoNow(helpState(shown)) : null;
      return resolutionText(shown, resolution, form, canDo) ?? recoveryText('unavailable', form);
    };
    const worded = (): string => {
      shown = viewNow();
      return failure ? failureWords(target, shown, nth, number, inForm) : inForm();
    };
    saidFor.set(worded, resolution);
    const id = say(
      target,
      worded,
      () =>
        resolution.kind === 'refuse'
          ? statedByRefusal(shown, resolution.reason, resolution.item)
          : [],
      { asksBack: resolution.kind === 'clarify' },
    );
    // With nothing pending, these lines name keys of the linked call from the second failure on,
    // and say before that what to say there: neither holds in the keypad menu.
    if (failure) placeOne(id, 'menu');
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
   * caller hears at once that a request is already open, in the draft dialog's words
   * (`draftRefusalText`), and the resolver forgets the question, so the next words are never read as
   * its answer (docs/FEATURES.md, F05). The question of a confirmation that waits, such as the offer
   * to withdraw that request, is then read again after the line, as after a change that the draft
   * dialog refuses for the same reason (`questionAfter`).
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
    // The line points to the status, in words in answer to speech (`sentenceForm`).
    const about = originNow();
    const id = say(target, () =>
      statusSentence(draftRefusalText(viewNow(), 'requestOpen', null), sentenceForm(target, about)),
    );
    // Neither 6 nor the status asked for in speech is offered in the keypad menu.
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

  /** Whether the line that the caller asked last to be told about is followed. False when unknown. */
  const followedStill = (): boolean => {
    try {
      return alerts.settings().watchedLineId === askedToFollow;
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
   * unsupported request, words that could not all be used, a failure, or "Which item do you mean?"
   * with no item to offer, unless it is about a change. The line after two questions back is no such
   * failure: it is said as ever. Words that held anything beside such a request did ask for
   * something: for that.
   */
  const asksNothingNew = (resolution: Resolution): boolean => {
    if (heldBeside(resolution) !== null) return false;
    switch (resolution.kind) {
      case 'recover':
        return resolution.reason !== 'clarificationLimit';
      case 'refuse':
        return failedToTakeUp(resolution);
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
   * resolution gets: that one is said once, in the form its own place in the row of failures gives.
   * Whatever happens to it, it is not said again as unheard after that.
   */
  const sayUnheard = (target: FlowSession, resolution: Resolution, unheard: SentAnswer): void => {
    const before = saidFor.get(unheard.render);
    if (before !== undefined && sameFailureLine(before, resolution)) return;
    const stated = answerStated;
    const watchOver = (): boolean =>
      unheard.aboutWatch &&
      (stated?.alerted === true || (reading?.readsItems() === true && !followedStill()));
    const overtaken = (): boolean => stated?.overtaken === true || watchOver();
    if (overtaken()) return;
    if (statusLines.has(unheard.render)) replayKeptOutcomes(target);
    // Said again for words of the caller, whatever it first answered.
    askedAgain('speech');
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
    const id = say(target, worded, unheard.states, { stillTrue: unheard.stillTrue });
    placeOne(id, 'context');
    if (id !== null) settledAnswer = id;
  };

  /**
   * What a resolution means for the call's failures in a row, as it is acted on (see "Failures in a
   * row"): with nothing waiting, a line for words the call could not take up is a failure, whose
   * number in the row is given back, and every other resolution but a dropped one sets the row back
   * to none. While a confirmation waits, or when that cannot be told, the call counts nothing: null.
   * A question back then sets the row of the question that waits back to none, asked or not
   * (`QuestionAsking.askedBack`): what any other words do to that row is told with the reason that
   * the question is read again (`askAgain`), and after a question back that is asked it is not.
   * Telling it is no step of the turn: a dialog that cannot take it is passed by.
   */
  const countTurn = (target: FlowSession, resolution: Resolution): number | null => {
    if (resolution.kind === 'abandoned') return null;
    if (!nothingPending(target)) {
      if (resolution.kind === 'clarify') {
        try {
          draft.asking?.askedBack?.();
        } catch {
          // The question is asked back all the same.
        }
      }
      return null;
    }
    if (!failedToTakeUp(resolution)) {
      noFailure();
      return null;
    }
    return failureCounted(leastNumberOf(resolution));
  };

  /**
   * Sets how much of the bill is read aloud from now on, which the call says as an answer. False on a
   * call that reads nothing by itself: then nothing was done.
   */
  const setReading = (target: FlowSession, level: ReadingLevel): boolean => {
    reading?.setLevel(level, target);
    return reading !== undefined;
  };

  /** The answers to open questions, with the place where the last of their lists goes on. */
  const answerOpen = (target: FlowSession, asked: Pick<Beside, 'questions' | 'more'>): void => {
    sayOpenAnswers(target, asksStatus(asked.questions), (view, request, asks, mayAsk) =>
      openAnswers(view, request, asked, asks, mayAsk),
    );
  };

  /**
   * True when "read every item" asks for the bill and not for a setting: every item is read already,
   * the words speak of nothing still to come, and there is an item to read.
   */
  const wantsBillNow = (words: string): boolean => {
    if (reading?.level() !== 'items' || !readsItemsAlone(words)) return false;
    const view = viewNow();
    return view.available && view.lines.some(({ quantity }) => quantity > 0);
  };

  /**
   * One resolution to one module. Gives back what it came to (`CameTo`), for the report of its turn.
   * An answer that nobody heard is said again here, ahead of the line for words that ask for nothing
   * new, while no confirmation is pending; any other resolution but an abandoned one leaves it behind
   * (see "The line nobody heard"). Help, a repeat and the status get what the same wish gets when
   * the closed list reads it (`routeSpeech`). What the sentence held beside its request is said first
   * (`besideLine`), and then the request goes the way it goes when it was said alone.
   */
  const route = (target: FlowSession, resolution: Resolution): CameTo => {
    const unheard = resolution.kind === 'abandoned' ? null : takeUnheard(target);
    if (unheard !== null && nothingPending(target) && asksNothingNew(resolution)) {
      sayUnheard(target, resolution, unheard);
    }
    const nth = countTurn(target, resolution);
    const beside = heldBeside(resolution);
    if (resolution.kind === 'change' && resolution.conditional === true) {
      return proposeWithoutCondition(target, resolution.change, beside);
    }
    if (beside !== null) besideLine(target, beside, failedToTakeUp(resolution))();
    switch (resolution.kind) {
      case 'query':
        answer(target, resolution.question);
        return null;
      case 'status':
        requestStatus(target);
        return null;
      case 'change':
        return propose(target, resolution.change);
      case 'cashier':
        // A draft dialog that can read neither back leaves the call with nothing it can do for it.
        if (draft.proposeAsk === undefined) {
          sayResolution(target, UNSUPPORTED);
          return null;
        }
        return proposeAsk(target, resolution.asked);
      case 'watch': {
        const { lineId } = resolution;
        const { queued } = watched.watch(() => {
          guard('watch', () => {
            alerts.watch(lineId, target);
          });
        });
        watched.markWatchLines(target, queued.said);
        askedToFollow = lineId;
        return null;
      }
      case 'stopWatch':
        guard('watch', () => {
          alerts.stopWatch(target);
        });
        return null;
      case 'alerts': {
        // Only the kinds the request named: with neither, the alerts dialog says how they stand.
        const change: { repeats?: boolean; discounts?: boolean } = {};
        if (typeof resolution.repeats === 'boolean') change.repeats = resolution.repeats;
        if (typeof resolution.discounts === 'boolean') change.discounts = resolution.discounts;
        guard('alerts', () => {
          alerts.set(change, target);
        });
        return null;
      }
      case 'reading':
        if (!setReading(target, resolution.level)) sayResolution(target, UNSUPPORTED);
        return null;
      case 'help':
        spokenHelp(target);
        return null;
      case 'repeat':
        // While a confirmation is pending, the gate reads its question again, as for a 7: the turn
        // is reported with that reason (`questionAfter`), and nothing is said here. Otherwise the
        // last answer again.
        // A gate that cannot be read is a failed step, so the turn is not reported then.
        if (!confirmationWaits(target)) sayAgain(target, 'speech');
        return null;
      case 'finish':
        // While a confirmation is pending, or when that cannot be told, it finishes nothing.
        if (nothingPending(target)) callerFinished(target);
        else sayResolution(target, UNSUPPORTED);
        return null;
      case 'clarify':
        return askBack(target, resolution) ? 'askedBack' : null;
      case 'questions': {
        // One question that the data cannot answer: the short line and the offer to ask the cashier,
        // in one message. Where no offer is made the question is answered as every other.
        const topic = topicToOffer(target, resolution);
        if (topic !== null && offer(target, topic)) return null;
        if (lacksAnswerWhileOpen(target, resolution)) return null;
        answerOpen(target, resolution);
        return null;
      }
      case 'refuse':
      case 'recover':
        sayResolution(target, resolution, nth);
        return null;
      case 'abandoned':
        return null;
    }
  };

  /**
   * Why the question of the pending confirmation is read again after the answer to a speech turn
   * (see "The question again"), once the resolution has been routed; null when it is not.
   * - `unclear` for words that asked for nothing the call can take up (`nothingToTakeUp`), also when
   *   a step failed: the caller hears again what is asked, and nothing can be sent or withdrawn
   *   before that reading has been heard to its end.
   * - `answered` for a turn that counts as worked out (`counts`), when the confirmation that was
   *   pending before it (`waited`) is the one pending after it. A new draft or a new offer is
   *   another one, and has a reading of its own on the way. A change refused because there is no
   *   open checkout to send it to (`noCheckout`) stays without a reading: what waits could not be
   *   sent there either, and its question would ask for an answer that is not taken.
   * - `repeat` for a repeat that the resolver read, under the same conditions: the gate does what
   *   it does for a 7, as for a repeat on the closed list. So the turn is never reported as worked
   *   out and no more, which would end the hold of a question back with no new reading, and let a
   *   1 send before the question was heard again.
   * A gate that cannot be read has no question read again.
   */
  const questionAfter = (
    target: FlowSession,
    resolution: Resolution,
    cameTo: CameTo,
    counts: boolean,
    waited: ConfirmationId | undefined,
  ): ReadAgainReason | null => {
    if (over) return null;
    if (nothingToTakeUp(resolution)) return confirmationPending(target) ? 'unclear' : null;
    if (!counts || waited === undefined || cameTo === 'noCheckout') return null;
    if (pendingId(target) !== waited) return null;
    return resolution.kind === 'repeat' ? 'repeat' : 'answered';
  };

  /**
   * Acts on a resolution through its turn. Inside the turn's action, once the resolution has been
   * routed, the gate is told the turn has been worked out if it counts (`workedOut`): a failure
   * logged before the answer came (`failedBefore`: as the turn arrived, or the resolver's own) or
   * while routing, the draft dialog's own included (`stepFailures`), keeps it from counting, and so
   * does a question back asked or the recovery prompt. The resolution is routed as an answer to
   * words (`handledAs`), which the lines queued for it go by where they have two forms. A turn
   * that is no longer current, so that its action does not run, is reported all the same. If `act`
   * throws, a step has failed on the turn, and the turn is not reported after that.
   * While a confirmation is pending, the turn can be reported with the reason why its question is
   * read again after the answer (`questionAfter`).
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
        const waited = pendingId(target);
        let cameTo: CameTo = null;
        try {
          if (!over) cameTo = handledAs('speech', () => route(target, resolution));
        } catch {
          failed('route');
        } finally {
          const failedNow = failedBefore || stepFailures() !== before;
          const counts = workedOut(resolution, failedNow, cameTo === 'askedBack');
          const again = questionAfter(target, resolution, cameTo, counts, waited);
          if (again !== null) askAgain(target, live, again, leastNumberOf(resolution));
          else if (counts) understood(target, live);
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
    resolverAsked = true;
    const stop = startWaitingLine(scheduler, target, live);
    stopWaiting = stop;
    withResolver = live;
    safetyBefore = safetyLines;
    const answered = (resolution: Resolution, failedBefore: boolean): void => {
      finishTurn(target, live, resolution, failedBefore);
      lostQuestion.settled(live, resolution.kind === 'abandoned');
      if (withResolver === live) withResolver = null;
      // Words that are being worked out hold the reading of the bill.
      reading?.changed();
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
   * What the call does with these words when they are a bare yes or no right after the answer that
   * settled a confirmation (see "Right after an answer"); null when they are not. With a confirmation
   * pending, or a gate that cannot be read, they are not about that answer.
   */
  const rightAfterAnswer = (target: FlowSession, words: string): AfterAnswer | null => {
    if (nothingPending(target)) return justAnswered.read(words);
    justAnswered.forget();
    return null;
  };

  /**
   * Queues the line that told of a cancelled confirmation once more, for a no that surely cut it off
   * before any of it was heard (see "Right after an answer"). It is the same line, worded as it is
   * sent. As it is first worded it renders to no words when it no longer is the last answer sent,
   * when a confirmation is pending by then, or when the session no longer reports it as unheard, as
   * after an outcome said ahead of it. Another such no that cuts this one off gets it again.
   */
  const sayCancelAgain = (target: FlowSession, unheard: SentAnswer): void => {
    // Said again for a spoken no, whatever cancelled the confirmation.
    askedAgain('speech');
    let checked = false;
    const worded = (): string => {
      if (checked) return unheard.render();
      checked = true;
      const stands =
        watched.lastAnswer(target)?.id === unheard.id &&
        nothingPending(target) &&
        unheardStill(target, unheard.id);
      if (!stands) return '';
      log({ event: 'unheardLineSaidAgain' }, 'a line that nobody heard is said again');
      return unheard.render();
    };
    cancelLine = say(target, worded, unheard.states, { stillTrue: unheard.stillTrue });
  };

  /**
   * What is said to a bare yes or no right after the answer that settled a confirmation (see "Right
   * after an answer"). After a no that cancelled, that is the line that told of it, when it is the
   * answer that nobody heard (`unheard`), and nothing otherwise. The other lines are worded as they
   * are sent, by how the request stands then. A request that cannot be read is told as sent, after a
   * consent to send it, and never as one that was not. After a consent to withdraw, the line says how
   * the request stands, or that this cannot be told. True when there was something to say.
   */
  const sayAfterAnswer = (
    target: FlowSession,
    after: AfterAnswer,
    unheard: SentAnswer | null,
  ): boolean => {
    if (after.kind === 'silent') return false;
    if (after.kind === 'cancelled') {
      if (unheard === null || unheard.id !== cancelLine) return false;
      sayCancelAgain(target, unheard);
      return true;
    }
    if (after.kind === 'notSent') {
      say(target, () => NOTHING_SENT);
      return true;
    }
    const { kind, requestId } = after;
    let shown: { readonly request: Request; readonly view: BasketView } | null = null;
    const worded = (): string => {
      shown = null;
      const latest = readLatest();
      if (latest === UNREADABLE || latest?.requestId !== requestId) {
        return kind === 'alreadySent' ? ALREADY_SENT : STATUS_FALLBACK;
      }
      if (kind === 'alreadySent' && UNAPPROVED.has(latest.status)) return ALREADY_SENT_MAY_WITHDRAW;
      const view = viewNow();
      shown = { request: latest, view };
      return requestStatusAnswer(latest, view);
    };
    statusLines.add(worded);
    say(target, worded, () => (shown === null ? [] : statedByStatus(shown.request, shown.view)));
    return true;
  };

  /**
   * A short whole sentence that steers the call itself (`callCommand`), settled here without the
   * model, with a confirmation waiting or not (see "Commands by voice"). Gives back `reported` when
   * the gate was told of the turn here, with the reason its question is read again; `answered` when
   * the turn was answered at once and is still to be reported; and null when the words are left to
   * the resolver: no command, "cancel", "I'm finished" while a confirmation waits, and every
   * command while the gate cannot be read. An answer that nobody heard is left behind, as for the
   * same wish read by the resolver.
   * - `keys`: with nothing waiting, what 0 gives (`giveKeys`); else the question with its keys.
   * - `repeat`: with nothing waiting, the last answer again; else what a 7 reads.
   * - `help`: what the caller can say, worded as it is sent; then the question that waits.
   * - `status`: what 6 does. It ends the resolver's task, as the status read by the resolver does.
   *   The question that waited is read again after it, unless a new offer was opened.
   * - `stopListening`: what star does, which ends a confirmation that waits.
   * - `finished`: with nothing waiting, what 8 does in a solo demo (`callerFinished`).
   * - `readItems`, `readTotals`, `readNothing`: how much is read from now on (`setReading`), or the
   *   whole bill, when that is what "read every item" means then (`wantsBillNow`);
   *   `whatIsLeft`: what the caller was not told yet. Each ends the resolver's task, and then the
   *   question that waits is read again. On a call that reads nothing by itself they are left to the
   *   resolver.
   * With nothing waiting, each makes the next failure of the call a first one again.
   */
  const settleCommand = (
    target: FlowSession,
    { turn, text: words }: SpeechTurn,
  ): 'reported' | 'answered' | null => {
    const command = callCommand(words);
    if (command === null || command === 'cancel') return null;
    const waits = confirmationPending(target);
    if (!waits && !nothingPending(target)) return null;
    if (command === 'finished' && waits) return null;
    if (ABOUT_READING.has(command) && reading === undefined) return null;
    takeUnheard(target);
    if (!waits) noFailure();
    switch (command) {
      case 'keys':
        if (!waits) giveKeys(target);
        else askAgain(target, turn, 'asked');
        return waits ? 'reported' : 'answered';
      case 'repeat':
        // A question back that still waits goes on waiting, as after any repeat.
        if (!waits) sayAgain(target, 'speech');
        else askAgain(target, turn, 'repeat');
        return waits ? 'reported' : 'answered';
      case 'help':
        spokenHelp(target);
        if (waits) askAgain(target, turn, 'answered');
        return waits ? 'reported' : 'answered';
      case 'status': {
        guard('resolver', () => {
          resolver.endTask?.();
        });
        const waited = pendingId(target);
        requestStatus(target);
        if (!waits || waited === undefined || pendingId(target) !== waited) return 'answered';
        askAgain(target, turn, 'answered');
        return 'reported';
      }
      case 'stopListening':
        if (!pausedNow(target)) togglePause(target);
        return 'answered';
      case 'finished':
        // It ends the task, so a question back that still waits is not answered by the next words.
        guard('resolver', () => {
          resolver.endTask?.();
        });
        callerFinished(target);
        return 'answered';
      case 'readItems':
      case 'readTotals':
      case 'readNothing':
      case 'whatIsLeft':
        guard('resolver', () => {
          resolver.endTask?.();
        });
        if (command === 'whatIsLeft') {
          if (reading?.sayWhatIsLeft(target) !== true) answer(target, TOTAL);
        } else if (command === 'readItems' && wantsBillNow(words)) {
          answerOpen(target, { questions: [WHOLE_BILL], more: false });
        } else {
          setReading(target, LEVEL_OF[command]);
        }
        if (waits) askAgain(target, turn, 'answered');
        return waits ? 'reported' : 'answered';
    }
  };

  /**
   * "Stop" and nothing else, with nothing waiting (see "'Stop' alone"): the line that it was said to
   * is over, and the call is silent. An answer that nobody heard is left behind: it is not wanted.
   */
  const stopSaid = (target: FlowSession): void => {
    noFailure();
    takeUnheard(target);
    reviewDone();
    reading?.stopped(watched.lastSaid(target));
  };

  /**
   * Whether the last line the call has said is a question that it asked back itself, so that "right"
   * or "sure" is likely meant for that one. Taken as so when it cannot be told. Logs nothing.
   */
  const askedBackLast = (target: FlowSession): boolean => {
    try {
      return target.speech.askedBackLast?.() === true;
    } catch {
      return true;
    }
  };

  /**
   * The confirmation that waits now, when a yes to it can count: null once the gate has given up on
   * it (`Confirmation.gaveUp`), for a request while the bill cannot be checked, with none waiting,
   * and when the gate cannot be read. An offer to withdraw is read without the bill. The bill is read
   * first, since reading it can end the confirmation (`billCheckable`). Logs nothing.
   */
  const answerable = (target: FlowSession): Confirmation | null => {
    const checkable = billCheckable();
    try {
      const pending = target.gate.pending();
      if (pending === null || pending.gaveUp === true) return null;
      return pending.subject.kind === 'draft' && !checkable ? null : pending;
    } catch {
      return null;
    }
  };

  /**
   * A whole sentence that only shows that the caller listens, such as "okay", while a confirmation
   * waits (see "Okay to a question that waits"): "Please say yes or no.", and then the question
   * again, as an answer that came to nothing. True when the words were settled so, and the gate was
   * told; false when they are left to the resolver.
   * The line has words only while that same confirmation waits as it is sent. So it is marked as the
   * lines of the keypad menu are (`WatchedSessions.markMenuLines`): once the confirmation has ended, 7
   * and a repeat asked for in speech pass over it and say the answer before it, not nothing.
   */
  const askForYesOrNo = (target: FlowSession, { turn, text }: SpeechTurn): boolean => {
    if (!showsListening(text) || askedBackLast(target)) return false;
    const waiting = answerable(target);
    if (waiting === null) return false;
    takeUnheard(target);
    const id = say(target, () =>
      pendingId(target) === waiting.id ? sessionPrompts.yesOrNo() : '',
    );
    if (id !== null) watched.markMenuLines(target, [id]);
    askAgain(target, turn, 'unclear');
    return true;
  };

  /**
   * The caller's words after "Shall I go on?" (see "Shall I go on"): a clear yes gets the next part of
   * the list, worded as it is sent, and a clear no "All right.". To an offer of the whole bill "read
   * every item" is a yes, and not a setting. After a no to the whole bill the call does not read the
   * rest of it by itself either, unless the no came before that offer can have been made (see "The line
   * at Ready that was cut off"). When the total in the line that made the offer may not have been heard,
   * neither answer settles the final bill, and what a yes has read then is kept for it (`billAfterYes`).
   * True when they were one of the two.
   * False leaves them to go the way of any other words: when they are anything else, when a
   * confirmation waits by now or that cannot be told, and when the caller's voice surely cut off the
   * line that asked before any of it was heard, since they are then no answer to it.
   */
  const wentOn = (target: FlowSession, list: ListPlace, words: string): boolean => {
    const readsOn = isWholeBill(list) && callCommand(words) === 'readItems';
    const reply = readsOn ? 'more' : goOnReply(words);
    if (reply === null || !nothingPending(target)) return false;
    const last = watched.lastAnswer(target);
    if (last !== null && unheardStill(target, last.id)) return false;
    noFailure();
    const review = list === reviewSaid?.offered() ? reviewSaid : null;
    /** A no to an offer that was not made yet: the line comes again with it, but not after a "stop". */
    const answersNothing =
      review?.beforeOffer === true && reply === 'enough' && !WANTS_NO_MORE.test(words);
    /** The total may not have been heard, so the final bill is still due. */
    const untold = review?.untold === true;
    if (review !== null && !answersNothing) reviewDone();
    if (review !== null && !untold) reviewHeard();
    if (reply === 'enough') {
      say(target, () => ALL_RIGHT);
      if (isWholeBill(list) && !answersNothing) reading?.restDeclined();
    } else {
      if (untold) billAfterYes = { words: '', bill: '' };
      sayOpenAnswers(target, false, (view, request, asks, mayAsk) => {
        const part = nextPart(view, request, list, asks, mayAsk);
        const ends = isWholeBill(list) && part.states.some(({ field }) => field === TOTAL.field);
        if (billAfterYes !== null && ends) {
          billAfterYes = { words: part.words, bill: billVersion(view) };
        }
        return part;
      });
    }
    return true;
  };

  /**
   * Whether these words may still be the yes or the no to the confirmation that was over last, as the
   * call hears them (see "Two questions, one yes"): a bare yes or no that comes within
   * `JUST_ANSWERED_MS` of its end, and that the caller did not certainly begin after the question that
   * the call has asked since. They are then no answer to that question. Asked once for each turn: the
   * words after these are not about that confirmation.
   */
  const mayBeForConfirmation = ({ text, begunAfterQuestion }: SpeechTurn): boolean => {
    const ended = confirmationOver;
    confirmationOver = null;
    if (ended === null || clock.now() - ended.at > JUST_ANSWERED_MS) return false;
    return begunAfterQuestion !== true && yesNo(text, ended.kind) !== 'unclear';
  };

  /**
   * Whether a bare yes or no right after the answer that settled a confirmation is the answer to the
   * question that the call has asked since, whether to go on with a list (see "Two questions, one yes"):
   * the caller certainly began it after that question, and it is a yes, or a no after a no. A no after
   * a consent may be second thoughts, so it goes on being told how the request stands.
   */
  const answersList = ({ text, begunAfterQuestion }: SpeechTurn, after: AfterAnswer): boolean =>
    begunAfterQuestion === true && (after.kind === 'cancelled' || goOnReply(text) === 'more');

  /**
   * Routes one final utterance. True when nothing is left to report of it: the resolver took it, and
   * whether the gate is told is decided when its answer comes (`finishTurn`), or the gate was told
   * here (`askAgain`). False when the turn was answered here, at once, or the resolver did not take
   * it. `list` is where a list goes on that the call has just asked about; null when it has not.
   */
  const routeSpeech = (
    target: FlowSession,
    turn: SpeechTurn,
    arrival: Arrival,
    list: ListPlace | null,
  ): boolean => {
    // An offer of the call's own that waits: words that are no yes and no no to it drop it, with no
    // word about it, and are answered as if nothing had waited. A caller who asks to hear it again,
    // or which keys answer it, asks about the offer: it stays, and the gate reads it again.
    if (offered !== null) {
      const command = callCommand(turn.text);
      if (command !== 'repeat' && command !== 'keys') dropOffer('words');
      else offerActed();
    }
    syncFromGate(target);
    const begunBefore = turn.begunBefore === true || afreshUnknown;
    afreshUnknown = false;
    if (begunBefore) {
      // Not certain to have begun after the call reached its basket: the words may have been for the
      // welcome or the staffed path. None of them is read here, by a closed list or by the model, and
      // nothing is done for them: the caller is asked to say it again.
      log({ event: 'speechBegunBefore' }, 'words begun before the basket were not used');
      if (nothingPending(target)) sayDidNotCatch(target);
      else say(target, () => didNotCatch(false));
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
      if (nothingPending(target)) noFailure();
      return false;
    }
    const mayBeLate = mayBeForConfirmation(turn);
    const after = rightAfterAnswer(target, turn.text);
    if (after !== null) {
      // The answer to the list, and not to the confirmation that had its own shortly before.
      if (list !== null && answersList(turn, after) && !noBasket()) {
        if (wentOn(target, list, turn.text)) {
          justAnswered.forget();
          return false;
        }
      }
      // About the answer just given: the model is not asked, and an answer that nobody heard is left
      // behind, but for the line that told of a cancelled confirmation, which a no gets again.
      // With nothing said to it, a question that the call has asked since still waits for its answer.
      noFailure();
      if (!sayAfterAnswer(target, after, takeUnheard(target))) listLeft = list;
      return false;
    }
    if (noBasket()) {
      // No basket to ask about: a fixed line, and the model is never asked. No request could be
      // sent either, so the line names nothing still waiting.
      say(target, () => refusalText(viewNow(), 'unavailable', null));
      return false;
    }
    if (list !== null && !mayBeLate && wentOn(target, list, turn.text)) return false;
    // With a list, the last line asked whether to go on, and the caller cut it off before that.
    const toQuestion = list === null && askedBackLast(target);
    if (saysStop(turn.text) && nothingPending(target) && !toQuestion) {
      stopSaid(target);
      return false;
    }
    const settled = settleCommand(target, turn);
    if (settled !== null) return settled === 'reported';
    if (askForYesOrNo(target, turn)) return true;
    return resolveTurn(target, turn, arrival);
  };

  /* Messages. */

  /**
   * Queues one line of the outcomes dialog (see "Messages"): at its priority and under its
   * coalescing key, worded as it is sent from the view read then. A line whose last sentence says
   * how to hear more has its own check of the place it gives (`keySentence`), taken once the
   * message has been handled, and run each time the line is rendered: as it is sent, and as a kept
   * outcome is said again. The call says these lines by itself, whatever the caller did last, so
   * that sentence names what to say, and the key only while speech is paused as the line is sent,
   * which the line is told. A line of a request's outcome (`ofRequest`) is kept as one, with its
   * words and the view they came from each time it is rendered, for a later repeat (`repeatLast`).
   * An answer, such as the review total, is no line of the keypad menu also when the menu is open as
   * it is queued: it counts as an answer from outside the menu (`WatchedSessions.markClosingLines`),
   * which a repeat can say again once the menu has closed. The words of each rendering are left,
   * with their view, for `tellSaid` (`lastWorded`).
   * On a call that reads its bill the review total ends by offering to read every item, when a yes
   * said next would be taken up (`mayAskToGoOn`). It is then a question of the call's own, and a yes
   * reads the whole bill from its start, as one to "Shall I go on?" does (`listLeft`). When it does
   * not ask, it offers no list. So whether it is a question is told of each wording, and not as the
   * line is queued: one that had to wait for the answer to another question could not ask then. Each
   * rendering is told whether every item is read then, as the count in the review total rests on more
   * while it is (`OutcomeLine.render`).
   * A line that the call says by itself may have to wait (see "Lines that wait for an answer"). Its
   * place is then taken anew as it is worded, and it is told what was said since. So it is for a review
   * total that is queued again after it was cut off (see "The line at Ready that was cut off").
   */
  const sayOutcome = (target: FlowSession, line: OutcomeLine, ofRequest: boolean): void => {
    const { render, place: at } = line;
    let namesKey = at === undefined ? null : keySentence(at);
    const mayAsk = reading === undefined ? undefined : (): boolean => mayAskToGoOn(target);
    const review = line.offersItems === true ? (reviewTotals += 1) : null;
    if (review !== null) reviewHeard();
    /** What was said since the line had to wait first; null while it has not. */
    let since: SaidSince[] | null = null;
    /** The line had to wait since its place was last taken. */
    let moved = false;
    /** The words last given; null until there were any. */
    let given: string | null = null;
    /** The list that they ask about; null when they ask nothing. */
    let offered: ListPlace | null = null;

    /** Words of this review total that told of the bill were heard to their end, as far as is known. */
    const billToldBefore = (): boolean =>
      said !== null && (said.billHeard || (said.ofBill && said.by <= clock.now()));

    const worded = (): string => {
      let view = NO_VIEW;
      if (moved && at !== undefined) namesKey = keySentence(at);
      moved = false;
      const leftOut: string[] = [];
      const lines = since;
      if (lines !== null) saidSince.delete(lines);
      const told = (sentence: string): boolean => {
        const was = lines?.some((said) => said.words.includes(sentence)) === true;
        if (was) leftOut.push(sentence);
        return was;
      };
      const words = render(
        namesKey === null || namesKey(),
        () => {
          view = viewNow();
          return view;
        },
        pausedNow(target),
        mayAsk,
        reading?.readsItems() === true,
        lines === null ? undefined : told,
      );
      given = words;
      lastWorded = { words, view, leftOut, review: said };
      if (ofRequest) outcomesSince?.push(lastWorded);
      offered = words.endsWith(READ_EVERY_ITEM)
        ? { question: WHOLE_BILL, from: 0, bill: billVersion(view) }
        : null;
      if (offered !== null) listLeft = offered;
      if (review === reviewTotals) {
        if (words !== '') {
          if (view.available) reviewHeard();
          // Words without the bill tell nothing of it, and take back nothing that was heard before.
          else if (!billToldBefore()) reviewMissed([]);
        }
        // Nothing was left to say of it: the solo dialog does not wait for it any longer.
        else {
          inSolo(() => {
            solo.reviewTotalDropped?.();
          });
        }
      }
      return words;
    };

    /**
     * The line has to wait. Words that it may have had by then did not go out, unless an utterance was
     * sent since, so nobody was asked what they ask.
     */
    const waits = (): void => {
      const unsaid = given !== null && unsentWords === given;
      moved = true;
      since ??= [];
      saidSince.add(since);
      if (review === reviewTotals) reviewMissed(since);
      if (unsaid && offered !== null && listLeft === offered) listLeft = null;
      offered = null;
      line.waits?.(unsaid);
    };

    const queue = (byItself: true | undefined): void => {
      const { states, priority, coalesceKey, verifiedAt } = line;
      const asksBack = review === null ? undefined : (): boolean => offered !== null;
      const heldBack = byItself === true ? waits : undefined;
      const extras = { priority, coalesceKey, verifiedAt, asksBack, byItself, heldBack };
      const id = say(target, worded, states, extras);
      if (id !== null && priority === 'answer') watched.markClosingLines(target, [id]);
    };

    /** How often the review total was said again after it was cut off. */
    let again = 0;
    const cutOff = (refused: boolean): void => {
      // An edit says nothing of a review total that nobody heard.
      if (refused) line.waits?.(true);
      if (again >= MAX_OUTCOME_REPLAYS) return;
      reading?.sayFirst(() => {
        again += 1;
        since = sinceReview;
        moved = true;
        line.waits?.(false);
        queue(true);
      });
    };
    const said: SaidReview | null =
      review === null || reading === undefined
        ? null
        : {
            upTo: 0,
            by: Number.POSITIVE_INFINITY,
            offerFrom: 0,
            toldBy: 0,
            beforeOffer: false,
            untold: false,
            heard: false,
            ofBill: false,
            billHeard: false,
            offered: () => offered,
            cutOff,
          };

    if (ofRequest) requestOutcomes.add(worded);
    // Queued with a question waiting, it goes after what is said to the answer, however soon that
    // comes: it waits also when the speech queue never has to pass it over.
    if (line.byItself === true && confirmationPending(target)) waits();
    queue(line.byItself);
  };

  /**
   * Asks the session to end the call, as the outcomes dialog's words say, once they are queued,
   * through the view, given the priorities of those words (`closing`; none when no words were
   * given): from then on the view drops every line that would be said after them (see "The end of
   * the call"), and nothing more of the bill is read. When the words play relative to the end of the
   * call is the session's to decide.
   */
  const endCall = (target: FlowSession, closing: readonly SpeechPriority[]): void => {
    try {
      watched.endAfter(target, closing);
      reading?.stop();
    } catch {
      failed('end');
    }
  };

  /**
   * An announcement for the outcomes dialog: its lines, queued in order, then the end of the call
   * when the words say so. A fault while the dialog gives its words is thrown on, to `heard`. `asked`
   * is true for the review total that the caller's own key or words brought: it is their answer, and
   * waits for nothing. As the checkout is completed the dialog is told when the line at Ready was not
   * heard, and nor was the whole bill after it (see "The final bill"), and what the reading has not told
   * yet is said before its words (see "What was not told yet").
   */
  const outcomeHeard = (
    target: FlowSession,
    announcement: OutcomeAnnouncement,
    asked = false,
  ): void => {
    const ofRequest = REQUEST_OUTCOMES.has(announcement.kind);
    const completed = announcement.kind === 'checkoutCompleted';
    const since = completed && !billHeard() ? reviewUnheard : null;
    const unheard: ReadyUnheard | null =
      since === null
        ? null
        : {
            told: (sentence) => since.some(({ words }) => words.includes(sentence)),
            counts: reading !== undefined,
          };
    const untold = completed ? (reading?.untold() ?? []) : [];
    const words = outcomes.heard(announcement, asked, unheard);
    const first = untold.map((text): OutcomeLine => ({ priority: 'answer', render: () => text }));
    sayWords(target, { ...words, lines: [...first, ...words.lines] }, ofRequest);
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
        outcomeHeard(target, announcement, askedForTotal);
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
   * the wait for its answer ends (see "The wait for an answer"). The reading of the bill hears it
   * first, so that a line of it that waits is taken back before anything is said of the change.
   */
  const noticed = (notice: BasketNotice): void => {
    if (notice.kind === 'availability') {
      stopWaiting();
      const { view } = notice;
      const ended = !view.available && view.reason === 'notLinked';
      if (withResolver !== null && resolving() && !ended) lostQuestion.billChanged(withResolver);
    }
    reading?.noticed(notice);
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
   * The answer is overtaken by a correction (`Utterance.corrects`), and by a line that states one of
   * the questions it stated: the same field of the same line of the bill, or of the bill as a whole.
   * What the words of either only rest on (`Question.unnamed`) does not count, since the one does not
   * tell what the other did. An answer about a watch is so by any alert (`sayUnheard`). Outcomes and
   * safety lines need no mark here: the session settles every earlier line as it sends one.
   */
  const noteStated = (line: RenderedLine, stated: readonly Question[]): void => {
    const says = ({ unnamed }: Question): boolean => unnamed !== true;
    for (const answered of [answerStated, unheardStated]) {
      if (answered === null) continue;
      const again = answered.states
        .filter(says)
        .some((one) =>
          stated.some(
            (other) => says(other) && other.field === one.field && other.lineId === one.lineId,
          ),
        );
      if (line.corrects || again) answered.overtaken = true;
      if (line.priority === 'alert') answered.alerted = true;
    }
    if (line.priority === 'answer') {
      answerStated = { states: stated, overtaken: false, alerted: false };
    }
  };

  /**
   * Tells the reading of the bill and every listener that takes lines, in their order, of a line just
   * rendered at this time, with what it states. What a listener gives back is kept for the end of the
   * line (`tellHeard`).
   */
  const tellTakers = (line: RenderedLine, stated: readonly Question[], at: number): void => {
    const { priority, words } = line;
    noteStated(line, stated);
    reading?.said({ priority, words, states: stated });
    const ends: (() => void)[] = [];
    for (const listener of listeners) {
      if (listener.said === undefined) continue;
      let telling = true;
      const view = (): BasketView => (telling ? viewNow() : NO_VIEW);
      try {
        const end = listener.said(
          Object.freeze<SaidLine>({ priority, words, states: stated, at, view }),
        );
        if (typeof end === 'function') ends.push(end);
      } catch {
        listenerFailed('said');
      } finally {
        telling = false;
      }
    }
    unsentEnds = ends;
  };

  /**
   * A line just rendered to words. The time it takes to say is counted (`spokenBy`), the solo dialog
   * is told when it is the review total (`reviewTotalSaid`), and then the line is told to the reading
   * of the bill, which counts what it says of the bill (see "The reading of the bill"), to every
   * listener that takes lines (see "The record of spoken facts"), and to the alerts dialog
   * (`AlertsTold`). It runs inside the rendering, straight after the line's own render function. The
   * view is read here only when a listener calls `SaidLine.view`, and by the reading, and the alerts
   * while an announcement waits, for a line that states something. What the line states is asked
   * once, for all of them; each listener gets an object of its own, whose view reads nothing more once
   * its own `said` has returned or thrown, before the next one is told. With no reading, no listener
   * that takes lines and no announcement that waits, nothing is asked of the line. Nothing thrown here
   * reaches the rendering (`watched-session.ts`).
   */
  const tellSaid = (line: RenderedLine): void => {
    const { priority, words, states } = line;
    const at = clock.now();
    if (priority === 'safety') safetyLines += 1;
    const takes = estimatedSpeakingMs(words);
    spokenBy = Math.max(spokenBy, at) + takes;
    heardLines.said(takes);
    saidMs += takes;
    saidUnsent = true;
    unsentWords = words;
    unsentEnds = [];
    for (const lines of saidSince) {
      lines.push({ words, upTo: saidMs, by: spokenBy, finished: false });
    }
    const worded = lastWorded;
    lastWorded = null;
    if (worded?.review != null && worded.words === words) {
      noteReview(worded.review, words, worded.view.available);
    }
    reviewTotalSaid(worded, words);
    if (over) return;
    let asked: readonly Question[] | null = null;
    const stated = (): readonly Question[] => {
      if (asked !== null) return asked;
      asked = [];
      try {
        asked = states?.() ?? [];
      } catch {
        listenerFailed('states');
      }
      return asked;
    };
    const taken =
      reading !== undefined || listeners.some((listener) => listener.said !== undefined);
    if (taken) tellTakers(line, stated(), at);
    try {
      alerts.said?.(stated);
    } catch {
      listenerFailed('said');
    }
  };

  /**
   * A line was reported as finished: the listeners are told by what they gave back for it as it was
   * said. Only while the call reads every item, since what they do then is to leave a value that the
   * shopper has heard to the reading, which tells the new one once it changes.
   */
  const tellHeard = (ends: readonly (() => void)[]): void => {
    if (over || reading?.readsItems() !== true) return;
    for (const end of ends) {
      try {
        end();
      } catch {
        listenerFailed('said');
      }
    }
  };

  /**
   * An utterance was reported as finished (see "When the lines said have been spoken"): the one sent
   * when the lines said took `upTo` (`saidMs`), which was one of them when `counted`.
   */
  const lineFinished = (upTo: number, counted: boolean): void => {
    for (const said of [...saidSince].flat()) if (said.upTo <= upTo) said.finished = true;
    const review = reviewSaid;
    if (review !== null && review.upTo <= upTo && Number.isFinite(review.by)) reviewSaidOut(review);
    if (over || upTo < finishedMs) return;
    const by = clock.now() + saidMs - upTo;
    if (counted) finishedMs = upTo;
    spokenBy = counted ? by : Math.max(spokenBy, by);
    inSolo(() => {
      solo.lineFinished?.();
    });
  };

  /**
   * The line that stops the replays after three interrupted readings, worded as the gate sends it
   * (the session reads it from `prompts` then): that nothing was sent, or for an offer that the
   * request was not withdrawn, and then what acts from then on, by what waits, as the gate names it
   * (`subject`), by whether the call can check the bill, and by whether speech is paused, each as the
   * line is sent.
   * - Speech on: what to say and the key, for hearing it again and for a no, and the hash key
   *   (`stoppedChoices`). The caller's speech may be what cut the readings off, so both ways are
   *   named, whatever the line answers.
   * - Speech paused: the keys alone, the words of the session prompts (`sessionPrompts`,
   *   `readbackStoppedTryAgain`), since nothing said would be taken up.
   * For a draft while the bill cannot be checked, a repeat or a 7 gets the words said in place of a
   * reading, so the line says "to try again" there. An offer's line is the same either way. The
   * view is read first, since reading it can end the confirmation: with nothing pending, no bill is
   * waited for.
   */
  const stoppedLine = (subject: WaitingSubject): string => {
    const checkable = billCheckable();
    const target = held;
    const tryAgain =
      target !== null && subject === 'draft' && !checkable && !nothingPending(target);
    if (target === null || pausedNow(target)) {
      return tryAgain ? readbackStoppedTryAgain() : sessionPrompts.readbackStopped(subject);
    }
    return `${READBACK_STOPPED[subject]} ${stoppedChoices(subject, !tryAgain)}`;
  };

  /**
   * The session prompts of this call: the session prompts' own lines, except the line that stops
   * the replays, which is worded as it is sent (`stoppedLine`). One object for the whole call. The
   * keypad test flow has a line of its own there (`probe/`).
   */
  const prompts: SessionPrompts = Object.freeze({
    ...sessionPrompts,
    readbackStopped: (subject: WaitingSubject): string => stoppedLine(subject),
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
      inputCame('key');
      offerActed();
      forgetAnswer();
      try {
        const target = watched.viewOf(session);
        forgetSent(target);
        syncFromGate(target);
        const resolved = keypad.resolve(context, mode, key);
        if (resolved.kind === 'action') {
          // A key that acted: the next failure of the call is a first one again.
          noFailure();
          const { action } = resolved;
          handledAs('key', () => {
            act(target, action);
          });
        } else if (resolved.kind === 'noAction') noAction(target);
        // A silent key does nothing at all.
      } catch {
        failed('key');
      }
    },

    digitsCollected(entry: CollectedDigits, session: FlowSession): void {
      if (over) return;
      inputCame('key');
      forgetAnswer();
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
        noFailure();
        handledAs('key', () => {
          guidedStep(target, () => guided.quantity(entry, target), 'entry');
        });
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
      // The list that these words may ask to go on with. It is theirs alone.
      const list = listLeft;
      if (!over) inputCame('words');
      // The turn's arrival: every failure logged from here to the end of this method counts for it,
      // the draft dialog's own included.
      const before = stepFailures();
      const arrival: Arrival = { failed: false };
      let taken = false;
      try {
        if (!over) forgetSent(target);
        taken = !over && handledAs('speech', () => routeSpeech(target, turn, arrival, list));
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
     * before it (`cameOfSending`). When it cannot be read after the consent, or could not before, a
     * send is assumed, so that no repeat says an earlier "Nothing was sent." (`repeatLast`); if
     * nothing was sent after all, the line that says so comes after the consent, and is repeated.
     * What came of the consent is also kept for a bare yes or no right after it (see "Right after an
     * answer"). Of a consent to withdraw that is known only when the draft dialog tells it, or when a
     * step fails here: until then the withdrawal is taken as under way. When the dialog has not told it
     * by the end of this step, the session is told that the answer is still to come, so that what was
     * held for the question waits for it (`CallFlow.consented`). The line about the answer is queued by
     * the time the dialog tells of it: an outcome that the register has announced, or the refusal.
     */
    consented(
      confirmation: Confirmation,
      session: FlowSession,
      answerToCome?: () => () => void,
    ): void {
      if (over) return;
      offerOver();
      const target = watched.viewOf(session);
      // The confirmation is over: the call's own count of failures starts at none.
      noFailure();
      confirmationIsOver(confirmation);
      const holder: OriginHolder = { by: null };
      settledBy = holder;
      const forStatus = statusSession(target, holder);
      const { subject } = confirmation;
      if (subject.kind === 'draft') {
        const before = readLatest();
        guard('consent', () => {
          draft.consented(confirmation, forStatus);
        });
        const came = cameOfSending(before, readLatest());
        if (came.kind !== 'notSent') watched.requestSent(target);
        justAnswered.settled('draft', came);
      } else {
        const { requestId } = subject;
        justAnswered.settled('withdrawal', { kind: 'withdrawal', requestId });
        const failuresBefore = stepFailures();
        let answered: (() => void) | undefined;
        let known = false;
        guard('consent', () => {
          draft.consented(confirmation, forStatus, (went) => {
            if (!went) justAnswered.notWithdrawn(requestId);
            known = true;
            answered?.();
          });
        });
        if (stepFailures() !== failuresBefore) justAnswered.notWithdrawn(requestId);
        else if (!known) answered = answerToCome?.();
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
      offerOver();
      endedLast = confirmation.subject.kind;
      confirmationIsOver(confirmation);
      const target = watched.viewOf(session);
      // The confirmation is over: the call's own count of failures starts at none.
      noFailure();
      // A key ended it, when the keypad menu waits for this end (the hash key), or when the draft
      // dialog ended it as it was told of a key (`gateKey`). Otherwise the report of a key or of a
      // spoken answer that follows in the same step says what did, and with neither the call did
      // it by itself.
      const byHash = menuAfterEnd !== null && menuAfterEnd === confirmation.id;
      const byKey = byHash || endedByKey === confirmation.id;
      endedByKey = null;
      const holder: OriginHolder = { by: byKey ? 'key' : null };
      settledBy = holder;
      const forStatus = statusSession(target, holder);
      const { queued } = watched.watch(() => {
        guard('ending', () => {
          draft.confirmationEnded(confirmation, reason, forStatus);
        });
      });
      cancelLine = reason === 'cancelled' ? (queued.said.at(-1) ?? null) : null;
      syncFromGate(target);
      // The hash key ended this confirmation: the keypad menu opens now, after the words about it.
      if (byHash) {
        menuAfterEnd = null;
        handledAs('key', () => {
          guidedStep(target, () => guided.open(target));
        });
      }
    },

    gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void {
      if (over) return;
      inputCame('key');
      // A key after which the gate reads the question again is no silence, and that reading of an
      // offer is counted for anew: the 7, a 1 that the gate held, a key at which the gate cannot
      // tell that the message was played to its end, and a key that came before the question could
      // be answered, which may be a 1 that was pressed too early. A key that the gate took at a
      // question that could be answered and did nothing for (`ignored`: not 1, 2, 7 or the star) is
      // no answer and asks for nothing: the time of an offer goes on as it runs.
      if (result !== 'ignored') offerActed();
      noteAnswer(result, session);
      // The key ended the confirmation: the lines of that consent or end, reported just before,
      // answer a key.
      settledByInput(pending, 'key');
      const target = watched.viewOf(session);
      const { queued } = watched.watch(() => {
        guard('gateKey', () => {
          handledAs('key', () => {
            draft.gateKey(result, pending, target);
          });
        });
      });
      followKeyLines(target, result, pending, queued.keyed);
      // The dialog ended the confirmation as it was told of the key: that end is reported next.
      if (pending !== null && pendingId(target) !== pending.id) endedByKey = pending.id;
      syncFromGate(target);
    },

    /**
     * A clear yes or no to the pending confirmation, as the gate reports it (see "Spoken answers").
     * The draft dialog is handed the conversation's own view, which knows whether a question asked
     * back is the last line sent. A no that ended the confirmation ends the resolver's task too: a
     * question back that still waits is dropped, so that the next words are not read as its answer.
     */
    gateAnswer(
      result: PendingAnswerResult,
      pending: Confirmation | null,
      session: FlowSession,
    ): void {
      if (over) return;
      inputCame('words');
      offerActed();
      noteAnswer(result, session);
      // The answer ended the confirmation: the lines of that consent or end, reported just before,
      // answer words.
      settledByInput(pending, 'speech');
      const target = watched.viewOf(session);
      forgetSent(target);
      // The words are worked out: an answer that nobody heard is left behind.
      takeUnheard(target);
      guard('gateAnswer', () => {
        handledAs('speech', () => {
          draft.gateAnswer?.(result, pending, target);
        });
      });
      dropDiscarded(target, pending?.id);
      if (result === 'cancelled') {
        guard('resolver', () => {
          resolver.endTask?.();
        });
      }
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

    consented(
      confirmation: Confirmation,
      session: FlowSession,
      answerToCome?: () => () => void,
    ): void {
      places.during(() => {
        handling.consented(confirmation, session, answerToCome);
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

    gateAnswer(
      result: PendingAnswerResult,
      pending: Confirmation | null,
      session: FlowSession,
    ): void {
      places.during(() => {
        handling.gateAnswer(result, pending, session);
      });
    },

    /**
     * The bare fact that the caller is active, for the dialogs whose times it puts off (see "The solo
     * dialog"), and for a question that the caller's voice has just ended (see "A sound with no
     * words"): the session ends the question's turn right before it says this. It is no input that
     * the conversation handles, so it is not run inside `places.during`. The keys and the speech that
     * the welcome menu is given start its wait again themselves, so it is told only here.
     */
    callerActive(): void {
      if (over) return;
      callerActed(true);
      try {
        callerSignAt = clock.now();
      } catch {
        // Without the time, a report that the caller is speaking holds nothing (`speakingKeepsOffer`).
        callerSignAt = null;
      }
      // A sign of the caller is no silence: the time of an offer that waits is counted from it.
      offerSigned();
      reading?.caller('sound');
      if (withResolver?.isCurrent() === false) {
        withResolver = null;
        wordlessSound.questionEnded();
      } else wordlessSound.sign();
      if (context !== 'welcome') return;
      guard('welcome', () => {
        welcome.callerActive();
      });
    },

    /**
     * An utterance was sent: the pairing dialog is told the words of the line it is, the reading of
     * the bill is told of every one, and its place among the lines said is kept for the reports that
     * it has finished (`lineFinished`) and that it was cut off (`linesCut`). None of this is an input,
     * so none is run inside `places.during`. The pairing dialog is told only when the words sent, as
     * the session gives them, are those of the line rendered last: a line whose send failed is not
     * taken as sent when another utterance, such as a notice of the session, goes out after it. A
     * session that gives no words tells the pairing dialog nothing. For its store and lane question
     * the pairing dialog gives back what to call once the line is reported as finished, from when it
     * counts the silence after it. As a line is reported as finished the reading is told first, so
     * that the solo dialog finds what it has left to say as it stands then.
     */
    lineSent(sent?: string): () => void {
      const words = unsentWords;
      const itself = words !== null && sent === words;
      const ends = itself ? unsentEnds : [];
      unsentWords = null;
      unsentEnds = [];
      const question: { finished: (() => void) | null } = { finished: null };
      if (itself) {
        guard('pairing', () => {
          const finished = pairing.lineSent(words);
          if (typeof finished === 'function') question.finished = finished;
        });
      }
      const upTo = saidMs;
      const heardTo = heardLines.place();
      const counted = saidUnsent;
      saidUnsent = false;
      const place = reading?.sent(sent);
      // A reading of an offer of the call's own: its silence is counted from the end of this line.
      const sentBefore = utteranceSent(sent);
      const sentTo = sentMs;
      const offerPlayed = over ? null : offerRead(sent, sentBefore);
      const offerHeld = offerPlayed === null ? null : offered;
      const isOver = (): void => {
        // It was played to its end, so what was sent after it is said from here (`utterancesOver`).
        if (!over) utterancesOver(sentTo);
        if (offerHeld?.last === isOver) offerHeld.last = null;
        if (!over) offerPlayed?.();
        if (place !== undefined) reading?.finished(place);
        tellHeard(ends);
        heardLines.finished(heardTo, counted);
        lineFinished(upTo, counted);
        const { finished } = question;
        if (finished === null || over) return;
        guard('pairing', () => {
          finished();
        });
      };
      if (place !== undefined) {
        sentUtterances.set(isOver, { place, heardTo, upTo: itself ? upTo : null });
      }
      sentPlaces.set(isOver, sentTo);
      // A reading of the offer that waits: the one sent last, known by this until it is reported as
      // played to its end (`offerCut`).
      if (offerHeld !== null) offerHeld.last = isOver;
      return isOver;
    },

    /**
     * Lines of the call were cut off, or refused by the platform: the reading of the bill says again
     * what they held of it, and the next item is not kept waiting for what was cut off (`heard-by.ts`).
     * A review total among them is said again (`reviewCut`), and when the reading of an offer of the
     * call's own that was sent last is among them, the next reading of it is counted for anew
     * (`offerCut`). Nothing else is done for it, since the queue, the gate and the session have done
     * their part, and a report is no input.
     */
    linesCut({ by, lines }: LinesCut): void {
      // What the caller cut off is no longer to be said, and what was sent after it is said from
      // here. A line that the platform refused says nothing of what was sent before it.
      if (!over && by !== 'refused') {
        utterancesCut(lines);
        offerCut(lines);
      }
      if (over || reading === undefined) return;
      const cut = lines.flatMap((line) => sentUtterances.get(line) ?? []);
      forgetSaidSince((said) => cut.some(({ upTo }) => upTo === said.upTo));
      // A line that the platform refused was never said, and what was sent before it goes on.
      if (by !== 'refused') for (const { heardTo } of cut) heardLines.cut(heardTo);
      reading.cut(
        cut.map(({ place }) => place),
        by,
      );
      reviewCut((place) => cut.some(({ upTo }) => upTo === place), by);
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
      wordlessSound.stop();
      lostQuestion.stop();
      forgetOffer();
      reading?.stop();
      listLeft = null;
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
