import type { BasketNotice } from '../../../services/facade.js';
import type { FactsSession, SaidLine, SpokenFacts } from '../../session/facts/types.js';
import type { FlowSayOptions, FlowSession, Utterance, UtteranceId } from '../../session/types.js';

/*
 * The route from the notices of a call's query facade (`QueryFacade.onNotice`, `BasketNotice`) to
 * the parts of the call that may speak about them (docs/TRD.md, section 10; docs/EDGE_CASES.md,
 * EC-FRESH-01 and EC-FRESH-07). One listener is plugged in: the call's record of spoken facts
 * (`index.ts`, `conversationParts`; `session/facts/types.ts`). It says the feed-loss notice when the
 * register's source turns stale, and one correction of a value that was stale as it was said. The
 * conversation (`conversation.ts`, "Notices") subscribes once, as the call starts, and hands every
 * notice to every listener it was built with, in the order they were given, with the view of the
 * call's session that it hands every dialog (`watched-session.ts`): each notice in the order the
 * query facade delivers it, from the start of the call until it is over, in whatever context the
 * call is. The query facade never nests its deliveries: a notice raised while listeners run is
 * delivered after the current one. The route itself says nothing, and nothing is handed on before
 * the call has started or once it is over.
 *
 * A listener may also take the lines the call says (`said`), and hear that the call is over
 * (`stop`): the record does both. They are part of the one list of listeners, so that whatever
 * plugs in the record plugs in all of it.
 *
 * A listener is called inside the query facade's delivery, which may run inside a register step
 * (`services/facade.ts`). So it only reads, the view and the session, and queues speech through the
 * session it is handed; any step through a facade is put off with a timer of delay zero on the
 * call's scheduler. It must not throw. One that throws is logged with fixed words, nothing of the
 * notice, and the listeners after it still get the notice.
 *
 * The lines a listener queues are its own: the conversation never places them and never withdraws
 * them, also when the notice is delivered by a read of the view inside a step of a dialog. So a
 * listener queues no line that names a key: such a line would still be said once the call has left
 * the place where the key does what the line says (`conversation.ts`, "Lines that name keys").
 * Once the end of the call has been asked, the view drops each line that the speech queue would
 * send after the words that end the call, with one log line; and once the queue has sent the end,
 * it drops every later line itself, with no trace (`watched-session.ts`, "The end of the call").
 */

/** A part of the call that hears the notices of the call's query facade (see the header). */
export interface NoticeListener {
  /**
   * One notice, with the conversation's view of the call's session. Called inside the query
   * facade's delivery: it reads and queues speech only, names no key in what it queues, and puts
   * off any step through a facade. Must not throw.
   */
  noticed(notice: BasketNotice, session: FlowSession): void;
  /**
   * Optional. One line queued through the view of the session, each time it is rendered to words,
   * before the socket takes them (`SpokenFacts.said`, which says what this does and does not
   * prove). Called inside the speech queue's send, for a listener with the method alone, from the
   * start of the call until it is over. Must not throw: one that throws is logged with fixed words,
   * nothing of the line, and the line is said as it was rendered.
   *
   * A listener that gives back a function has it called when the line is reported as finished, while
   * the call reads every item and every change of the bill by itself. It must not throw either.
   */
  said?(line: SaidLine): (() => void) | undefined | void;
  /**
   * Optional. The call is over, also one that never started: nothing is told after this. Called
   * once, after the subscription to the notices has ended and before the query facade is closed.
   * Must not throw: one that throws is logged with fixed words.
   */
  stop?(): void;
}

/** What the record of spoken facts gets of the session: speech, and no way to anything else. */
function factsSession(session: FlowSession): FactsSession {
  return Object.freeze({
    speech: Object.freeze({
      say: (utterance: Utterance, options?: FlowSayOptions): UtteranceId =>
        options === undefined
          ? session.speech.say(utterance)
          : session.speech.say(utterance, options),
      cancel: (id: UtteranceId): boolean => session.speech.cancel(id),
    }),
    paused: (): boolean => session.paused(),
    get ended(): boolean {
      return session.ended;
    },
  });
}

/**
 * The call's record of spoken facts as a notice listener. Each notice is handed on with the part of
 * the session a record may use (`FactsSession`), made here, so that the record is handed no consent
 * gate, no input and no end of the call.
 */
export function recordListener(record: SpokenFacts): NoticeListener {
  return Object.freeze({
    noticed: (notice: BasketNotice, session: FlowSession): void => {
      record.noticed(notice, factsSession(session));
    },
    said: (line: SaidLine) => record.said(line),
    stop: (): void => {
      record.stop();
    },
  });
}
