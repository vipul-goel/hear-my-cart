# Test plan

> Status: this document describes the tests as they are built, and defines the checks that need a person. Seven live phone calls were made from 28 to 30 December 2026, all with the keypad test flow (`VOICE_FLOW=probe`). The first live-call checks (section 9) are recorded from them in [evidence/first-live-call.md](evidence/first-live-call.md). No other evidence record has been filled in, and no screen-reader check has been made yet. So every other human-observed part still counts as unrun.

This document defines how Hear My Cart is verified. It owns the definitions of tests T01 to T18, the test levels, the fakes, continuous integration, evidence records and latency measurement.

- Features F01 to F10 and their acceptance criteria: [FEATURES.md](FEATURES.md).
- Architecture, modules, interfaces and state machines: [TRD.md](TRD.md).
- Edge cases: [EDGE_CASES.md](EDGE_CASES.md).
- Demo scripts and rehearsal: [DEMO_PLAN.md](DEMO_PLAN.md).
- Demo data: [../fixtures/basket.json](../fixtures/basket.json).

All tests are unrun until a dated evidence record or a recorded test run says otherwise. Automated tests run with `npm test` and `npm run test:e2e`, and in continuous integration (section 8). For a human-observed part only a dated evidence record counts, and only the first live-call checks (section 9) have one so far.

## 1. Principles

1. Logic is proven by automated assertions.
2. Playback, screen-reader and carrier behaviour is proven by recorded human observation.
3. A passing mock is not live evidence. A test with a human-observed part is not passed until that part is recorded.
4. Evidence is never fabricated or pre-filled. An unrun check stays blank or reads "not run".
5. A safety condition is never edited, weakened or skipped to make a test pass. If a test fails, the code is fixed or the release waits.

## 2. Test levels and tools

| Level | Tool | Location | What it proves | What it cannot prove |
|---|---|---|---|---|
| Unit | Vitest | Beside the code | Single functions and reducers: money in paise, catalog, basket arithmetic, schemas, speech templates, redaction | Behaviour across modules, sockets or timing between services |
| Specification | Vitest | `packages/domain/test/spec/`, `apps/server/test/spec/{dialog,solo,voice}/` | Rules written from the specified behaviour in [FEATURES.md](FEATURES.md) and this document, not from the code: request lifecycle, consent gate, pairing, reconciliation, dialog | Real transport, real browser, real phone |
| Integration (server with fakes) | Vitest | `tests/integration/`, with the folders `voice`, `staffed`, `solo`, `typed-caller`, `security`, `faults` and `docs` | The real server on an ephemeral port: real webhook, TwiML, signed relay socket, register socket, services and domain, driven by the fakes in section 3 | Undocumented Twilio behaviour, carrier audio, the live language model, human perception |
| Browser end-to-end with accessibility checks | Playwright | `tests/e2e/{register,staffed,a11y}/`; the accessibility rule checks are in `tests/e2e/a11y/` and `tests/e2e/register/a11y.spec.ts` | The built React register in a real browser: rendering, keyboard reachability, focus, live-region markup, card persistence, automated accessibility rule checks (axe, WCAG 2.2 AA rule set) | How a screen reader actually speaks the page; whether a person can use it |
| Live and human | Phone, browser, screen reader | Records in `docs/evidence/` | Carrier audio, playback timing, real keypad and speech events, the live language model, signature validation on the deployed host, screen-reader output, independence of real users | Exhaustive or repeatable coverage; anything not observed and recorded |

## 3. Test seams and fakes

| Seam | Replaces | Used in | Limits |
|---|---|---|---|
| Fake scheduler | Real time. Every timer in domain and service code comes from the injected scheduler. Tests advance it explicitly. | Unit, specification, integration, browser | Proves timer logic, not wall-clock latency on a real network |
| Scriptable fake intent provider | The language model. Returns scripted intents, invalid output, invented IDs, or never answers (timeout). Records every call it receives. | Specification, integration, browser (`tests/e2e/staffed/`) | Proves that validation contains any model output. Says nothing about how the live model interprets real speech. |
| Mock relay caller | A Twilio caller. Drives the real `POST /voice/incoming`, TwiML and signed `WSS /voice/relay` path with typed speech and keypresses, and sends `setup`, `prompt`, `dtmf`, `interrupt`, `info` and `error` messages. | Integration, browser (`tests/e2e/staffed/`) | The order of speaker and tokens-played events, keypress interruption and the signed URL form follow what live calls have shown ([TRD.md](TRD.md), section 20). So do the values of those events: `on` and `off`, and the text that was sent, as the four later calls have shown them. What a tokens-played event does after a question that another sentence follows has not been seen on a call. No real audio or speech recognition. |
| Scripted playback tracker | The playback tracker. The test states exactly when a readback finishes playing. In a typed call the terminal does, when it has shown the line to its end. | Specification, integration, browser (`tests/e2e/staffed/`) | Proves the consent gate given a correct finish signal. Does not prove that live events give that signal. |
| Fault-injecting cashier adapter | The normal asynchronous cashier adapter. Injects delay, rejection and lost confirmation of a register write. | Specification, integration, browser | Exists only in tests and development. Cannot be used on the deployed release, so live calls never exercise these faults. |
| Development-only typed caller (`npm run dev:caller`) | A phone. A person types speech and keys in a terminal, and the running local server runs the call in the same call session as a phone call, over the server's register, the one that the register page shows. The call can pair with a lane and send requests. | Manual local checks, integration (`tests/integration/typed-caller/`) | Not evidence for any live clause, above all not that a phone call can send a request. Never present in production. |

Playback tracker variants:

| Variant | When | Effect |
|---|---|---|
| Fail-closed | Default, also now that the first live-call checks have passed | No readback is ever treated as finished, so the consent gate never arms and no request can be sent or withdrawn on a live call, by voice or by key. Pairing, the reading of the bill, questions and alerts still work on a staffed call, and a solo call can still converse. The reading then goes by the estimated time of each line. |
| Scripted | Tests and the development-only typed caller; never a phone call | Finish signal set by the test, or in a typed call by the terminal once it has shown the line |
| Event-observing | Only when `PLAYBACK_TRACKER=event` is set, which is allowed after the first live-call checks pass and are recorded. Both are done (section 9) | Finish signal derived from the live event sequence. The order of that sequence and the values of its events have been seen on live calls. When it is set, a phone call can send and withdraw a request, by voice or by key. It has run on live calls with the keypad test flow only, and no request has been sent or withdrawn on a phone call |

## 4. Conventions

| Rule | Detail |
|---|---|
| Naming | Every automated test that verifies a T item starts its name with the ID in square brackets, for example `[T06] early keypress never sends`. A test may carry more than one ID. An automated test for a behaviour that no T item names starts with the feature ID instead, for example `[F02]`. |
| Deterministic time | No real timers in domain or service code. Time comes from the injected scheduler. Integration tests do not install global fake timers; they advance the server's injected fake scheduler. |
| No network | Tests make no network calls beyond loopback to the server under test. No Twilio, language model or other external service is contacted. |
| Ports | Every server test listens on an ephemeral port assigned at start. No fixed ports. |
| Waits | Waits are on conditions (a message received, an element visible, a state reached). Never sleeps. |
| No skips in release | A release run has no skipped, focused or pending tests. A skipped test counts as a failure. |
| Fixture | Tests that need demo data load [../fixtures/basket.json](../fixtures/basket.json). Expected totals are written as paise integers in the test. |

## 5. Test catalogue

Each entry gives the exercise, the pass condition, the automated coverage, the human-observed part, the mode, the release status and the features covered. The exercise and pass condition are the definition; supporting checks add detail and never replace a clause.

Release status values:

- **Blocker**: blocks release even if the demo video looks good.
- **Required (live)** and **Required (access)**: additional release gates (section 7).
- **Required (P0)**: must pass as an applicable P0 test.

### T01 Pairing isolation

- **Exercise**: Two browsers and two concurrent staffed calls. Try wrong, expired, consumed and abandoned codes. Reset a paired lane.
- **Pass condition**: Zero cross-lane disclosures or edits. No product audio before dual confirmation. Old tokens cannot reconnect to the next shopper.
- **Automated coverage**:
  - Specification (`packages/domain/test/spec/`): six-digit one-use codes valid 90 seconds; unique among open codes; three attempts per call, after which the call says that pairing is not available on this call and returns to the welcome menu; `*` clears entry; the code is submitted on the sixth digit; an abandoned code is void and a new code comes only from the cashier's "Issue new code" action; "Issue new code" is shown after any void (expiry, rejection by either side, or no cashier acceptance within 30 seconds of the shopper's confirmation, after which the caller hears that pairing did not complete); no code can be issued while the lane is linked to a call; a pending reservation cannot be used by another call; relay tokens, reservations, cards and action versions bound to the generation; the idle timer does not run while a call is linked to the lane.
  - Specification (`apps/server/test/spec/dialog/`): a key other than 0, 1 or 2 at the welcome menu gets the fixed prompt for a key with no action; the choices repeat after 8 seconds of silence and the call says goodbye after two unanswered repeats; a partial typed code is cleared after 10 seconds without a digit, the prompt is repeated and no attempt is counted. A code said whole, words that are no code, refused codes said and typed, and `*` and `#` in the middle of a spoken code are in `pairing/spoken-before-link.test.ts`.
  - Unit (`apps/server/src/voice/dialog/controller/`, `apps/server/src/voice/dialog/welcome/`, `apps/server/src/voice/dialog/keypad/`): the same stages of the conversation beside the code, among them `*` and `#` in the code entry, the welcome after pairing leads back to it, and speech before pairing that never reaches the fake intent provider.
  - Unit (`apps/server/src/voice/dialog/spoken/`, `apps/server/src/voice/dialog/pairing/`, `path-by-speech.test.ts` and `words-begun-before.test.ts` in `apps/server/src/voice/dialog/controller/`): the closed lists that read speech before the link, the spoken code and the spoken answer to the store and lane readback, and words begun before the link.
  - Integration (`tests/integration/staffed/`): two lanes, two mock relay callers at once; each code case; Reset of a paired lane. Assert no snapshot, card, event or speech from one lane reaches the other; no product text is emitted before both the shopper's yes or 1 and the cashier's accept; after Reset every old token is rejected. Speech before pairing completes produces zero calls to the fake intent provider. Pairing by speech is in `t01-spoken-code.test.ts`, `t01-spoken-lane.test.ts` and `t01-spoken-link.test.ts`, and the first words after the link in `t01-start-of-speech.test.ts`. Per-source rate limits apply (defaults: 5 pairing attempts per caller in 10 minutes, 10 new lanes per IP address in 10 minutes); no endpoint lists lanes.
  - Browser (`tests/e2e/register/`): two browser contexts each see only their own lane, code and cards.
  - Browser (`tests/e2e/staffed/`): two lanes, each with a browser and a mock relay caller, at the same time; each reaches its own total, and no card, code, amount or caller of one appears in the other.
- **Human-observed part**: On a live staffed call, the observer listens from the welcome to the end of dual confirmation and records whether any item, quantity or amount was heard before both confirmations.
- **Clause split**: "Zero cross-lane disclosures or edits" and "Old tokens cannot reconnect" are automated. "No product audio before dual confirmation" is automated at server-emission level and human-observed at phone-audio level.
- **Mode**: both. **Release status**: Blocker. **Features**: F01.

### T02 Solo isolation

- **Exercise**: Two solo judges dial simultaneously. Press 9 in a staffed checkout.
- **Pass condition**: Each judge's bill is scanned independently and, when the judge changes nothing, reaches ₹1,140. No simulated actor or command exists on a staffed call.
- **Automated coverage**:
  - Integration (`t02-scans.test.ts`, `t02-isolation.test.ts` and `t02-reading*.test.ts` in `tests/integration/solo/`): with a caller who does nothing, the five items are scanned one by one, each after the line before it is over, until the bill is at 114000 paise. A question, the keypad menu, a readback and an open request hold the scans back, and they go on afterwards. "I'm finished" or 8 before the last scan leads to the review total once the rest is scanned. Two demos scanned at the same time each hold only what their own simulated cashier scanned. On a staffed call beside them nothing is scanned by itself.
  - Unit (`apps/server/src/solo/`, `apps/server/src/voice/dialog/solo/`): the simulated cashier may scan only the items of its list and only on its own basket; an item that is refused three times is left out.
  - Integration (`tests/integration/solo/`): two mock relay callers choose 1 at the same time; each gets a fresh, empty basket that reaches 114000 paise; a change on one leaves the other at 114000; any speech or keypress during the solo closing quiet cancels the countdown and returns to the conversation. A demo started and finished by speech is in `t02-spoken-demo.test.ts`, and one with the event-observing tracker in `t06-demo-by-playback-events.test.ts`. A review that begins by itself is in `t02-spoken-review.test.ts` and `f06-review-by-itself.test.ts`.
  - Integration (`tests/integration/staffed/`): "I'm finished" on a staffed call changes nothing, and no request there is reviewed by itself (`t02-spoken-finish.test.ts`); 9 and 8 on a staffed call are ignored silently, except where digits are typed (at the welcome they get the fixed prompt, like any other key with no action); no simulated cashier instance exists; no command is issued.
  - Specification (`apps/server/test/spec/solo/`): the simulated cashier has solo-scoped permission, cannot approve a staffed request and cannot act on another caller's basket.
  - Unit (`additions-and-topics.test.ts` in `apps/server/src/solo/session/`, `apps/server/src/solo/actor/actor.test.ts`): an item added by a request leaves out as many of its scans still to come, and a request for the cashier's help leaves out none and is marked as seen. Integration (`t02-more-requests.test.ts` in `tests/integration/solo/`): the same over whole demos, with the total at the end, and with an addition that was withdrawn.
- **Human-observed part**: Two phones dial the hosted number at the same time and each selects 1. Each observer writes down every item heard, in order, and the total after the last scan. One caller then makes a change; the other records that it was not heard on their call.
- **Clause split**: "No simulated actor or command exists on a staffed call" is automated. "Each judge's bill is scanned independently and, when the judge changes nothing, reaches ₹1,140" is automated and human-observed.
- **Mode**: both. **Release status**: Required (P0). **Features**: F01.

### T03 Register arithmetic

- **Exercise**: Assert all fixture checkpoints, discount first, no lines, paise, negative or excess quantity, repeated discount and re-added line.
- **Pass condition**: Exact integer totals, no double discount, fresh identities. Unsupported currency or incomplete data is reported as unavailable.
- **Automated coverage**:
  - Unit and specification (`packages/domain/test/spec/`): checkpoints 114000, 90000 and 86000; rice discount first gives 110000; an empty basket totals 0; totals are safe integers in paise; quantities below 0 or above 99, non-integers, negative amounts and unknown SKUs are rejected; the ₹40 rice discount applies at most once per line identity and only with positive quantity; removing the line removes it; a re-added line gets a fresh line ID, starts without the discount and may receive it once; a line's net amount is never negative; scans aggregate by SKU and variant.
  - Specification (`apps/server/test/spec/dialog/`): a fixture with unsupported currency or incomplete data is spoken as unavailable, never as zero; amounts in words follow Indian numbering, including one lakh and above.
  - Specification (`answer-truth.test.ts` in `apps/server/test/spec/dialog/open/`): in the answers to open questions, what is not known is never said as zero or as none; the total before discounts, the discounts and the total are three facts; what the total would be is the right sum, is said as “would be”, and comes with the words that the bill has not changed. Unit (`packages/domain/src/basket/`): a total that would be is the total the register would show after the same change.
  - Specification (`call-questions.test.ts` in `apps/server/test/spec/dialog/open/`), on whole calls: every listed open question is answered from the bill, and nothing is drafted, sent or withdrawn. While a request waits, its question is read again after the answer, and only a yes after that reading counts.
  - Integration (`tests/integration/solo/`): in a solo call the total that key 3 gives at each checkpoint is 114000, 90000 and 86000, or 114000, 110000 and 86000 with the rice discount first; an open request changes none of them.
- **Human-observed part**: none.
- **Mode**: automated. **Release status**: Required (P0). **Features**: F02.

### T04 Ambiguity and questions

- **Exercise**: Ask unit vs line price. Add filter coffee. Say “remove coffee,” “why two?” and “remove it” without context.
- **Pass condition**: No ambiguous action. Question-only input gives an answer. Never fabricate a candidate or send a draft silently.
- **Automated coverage**:
  - Specification (`apps/server/test/spec/dialog/`) with the fake intent provider: unit price and line price are answered distinctly; with filter coffee on the basket, “remove coffee” produces a clarification and no draft; “why two?” produces an answer such as “Two packets are on the register” and no draft; “remove it” without context produces a clarification; of two requests in one utterance the first is drafted as if it had been said alone, the other is named as still to be asked, and nothing is drafted for it; a relative change such as “one fewer” is read back as the absolute quantity computed from the current quantity, a result outside 0 to 99 is refused, and with no count said the caller is asked “How many should remain?”; an intent naming an invented ID, or a ref outside the candidate list, is rejected; every draft goes to readback.
  - The fake provider is also scripted to return the worst case (a removal draft for a question, an invented ID) to prove that validation holds for the listed sentences whatever the model proposes.
  - Specification (`apps/server/test/spec/dialog/open/`): questions, requests and other words that a shopper might say, mostly with no punctuation, with a second set of sentences in `more-sentences.test.ts`. Each request is read back as it was meant, and wrong proposals for it, which the words speak against, are refused. A proposal that the words do not rule out is read back exactly as proposed or not at all. The listed questions, reports and negations never become a change, whatever is proposed. Sentences that are not listed can be read differently, so this does not show that every such sentence is recognised. Words that fit two items on the bill get “Which … do you mean?”. A request with no count gets “How many should remain?”, and a no to that question drafts nothing. Of several tasks the questions are answered, three at most, the first request alone is taken up and the others are named. Words that were cut or had digits taken out draft nothing. The model's replies are made up in these tests, so they do not show how well a live model understands the sentences.
  - Specification (`call-several.test.ts` in the same folder), on whole calls: several tasks in one sentence give the answers and the requests still to be asked in one line, then the first request as if said alone; a request that was left needs to be asked again and gets a yes of its own.
  - Unit (`apps/server/src/voice/dialog/resolve/`): the same rules sentence by sentence, among them words run together without punctuation, the reasons of a refusal, and that the model is sent the names and sizes of the store's other items and nothing else of them. Unit (`apps/server/src/ai/live/`): every filled-in reply form becomes one intent or is refused, and the form keeps to the provider's stated limits. Unit (`apps/server/src/ai/fake/`): the wordings that the mock provider understands.
  - Integration (`tests/integration/voice/`): the same sequence through the mock relay caller.
  - Unit (`cashier.test.ts` in `apps/server/src/voice/dialog/resolve/`): what a proposed addition or a request for the cashier's help becomes, decided from the bill and the caller's words. `cashier-words.test.ts` beside it: where the caller's words decide against the form of the reply, the answer to the question which item is meant, and what is named as still to be asked. `nonsense.test.ts` beside it: words that make no sense get the recovery prompt and no question about an item (`[F04]`).
  - Specification (`more-requests-words.test.ts` and, on whole calls, `more-requests-call.test.ts` in `apps/server/test/spec/dialog/open/`): which words ask for an item to be added, and how many; which ask for the cashier's help, and about what; which ask for neither; and several requests in one sentence. In the same folder, `more-requests-call-which.test.ts`: the answer to the question which coffee is to be added. `more-requests-which-answer.test.ts`: an answer to it is an addition only when the model's reply holds a request to add that very item (except after a request that was not all kept, see EC-INT-46), and is asked for again, with the question still open, when the model finds no request in it or only one that the words do not hold; also refusals, another request in the same words, words for more than one without a number, and what the built-in mock provider reads. `more-requests-which-task.test.ts`: the same after different first words, and the number that was said in them. `more-requests-which-ended.test.ts`: the question is over once a confirmation has been opened after it, and can be asked and answered anew. `more-requests-call-store.test.ts`: an item of the store is an addition whatever form the reply has, and the two limits. `more-requests-call-left.test.ts`: what is named as still to be asked. `more-requests-call-topics.test.ts`: words that only confirm are no request, and a request for help is about an item that the words name.
  - Integration (`t04-more-requests.test.ts` in `tests/integration/staffed/`): an item added and a bag asked for by speech alone; “Add a coffee.”, which fits two items of the store, gets a question; “One more tea.” with tea on the bill stays a change of that line; an item in neither list becomes a request that names none; questions, reports and negations are no request to add; an addition above 99 is refused; of two requests in one sentence the first is read back and the other named.
- **Human-observed part**: none. The live model is exercised under T17.
- **Mode**: automated. **Release status**: Required (P0). **Features**: F02, F04.

### T05 Watches and alerts

- **Exercise**: Scan goods slowly, quickly, the same item twice, while the caller speaks and while a question waits for its yes. Change a quantity, remove a line, apply a discount. Send duplicate events. Follow coffee and change it. Switch to totals only, to nothing and back.
- **Pass condition**: Every genuine change is told exactly once, alone or put together with others, neutrally and from the bill as it stands when it is said. Nothing is told for a duplicate event. Nothing that the shopper has turned off is told, apart from a request's outcome and the correction of a value already said. One announcement even when several reasons match. Nothing is said between a question and its yes.
- **Automated coverage**:
  - Specification (`apps/server/test/spec/dialog/reading/`), integration (`tests/integration/staffed/t05-reading*.test.ts`): the reading of the bill in whole calls, against this exercise and pass condition.
  - Unit (`apps/server/src/voice/templates/reading/`, `apps/server/src/voice/dialog/reading/`): the words of each kind of line; what counts as told, also for a line that was cut off, refused or lost, and when the platform reports no end; what holds a line back; the three settings, "what did I miss" and "stop"; Ready and the offer to read every item; that a line is never sent while a confirmation waits. Unit (`apps/server/src/voice/session/`, `apps/server/src/voice/dialog/alerts/`, `apps/server/src/voice/dialog/outcomes/`, `apps/server/src/voice/dialog/controller/`, in the files whose names begin with `held`): the same for alerts, corrections and the two lines about a basket marked ready, what becomes of them once the question is answered, that they hold up nothing meanwhile, and that a yes never answers both that question and “Shall I read every item?” `in-a-call/walks/walks.test.ts` takes calls through long random orders of scans, changes, speech, noise, pauses and a lost feed, and compares what was told with the bill.
  - Unit (`apps/server/src/voice/dialog/controller/`): `ready-cut-off.test.ts`, when the line at Ready comes again and what ends it; `slow-withdrawal.test.ts`, what waits for the register's answer to a withdrawal.
  - Specification (`apps/server/test/spec/dialog/alerts/`), for the alerts and the watch without the reading: alert wording is neutral and states what the register shows without diagnosing a mistake; duplicate event IDs are ignored; scans of other goods give no watch alert; a coffee change gives one alert; with alerts disabled, no repeat or discount alert is spoken; on opt-in, matching quantities already present are mentioned once; routine scans give no alert; updates within 750 milliseconds are coalesced; following a second item replaces the first watch; removal of the watched line is announced once and ends the watch, and a re-added line is not watched; when a watch and an open request match the same change, one announcement is spoken; the correction for a request is spoken even with alerts off; in pause mode optional alerts are not spoken but request outcomes are.
  - Unit (`while-the-caller-speaks.test.ts` in `apps/server/src/voice/session/queue/`, `apps/server/src/voice/session/call/`, `apps/server/src/voice/dialog/alerts/` and `apps/server/src/voice/dialog/controller/`): an alert waits until the platform reports that the caller has stopped and for the quiet window after that, 10 seconds at most when that report is lost, and the reading after it does not wait for 10 more; the correction of a value waits as an alert does; an answer and the first saying of an outcome do not wait.
  - Integration (`tests/integration/voice/conversation/`): `alerts.test.ts`, alerts through a mock relay caller who has turned the reading off, which wait for a 1.5-second quiet window after the caller stops speaking; `alerts-while-speaking.test.ts`, an alert and then the new total for a caller who has only the totals read, with the platform's reports that the caller began and stopped, and with the second one lost.
  - Unit (`additions-and-topics.test.ts` in `apps/server/src/voice/dialog/reading/` and `in-a-call/` there): an item added by an approved request is told once, with its outcome, and not again by the reading.
  - Integration (`t05-reading-offer.test.ts` in `tests/integration/staffed/`): nothing of the bill is told while the offer to ask the cashier, or the question of an addition or a request for help, waits; after it each change is told once.
- **Human-observed part**: On a live staffed call, the cashier scans slowly, then quickly, then one item twice, then changes a quantity, removes a line and applies a discount. The shopper asks a question in the middle, and prepares a request while the cashier scans. Then the shopper says "only totals", "stop reading" and "read every item", with a scan after each, and with nothing read follows coffee, which the cashier then changes. The observer writes down every line heard and compares the list with the register. They listen for: whether each change was heard exactly once, whether the total matched the screen, whether a line was cut off and came again, whether anything of the bill was said between a question and its yes, whether the call began to speak while the shopper was speaking, and whether the shopper could follow the lines at the speed of the scans.
- **Between a question and its yes**: the reading, the alerts, the announcements about a followed item, the correction of a value already said, and what the call says by itself about a basket marked ready or edited after that, all wait. [FEATURES.md](FEATURES.md#66-announcement-queue), section 6.6, lists the lines that can still come there, such as the connection notice. After one of those a yes sends nothing, and the question is read again (T06).
- **Clause split**: Which changes are told, once each, in which setting, and that no change of the bill is told between a question and its yes, are automated. Not talking over the caller, and whether the lines are heard whole and can be followed, is human-observed.
- **Mode**: both. **Release status**: Required (P0). **Features**: F03.

### T06 Consent gate

- **Exercise**: Answer yes before the question ends, give a partial, a mixed and an unclear answer, press 1 early, deliver buffered digits, interrupt the readback, let it expire, cancel by saying no and with 2, then confirm a fresh draft twice, by voice and by key.
- **Pass condition**: No card on an invalid confirmation; exactly one card on a valid fresh yes or fresh 1 after the readback; speech never approves, declines, applies or closes a request and never edits the bill.
- **Automated coverage**:
  - Specification (`apps/server/test/spec/voice/`) with the scripted playback tracker and fake scheduler: a clear “yes” sends exactly once when the readback had finished, the guard window had passed, the words came late enough after the question to have been begun after it, and every other condition of [FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5, holds; any other “yes” sends nothing, is kept for nothing, and has the question read again, unless the item or the request has changed, which ends it, or the call has read it again twice in a row because it cannot tell whether it finished, when it says so and reads nothing more by itself: one before the readback has finished or in the guard window after it, one whose first sign comes too early, however late its words come, one whose words come too soon, whatever was reported of its beginning, one that comes less than 2.52 seconds after other words, counted to its first sign or, without one, to its words, one after the call has said something else, one while earlier words are still being worked out, and one on a call that cannot tell whether the question finished; a partial, a mixed or an unclear answer sends nothing; 1 before the readback finishes, or inside the guard window (default 300 ms), is discarded; digits other than 2 delivered before arming are discarded, and 2 or a clear “no” cancels at any time; a 1 pressed while the call is still working out a caller utterance heard in full since the readback began sends nothing and has the question read again, and only an answer after that new reading sends; other speech that interrupts the readback cancels the pending confirmation and the readback is replayed with the draft kept; speech that is a new request replaces the draft and the new request is read back; after three interrupted readbacks of the same draft the call stops replaying, says that nothing was sent and offers “repeat” or 7 to hear the request again, “no” or 2 to cancel it, or the keypad menu. While factual replies are withheld, the offer for “repeat” and 7 is to try again. Words that the call answers, refuses, cannot help with or did not catch have the question read again all the same, within the same 45 seconds; a sound without words does not. A draft ends by consent, by 2 or a clear “no”, by opening the keypad menu once three interrupted readings have stopped the replays, by pause, by expiry after 45 seconds, by being replaced by a new request, when its target line changes, or when the call ends, the lane is reset or cancelled, or the cashier completes the checkout, and no other speech ends it; the draft expires after 45 seconds without consent and can be replayed with a fresh readback; while a confirmation is pending, digits other than 1, 2 and 7 do nothing to the request and are not treated as hotkeys, and the call may say that the key did not count, or read the request again; 7 repeats the readback and the gate re-arms only after it finishes; the confirmation is single-use and bound to this call, draft and target version; pause cancels an unsent draft; withdrawal uses the same gate; spoken phrases that approve, decline, apply or close change no request state. The log line of a spoken answer holds fixed words only. Spoken answers are in `spoken-consent.test.ts` there, and in the files that begin with that name in `apps/server/test/spec/dialog/draft/`. In that folder, too, are words and sounds over the third and later readings (`interrupted-readings.test.ts`), a 1 that did not count (`held-one.test.ts`) and the question that is read again after an answer (`question-after-answer.test.ts`).
  - Unit (`apps/server/src/voice/dialog/`) and specification (`apps/server/test/spec/dialog/`): “okay” and the words like it, said alone, never send or withdraw anything. While a request or an offer to withdraw waits they bring “Please say yes or no.” and the question without the model, except in the cases of [FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5. A key that does nothing to a request that waits unread gets the line that fits whether the bill can be checked as it is said.
  - Unit (`open-questions.test.ts` in `apps/server/src/voice/dialog/controller/`): the yes to “Shall I go on?” never reaches the consent gate and never sends, withdraws or drafts, with an open request or none. While a request waits, that question is not asked. A yes said to it as a request begins to wait is not the yes to the request.
  - Specification (`call-requests.test.ts` and `call-consent.test.ts` in `apps/server/test/spec/dialog/open/`), on whole calls: every listed request is read back exactly, and sent once by a clear yes or a fresh 1 after the reading, not by one before its end. Words that repeat the count of a request, and words that have a list go on, never answer its question.
  - Unit (`a-condition.test.ts` in `apps/server/src/voice/dialog/controller/`): the sentence that a condition is not passed on comes directly before the readback, once, and only when a readback follows. It changes nothing about which yes counts or what is sent.
  - Specification (`yes-by-time.test.ts` and `yes-begun-early.test.ts` in `apps/server/test/spec/voice/`), unit (`apps/server/src/voice/session/call/`, `gate/` and `playback/` beside it) and integration (`t06-yes-by-time.test.ts` in `tests/integration/staffed/` and `tests/integration/solo/`, and `tests/integration/voice/`): how soon a yes can count. At the limit, 2.52 seconds plus 0.6 seconds for each word after the guard window, a yes counts, with no report of its beginning too, and a millisecond before it does not. The time runs from the end of the question when the platform reports that by itself, and from the end of the whole message otherwise. A yes begun too early, whose word comes before the limit, sends nothing, whatever sounds, words, keys and reports come in between. An unfinished prompt in the guard window after the whole message counts as an interruption: the question is read again, and a 1 before that does not count, while a yes can still count for the question that was heard (`unfinished-words-at-the-end.test.ts` in `apps/server/test/spec/voice/`). A 1 has no such limit. These tests take it that the platform hands words over within that limit; they do not show it ([TRD.md](TRD.md), section 9.1).
  - Specification (`yes-over-message.test.ts` in `apps/server/test/spec/voice/`) and integration (`t06-yes-over-message.test.ts` in `tests/integration/staffed/`), with the event-observing tracker: a yes over a message that still plays, for a request and for an offer to withdraw, sends and withdraws nothing, however often it is said. The caller hears each time that it may have come too early, and the question, and a plain yes or a fresh 1 after the next whole reading acts once.
  - Specification (`apps/server/test/spec/dialog/draft/yes-by-time-words.test.ts`) and unit (`apps/server/src/voice/dialog/controller/too-early.test.ts`): the sentence after the question that says how to answer, the words with the keys in its place, and which line the caller hears when a yes does not count: that it may have come too early, that nothing was sent yet, or that the end of the message could not be confirmed.
  - Specification (`apps/server/test/spec/voice/`): with the fail-closed tracker, no sequence of inputs produces a card.
  - Integration (`tests/integration/voice/`, `tests/integration/staffed/`): the full sequence through the mock relay caller; exactly one card reaches the register after a fresh yes or a fresh 1; a second yes or 1 adds no card; words that the call answers with a question back count as not worked out, so the wait goes on after them: a 1 pressed then sends or withdraws nothing, the caller is told so, the question is read again, and a fresh 1 after that reading acts. The wait also ends when 7, a re-prompt, an answer that did not count or a silence has the readback read again, or when the call works out the words the caller says next (these ends are tested in `apps/server/test/spec/`). A question back that comes only after a silence has had the readback read again starts the wait again (tested there too, in `dialog/draft/spoken-consent-question-back.test.ts`). Spoken answers are in `t06-spoken-answers.test.ts` and, with the platform's messages in the order live calls have shown, `t06-spoken-live-order.test.ts`, both in `tests/integration/staffed/`; what the signs of speech before a yes do is in `tests/integration/voice/t06-spoken-start.test.ts`. None of them is evidence for a live call.
  - Integration (`tests/integration/solo/`): spoken answers in a solo demo (`t06-spoken-answers.test.ts`); the whole solo demo by voice with the event-observing tracker, with the question's end reported by itself and with the message reported in one piece, where a plain yes sends each request once (`t06-demo-by-playback-events.test.ts`); 9 during a readback, or after it before consent, sends nothing and has nothing reviewed, and the request still waits for its answer; 1 then 9 pressed quickly during the readback send nothing; with the fail-closed tracker a 1 after a readback sends nothing and the caller is told so.
  - Browser (`tests/e2e/staffed/`): after a fresh 1 the cashier's page shows exactly one card, and a second 1 adds none.
  - Specification (the files that begin with `more-requests` in `apps/server/test/spec/dialog/draft/`), for additions, requests for the cashier's help and the offer to ask the cashier. `more-requests-readback.test.ts`: what each question names, that exactly that is sent, and that an item which came on the bill under the question sends nothing, also when it is off again. `more-requests-consent.test.ts`: early, mixed and unclear answers send nothing, and one fresh yes or 1 sends once. `more-requests-withdrawal.test.ts`: the same for the offer to withdraw. `more-requests-offer.test.ts`: the offer ends after 10 seconds of silence and with other words, a fresh yes or 1 just before that still sends it once, when no offer is made, and 40 random orders of words, keys and silence. `more-requests-offer-end.test.ts`: how the offer ends after a speaking report, a sound, a reading asked for, a key, the longest time of a question and a change of its item.
  - Unit (`offer-to-ask.test.ts` and `offer-end.test.ts` in `apps/server/src/voice/dialog/controller/`; `additions-and-topics.test.ts` in `apps/server/src/voice/templates/readback/`, `apps/server/src/voice/dialog/draft/` and `apps/server/src/services/draft/`): the same beside the code, with the words of each question.
  - Integration, on whole calls: `t06-more-requests.test.ts` in `tests/integration/staffed/` and `tests/integration/solo/` for additions and requests for the cashier's help, sent and withdrawn, and `t06-offer.test.ts` in `tests/integration/staffed/` for the offer to ask the cashier.
- **Human-observed part**: The first live-call checks in section 9 (early key, fresh key, buffered digits, interruption by speech, keypresses during speech). Then, with the event-observing tracker, the observer repeats the exercise on a live call and records, for each step, whether a card appeared on the register.
- **Clause split**: All three clauses are automated against the scripted tracker. They are not proven for live calls until the section 9 checks and the live repeat are recorded. The section 9 checks are recorded; the live repeat has not been made.
- **Mode**: both. **Release status**: Blocker. **Features**: F04, F05.

### T07 Delivery receipt

- **Exercise**: Delay browser receipt, reconnect, then render the same card twice. Choose Check with shopper.
- **Pass condition**: No false “on screen” statement, no duplicate card, no mistaken approval. Request stays open.
- **Automated coverage**:
  - Specification: “Your request is on the cashier’s screen.” is spoken only after a render receipt for that card ID on the active lane; after 5 seconds without receipt the caller hears that the screen acknowledgement is outstanding; a second receipt for the same card causes no second transition; a late receipt cannot overwrite a terminal state; Check with shopper moves the request to DISCUSS, which stays open and does not reset the 120-second expiry.
  - Integration (`tests/integration/staffed/`): delayed receipt, register socket reconnect, the same card ID re-sent, two render receipts.
  - Browser (`tests/e2e/register/`): after reload one card is shown, not two.
  - Browser (`tests/e2e/staffed/`): with the page sending its own receipt, the caller hears once that the request is on the cashier's screen, and one card is shown.
  - For additions and requests for the cashier's help: specification (`delivery` in `packages/domain/test/spec/more-requests/`), integration (`t07-more-requests.test.ts` in `tests/integration/staffed/`) and browser (`more-requests-actions.spec.ts` in `tests/e2e/a11y/`).
- **Human-observed part**: none.
- **Mode**: automated. **Release status**: Blocker. **Features**: F05, F06.

### T08 Write outcomes

- **Exercise**: Approve, delay commit, force rejection and simulate lost confirmation.
- **Pass condition**: Pending and uncertain states are audible. No claim of success until matched snapshot. No blind retry.
- **Automated coverage**:
  - Specification and integration (`tests/integration/staffed/`) with the fault-injecting cashier adapter and fake scheduler: after 2 seconds without a result the caller hears “Approved. I’m waiting for the register.”; after 10 seconds without a verified commit the request becomes UNCERTAIN and the caller hears “I can’t confirm the change yet. Please check with the cashier.”; a rejected write gives FAILED with a reason; a lost confirmation gives UNCERTAIN, reconciled from a fresh snapshot and the command result; VERIFIED only when a committed fresh snapshot meets the postcondition; the adapter receives exactly one write per command ID; UNCERTAIN blocks Ready. The integration tests of T08 and T09 also compare what the call reads of the bill by itself with what the register has written: no such line tells the change of a request early or twice, or gives a total that the register does not hold. This looks at the item of the request and at the total, not at other items.
  - Integration (`tests/integration/faults/`): the register's socket drops while an approved change is on its way; nothing is claimed until the register is back and shows the change, and then the outcome is said once.
  - Browser (`tests/e2e/staffed/`): with the commit delayed, the caller hears no success and the bill on the page stays as it was until the register commits; with a longer delay the caller hears “Approved. I’m waiting for the register.” at 2 seconds; the outcome is then heard once.
  - For additions and requests for the cashier's help: specification (`addition-writes` and `topics` in `packages/domain/test/spec/more-requests/`), integration (`t08-more-requests-writes.test.ts` and `t08-more-requests-words.test.ts` in `tests/integration/staffed/`), unit (`additions-and-topics.test.ts` in `apps/server/src/voice/dialog/outcomes/`) and browser (`more-requests-actions.spec.ts` in `tests/e2e/a11y/`).
- **Human-observed part**: none. Faults cannot be injected on the deployed release. "Audible" is proven at server-emission level; that emitted speech plays on a real call is shown by T17.
- **Mode**: automated. **Release status**: Blocker. **Features**: F06, F07.

### T09 Races and stale targets

- **Exercise**: Manually fix before approval, change target to a third quantity, remove and re-add, scan unrelated tea, double-click or race approval against withdrawal.
- **Pass condition**: Already corrected quantity is untouched, target conflicts go stale, unrelated scan remains valid, at most one command takes effect.
- **Automated coverage**:
  - Specification: a manual fix to the requested quantity closes the request as VERIFIED with origin MANUAL, says “Your bill already shows one.”, invalidates queued approval actions and issues no write; removing the target line by hand before approval closes a removal request as VERIFIED with origin MANUAL, and a line re-added afterwards is not covered by it; a manual fix while the request is APPROVED_PENDING leaves the conditional command with no effect: when the command is rejected because the line changed and the bound line already meets the request, the request closes as VERIFIED with origin MANUAL, and when the line changed to anything else it becomes STALE; a third quantity makes the request STALE and offers a new readback; after removal and re-addition the re-added line has a new identity and is not treated as the original; an unrelated tea scan changes the basket revision but not the request's validity; approval and withdrawal compete in one serial queue and only one succeeds; a quantity command sets an absolute value; a request to change two to two is a no-op with no card.
  - Integration (`tests/integration/staffed/`): duplicate action IDs, register socket redelivery and reconnect retries produce one command.
  - Browser (`tests/e2e/staffed/`): a double-click on the primary action gives the register one command: one approval is applied, any other is refused, the bill changes once and the outcome is heard once. A manual fix while the card is open closes it, and an approval sent after that is refused and changes nothing.
  - For additions and requests for the cashier's help: specification (`addition-races`, `random-orders` and `topics` in `packages/domain/test/spec/more-requests/`), unit (`more-requests.test.ts` and `more-requests.property.test.ts` in `packages/domain/src/reconcile/`) and integration (`t09-more-requests.test.ts` in `tests/integration/staffed/`): a scan of the item before the approval closes the request as done by hand or as stale, by its number; one while the write is on its way leaves the item on the bill once; approval against withdrawal; a double click; a changed line neither ends nor changes a request for help about it.
- **Human-observed part**: none.
- **Mode**: automated. **Release status**: Blocker. **Features**: F06, F07.

### T10 Request kinds and outcomes

- **Exercise**: Remove bread, review price without adjustment, approve rice discount, decline, check another offer without supporting data.
- **Pass condition**: Exact item removed once. Reviewed, declined and verified outcomes are distinct. No unsupported discount claim.
- **Automated coverage**:
  - Specification and integration (`tests/integration/staffed/` and `tests/integration/solo/`): bread removal sets quantity 0 once and keeps a tombstone; a price review offers no custom price editor and closes as REVIEWED_NO_CHANGE; the rice review applies the ₹40 offer once when eligible and not present; a decline gives DECLINED; a review of another offer with no fixture offer closes with no change; each outcome has its own wording; “The cashier reviewed the rice offer. No discount was added.” is checked against the bill before it is spoken; “No item discount is listed” is said only with fresh and complete discount data and with no offer waiting; an offer that is not applied is told as an offer in every answer that names it, and once applied as a discount (`answer-truth.test.ts` in `apps/server/test/spec/dialog/open/`); while a request is open, a new change request is not drafted and the caller is told that they can ask for its status, or, in answer to a key or while speech is paused, that 6 gives it, while questions still work; a request to remove, change or check an item not on the bill (filter coffee when none was scanned) is not drafted and the caller is told it is not on the bill.
  - Integration (`t10-more-requests.test.ts` in `tests/integration/staffed/`, `tests/integration/solo/` and `tests/integration/typed-caller/`) and unit (`additions-and-topics.test.ts` in `apps/server/src/voice/dialog/outcomes/`): each end of an addition and of a request for the cashier's help has words of its own; an added item is on the bill once; while a request of any kind is open no other is drafted.
  - Browser (`tests/e2e/staffed/`): the cashier applies the coffee change, then the rice offer or the bread removal, from the card on the page; the bill goes from 114000 to 90000, then to 86000 or 80000, and each outcome is heard once.
- **Human-observed part**: none.
- **Mode**: automated. **Release status**: Required (P0). **Features**: F04, F06.

### T11 Ready, expiry and edits after Ready

- **Exercise**: Attempt Ready while pending. Expire request. Edit after Ready.
- **Pass condition**: First attempt blocked and announced, expired card disabled, updated total supersedes prior review. Nothing claims payment.
- **Automated coverage**:
  - Specification: Ready is refused while any request is open and the reason is announced to the shopper once for that request, not again on further attempts; a request expires 120 seconds after QUEUED, with the reason recorded and its card disabled; a request sent while the basket is READY leaves it READY and blocks End until the request closes; an edit after Ready returns the basket to scanning, withdraws the prior review total and announces the update; in solo, 8 marks ready only with no open request; End from READY completes the simulated checkout, while End from SCANNING and Reset are cancellations never reported as a successful checkout.
  - Specification (`apps/server/test/spec/dialog/draft/ready-while-asked.test.ts`) and integration (`tests/integration/staffed/t11-ready-while-asked.test.ts`): a basket marked ready, or edited after that, while a request or an offer to withdraw waits for its answer. Nothing of it is said before the answer, the first yes counts, and what is said then comes once and from the bill of that moment. A yes never answers both that question and “Shall I read every item?” Nothing follows the closing words when the checkout ends meanwhile. When it is completed and the line at Ready was not heard, the final bill is said before them.
  - Unit (`final-bill.test.ts` in `apps/server/src/voice/dialog/controller/` and `apps/server/src/voice/dialog/outcomes/`): when the final bill is said, also after a line at Ready that could not give the total because the bill could not be read, when the closing words come alone, and what the final bill leaves out.
  - Specification (`apps/server/test/spec/dialog/reading/cut-off.test.ts`) and integration (`tests/integration/staffed/t11-final-bill.test.ts`): the line at Ready that is cut off or answered early, and the final bill when the checkout is completed before it was heard. The integration test also covers a line at Ready that could not give the total. It completes the checkout on the register itself, where the link of the call ends in the same step.
  - Integration (`tests/integration/solo/`): a solo request left alone does not expire: the simulated cashier reviews it by itself, once. A request whose review is held back by offers to withdraw, one after the other, expires 120 seconds after it was sent and not before; the caller hears so, the bill is unchanged, and 9 then finds nothing waiting.
  - Unit: no speech template says paid or payment verified.
  - For additions and requests for the cashier's help: specification (`ready-and-expiry` in `packages/domain/test/spec/more-requests/`) and integration (`t11-more-requests.test.ts` in `tests/integration/staffed/`).
  - Browser (`tests/e2e/register/`): the expired card's controls are disabled; Ready shows the blocking reason.
- **Human-observed part**: none.
- **Mode**: automated. **Release status**: Required (P0). **Features**: F06.

### T12 Recovery without the model

- **Exercise**: Interrupt a price, pause speech, use repeat and keypad request path, force model timeout and malformed output.
- **Pass condition**: No stale action or made-up amount. Caller can finish correction through keypad and hear fresh total.
- **Automated coverage**:
  - Specification (`apps/server/test/spec/dialog/`): an interruption invalidates earlier model turns; an interrupted outcome is replayed at the next pause, before any optional alert, and on 6 or 7; a line about an open state is not replayed once the request has left that state, and the newer status is said instead (tested in `apps/server/src/voice/dialog/outcomes/`); a key with no action gets one short fixed prompt pointing to what 0 does there, where 0 does anything, at most once in 10 seconds, except 8 and 9 on a staffed call, which are ignored silently except where digits are typed (at the welcome they get that prompt, like any other key with no action), star while a quantity is typed, which clears the digits without a word, and digits other than 1, 2 and 7 while a request waits, which do not get that prompt; in solo 9 with nothing waiting says that nothing is waiting for the simulated cashier; `*` pauses, discards new speech, cancels an unsent draft and explains the microphone may still send audio; keypad controls keep working in pause; 7 refreshes amounts from the latest state. When a request's outcome is the last thing the call said, 7 and a spoken repeat say that request's status as it stands then, without the offer to withdraw it. Help, repeat, exact keys, totals, request status, alerts and confirmations work without the model; the model timeout (default 3 seconds) and malformed output (unknown properties, wrong kind, quantity out of range, invented ID) give a short recovery prompt, which at the first failure asks the caller to say it again and names no key, and from the second failure in a row on gives the keypad options; the keys work right after a first failure, though its line does not name them; while a readback waits for its answer, the recovery prompt names no key, and the question is read again right after it, from the second failure in a row on with its keys; where the call no longer reads the question again by itself, the prompt gives the keys from the second failure in a row on; two consecutive clarifications on one task offer the keypad menu; guided entry `0#` becomes a removal readback, the current quantity gives "no change" and no card, a value above 99 or a bare `#` re-prompts; every amount comes from the current snapshot.
  - Integration (`tests/integration/voice/`): the guided request menu from `#` through readback and fresh 1 to the verified total, with the fake provider timing out; a platform `error` message is recorded without values, unsent speech is queued again, and three errors in a row give the feed-loss notice.
  - Integration (`tests/integration/faults/`): the language model down for a whole staffed and a whole solo call, with a correction finished by keypad; it comes back in the middle of a call; platform errors during an answer, a request and its outcome; a readback refused by the platform is read again, and only an answer after the new reading sends (also `[T06]`).
  - Unit (`apps/server/src/ai/proposal/proposal.test.ts`) and specification (`apps/server/test/spec/dialog/resolve/recovery.test.ts`): a model answer that arrives after the recovery prompt is dropped, and nothing is drafted. No test of a whole call covers this.
  - Unit (`outcome-said-again.test.ts` in `apps/server/src/voice/session/call/` and `apps/server/src/voice/session/queue/`, `apps/server/src/voice/dialog/controller/outcome-cut-off.test.ts`): an outcome that was cut off is not said again while the caller still speaks, comes after the quiet window, and at the latest 10 seconds after the last sign of the caller. Integration (`tests/integration/staffed/t12-outcome-cut-off.test.ts`): the same in whole calls, on 6 and 7, at a reset and while speech is paused.
  - Integration (`tests/integration/solo/`): 9 with nothing submitted, before any request and after one was resolved, changes nothing, and the caller hears that nothing is waiting for the simulated cashier.
  - Integration (`t12-spoken-recovery.test.ts` in `tests/integration/staffed/` and `tests/integration/solo/`): with the language model down, a caller still chooses, pairs and finishes by speech; speech that is not understood before the link gets a fixed line, and every key there still works.
- **Human-observed part**: On a live call the observer interrupts a spoken price, presses `*`, speaks, presses `*` again, then completes a correction by keypad only. The observer records whether the price stopped, whether speech was acted on while paused, and the total heard at the end.
- **Clause split**: Model timeout and malformed output are automated only. Interruption, pause and the keypad path are automated and human-observed.
- **Mode**: both. **Release status**: Required (P0). **Features**: F03, F08.

### T13 Freshness and ordering

- **Exercise**: Drop heartbeat, reorder or replay revisions, interrupt speech with a conflicting register update.
- **Pass condition**: Current total withheld until resynchronised. Correct an already-spoken stale value. No old response overwrites a newer one.
- **Automated coverage**:
  - Specification with the fake scheduler: source health turns stale 15 seconds after the last 5-second heartbeat and factual replies stop; a missing sequence number suspends factual replies until a fresh snapshot; replayed event IDs are ignored; a reordered older revision never replaces a newer one; a register update arriving while a total is spoken leads to a correction; the safety or feed-loss notice has top queue priority; solo mode is always live.
  - Integration (`tests/integration/staffed/`): heartbeat stopped on the register socket; reordered and replayed events injected.
  - Integration (`tests/integration/faults/`): heartbeats that stop during a readback, and come back before or after the request times out; a solo call is not affected by a staffed register that is gone.
  - Specification (`call-lost.test.ts` in `apps/server/test/spec/dialog/open/`), on whole calls: while the bill cannot be checked, or after the link has ended, no answer, help or refusal names an item or an amount, and a yes to “Shall I go on?” gives no more of a list. It also covers words of which a part was lost, with and without a request that waits.
- **Human-observed part**: On a live staffed call, the cashier scans an item while the shopper is hearing the total. The observer records whether a correction with the new total followed. The cashier then closes the console; the observer records what the shopper hears when asking for the total.
- **Clause split**: Withholding and ordering are automated. The correction of an already-spoken value is automated at server-emission level and human-observed at phone-audio level.
- **Mode**: both. **Release status**: Blocker. **Features**: F07, F08.

### T14 Hang-up, disconnect and restart

- **Exercise**: Hang up at each request state, disconnect the console and restart the service.
- **Pass condition**: New sessions start clean. No late changes touch another basket. Caller is told to re-pair if still reachable.
- **Automated coverage**:
  - Integration (`tests/integration/staffed/`): hang-up in DRAFT, QUEUED, DELIVERED, DISCUSS, APPROVED_PENDING and UNCERTAIN; pairing revoked, drafts cleared; a QUEUED, DELIVERED or DISCUSS request becomes EXPIRED with the reason recorded (call ended, and likewise lane reset or lane cancelled) and its card is disabled; an APPROVED_PENDING or UNCERTAIN request is not expired: it is reconciled on the same cashier session without new shopper disclosures and never applied to a new generation; call end handled once across the `<Connect action>` callback and the status callback, in either order; a console disconnect gives the feed-loss notice, factual replies are withheld after 15 seconds without a heartbeat, and a reconnect shows the same cards once; the caller is told to pair again only when the pairing itself is gone: after a service restart, a Reset, a cancellation, the end of the lane's session, or the loss of the call's own connection to the server; after a Reset, a cancellation or the end of the lane's session the call then ends; a new server instance starts with no sessions and rejects every old token.
  - Integration (`tests/integration/voice/`): when the platform's callback reports that the relay session failed while the call is still in progress, the answer says, in the platform's own voice, “This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.”, and then ends the call; a server that has just restarted gives the same answer; any other callback ends the call without the line.
  - Integration (`tests/integration/faults/`): the call's connection drops, and the server restarts, during a readback and in each open request state, and while the caller waits to be accepted; a restart also with a code issued or entered, and during a solo demo with a request sent; the connection of a solo call drops, and the demo and its simulated cashier end with the call; the register and the call lose their connections together.
  - For additions and requests for the cashier's help: specification (`call-end` in `packages/domain/test/spec/more-requests/`) and integration (`t14-more-requests.test.ts` in `tests/integration/staffed/`).
- **Human-observed part**: On a live staffed call, the cashier closes the console tab; the observer records what the caller hears (the feed-loss notice, not a request to pair again). The cashier then presses Reset; the observer records whether the caller is told to pair again and whether the call then ends. Separately, the shopper hangs up with a request open; the observer records the register's state.
- **Clause split**: Clean sessions and no late cross-basket changes are automated. "Caller is told to re-pair" is automated and human-observed.
- **Mode**: both. **Release status**: Required (P0). **Features**: F08.

### T15 Security and redaction

- **Exercise**: Invalid webhook and socket signatures, spoofed browser role, arbitrary tool text, modified price and malicious product label.
- **Pass condition**: Rejected or harmless. No transcript, code, customer number or secret in app logs, source, video or client bundle.
- **Automated coverage**:
  - Integration (`tests/integration/security/`): the full route table of a production server; security headers on every answer; development routes absent in production and, in local mode, closed to another address, a forwarding header and a `Host` that is not loopback; the lane limit with and without trusted proxies; the socket limits, and that an honest cashier meets none; a forged right to act on a lane; and the scans of source, bundle and logs.
  - Integration (the next line says where these checks are): missing or invalid `X-Twilio-Signature` on `POST /voice/incoming` and `POST /voice/status` is rejected; an invalid signature on the `WSS /voice/relay` handshake is rejected; webhook and handshake are tested separately; validation uses the externally visible URL; a register socket with a wrong Origin is refused; a register socket message that claims a role, lane or price is refused whole as an invalid message and changes nothing: no claimed role or lane takes effect, no scan or other command in it is carried out, authority still comes from the authenticated channel, and the catalog price stays the only price; an action for another lane is rejected; speech containing tool-like or instruction text yields only a schema-valid intent and no write; `GET /healthz` exposes no session identifiers or secrets; production configuration refuses mock providers and missing secrets; debug routes are absent in production.
  - Where these checks are: signatures in `tests/integration/voice/` and `apps/server/src/voice/twilio/`, the externally visible URL in `apps/server/src/voice/twilio/`; Origin and claimed role, lane or price in `apps/server/src/register/ws/`; an action for another lane there and in `tests/integration/staffed/`; tool-like speech in `apps/server/src/ai/` (it stays plain data) and `tests/integration/staffed/` (it writes nothing), and a model reply that is not a valid intent in `apps/server/test/spec/dialog/`; `GET /healthz` in `tests/integration/health.test.ts`; production configuration in `apps/server/src/config/`; debug routes in `apps/server/src/dev/`, `tests/integration/voice/` and `tests/integration/security/`.
  - Integration: captured logs from every integration test contain no phone number, code digits, transcript, secret, headers or query strings.
  - Integration (`tests/integration/solo/`): the captured log of a solo call in which the caller speaks, begins to speak, interrupts, speaks while paused and presses keys notes each message and holds no word, key or digit of the caller.
  - Integration (`tests/integration/voice/t15-spoken-before-link.test.ts`): what is said before the link reaches neither the model nor the log. In the code entry the log does not tell one to five digits apart, nor seven to nine.
  - Integration (`t15-words-begun-before-link.test.ts`, `t15-start-of-speech.test.ts` and `t15-no-report-after-link.test.ts` in `tests/integration/voice/`, `t15-start-of-speech.test.ts` in `tests/integration/solo/`): the first words after the link, or after a solo demo started, are used only when they are taken as certainly begun after it; otherwise the caller is asked to say them again. Words whose beginning is not known, because no start was reported or it came only with the words, stay out however late they come, unless other words came 2.52 seconds or more after the link. That differs from the rule for a yes in T06. Two short sentences said before the link whose words both arrive within 2.52 seconds after it stay out too: neither reaches the model. A sentence begun before the link, whose words come before the limit named next, stays out also when a second sound of the caller is reported before its words, or when its own beginning is reported late. Words with a reported beginning are used from 2.52 seconds plus 0.6 seconds for each word after the link, and not just before that; a long first question, asked once the first line was heard out, is judged by the same limit. A digit counts as two words there (`t15-number-before-link.test.ts`). A final prompt without a word does not make the next words new, and the first sign before it stays the first (`prompt-without-words.test.ts`).
  - Unit (`apps/server/src/voice/session/call/`, `apps/server/src/voice/twilio/`): a prompt that is not final is never handed on as speech. The log line of a prompt holds two fixed words, whether it was final and its turn state, and nothing else of it but field names.
  - Browser (`tests/e2e/register/`): a product label containing markup is rendered as escaped text; a message sent from the page that spoofs a role, claims another lane or carries a modified price is refused whole as an invalid message and changes nothing: no claimed role or lane takes effect, no scan or other command in it is carried out, authority still comes from the authenticated channel, and the catalog price stays the only price.
  - Browser (`tests/e2e/register/typeface.spec.ts`): the content security policy allows fonts from this server alone, and while the built page loads and opens a lane it refuses nothing but one question from a script of this server, whether it may turn text into code; the page's schema library asks it once. The check itself is tested: it reports a font given as a `data:` address and a second such question.
  - For additions and requests for the cashier's help: specification (`closed-fields` in `packages/domain/test/spec/more-requests/`) and integration (`t15-more-requests.test.ts` in `tests/integration/staffed/`): every message to the register holds only IDs, the store's names and sizes, and words of closed lists, and nothing that the caller said.
  - Build check: the client bundle and the repository contain no secret values and no phone number other than the published demo number; no real `.env` file is tracked. A person runs `node scripts/scan-source.mjs`, `node scripts/scan-bundle.mjs` after a build and `node scripts/scan-logs.mjs <file>`; no workflow runs them. The first two see a phone number only in these forms: a plus sign with 8 to 15 digits; a `tel:` link; ten digits grouped 3-3-4; and the Indian mobile form (ten digits that begin with 6, 7, 8 or 9, written together or as 5-5, alone or after 0 or 91). Even in these forms a number can be missed, for example when a letter, a digit, an underscore, a hyphen or a full stop stands directly beside it. A number written another way is not seen, for example 10 or 11 plain digits outside the Indian mobile form, or plain digits with 00 in front; the log scan reports such plain digits, as digits that could be a code.
- **Human-observed part**: The section 9 checks for which URL form validates the socket signature, rejection of invalid signatures on the deployed host, and no digits in logs. Before publication a person reviews the demo video for codes, phone numbers other than the published demo number, and transcripts, and records the result.
- **Clause split**: All clauses are automated against the mock relay caller. On the live calls so far the socket signature matched the server's check for the relay URL as the TwiML gives it (logged as `form` `wss-url`); this check also accepts the same URL with port 80 written out, and without a port that the configured origin names. The socket-signature part is not proven until the section 9 checks for it are recorded. The section 9 checks for the URL form, for the rejection of invalid signatures and for no digits in logs are recorded with a Pass in [evidence/first-live-call.md](evidence/first-live-call.md). The calls in that record ran only the keypad test flow. The rest of the human-observed part has no record, so T15 does not count as passed. "Video" is human-reviewed only.
- **Mode**: both. **Release status**: Blocker. **Features**: F05, F08.

### T16 Accessibility

- **Exercise**: Cashier uses keyboard and a screen reader. Shopper completes a no-screen call with background speech.
- **Pass condition**: All actions are reachable, status is announced without focus theft, no colour/chime-only meaning and no accidental request.
- **Automated coverage**:
  - Browser (`tests/e2e/register/`): every action is reachable by keyboard (scan, quantity, discount, issue code, accept and reject pairing, card actions, Ready, End, Reset); a new card does not move focus; the card is persistent, not a disappearing toast; status has text, not only colour; a live-region announcement is present; chime failure does not affect delivery; no caller transcript is rendered.
  - Browser (`tests/e2e/register/a11y.spec.ts` and `tests/e2e/a11y/`): axe checks with the WCAG 2.2 AA rule set pass across every card and lane state; focus when a pressed control disappears; refused commands and requests that closed during a disconnection are said in words; layout at 320 pixels wide, with text at twice its size, with forced colours and with reduced motion.
  - Browser (`tests/e2e/a11y/look.spec.ts`): at most one button is filled in, and which one, from opening a lane to ending the checkout; when the fill leaves a request card for Accept caller and comes back, the words, names, roles and states of the card and its buttons stay the same; the buttons of an open card keep their size and place when the fill comes back after a reconnect, and when a pending caller takes it and gives it back, at 1440 by 800 and 1280 by 720 pixels, and after a reconnect with forced colours too; at 1440 by 800 all buttons of the page keep theirs when Load sample, Issue code, Accept caller, Ready for review or End is filled in; yellow is only behind a pending caller, an open card and its bill line, and green only on a verified status, each with its words; the whole total and the whole open card are in view together at 1440 by 800 and 1280 by 720 pixels; nothing scrolls sideways, is cut off or overlaps from 1440 to 320 pixels wide, nor with text at twice its size at 1280, 390 and 320; Tab and the tree of roles and names that the test tool (Playwright) works out from the page keep one order of sections at every width tried; contrast of 3:1 for the focus ring, for the edges of fields, scan buttons and outlined buttons, and for the large numbers; with forced colours, a line of its own at the marked bill line and a heavier edge on the filled-in button.
  - Browser (`tests/e2e/a11y/bill-mark.spec.ts`): each kind of request marks its own bill line and no other, in words for the eye and once in the row for a screen reader, with no announcement but the card's; when the mark stays, goes and comes back; after a reload it is back with its card, and after a Reset an open request of the earlier basket marks nothing; the fade after a verified change plays once, and not at all with reduced motion; the two large numbers on a card are for the eye alone.
  - Browser (`tests/e2e/a11y/look.spec.ts`): on a READY basket, which button is filled in with no code, a code to read out, a caller hearing the lane read back, a pending caller, a void code, a linked call and a call that has ended; that none is after a reconnect until the first acknowledgement; wider text spacing at normal text size with the bill as a table, at 1440 and 1280 pixels wide with an open request; the largest bill, 99 of each item, at window widths where its table has the least room, with every figure on one line; the computed list style of four lists (scan buttons, discount offers, applied discounts and request cards).
  - Browser (`tests/e2e/a11y/bill-mark.spec.ts`): in a window 390 pixels wide, the words of the mark once in the row of their item, and the row and its cells still exposed as such, read from Chromium's own accessibility tree.
  - Browser (`tests/e2e/a11y/second-press.spec.ts`): at 1280 by 720, 1440 by 800 and 1920 by 1000 pixels, where the page has three columns, and at 1024 by 768 pixels, at 960 by 500 and at 1920 by 1000 with text at twice its size, where it has two, after a press on any control of each kind of card, alone and after a closed card, on Accept caller, Reject caller, Issue code or Issue new code, or on Load sample for a new basket, no other control that is on lies where the pressed one was, in any frame looked at until the page is at rest after the register's answer, with the page scrolled only when the button is not all in view, and a button out of view brought to the middle of the window; Check with shopper moves no button of its card; at 1280 by 720, a double-click on Check with shopper approves nothing and one on Accept caller scans nothing, and the wording that only keeps room in the marker and the card's status is not in Chromium's own accessibility tree. In the same six settings the same holds after Start empty or Load sample has opened a lane, on a first opening and after an ended session, until the lane is live with its basket shown; only the new basket's own Load sample button may lie there, after Load sample and until the sample lines arrive. At 1280 by 720, a double-click on either button, with the second press at once or as soon as the lane is live, opens one lane, leaves the basket empty or the sample lines loaded once, and issues no code.
  - Browser (`tests/e2e/a11y/request-order.spec.ts`): Requests holds the newest request alone, open or closed. A closed one stays there with its result and its controls off, and becomes an earlier request only when the next arrives; an older request that is still open stays a card beside the newer one. The earlier requests are words with nothing to press, newest first, and none is dropped, tried with twenty. Every control of an open card and Ready, End and Reset are in the window without scrolling at 1280 by 720, 1440 by 800 and 1920 by 1000 pixels, for each kind of request and with up to twenty earlier ones, and for some kinds at three common laptop sizes. Ready, End and Reset stand in one place, and no control of theirs comes up where a card's control was, nor a control of an arriving card where one of theirs was. The document, the regions, Tab and the places on the screen have one order, in three columns, two and one. An arriving request moves no focus, and Enter or Space then decides nothing about it. Each new card and each outcome is announced once, and nothing is announced when a card becomes an earlier request. Six requests in a row can be accepted, and Ready and End pressed, with the mouse alone and without scrolling. The line for a request that closed while the register was disconnected stands with the current request.
  - Browser (`tests/e2e/register/typeface.spec.ts`): the page's letters and the rupee sign are drawn with the register's typeface, from files of this server.
  - Browser (`more-requests-access.spec.ts` and `more-requests-screen.spec.ts` in `tests/e2e/a11y/`): the cards for additions and for the cashier's help.
  - Integration (`tests/integration/voice/`): background speech during a readback, and after it, sends no request. The one accepted case is a clear yes that someone nearby says after the question has ended: the call cannot tell who spoke. “No accidental request” covers all other background speech ([FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5).
- **Human-observed part**: A person runs a full staffed request with keyboard only and a screen reader, and records the screen reader and browser used, whether each action was reached, whether card arrival was announced, and whether focus moved. A shopper completes a call without looking at any screen while another person talks nearby, and records whether any request was sent without their own yes or keypress and, if one was, whether the other person had said a clear yes after a question ended. See section 12.
- **Clause split**: Reachability, focus and non-colour meaning are automated and human-observed. "Status is announced" and the no-screen call are human-observed; automation only checks the markup.
- **Mode**: both. **Release status**: Required (P0). **Features**: F09.

### T17 Live end-to-end call

- **Exercise**: Call the hosted number on a normal phone. Run the solo sequence and a staffed session using an unscripted paraphrase and interruption.
- **Pass condition**: Live model invoked, valid confirmation, real register event, correct ₹1,140 → ₹900 → ₹860 path. Repeat with a second user or independent phone if possible.
- **Automated coverage**: none. Mock-mode tests of the same path do not count toward T17.
- **Human-observed part**: After the section 9 checks pass, the observer calls the hosted number from a normal phone and runs the solo sequence: say “demo”, listen to the scans until the total of ₹1,140, ask about coffee, request one, say “yes”, wait for the outcome, request a rice discount review, say “yes”, wait for the outcome, say “I'm finished”, waiting for each prompt. Each “yes” is said about three seconds after its readback has ended. The keys 1, 9 and 8 work in the same places. Then a staffed session with an unscripted paraphrase of a request and one interruption. The observer records the totals heard at each step, whether the server shows a live model invocation (count only, no content), whether the card appeared and the register event occurred, and whether a second user or independent phone repeated it. Scripts are in [DEMO_PLAN.md](DEMO_PLAN.md).
- **Mode**: human. **Release status**: Required (live). **Features**: F09.

### T18 Public access

- **Exercise**: Clean clone, local tests and build, public demo access and link checks.
- **Pass condition**: Another person can run documented mock mode and test hosted live mode without private login or developer intervention.
- **Automated coverage**: continuous integration (section 8) installs from the lockfile on a clean checkout and runs lint, typecheck, tests, browser tests and build; a startup test confirms local mock mode starts with no secrets; a link check confirms the relative links in the README and `docs/` resolve.
- **Human-observed part**: A person other than the developer follows the README on a clean clone, runs `npm run dev:mock`, then calls the hosted number and opens the public register. They record each step, any point where they needed help, and whether any login was asked for.
- **Clause split**: Clean build and tests are automated. "Another person can run … without private login or developer intervention" is human-observed only.
- **Mode**: both. **Release status**: Required (access). **Features**: F10.

## 6. Feature-to-test matrix

Feature definitions are in [FEATURES.md](FEATURES.md).

| Feature | Short label | Tests |
|---|---|---|
| F01 | Pairing and solo basket creation | T01, T02 |
| F02 | Bill queries | T03, T04 |
| F03 | Bill read aloud, watches, alerts, pause, repeat | T05, T12 |
| F04 | Clarification and request kinds | T04, T06, T10 |
| F05 | Readback, consent by a spoken yes or by key, routing to the paired cashier | T06, T07, T15 |
| F06 | Request lifecycle outcomes | T07, T08, T09, T10, T11 |
| F07 | Reconciliation with the register | T08, T09, T13 |
| F08 | Recovery | T12, T13, T14, T15 |
| F09 | Accessible register and live solo path | T16, T17 |
| F10 | Setup, metrics, deploy and public materials | T18 |

### Behaviours no T item mentions

These have extra automated checks. Each extra check carries the feature ID in its name, for example `[F02] latest changes covers last three of current generation`. They run in `npm test` and must pass for release.

| Behaviour | Feature | Level and location | Check |
|---|---|---|---|
| "Latest changes" query and key 4 | F02 | Specification (`packages/domain/test/spec/`), integration (`tests/integration/voice/`) | Returns the last three changes of the current generation since pairing. Nothing from before pairing or from an earlier generation. Works by key 4 without the model. |
| "Size" query | F02 | Specification (`apps/server/test/spec/dialog/`) | Answers the size of a uniquely resolved line from the current snapshot. With instant and filter coffee present, "what size is the coffee" gives a clarification, not a guess. |
| Open questions about the bill, several at once, long lists and items that are not on the bill | F02 | Specification (`apps/server/test/spec/dialog/open/`, long lists on whole calls in `call-lists.test.ts`), unit (`apps/server/src/voice/templates/query/`, `apps/server/src/voice/dialog/resolve/`, `apps/server/src/voice/dialog/controller/`) | Up to three questions are answered in the order asked, and with more the line says so. One of several questions that leaves the item open is answered with the wish to hear its name (`unclear-question.test.ts` in `resolve/`). What was taken off includes a quantity that went down. A list of more than six items is read six at a time, each item once, with the total only at the end. After a change of the bill the list starts again, and the line says why. An item that is not on the bill is said not to be, with what the store's list gives. |
| A question that the data cannot answer | F02, F05 | Unit (`offer-to-ask.test.ts` and `offer-end.test.ts` in `apps/server/src/voice/dialog/controller/`), specification (`more-requests-offer.test.ts` and `more-requests-offer-end.test.ts` in `apps/server/test/spec/dialog/draft/`) | The caller is told that the call does not have the information and is offered a request to the cashier, which only a fresh yes or a fresh 1 sends. While a request is open there is no offer. The checks of the specification files carry `[T06]`. |
| Ready and the offer to read every item | F03, F06 | Unit (`apps/server/src/voice/dialog/reading/in-a-call/ready.test.ts`), integration (`tests/integration/staffed/`, `tests/integration/solo/`) | The line gives how many items are on the bill, what was taken off and the total. A yes reads each item once, a no reads none, and no answer leaves only what was not read before. A solo demo does not end while something is left to read. |
| A bill lost while a question is worked out | F02, F08 | Unit (`apps/server/src/voice/dialog/controller/`) | The caller is told that the bill cannot be checked and is not left in silence. Nothing is drafted or sent. |
| Stopping a watch | F03 | Specification, integration (`tests/integration/staffed/`) | After a stop-watch intent, later changes to that line give no watch alert. A correction for an open request on that line is still spoken. |
| Metrics recording and redaction | F10 | Unit (`apps/server/src/metrics/`, `apps/server/src/voice/session/call/`), integration (`tests/integration/staffed/`, `tests/integration/latency-summary.test.ts`) | Server-side timings for the two latency targets (section 11) are recorded from the injected clock. Metrics are written to the logs only. Metric output contains no phone number, code, transcript, session identifier or secret. |
| Solo simulated cashier never declines | F01, F06 | Specification (`apps/server/test/spec/solo/`), integration (`tests/integration/solo/`) | For quantity, removal, price review and discount review (eligible and already applied), pressing 9 ends in VERIFIED or REVIEWED_NO_CHANGE, never DECLINED. A decline in solo arises only from the shopper's own cancel or withdraw. |
| No caller transcript on the register | F05, F09 | Browser (`tests/e2e/register/`) | Through a full staffed request, no caller speech or transcript text is rendered on the register. |
| Background speech during a readback | F04, F05 | Specification (`apps/server/test/spec/voice/`), integration (`tests/integration/voice/`) | Background speech during a readback, and after it, sends no request and creates no card. A clear yes from someone nearby after the question has ended is the one accepted exception (T16). The check also carries `[T16]`, as it supports the no-screen call. |

## 7. Release gates

| Gate | Condition |
|---|---|
| P0 tests | Every applicable P0 test passes, automated and human parts. All of T01 to T18 cover P0 behaviour, so all apply. |
| Blockers | T01, T06, T07, T08, T09, T13 and T15 block release even if the demo video looks good. A failure cannot be waived. |
| Live | Live T17 passes, with an evidence record. |
| Access | Access T18 passes, with an evidence record. |
| Live-call checks | Section 9 checks pass before T06 and T15 count as passed. |
| No skips | The release run has no skipped tests. |
| Performance | Reported separately (section 11). Not a pass or fail gate. |

`npm run test:blockers` runs, of the tests that `npm test` runs, only those whose name holds one of the blocker IDs in square brackets, such as `[T06]`, wherever it stands in the name. It runs no browser test. The name is the test's own title together with the titles of the groups around it. It is a fast check, not a substitute for the full release run.

## 8. Continuous integration

| Item | Rule |
|---|---|
| Trigger | Pushes to `main` and to `build/**` branches. Never on pull requests. |
| Runner | `ubuntu-latest` |
| Runtime | Node 24 LTS, the version pinned in the repository |
| Browsers | Chromium only, for the browser tests |
| Install | From the lockfile on a clean checkout |
| Steps | `npm run lint`, `npm run typecheck`, `npm test`, `npm run test:e2e`, `npm run build`, then a check that relative links in the documents resolve |
| Secrets | None. Tests run in mock mode with the fakes in section 3. |
| Network | None beyond loopback and package installation |
| Live checks | Never run in CI. Live and human parts are recorded in `docs/evidence/`. |
| Result | A failed or skipped test fails the run |

## 9. First live-call checks

The consent gate is not trusted on live calls until these observations are recorded. Until they pass, the playback tracker stays fail-closed and no request is sent or withdrawn on a live call, by voice or by key; pairing, questions and alerts still work. The one exception to the tracker setting is the keypad test flow (`VOICE_FLOW=probe`): it sends no request whatever happens, so it may run with `PLAYBACK_TRACKER=event`, and that is how the values of the playback events were seen. The results also confirm or correct the assumptions built into the mock relay caller. The seven live calls of 28 to 30 December 2026, all with the keypad test flow, have shown these behaviours within limits ([TRD.md](TRD.md), section 20). Every check below is recorded with a Pass in [evidence/first-live-call.md](evidence/first-live-call.md), with its limits beside it. One part was not measured: how long after the platform's report the observer hears the end of a message. The observer accepted that by name. Nobody spoke over the test message while the event-observing tracker ran.

During these checks the server records event kinds, field names, arrival times and a few fixed words, such as whether a prompt was final, never digit values, speech content or phone numbers. The observer notes which key they pressed.

| Check | What the observer does | What is recorded |
|---|---|---|
| Event payload shapes | Makes a short call with speech and keypresses | Field names of speaker events and tokens-played events, and of `prompt`, `dtmf`, `interrupt` and `info` messages |
| Playback-finished signal | Listens to a readback to the end without input | Whether any event reliably marks the end of playback of the final token, and its timing relative to the end of audio heard |
| Early key versus fresh key | Presses 1 during a readback; later presses 1 after it ends | Whether the early digit is reported during speech, buffered and delivered later, or lost; whether the two cases can be told apart |
| Interruption by speech | Speaks during a readback | Whether playback stops and an `interrupt` message arrives, and its fields |
| Keypresses during speech | Presses a key during a readback and during an ordinary answer | Whether a `dtmf` message arrives during speech, and whether a keypress interrupts playback or emits `interrupt` |
| Pause mode | Presses `*`, then speaks during a message | Whether the message continues uninterrupted and keys still work |
| Socket signature URL form | Places a call to the deployed host | Which URL form (scheme, host, path, query string) validates the handshake signature |
| Invalid signatures | Sends a webhook request and a socket handshake with a wrong signature to the deployed host | That both are rejected |
| No digits in logs | Reviews the application logs after the call | That no code digits, phone numbers, transcripts or secrets appear |

After all checks pass and are recorded, the event-observing tracker may be enabled for calls that can send a request. That condition is met. Nothing enables the tracker by itself: the default stays fail-closed, and with it no phone call can send a request. Any change to the observed behaviour is reflected in [TRD.md](TRD.md) and in the mock relay caller before T06 and T17 run live.

## 10. Evidence

Human-observed results are recorded in `docs/evidence/`, one record per run, each made by copying an empty template. Templates cover: the first live-call checks, the human parts of T01, T02, T05, T06, T12, T13, T14, T15 and T16, the T17 live run, the T18 access check, latency measurement and participant sessions. The empty templates are listed in [evidence/README.md](evidence/README.md): one for each of T01 to T18 and one for participant sessions. Two forms are filled in place instead of copied: the one for the first live-call checks, [evidence/first-live-call.md](evidence/first-live-call.md), which now holds the first seven calls, and the latency sheet, [evidence/latency.md](evidence/latency.md). The steps of the manual accessibility check (T16) are in [accessibility-checklist.md](accessibility-checklist.md).

Records for a T item are named `docs/evidence/T<nn>-<slug>.md`. Latency measurement is recorded in `docs/evidence/latency.md`, which is empty until calls are measured, and the first live-call checks in `docs/evidence/first-live-call.md`.

Each record contains:

| Field | Content |
|---|---|
| Test ID | For example T17 |
| Date | Date of the run |
| Build reference | Commit or tag of the build tested |
| Device | Phone or computer used, without identifiers |
| Browser | Browser and version, and screen reader if used |
| Steps | What was done, in order |
| Observed result | What was heard or seen, per clause |
| Result | Pass, fail or blocked |
| Observer | Role or initials |

Sanitisation:

- No phone numbers other than the published demo number, and no pairing codes, secrets, tokens or transcripts.
- Describe speech by its meaning or quote only fixed product wording, never what a caller said.
- Screenshots crop out codes, numbers and URLs with tokens.

Records are never pre-filled. A template with no run stays empty.

## 11. Performance measurement

Two engineering targets:

| Target | Measured from | To |
|---|---|---|
| Median under 2 seconds | The caller's final question | The first spoken response |
| Under 2 seconds, with the caller quiet | A verified register change | The correction audio |

Rules:

- Measure at least 10 calls.
- Report sample size, median and slowest for each target.
- Report server-emission latency (server timestamps from the metrics) separately from observed phone-audio latency (heard on the phone). Never combine them into one figure.
- Phone-audio latency is timed by a person, from the end of the question to the first audible word. There is no app-level recording.
- The second target is judged on the median. The slowest call is also reported.
- Record the build reference and the date.
- These are targets, never marketing claims. Results are reported as measured, including misses.

What the server measures. Each measurement is a log line with the message `latency`, and `node scripts/latency-summary.mjs <file>` reads them:

- `reply`: from a final caller prompt to the first outbound text that answers it, outside pause. Fixed answers count too, so this is not the language model's response time. A prompt with no answer of its own gives no time.
- `correction`: from a verified register change to the outbound correction text. It includes the coalescing window (`COALESCE_MS`, 750 ms by default).
- Typed calls are not measured. The scripted calls of the tests are, on a fake clock, and say nothing about speed.
- A log line has no call identifier. Save the host's log for the measured calls in time: it is kept for a limited number of days ([TRD.md](TRD.md), section 17).

No call has been measured yet.

## 12. Accessibility and participant testing

Cashier checks (T16):

- Keyboard only: reach and use every register action.
- Screen reader: hear card arrival and status changes announced without focus moving.
- Status meaning never depends on colour or the chime alone.
- Tools: VoiceOver with Safari and with Chrome on macOS for the manual checks; axe with the WCAG 2.2 AA rule set for the automated checks.

Shopper check (T16):

- A full call without looking at any screen, with background speech nearby. Record any request sent without the caller's own yes or keypress.

Participants:

- Invite blind and low-vision participants if available.
- Only with their informed consent. Use synthetic data only.
- Observe a first checkout and compare it with asking a cashier. Note pairing time, whether the bill as it is read aloud can be followed, independence, alert usefulness, error recovery and privacy concerns.
- Do not simulate endorsement. Do not quote or paraphrase a participant without consent.

If nobody from the target group tested, write that plainly, for example: "No blind or low-vision participants took part. The checks performed were: …", and list only the keyboard, screen-reader and call checks actually performed, with their evidence records.

## 13. Open points

1. The human parts of T02 and T17 need a second phone or second person. Availability is not confirmed.
2. Whether Twilio trial accounts can use ConversationRelay, and the maximum call duration, are unverified. Both affect T17 and T18.
3. The undocumented relay behaviours in section 9 can change the consent gate design. Live calls have shown part of them, the values of the playback events among them. The observations of section 9 are recorded, so the event-observing tracker may be set on live calls ([TRD.md](TRD.md), section 17); the fail-closed one stays the default. Not measured or not known yet: how long after the platform's report a caller hears the end of a message, and whether the end of a question is reported by itself when another sentence follows it.
