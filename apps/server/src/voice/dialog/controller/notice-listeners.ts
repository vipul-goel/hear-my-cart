import type { BasketNotice } from '../../../services/facade.js';
import type { FlowSession } from '../../session/types.js';

/*
 * The route from the notices of a call's query facade (`QueryFacade.onNotice`, `BasketNotice`) to
 * the parts of the call that may speak about them (docs/TRD.md, section 10; docs/EDGE_CASES.md,
 * EC-FRESH-01 and EC-FRESH-07). No listener is built yet: the conversation is built with none
 * (`index.ts`, `conversationParts`), so no notice is said through this route today; the feed-loss
 * notice and the correction of a value that was stale when it was said are not built. The
 * conversation (`conversation.ts`, "Notices") subscribes once, as the call starts, and hands every
 * notice to every listener it was built with, in the order they were given, with the view of the
 * call's session that it hands every dialog (`watched-session.ts`): each notice in the order the
 * query facade delivers it, from the start of the call until it is over, in whatever context the
 * call is. The query facade never nests its deliveries: a notice raised while listeners run is
 * delivered after the current one. The route itself says nothing, and nothing is handed on before
 * the call has started or once it is over.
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
}
