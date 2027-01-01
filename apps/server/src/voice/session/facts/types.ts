import type { LineId, Version } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppLogger } from '../../../logging/index.js';
import type { BasketNotice, BasketView, Question } from '../../../services/facade.js';
import type { FlowSpeechQueue, SpeechPriority } from '../types.js';

/*
 * The contract of a call's record of spoken facts: what the call has told the caller about the
 * bill, at which revision, so that it can correct a value that was stale as it was said, and say
 * once that the register's feed is lost (docs/TRD.md, section 10; docs/EDGE_CASES.md, EC-FRESH-07
 * and EC-FRESH-01). The record (`record.ts`) does both, from what it is told below, and says when
 * it speaks and why then:
 * - the feed-loss notice, once each time the register's source turns stale, at the `safety`
 *   priority, in the place of one still waiting;
 * - one correction for what the bill no longer backs of a line that may still have been playing as
 *   the bill changed, at the `alert` priority, or `answer` while speech is paused. A change that
 *   comes later is a routine one, and gets no words here. The line is marked as a correction
 *   (`Utterance.corrects`), so that the speech queue says it only once no question waits for its yes.
 *
 * The conversation is built with one record per call and tells it three things:
 * - `noticed`: every notice of the call's query facade, from the start of the call until it is
 *   over, in the order the facade gives them;
 * - `said`: each time a line queued through the conversation's view of the session
 *   (`dialog/controller/watched-session.ts`) is rendered to words. What the record gives back for a
 *   line is called when that line is reported as finished, while the call reads every item and every
 *   change of the bill by itself (`dialog/reading`): what changes from then on is told there;
 * - `stop`: once, as the call ends. Nothing is told after it.
 *
 * Which lines reach `said`. Every line the conversation and its dialogs queue, at any priority, the
 * lines of the reading included, and every line the record itself queues. It is told each time such
 * a line renders to words, not only the first: also when 7 or a spoken repeat says it again, when an
 * outcome that was cut into is said again, when the queue sends a copy after a platform error, and
 * when the queue tries a line again that the socket refused. Nothing is told for a line that is
 * dropped or withdrawn before it is rendered, or whose rendering throws or gives no words.
 *
 * Which never do, as they do not pass through that view:
 * - the consent gate's lines: the readback of a draft, which states the quantity the draft was made
 *   from, the offer to withdraw, the words said in place of a reading, and the gate's own prompts
 *   (`consentUncertain`, `answerNotCounted`, `answerTooEarly`, `yesOrNo`, `stillUncertain` and
 *   `readbackStopped` of `SessionPrompts`);
 * - the lines said beside the conversation (`FlowSpeechQueue.sayAside`): "One moment.", and the line
 *   that an earlier request was cancelled, said before the readback of a new one. Neither states a
 *   fact about the bill;
 * - the call session's own feed-loss notice, after platform errors in a row;
 * - what the platform says outside the relay session, as when the connection to it is lost.
 *
 * Which facts are said and not told as facts. Their lines reach `said`, and `states` does not name
 * the fact, so the record cannot tell when it no longer holds:
 * - "Filter coffee is not on the bill.", said of a refused request (`dialog/resolve/spoken.ts`): no
 *   line of that item is on the bill to ask about;
 * - of an item the caller asked to follow (`dialog/alerts`): "Tea is no longer on the bill, so I
 *   cannot follow it." or, when it was scanned again, "Tea was removed and added again.", worded
 *   from the bill as the line is rendered; and "That item is not on the bill, so I cannot follow
 *   it.", worded from the bill as it was when the caller asked. When the bill cannot be read as the
 *   line is rendered, none of them is said but that bill details are unavailable;
 * - in the keypad menu (`dialog/guided`), before the first item, "That item is no longer on the
 *   bill." or "That item was removed and added again.", chosen from the bill as the line is
 *   rendered. When the bill cannot be read then, the first is not said, and the second is said if
 *   the bill showed it at the key; and "There are no items on the bill.", read from the bill at the
 *   key;
 * - that an item changed on the bill, said of a request that was not sent or was closed: the words
 *   do not say how it changed;
 * - the state of the basket, such as "Your basket is marked ready for checkout.": no question asks
 *   about it;
 * - in an answer, that the item is not on the bill when the view does not hold it
 *   (`statedFrom` in `stated.ts`);
 * - in the answer to an open question (`statedByOpen` in `stated.ts`): what the store's list has of an
 *   item, its price, size and offer, that an item is not on the bill, that no item was taken off, and
 *   that what was taken off is back; what the total would be, which is said of a bill that has not
 *   changed; and that another item was scanned since a count or a comparison was said;
 * - that an item was removed and added again, in an answer, an alert or the status of a request. It
 *   stays true whatever the bill shows later. The quantity, size, price or discount said after it
 *   is told under the line the words are about; when none can be said, nothing is told of the item.
 *   The status of a request that was verified still tells the total then, where its words give it
 *   (`statedFrom` and `statedByStatus` in `stated.ts`).
 *
 * What the moment of `said` does not prove. The line has its words and is about to be handed to the
 * socket. The socket may still refuse it, or the send may fail, and then the caller never hears
 * it. If it is sent, it plays later, after what is still playing, and the caller may cut into it.
 * Neither the send nor a cut is told here, and the record cannot ask. The end of a line is told only
 * where the call's playback tracker reports it, which the one that a phone call has by default never
 * does. How long a line takes to say is an estimate then (`SpokenFactsDeps.speakingMs`).
 *
 * The revision of the words. The line is rendered, the questions its words answer are asked for
 * (`Utterance.states`) and `said` is called in one step, with no wait between them, inside the
 * speech queue's timer, so no register event and no change of link is delivered in between. The
 * words of every line that has `states` come from one read of the call's view in that rendering.
 * What `SaidLine.view` gives then depends on what that read gave:
 * - a view that is available, `stale` or `notLinked`: the same object, so the same revision. The
 *   query facade keeps it until an event, a snapshot or a change of link replaces it, and asks for
 *   no snapshot when such a view is read;
 * - a `gap`: the facade may ask for a snapshot again as the record reads, and get one the words did
 *   not have, at a later revision. That does no harm: the words came from a view with no facts, so
 *   `states` is empty, and no value was said that could be kept at the wrong revision. That read
 *   delivers the snapshot's notices before it returns, so `noticed` can run inside `said`.
 * In the same way, the line's own read may get a snapshot: `noticed` then runs while the line is
 * rendered, before `said`, and the words come from the view that snapshot made.
 */

/** A line as it has just been rendered to words, about to be handed to the socket. */
export interface SaidLine {
  readonly priority: SpeechPriority;
  /** The words, exactly as they are handed to the socket. Never logged. */
  readonly words: string;
  /**
   * The questions about the bill whose answers these words give, as the line tells them
   * (`Utterance.states`); never worked out from the words. They may differ from what the caller
   * asked: the price of an item that is off the bill is answered with that alone, which states its
   * quantity (`statedFrom` in `stated.ts`). Empty when the view the words came from was not
   * available, when they state no such fact, as while the prices it needs are incomplete, and for a
   * line that states one and does not say which: an empty list alone does not show which of these
   * it is. A fact marked `unnamed` is one that the words rest on and do not say: they become false
   * with it, and they are no answer to a caller who was told it before.
   */
  readonly states: readonly Question[];
  /** The call's clock as the line was rendered: no later than its send, so before its playback. */
  readonly at: number;
  /**
   * The call's view of its basket in this same moment, with its revision: the one the words of a
   * line with any `states` came from (see the header). The query facade is read only when this is
   * called, so a record that does not call it causes no read. It is for use inside `said` alone,
   * and `available` is checked first: once the `said` it was handed to has returned or thrown, it
   * reads nothing, and gives a view that is not available.
   */
  readonly view: () => BasketView;
}

/**
 * What the record gets of the call's session: it can queue a line, withdraw one that has not been
 * sent, and read whether speech is paused and whether the call is over. It is not the session: it
 * has no consent gate, no input, no turns and no end of the call, so a record can open no
 * confirmation, and nothing it does here sends or withdraws a request. Each notice comes with an
 * object of its own, and any of them serves for the whole call.
 */
export interface FactsSession {
  /**
   * The conversation's view of the speech queue, with its rules for the end of the call. Once the
   * end was asked, a line that would follow the words that end the call is dropped, with one log
   * line, and the id given for it names nothing: an answer and an alert are dropped, a safety line
   * and an outcome are handed on (`dialog/controller/watched-session.ts`, "The end of the call").
   */
  readonly speech: Pick<FlowSpeechQueue, 'say' | 'cancel'>;
  /** True while speech interpretation is paused. */
  paused(): boolean;
  /** True once the call is over. */
  readonly ended: boolean;
}

/**
 * The record of one call. No method may throw. One that throws is caught and logged with fixed
 * words, nothing of the line or the notice: it is no failed step of the call, the line is said as
 * it was rendered, and the dialogs get the notice all the same.
 */
export interface SpokenFacts {
  /**
   * One notice of the call's query facade, whose view already shows it. Called inside the facade's
   * delivery, which may be inside a step of the register: it reads, notes and queues speech, and
   * takes no other step. This is where the record gets the call's session, which it may keep, to
   * queue a line from a timer. A line it queues is its own: the conversation never places it and
   * never withdraws it, so it names no key (`dialog/controller/notice-listeners.ts`).
   */
  noticed(notice: BasketNotice, session: FactsSession): void;
  /**
   * One line rendered to words (see the header). Called inside the speech queue's send, before the
   * socket takes the line: it reads and notes. It also withdraws the correction that waits in the
   * queue, for a confirmation as well, when this line leaves nothing to correct, and otherwise may
   * withdraw it and queue it again, behind what was queued since and at the priority for speech
   * paused or not as it is then. A line it queues here is sent after this one.
   *
   * What it gives back, if anything, is called once the line was reported as finished: the caller has
   * heard it, and every line before it is over too. What they told is corrected no more then, but for
   * what was found to be false before. It is not called while the call leaves changes of the bill
   * unread: a value then goes on being corrected until the estimated end of its line.
   */
  said(line: SaidLine): (() => void) | undefined | void;
  /**
   * The call is over, also one that never started: the record stops its timers. The conversation
   * calls it once, before it closes the query facade. Nothing queued from then on is said.
   */
  stop(): void;
}

/** The words the record may say, all of them from the call's own templates. */
export interface SpokenFactsWords {
  /**
   * The answer to a question from a view, as the call gives it when the caller asks; from a view
   * that is not available, why no fact can be given. It never throws. The same facts give the same
   * words, but for whether the cashier can be asked for an offer, which is left out while a request of
   * the caller is open, as read each time it is called. So when a line stated a question, and its
   * answer now states something too (`statedFrom` in `stated.ts`) in words with another fact, the
   * earlier answer is no longer the one the bill gives. What was
   * said can still be true then: the size or the unit price of an item that has since left the bill
   * or been scanned again, and the latest changes once there is a newer one. An answer that states
   * nothing shows nothing about an earlier one. So the record compares what each answer told, not
   * the words (`told.ts`), and takes from here only the words of its corrections.
   */
  readonly answer: (view: BasketView, question: Question) => string;
  /** The feed-loss notice, in the words of the call session's own. */
  readonly feedLoss: () => string;
}

/** What the record of one call is built with. It gets no facade, so it can take no step. */
export interface SpokenFactsDeps {
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Lines carry fixed words only: never spoken text, an item or an amount. */
  readonly logger: AppLogger;
  /**
   * The call's view of its basket now, as for a line worded as it is sent. Each call reads the
   * query facade and never throws. In a gap the facade may ask for a snapshot then, and it delivers
   * the notice of one it gets before the read returns; but `noticed` runs inside a delivery, so for
   * a read there that notice comes after the current one, once the read has returned.
   */
  readonly view: () => BasketView;
  readonly words: SpokenFactsWords;
  /**
   * The coalescing key of every line about one register write to one line of the bill. An alert
   * about that write and the outcome of a request about it are queued under it, and one of them is
   * said (docs/TRD.md, section 9.2). The record does not use it: a correction under this key would
   * take the place of an alert that tells more than it does, and would be dropped for an outcome
   * that gives no total. Its correction is a line of its own, sent after those have had their turn,
   * that leaves out what they told. Only an alert held back as speech is paused is said after it,
   * once speech is on again (`record.ts`).
   */
  readonly lineChangeKey: (lineId: LineId, version: Version) => string;
  /**
   * The estimated time it takes to say these words, in milliseconds, worked out from their text
   * alone and erring long. It is no evidence of playback.
   */
  readonly speakingMs: (words: string) => number;
}

/** Builds the record of one call. Building it reads nothing, starts no timer and says nothing. */
export type CreateSpokenFacts = (deps: SpokenFactsDeps) => SpokenFacts;
