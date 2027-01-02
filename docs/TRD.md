# Technical requirements

> Status: this document describes the system as it is built. Nine live phone calls have been made. Seven, from 28 to 30 December 2026, ran the keypad test flow (`VOICE_FLOW=probe`), which sends nothing. Two, on 31 December 2026, ran the conversation with build `6221566`. Nothing built after that has been heard on a phone. Section 20 lists what the calls showed and what is open.

Hear My Cart lets a blind or low-vision shopper phone a number at a staffed checkout, hear what the simulated register shows, ask for a correction, and hear whether the bill actually changed. This document is the technical design. Behaviour is specified in [FEATURES.md](FEATURES.md), verification in [TEST_PLAN.md](TEST_PLAN.md), awkward cases in [EDGE_CASES.md](EDGE_CASES.md) and demonstration in [DEMO_PLAN.md](DEMO_PLAN.md).

## 1. Design principles

1. **Status is a claim with evidence.** The system says a bill changed only after a fresh register snapshot shows it. Sending text is not proof that it was heard, and approving a change is not proof that it was applied.
2. **Authority is enforced by structure, not by convention.** Each actor can reach only the code that matches its authority (section 2.2).
3. **The language model proposes; the application decides.** Model output is one strict structured intent. It never writes to the bill, never confirms a request and is never spoken.
4. **Fail closed.** When playback completion, data freshness, a signature or a version is uncertain, the system withholds the action or the fact and says so.
5. **Deterministic core.** Register and request logic is pure code with injected time, so every timer and race can be tested exactly.
6. **Temporary by design.** One process, one replica, state in memory. A restart invalidates every session. Nothing implies durability.

## 2. Architecture

### 2.1 Overview

```mermaid
flowchart LR
  phone["Shopper's phone"] -->|PSTN call| twilio["Twilio Voice and ConversationRelay"]
  twilio -->|"POST /voice/incoming, /voice/status (signed)"| server
  twilio <-->|"WSS /voice/relay (signed handshake)"| server
  browser["Cashier browser: React register"] <-->|"WSS /register/events (cookie session)"| server
  server -->|"HTTPS: intent proposal only"| llm["Language model API"]
  server["One Node.js process: Fastify server, in-memory state"]
```

One always-on Node.js process serves the built React app, the HTTP endpoints and both WebSocket endpoints. There is no database, message broker, second deployment or separate auth service. The design must change before real stores or more than one replica are added.

### 2.2 Authority boundaries

| Actor | Code it can reach | What stops it going further |
|---|---|---|
| Shopper (voice and keypad) | `voice/dialog` calling the query, draft, request and session facades | Voice code cannot import the cashier adapter or domain command modules (lint rule on imports, section 4.2). A request is sent only through the consent gate. |
| Cashier (browser) | Register socket commands handled by `register/ws`, which calls the cashier adapter | Authority comes from the authenticated cookie session and its lane. Role, lane and price claimed by the client are never trusted. |
| Language model | Returns a structured intent to `ai/` | Output is parsed against a strict schema, then validated against current state. It has no tools and no write path. |
| Application | Validates, authorises, queries the register, routes confirmed cards, compares resulting state, speaks templated facts | Speech is produced only from templates fed with current snapshot data. |
| Simulated cashier (solo mode) | `solo/actor`, calling the same cashier adapter with a solo-scoped capability | The capability is bound to one solo basket. It does not exist for staffed baskets. |

### 2.3 Request path at a glance

1. On a call that has its bill, the caller speaks. Twilio sends a final `prompt`. The server redacts it, sends it with candidate product labels to the language model, and receives a structured intent.
2. The server validates the intent against the current basket. A change request becomes a draft, which is read back.
3. Only a consent accepted by the consent gate, a clear spoken yes or a press of 1, turns the draft into a request and emits a card to the paired cashier.
4. The cashier acts on the card. The server runs one conditional register command through the cashier adapter.
5. The server compares a fresh snapshot with the request's postcondition and speaks the verified outcome.

## 3. Technology stack

The main versions were checked against the npm registry and the Node.js release schedule on 6 December 2026. Exact versions are locked by `package-lock.json`.

| Area | Choice | Version line | Why |
|---|---|---|---|
| Runtime | Node.js LTS | 24 (`.nvmrc` 24.21.0, `engines` `>=24.21 <25`) | Maintained to April 2028. Every package below supports it. |
| Package manager | npm workspaces | npm 11 | One lockfile, no extra tooling. |
| Language | TypeScript, `strict` | 6.0.3 | Newest line supported by typed lint rules (typescript-eslint supports versions below 6.1). |
| Server | Fastify | 5.12 | Schema-first HTTP server with first-party WebSocket support. |
| Server plugins | @fastify/websocket 11.3, @fastify/static 10.1, @fastify/formbody 9.0 | all target Fastify 5 | @fastify/static 11.0 was released on 26 November 2026; the 10.1 line is used until it has settled. The session cookie and the two limits are the server's own code. |
| WebSocket library | ws | 8.23 | Used directly for the sockets that @fastify/websocket opens. |
| Telephony SDK | twilio | 6.4 | Used for webhook signature validation and TwiML generation. |
| Language model SDK | @anthropic-ai/sdk | 1.17 | Structured output helper for Zod schemas. The 1.x line began on 21 October 2026; 0.137 is the fallback if a defect appears. |
| Validation | Zod | 4.6 | One schema source for contracts, configuration and model output. |
| Logging | pino | 10.4 | Structured logs with field redaction. |
| Web | React 19.3, react-dom 19.3, Vite 8.4, @vitejs/plugin-react 6.3 | | Plain CSS and semantic HTML; no UI framework, which keeps focus behaviour under direct control. |
| Typeface | @fontsource-variable/anek-latin | 6.0.2 | Licence OFL-1.1. One variable typeface for the register page, with a weight and a width axis, so that large figures also fit narrow places. The package brings the font files, so this server sends them and the page asks no other server for a font. Added at the end of December 2026, after the check named above. |
| Unit and integration tests | Vitest | 5.1 | Runs on Vite 8. |
| Browser tests | @playwright/test 1.65, @axe-core/playwright 4.14 | | Keyboard, focus and accessibility assertions in a real browser. |
| Lint and format | ESLint 9.39, @eslint/js 9.39, typescript-eslint 8.74, eslint-plugin-jsx-a11y 6.10, eslint-plugin-react-hooks 7.1, globals 17.15, Prettier 3.10 | | ESLint 9 rather than 10, because eslint-plugin-jsx-a11y 6.10 does not accept ESLint 10 yet (checked 6 December 2026). |
| Development tools | tsx 4.23, concurrently 10.1 | | |
| Type definitions | @types/node 24.19, @types/react 19.3, @types/react-dom 19.3, @types/ws 8.18 | | Types for packages that ship none. |
| CI | GitHub Actions: actions/checkout v7, actions/setup-node v7, actions/upload-artifact v7 | | Read-only workflow permissions. |

Rules: no dependency is added without a recorded reason; packages that install git hooks are not used; nothing calls the network during tests.

## 4. Workspace layout

### 4.1 Tree

```
package.json, package-lock.json, tsconfig.base.json, eslint.config.js, vitest.config.ts, playwright.config.ts, .nvmrc, .env.example
packages/
  contracts/        Zod schemas and inferred types shared by server, web and tests
    src/            ids, records, intent, register (commands and server events), events, env, fixture
  domain/           Pure logic. No I/O, no timers, no environment access
    src/
      kernel/       Clock and Scheduler interfaces, Result type, seeded randomness
      money/        Integer paise arithmetic and validation
      catalog/      Catalog built from the fixture
      basket/       Lines, aggregation, tombstones, discounts, totals, revisions, line versions
      commands/     Guarded conditional commands with immutable command IDs
      executor/     Serial queue per basket and the command ledger
      requests/     Request lifecycle reducer and deadlines
      reconcile/    Postcondition matching, manual-fix and stale-target detection
      pairing/      Codes, expiry, attempts, reservation, dual confirmation
      events/       Event IDs, sequence, de-duplication, gap detection, source health
      lane/         SCANNING, READY, CLOSED; Ready, End, Reset rules
      testing/      Fake scheduler, fault-injecting adapter (test use only)
    test/spec/      Specification tests written from FEATURES.md and TEST_PLAN.md, not from the code
apps/
  server/
    src/
      config/       Typed environment; production refusal rules
      logging/      pino setup and redaction
      http/         healthz, static files, cookie session, security headers
      register/     POST /api/demo/lanes; WSS /register/events
      services/     store, bus, cashier adapter, requests, pairing, query, draft
      voice/
        twilio/     Webhooks, TwiML, signature validation, relay socket, message schemas
        session/    Input modes, turn serialiser, speech queue, playback tracker, consent gate, spoken-facts record, call teardown
        dialog/     Welcome, pairing, keypad maps, guided menu, queries, drafts, the reading of the bill, alerts, pause, help, outcomes, solo
        templates/  Deterministic speech; rupees and paise in words
      ai/           IntentProvider interface, fake provider, live provider, context builder
      solo/         Solo session factory and the simulated cashier
      dev/          Development-only typed caller, test routes and fault injection (never registered in production)
      metrics/      Latency measurements
      wiring/       Composition root: connects each phone call, and each typed call of dev/, to the register's services
    test/spec/      Specification tests written from FEATURES.md and TEST_PLAN.md, not from the code
  web/
    src/            net (socket client), state (event reducer), components, a11y
fixtures/           basket.json; utterances.json (model comparison); relay/ (synthetic messages; those in relay/speech/ follow the order seen on live calls, with made-up texts)
tests/
  support/          Test harness, mock relay caller
  integration/      voice, staffed, solo, typed-caller, security, faults, docs
  e2e/              register, staffed, a11y (Playwright)
scripts/            scan-source, scan-bundle, scan-logs (secrets and phone numbers), audit-history (the same in the git history, and personal details), scan-shared (what the scans share), check-links, clean-clone, third-party-notices, probe-health, latency-summary, model-compare
docs/               These documents, the setup, deployment, keypad and judge guides, the accessibility checklist, the third-party notices; evidence/ (its guide, two records to fill in, templates/)
```

### 4.2 Dependency rules

- `contracts` imports nothing from the workspace. `domain` imports `contracts` only. `web` imports `contracts` only. `server` imports `contracts` and `domain`.
- `domain` has no import of Node I/O modules, timers, `process.env` or the network. Time and randomness arrive as arguments.
- Code under `voice/` may import four service facades: query, draft, request and session. The session facade covers the pairing steps, starting a solo demo and the three solo signals: scan the next item, review the request, and finish. None of the four can write to the register. A call is ended by the call session itself, which sends the platform's `end` message. Voice code may not import `services/cashier`, `domain/commands`, `domain/executor` or `solo/`. An ESLint `no-restricted-imports` rule enforces this.
- Only `config/` reads the environment. Everything else receives a typed configuration object.
- All state lives inside the object returned by `buildApp(deps)`. There are no module-level singletons, so tests can run several isolated apps in one process.

## 5. Data model

All records are defined once as Zod schemas in `packages/contracts`. Objects are strict: unknown properties are rejected.

| Record | Fields |
|---|---|
| Basket | `id`, `generation`, `mode` (`staffed` or `solo`), `lane` (null in solo mode), `revision`, `state` (`SCANNING`, `READY`, `CLOSED`), `lines`, `totalPaise`, `sourceHealth` (`live` or `stale`) |
| Line | `lineId`, `sku`, `variant`, `version`, `size`, `quantity`, `unitPricePaise`, `discountPaise`, `extendedNetPaise` |
| Call | internal `handle`, trusted `callSid`, linked `basketId` and `generation`, `pairingState`, `inputMode`, `turnId`, `preferences`, `watchedLineId`, recent resolved references |
| Draft | `draftId`, exact request kind, what it is bound to (below), proposed quantity if relevant, `expiresAt`, readback state |
| Request | `requestId`, `version`, basket reference, request kind, what it is bound to (below), proposed value, `status`, decision, `commandId`, observed outcome and revision, timestamps |
| Event | `eventId`, `basketId`, `generation`, `sequence`, `kind`, `payload`, `emittedAt`, optional `requestId` and `revision` |

There are six request kinds: `setQuantity`, `remove`, `priceReview`, `discountReview`, `addItem` and `topic`. A draft, a request and a card are each a closed union of strict objects, by what they are bound to:

- a line of the bill with its expected state: the first four kinds, and a topic about an item on the bill;
- an item of the store, by `sku` and `variant`, with a quantity from 1 to 99: an addition;
- nothing on the bill: a topic alone.

Only the first has a `lineId`. No empty value stands in for a missing line, so an addition or a topic alone with a line, or a line kind without one, does not parse. A topic is one of nine words: `itemQuestion`, `itemReplacement`, `itemNotInStore`, `bag`, `packingHelp`, `payment`, `receipt`, `wait` and `talk`. Only the first two can have a line, and both can come without one. A topic carries no text of the caller.

Identifiers and counters:

- IDs are opaque random strings with branded types, so a line ID cannot be passed where a request ID is expected.
- `revision` increases by one on every basket change. `line.version` increases on every change to that line. `request.version` increases on every status change. `generation` increases on Reset.
- A line removed to quantity zero stays in the active session as a tombstone for reconciliation. Scanning the same SKU and variant again creates a new line with a new `lineId`.
- Money is an integer number of paise within the safe integer range. Amounts are converted to rupee words or `₹` strings only at the edges (speech templates and the register screen).

## 6. Domain logic

Domain functions are pure. A reducer takes the current state, an action and the current time, and returns the new state plus a list of effects: start or cancel a named timer, emit a card, publish an event, queue an announcement, run a register command. The server performs the effects.

### 6.1 Basket arithmetic

- Register total = sum of line `quantity × unitPricePaise` minus applied line discounts. No tax or fees are added. Prices are fixed for the demo.
- Scans of the same SKU and variant aggregate on one active line.
- The rice offer is a fixed 4000-paise line discount, applied at most once per line identity, only while quantity is positive, whatever the quantity. Removing the line removes the discount. A line's net amount is never negative.
- Rejected inputs: negative amounts, non-integers, unknown SKUs, quantities outside 0 to 99, unsupported currency.
- Checkpoints used by tests: 114000 initially; 90000 after one coffee is removed; 86000 after the rice offer. With the rice offer first, the intermediate total is 110000.

### 6.2 Guarded commands

Every register write is a conditional command with an immutable `commandId`.

| Command | Guard, checked atomically with the write | Effect |
|---|---|---|
| `LoadSample()` | The basket is at revision 0 of its generation | Adds the four sample lines from the fixture |
| `Scan(sku)` | Basket is `SCANNING` or `READY`; SKU is in the catalog; resulting quantity is at most 99 | Adds one to the active line, or creates a line |
| `SetQuantity(lineId, expectedLineVersion, absoluteQuantity)` | The line exists and is not a tombstone; its version equals the expected version; quantity is 0 to 99 | Sets the absolute quantity. Zero makes a tombstone. Never a relative subtraction. |
| `ApplyRiceOffer(lineId, expectedLineVersion)` | The line is the rice line with positive quantity, no offer yet, and the expected version | Sets `discountPaise` to 4000 |
| `ApplyRequest(requestId, requestVersion)` | The request is open and unapproved at that version; its target line still matches the bound line ID and version, or, for an addition, the item has no active line | Marks the request `APPROVED_PENDING` and runs the bound command above or below. It is never offered for a topic |
| `AddItem(requestId, sku, variant, absoluteQuantity)` | The item has no active line; it is in the catalog; quantity is 1 to 99; the basket is not closed | Creates one new line with a new `lineId` at the catalog price and with no discount, also when the item was removed before |

- Five commands write to a basket: `LoadSample`, `Scan`, `SetQuantity`, `ApplyRiceOffer` and `AddItem`. `AddItem` comes only from an approved request. It carries no price and no line, and never adds to a line that is there. If the item has an active line by then, the register rejects it (`itemOnBill`), so a scan at the same moment or a repeat cannot add the item twice. The line change it makes has the cause `addItem`.
- A topic has no command.
- A command that changes a `READY` basket returns it to `SCANNING` and withdraws the review total.
- A request to set a quantity to its current value is a no-op and creates no card.

### 6.3 Serial executor and ledger

- All writes for a basket run one at a time, scoped by basket ID and generation.
- The ledger records each `commandId` with its result (`applied`, `rejected` with a reason, or `unknown`). A repeated `commandId` returns the recorded result and applies nothing. Double clicks, reloads, retries and network redelivery therefore apply at most one change.
- Withdrawal and approval enter the same queue. Whichever is processed first wins; the other is rejected. There is no implicit rollback.
- Unrelated scans change the basket revision without invalidating a request bound to another line, to another item or to none.

### 6.4 Event log and freshness

- Each basket generation has an event sequence. Consumers de-duplicate by `eventId` and track the last sequence seen.
- On a gap, the consumer marks its projection stale, suspends factual replies and asks for a fresh snapshot.
- Source health comes from a heartbeat, not from the time since the last scan: a quiet lane may still be live. In staffed mode the cashier console is the source (heartbeat every 5 seconds, stale after 15 seconds, both configurable). Solo mode is always live.

### 6.5 Request lifecycle

A draft is not a request. It becomes one only when the consent gate accepts a clear spoken yes or a press of 1.

| From | Event | To |
|---|---|---|
| Draft | consent accepted (a clear spoken yes or a fresh 1) | `QUEUED` (card emitted) |
| Draft | 45 seconds without consent; 2 or a clear spoken no; opening the keypad menu once three interrupted readings have stopped the replays; pause; replacement by a new request; a change to its target line; the call ending, the lane being reset or cancelled, or the cashier completing the checkout | discarded. No other speech discards a draft, except an offer of the call's own (section 9.4) |
| `QUEUED` | the paired browser reports that it rendered this card on the active lane, or the simulated inbox accepts it | `DELIVERED` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | cashier chooses Check with shopper | `DISCUSS` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | cashier authorises the exact operation | `APPROVED_PENDING` (one conditional command is sent) |
| `QUEUED`, `DELIVERED`, `DISCUSS` | cashier declines | `DECLINED` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | shopper withdraws through the consent gate | `WITHDRAWN` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | cashier closes a review without adjustment | `REVIEWED_NO_CHANGE` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | the target line no longer matches the bound line ID or version in a way that conflicts with the request | `STALE` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | the bound line already meets the postcondition through a manual edit | `VERIFIED` with origin `MANUAL` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | 120 seconds since `QUEUED` | `EXPIRED` |
| `QUEUED`, `DELIVERED`, `DISCUSS` | the call ends, or the lane is reset or cancelled | `EXPIRED`, with the reason recorded |
| `APPROVED_PENDING` | a committed, fresh snapshot meets the postcondition | `VERIFIED` |
| `APPROVED_PENDING` | the write applied, but a fresh snapshot at or after it shows the line changed to something that does not meet the postcondition | `STALE` |
| `APPROVED_PENDING` | the write is rejected because the line changed, and the bound line already meets the postcondition | `VERIFIED` with origin `MANUAL` |
| `APPROVED_PENDING` | the write is known to be rejected for any other reason | `FAILED`, or `STALE` when the line changed to something that does not meet the postcondition |
| `APPROVED_PENDING` | 10 seconds without a verified commit | `UNCERTAIN` |
| `UNCERTAIN` | a verified result | `VERIFIED` |
| `UNCERTAIN` | the write applied, but a fresh snapshot at or after it shows the line changed to something that does not meet the postcondition | `STALE` |
| `UNCERTAIN` | the write is definitively rejected because the line changed to something that does not meet the postcondition | `STALE` |
| `UNCERTAIN` | any other definitive failure from the ledger | `FAILED` |

- Open states: `QUEUED`, `DELIVERED`, `DISCUSS`, `APPROVED_PENDING`, `UNCERTAIN`. One open request per basket.
- An addition has no bound line. Where the table speaks of the bound line, its item's active line is meant (section 6.6). An addition is approved or declined, and is never closed as `REVIEWED_NO_CHANGE`.
- A topic is only ever `QUEUED`, `DELIVERED`, `DISCUSS`, `REVIEWED_NO_CHANGE`, `DECLINED`, `WITHDRAWN` or `EXPIRED`. The cashier's Done closes it as `REVIEWED_NO_CHANGE`. The rows on a changed line do not apply to it, also when it is about one.
- Terminal states cannot be overwritten. A late delivery receipt after a terminal state is ignored.
- A possibly applied edit is never retried blindly. `UNCERTAIN` is left only with a verified result or a definitive failure.
- A request that is `APPROVED_PENDING` or `UNCERTAIN` when the call ends is not expired. It is reconciled on the same cashier session (section 6.6).
- `EXPIRED` records its reason: timeout, call ended, lane reset or lane cancelled. A cashier session never expires under an active caller, so there is no session-expiry reason.

Deadlines. These are fixed by the specification and are not configuration. Configurable intervals are in section 15.

| Deadline | Value | What happens |
|---|---|---|
| Draft expiry | 45 s | The draft is discarded. A fresh readback is needed. |
| Receipt notice | 5 s after `QUEUED` | The shopper hears that the screen acknowledgement is outstanding. The same card ID is sent again on reconnect. |
| Pre-approval expiry | 120 s after `QUEUED` | The request expires and all its controls are disabled. Not reset by Check with shopper. |
| Approved notice | 2 s after approval without a result | "Approved. I’m waiting for the register." |
| Uncertain | 10 s after approval without a verified commit | The request becomes `UNCERTAIN` and reconciliation starts from a fresh snapshot and the command result. |
| Pairing code validity | 90 s | The code is void. |

### 6.6 Reconciliation

| Request kind | Postcondition for `VERIFIED` |
|---|---|
| Set quantity | The line with the bound `lineId` shows the requested absolute quantity in a fresh, committed snapshot |
| Remove | The original line is a tombstone. A re-added line is a different line and does not satisfy the request. |
| Discount review, approved | The exact allocation observed on the bound line matches the applied offer |
| Review closed with no change | The cashier resolved it explicitly, and the bill is checked to confirm that nothing changed |
| Addition | The item's active line shows exactly the quantity asked for, in a snapshot later than the revision at which the request was sent |
| Topic | None. It is never `VERIFIED`, and nothing of the bill settles it |

- An addition before its approval: while the item has no active line, nothing changes. A line with exactly the quantity asked for closes it as `VERIFIED` with origin `MANUAL`, and any other quantity as `STALE`. So the first of two scans closes a request for two as `STALE`.
- An addition after its approval: once the write has applied, the exact quantity gives `VERIFIED`, and a line that was changed or removed since gives `STALE`. A write rejected because the item is on the bill gives `VERIFIED` with origin `MANUAL` when the quantity is the one asked for, and `STALE` otherwise. Any other rejection gives `FAILED`. With no known result it becomes `UNCERTAIN` at its deadline, and a snapshot with exactly the quantity verifies it.
- A manual edit that satisfies the postcondition before approval closes the request as `VERIFIED` with origin `MANUAL` and invalidates any queued approval action. This includes a removal request whose target line the cashier removes by hand; a line re-added afterwards is a different line and needs its own request. Asked for the status of such a request, the call says that the item was removed and added again, and how many are on the register now.
- If the target is fixed by hand while a request is `APPROVED_PENDING`, the conditional command changes nothing and reconciliation closes the request as `VERIFIED` with origin `MANUAL`.
- A price change alone never proves that the cashier reviewed a question.
- When several changes intervene, a basket difference is not described as an item saving.
- On hang-up, reset, cancellation or expiry, the pairing is revoked, drafts are cleared and unapproved cards are cancelled. When the cashier completes the checkout, the pairing ends and a draft is cleared too; no request can be open then (section 6.8). A command that may already be committed is reconciled on the same cashier session without new shopper disclosures. It is never applied to a new generation.

### 6.7 Pairing

- Codes are six random digits from a cryptographic source, one-use, valid for 90 seconds and unique among open codes.
- A call gets three attempts. Sources are rate limited (calls by a keyed hash of the caller number held for a limited time; browsers by IP address). Neither key is logged.
- States: issued on a lane, reserved by a call that entered it, confirmed by the shopper's yes or 1 at the store and lane readback, accepted by the cashier, linked. Refusal, timeout or failure at any step reveals nothing about the basket and voids the code. A reserved code cannot be used by another call.
- After the shopper confirms, the cashier has 30 seconds (configurable) to accept. After that the code is void and the caller hears that pairing did not complete.
- The shopper's connect choice is a spoken yes or no, or the ordinary menu keys 1 and 2. It is not tied to playback and does not pass the consent gate. A yes counts only once the question has been sent to the platform and is not known to have been cut off unheard; otherwise the question is asked again. The cashier's acceptance is the second confirmation and nothing is disclosed before it, so an early keypress discloses nothing. If a 1 is accepted before the store and lane line was sent, the line is still said, first and without the question. The line is withdrawn only when the call goes back to the welcome menu. Digits typed as part of the code are never read as this choice.
- The code can be said or typed. Spoken groups of digits add up, and six digits in one utterance are the whole code. A group of two to five digits that begins with all the digits held may be the code begun again: the call drops the digits and asks for all six. Spoken and typed digits are never joined into one code.
- A partial typed code is cleared after 10 seconds without a digit. Spoken digits are dropped after 10 seconds in which the caller does nothing, at the latest 30 seconds after the last digit. Neither is an attempt. `#` in the code entry gets the short prompt for a key with no action (section 10), and the digits typed stay.
- A code that is not accepted leaves the call in the code entry while it has attempts left. After the third such code the call goes back to the welcome menu. So does a caller over the rate limit, whose code is not checked and uses none of the three attempts. "Go back" in the code entry, which uses no attempt, a no or a 2 at the store and lane readback, a confirmation that is refused, a rejection by the cashier and no acceptance in time lead there too. The caller hears the reason, then the choices again, and the menu's usual timing applies.
- After any void (expiry, rejection by either side, or no acceptance) the cashier is offered Issue new code. Codes are never reissued automatically, and none can be issued while the lane is linked to a call.
- No code can be issued on a basket that End has closed; the cashier resets the lane first. No code can be issued either while the basket holds a request that is still `APPROVED_PENDING` or `UNCERTAIN` after its call ended; a code can be issued once that request settles, or after a Reset. In both cases the cashier is told why.
- Rate-limit defaults (configurable): 5 pairing attempts per caller in 10 minutes, where every code checked counts, a correct one included; 10 new lanes per IP address in 10 minutes. The hashed caller key is made once, at the start of a phone call. It is held for as long as the call lasts, and for 10 minutes after the caller's last counted attempt. Callers whose number is withheld share one limit.
- The link, the relay token, cards and action versions are bound to the basket generation.

### 6.8 Lane states

- `SCANNING` to `READY` on Ready, only when no request is open. A blocked Ready is announced to the shopper once for a given open request, with the reason.
- End names the basket state it was pressed in, `SCANNING` or `READY`. If the open basket is in the other state when End takes its turn, End is refused as a stale version: nothing changes on the register, the call says nothing about it, and the cashier's page can show the refusal only if the register's answer reaches it. The next End names the state the page shows by then: `READY` to complete the simulated checkout, `SCANNING` to cancel the lane.
- Ready, and an End that names `READY` on a `READY` basket, are refused at the moment they are pressed while an approved change is being written to the register or is not confirmed. A press refused this way has no effect later: the cashier presses again once the request has closed. The shopper still hears the reason once for a request. This does not apply to any other End or to Reset: these wait their turn, and End is judged by the state it finds then.
- When Ready is pressed while the source is stale, the call gives no review total and says how to hear it again; once the bill can be read again, "repeat" or 7 gives the review total.
- A request can still be sent on a `READY` basket. The basket stays `READY`, and End is refused while that request is open. The shopper's request never changes the basket state by itself; if the cashier applies a change, the next rule applies.
- An edit in `READY` returns to `SCANNING`, withdraws the previous review total and is announced.
- End from `READY` completes the simulated checkout and moves to `CLOSED`. End from `SCANNING`, and Reset, are cancellations: they invalidate requests explicitly and are never reported as a successful checkout.
- Reset starts a new generation on the same lane and browser session. Load sample is available only at revision 0 of a generation.
- Nothing ever says paid or payment verified.

## 7. Interfaces

### 7.1 Endpoints

| Interface | Contract |
|---|---|
| `POST /voice/incoming` | Validates the Twilio signature and the expected account SID. Returns TwiML with `<Connect>` and `<ConversationRelay>` pointing at the secure relay socket (section 8.1). |
| `WSS /voice/relay` | Validates the handshake signature. The first message must be `setup`, and its call and one-use relay token must match a call announced by a signed webhook. One socket per call. |
| `POST /voice/status` | Validates the signature. Handles the `<Connect action>` callback and the number's status callback. Terminal status is handled idempotently, including when the socket has already closed. Answers with a hang-up, after one spoken line when the relay session failed during the call (section 8.4). |
| `POST /api/demo/lanes` | Allocates one synthetic register and a private cashier session for that browser. Rate limited. There is no endpoint that lists lanes. |
| `WSS /register/events` | Authenticates the cookie session, scopes to its lane and validates `Origin`. Sends a snapshot, updates, pairing offers and cards. Receives typed actions with an action ID and expected versions. |
| `GET /healthz` | Liveness only: `{"ok":true}`. Exposes no session identifiers or secrets. |
| `GET /` and assets | The built React app. |

### 7.2 Register protocol

Cashier commands (browser to server). Every command carries a client-generated `actionId` and the versions it expects:

`Scan`, `SetQuantity`, `ApplyRiceOffer`, `IssueCode`, `AcceptPair`, `RejectPair`, `CardRendered`, `ApplyRequest`, `Discuss`, `Decline`, `CloseReview`, `Ready`, `End` (with the basket state it was pressed in, section 6.8), `Reset`, plus `LoadSample` (accepted only at revision 0 of a generation), `ExtendSession` (the "stay signed in" control) and `Heartbeat`.

Server events (server to browser): `Snapshot`, `Delta`, `Card`, `CardUpdate`, `PairingOffer`, `PairingState`, `Ack` (per `actionId`, with the result), `SessionWarning`, `Error`.

Rules:

- The server derives authority from the authenticated channel. Commands contain no role, lane or price fields, and unknown properties are rejected.
- A repeated `actionId` returns the first result.
- The server rechecks the line and the authorisation inside the write operation, not only when the command arrives.
- After a reconnect the server sends the current snapshot and every open card again with the same card ID.
- The server sends every open card before any `Ack` on a connection. The page relies on that order: it takes the first `Ack` of a connection as proof that every open card has been sent again, and only then names the requests that closed while it was disconnected (section 12).
- A `Snapshot` is also sent when the health of the source changes. From a snapshot of the basket it already holds, the page takes the health and nothing else. A heartbeat that changes nothing sends nothing.
- Four limits protect the register socket. None of them ends a session or loses the result of an action that ran, and the browser connects again by itself:
  - 20 sockets per session. One more cuts off the socket heard from longest ago, so more than 20 open tabs of one lane keep cutting each other off.
  - 600 commands per socket in any 10 seconds. A command over it is not run and is answered as rejected.
  - 1200 messages of any kind per socket in 10 seconds. Over it, the socket is cut off.
  - 1 MiB of data that the browser has not taken yet. Over it, the socket is cut off when something new is to be sent.
- `CardRendered` proves that the browser rendered the card, never that a person saw it.
- For price reviews there is no custom price editor. A discount review without a fixture offer can only be closed with no change.
- Additions and topics need no command of their own here: the button that adds an item sends `ApplyRequest`, and Done sends `CloseReview`. A browser cannot send `AddItem`.

## 8. Twilio voice adapter

### 8.1 TwiML

```xml
<Response>
  <Connect action="https://PUBLIC_HOST/voice/status">
    <ConversationRelay
        url="wss://PUBLIC_HOST/voice/relay"
        language="en-US"
        ttsProvider="ElevenLabs"
        transcriptionProvider="Deepgram"
        speechModel="nova-3-general"
        dtmfDetection="true"
        interruptible="any"
        reportInputDuringAgentSpeech="any"
        partialPrompts="true"
        includeInPrompt="turn-state"
        events="speaker-events tokens-played"
        hints="CATALOG_WORDS">
      <Parameter name="relayToken" value="ONE_USE_TOKEN" />
    </ConversationRelay>
  </Connect>
</Response>
```

- Speech providers are set explicitly because platform defaults depend on account age. No voice is set. The vendor's reference says that a default voice of the provider is then used.
- The hints are `instant coffee, rice, bread, tea, filter coffee`.
- `reportInputDuringAgentSpeech` defaults to `none`. It is set to `any` so that keypresses and speech during agent speech reach the server, where early answers are detected: an early key sends nothing, a yes does not count when, by the rule of section 9.1, it may have begun too early, and an early 2 or a clear no cancels a pending confirmation.
- `partialPrompts` asks the platform for prompts that are not final, and `includeInPrompt` for the turn state of each prompt: `start`, `interim` or `end`. They are there so that the server can learn that the caller has begun to speak before the words are complete (section 9.1). On the four live calls made with them, `start` was never seen, and for a short answer mostly no unfinished prompt came before its words (section 20).
- A prompt that is not final is a sign of speech only. It is never an answer and never a turn, and its words are never given to the model, to a closed list of words or to a log.
- No `welcomeGreeting` is used. The server sends the welcome as ordinary speech so that it is tracked like every other message.
- `<Parameter>` values arrive in the `customParameters` of the `setup` message. The one-use relay token is checked there.
- Speech settings are in one place in the code. No environment setting changes them.

### 8.2 Signature validation

- Webhooks: the `X-Twilio-Signature` header is validated with the Twilio SDK and the account auth token against the externally visible URL, built from `PUBLIC_BASE_URL`, never from the `Host` header. The account SID in the request must match the configured account.
- WebSocket handshake: the same header is validated before the connection is accepted. The documentation does not state which URL form is signed. The validator checks the signature for the `wss://` relay URL as the TwiML gives it, and on the live calls it matched this check (section 20). The check also accepts a signature over the same URL with port 80 written out, when the configured origin names no port, and over the URL without its port, when the origin names one. It refuses a signature over the `https://` URL.
- Invalid signatures are rejected in every mode. Validation is never disabled to work around a proxy mismatch. The mock caller used in tests signs its requests with a test token.

### 8.3 Relay socket rules

- Inbound messages are parsed with strict schemas: `setup`, `prompt`, `dtmf`, `interrupt`, `info`, `error`. A message of an unknown or undocumented shape is recorded as an observed event (type and field names only, no values) and never crashes the session. The log line of an `info` event also holds the event's name and, for a speaking event, `on`, `off` or `other`.
- The log line of a `prompt` holds two fixed words: `part`, which is `final` or `unfinished`, and `turnState`, which is `start`, `interim`, `end` or `none`. Besides its type and field names nothing else of a prompt is logged: not the words, how many there are, their length or their language. Each unfinished prompt gives a line of its own, so the number of lines for one utterance grows with its length.
- A prompt whose turn state is missing or is any other value is read as a prompt without one. It is not refused, and the log says `none`.
- Outbound messages are built by typed builders that refuse unknown fields: `text`, `play`, `sendDigits`, `language`, `config`, `hints`, `end`. The platform rejects messages with unknown fields.
- Only final prompts (`last: true`) are used for proposals and as answers.
- A keypad digit never reaches a log.
- Closing the socket raises one teardown event. To end a call deliberately the server sends `end`.

### 8.4 Call end

Call end reaches the server through the socket closing, the `<Connect action>` callback (`SessionStatus` of `ended`, `failed` or `completed`) and the number's status callback. All three lead to the same idempotent teardown (section 6.6).

A callback that reports a failed relay session while the call is still in progress (`SessionStatus` is `failed` and `CallStatus` is `in-progress`) is answered with one line in the platform's own voice, "This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.", then a hang-up. Every other callback gets the hang-up alone. The callback's own fields decide this, so the answer is the same when the server no longer knows the call, as after a restart.

## 9. Call session

### 9.1 Input modes and turns

- One input mode at a time: menu choice, code digits, quantity digits, or open conversation. Code and quantity digits are collected before hotkeys are interpreted.
- Turns are processed one at a time per call. Each turn has a `turnId`. An interruption, pause, new input or session reset invalidates earlier turns, so a late model reply for an old turn is dropped.
- Speech before a mode is chosen, or before pairing completes, is not sent to the language model. Closed lists of words in the application read it at the welcome, in the code entry and at the store and lane readback. The dialog gets only the result, such as a choice, the digits or a yes, and the words go into no log.
- A caller can begin a sentence before the link and end it after. So a final prompt after the link, or after a solo demo has started, is used only when the call takes it as certain that it began after that moment. The call allows for speech being reported a little late, with a window: `CONSENT_GUARD_MS` or 300 ms (`WINDOW_AT_LEAST_MS`), whichever is longer. The first of these that applies decides:
  1. An earlier final prompt with at least one word came 2,520 ms (`WORDS_HANDED_OVER_MS`) or more after that moment, or the window after it if that is longer: the words are used. The earlier sentence is then taken to have ended after that moment, and this one to have begun after it. A final prompt without any word proves nothing about the words after it. An earlier final prompt that came sooner proves nothing, because both sentences can then be from before that moment, and the next steps decide.
  2. The first sign of this speech came before that moment, with it, or less than the window after it: the words are not used. A sign is a prompt that is not final, an interruption by voice or the platform's `clientSpeaking` event, whatever its value. A final prompt is never a sign. One without any word does not end the speech either: the first sign that came before it stays the first sign of the words that follow.
  3. The first sign was a report that the caller began to speak, it came at least 50 ms (`KNOWN_START_LEAD_MS`) before the words, no other final prompt with at least one word came in the 2,520 ms (`WORDS_HANDED_OVER_MS`) before the report, and the words came late enough: at least 2,520 ms, and 600 ms (`SPEECH_PER_WORD_MS`) more for each word of the transcript, after that moment. A digit counts as two words, because a number is written in digits and can be spoken in up to about two words for each of them. A sign that is read out, such as ₹ or %, a mark between two digits, and each capital before another capital count as one word each. Then the words are used. Two signs are such a report: `clientSpeaking` with the value `on`, and a prompt that is not final with the turn state `start`.
  4. In every other case it is not known when the speech began, and the words are not used, however late they come. There was no sign, or the first one came together with the words, came soon after another final prompt, or was of a kind that does not tell of a beginning, or the words came too soon for step 3. A report of a beginning that follows another sign does not make the beginning known.
- Step 3 asks that the words come late enough because a reported start need not be the start of those words. The report can be of a second sound of the caller, or come late, while the words are of a sentence begun before that moment. The rule assumes that the words of such a sentence have arrived by then; what that relies on is at the end of this section. This is one more condition on a reported start: under this rule, words are never used for their lateness alone. The price is that quick words are asked for again, although they were new. One word has to come 3.12 seconds or more after that moment, and the three words of "How many coffees?" 4.32 seconds. A caller who hears the first line out before speaking has mostly waited long enough. Step 1 does not have this condition.
- Step 3 asks for 2,520 ms without another final prompt because a caller can begin a sentence before the words of the one before it have arrived. The final prompt of the first sentence then takes the first sign of the second one with it. A second report of the same beginning, or a late report that belongs to the first sentence, would look like a new beginning. The price is that words begun within 2.52 seconds after other words can be asked for once more, although they were new.
- Words that are not used go nowhere. The caller hears "I did not catch that. Please say it again.", so the caller can be asked to repeat a sentence that was in fact new. The caller can be asked more than once, since the next sentence is judged in the same way. Once the words of a sentence have come 2,520 ms or more after that moment, or the window after it if that is longer, used or not, step 1 lets every later one be used. From the second failure in a row the line names the keypad instead of asking to hear the words again ([FEATURES.md](FEATURES.md#61-speaking-rules), section 6.1). The log gets one fixed line each time that tells no word, no count and not when they began. The lines that every prompt and every reply leave are written as usual. While speech is paused they are dropped without a line.
- A spoken yes to a readback or to an offer to withdraw has a rule of its own: it is judged by when its words arrive. A readback is the question and then one sentence that says how to answer. The moment that the yes must have begun after is the end of the question plus the guard window (`CONSENT_GUARD_MS`, 300 ms by default). When the platform reports the end of the question by itself, that report is taken; otherwise the reported end of the whole message is. No report that the caller began to speak is asked for, because on live calls the first sign of a short answer mostly came only with its words. The first of these that applies decides:
  1. The first sign of the answer came before that moment, with it, or less than 300 ms (`WINDOW_AT_LEAST_MS`) after it: the yes does not count, however late its words come.
  2. Its words came sooner after that moment than 2,520 ms (`WORDS_HANDED_OVER_MS`) and 600 ms (`SPEECH_PER_WORD_MS`) for each word, counted as above: it does not count.
  3. Another final prompt with at least one word came less than 2,520 ms before the first sign, or before the words when no sign came: it does not count.
  4. In every other case the yes is taken to have begun after that moment.
- So with the defaults a "yes" has to arrive 3.12 seconds or more after the guard window, which is 3.42 seconds after the end that the time runs from, and each further word adds 0.6 seconds: an answer of four words needs 4.92 seconds after the guard window. Nothing makes up for words that come sooner, neither a report of a beginning nor an earlier final prompt. The whole message must have finished as well, and the guard window after it must have passed (section 9.4). A yes that does not count is asked for again. A 1 has no such wait: it counts as soon as the gate has armed.
- A yes to a question that the call has asked back is judged by the same rule, against the moment that question was sent, with no guard window added: a "yes" has to arrive 3.12 seconds or more after it. If it is not certain that it began later, it is not taken as the answer to that question, and it sends and withdraws nothing. It is then answered as any yes that does not count (section 9.4).
- `WINDOW_AT_LEAST_MS`, `KNOWN_START_LEAD_MS`, `WORDS_HANDED_OVER_MS` and `SPEECH_PER_WORD_MS` are constants in the code, not settings. The one setting in these rules is the guard window, `CONSENT_GUARD_MS`. The rule for the first words never uses less than 300 ms for it. The rule for a yes uses it as it is set, so a shorter window lets a yes count sooner after the question: with 1 ms, the shortest that can be set, a "yes" counts from 3.121 seconds after the end that the time runs from, not from 3.42. The values of the constants are provisional. How late the platform reports a start has not been measured by itself, so the 300 ms rests on no measurement.
- **What the rule for a yes assumes.** Two things: one about the caller's words, and one about the report that the question has been played. The first is that from the beginning of an utterance to its words the platform needs no longer than 2,520 ms, plus 600 ms for each word that it wrote down. The words of a yes begun before that moment have then arrived sooner than the rule asks for. Slow speech, pauses and sounds that the transcriber leaves out are all part of that time.
  - What was measured: ten answers on two live calls, on 29 and 30 December 2026, each from a key pressed just before the answer to its words, so that the speaker's own pause is in the time. The logs hold no words, so which answer was which is taken from the order in which they were asked for. Short answers took at most 2.26 seconds, a "yes" alone at most 2.02, and answers of four words at most 2.91. The rule allows 3.12 seconds for a "yes" alone and 4.92 for four words.
  - What that does not show: the platform promises no limit for this time. Ten answers show what the platform did then, not that it always does so. The time can be longer, for example, when a caller says "Yes, uh" and the transcriber writes only "Yes.", or when a text is spoken in more words than are counted, such as an address for mail or the web, or a short form spelt out in small letters.
  - What happens if the platform is once slower: a yes that was begun before the question had ended can count. It then puts a request on the cashier's screen, or withdraws one, that the caller had not heard to the end of its question. The cashier still decides about a request, and the bill changes only when the cashier acts.
  - The second assumption: the end of the question is known from the time at which the platform's report that it was played arrives, and the rule takes it that such a report comes no sooner than the sound is over. If one came sooner, the time of a yes would begin too early by that much, and a yes begun that much before the end of the question could count, with the same result. On one live call the times of the reports fitted pieces that are reported as they end. For a question that another sentence follows, the reports of 31 December came separately, but no piece was compared with its length (section 20, item 2). That was seen and is not promised.
  - What neither assumption covers: the time that sound takes on its way. Both are about what the platform reports. The caller hears the end of the question later than the platform plays it, and the platform hears the caller later than the caller speaks. Nothing but the guard window is set aside for these two delays, and neither has been measured on a call. With 600 ms in all, for example, a "yes" begun just before the caller heard the end of the question could count if its words took 2.82 seconds, where 3.12 are allowed and 2.02 were measured at most. A 1 has no such time to spare: it counts once the platform's report and the guard window have passed, also when the last words had not reached the caller yet.
- The rule for the first words after the link relies on the same time in step 3, and on these things besides. If one of them fails, words begun before the link could still be used.
  - Step 1 relies on words being handed over within 2,520 ms of the end of their utterance, and on final prompts coming in the order in which the utterances were spoken.
  - That a start is reported within 2,520 ms matters only for the condition on other final prompts in step 3, which is a second safeguard. The rule for a yes has the same safeguard.
- Both rules rely on the server's clock not jumping in between, and on the server taking up each message as it arrives: the times are those at which it handles them.

### 9.2 Speech queue

Priorities, highest first: safety or feed-loss notice (`safety`); confirmed request outcome (`outcome`); direct answer (`answer`); optional alerts (`alert`); the reading of the bill (`reading`).

- Optional alerts and lines of the reading do not talk over the caller. They wait while the platform reports that the caller is speaking, and for a quiet window of 1.5 seconds afterwards (configurable). In pause mode optional alerts are not spoken; the reading and request outcomes still are.
- That wait has a limit, and some lines do not wait:
  - Whether the caller is speaking is known only from the platform's reports, and the report that they have stopped can be lost. Alerts, the correction of a value while speech is not paused, the reading, and an outcome or a line at Ready that is to be said again take the caller to be done 10 seconds after the last sign of them. They count the same 10 seconds, not one wait after another. The signs are the caller's words, an interruption, and the platform's report that they began or stopped. For the reading a key is one too. When speech is resumed while the caller is speaking, that moment counts as a sign for what waits in the queue.
  - Safety lines, outcomes said for the first time, direct answers, a correction while speech is paused, what the call says as the cashier accepts the caller, the line at Ready when it comes for the first time, the line that the earlier review total no longer stands, and what is said as the call ends, the final bill among it, do not wait for the caller to stop.
- The queue itself holds a line of the reading, an optional alert and the correction of a value already said while the consent gate has a confirmation pending, whoever queued the line. It holds the review total that the cashier brings, and the line that the review total no longer stands, in the same way, since each is marked as a line that the call says by itself. It asks the gate before it words the line and again before it sends it. A held line stays in the queue and blocks nothing behind it. When the confirmation is over, whatever ended it, the line goes after what the dialog says to that, and after the quiet window where it has one. After a yes or a 1 to withdraw a request, every held line also waits for the register's answer, 5 seconds at most. It is worded from the bill as it is then, and dropped when it has nothing left to tell. When the gate cannot say whether it has a confirmation pending, a correction is sent, since a false amount is worse than a question read again. The two lines about a basket marked ready are sent too. An alert and a line of the reading wait, and the gate is asked again every second.
- Safety lines, the outcomes of requests, direct answers and the gate's own lines are never held for that. The notices that a request was not received yet or blocks Ready are not held either. After any of these, a spoken yes does not count and the question is read again (section 9.4). The gate's own question and its "Please say yes or no." are the exceptions: a yes after them counts.
- The queue never says a line of the reading again by itself, after an interruption or a platform error. It tells the reader (section 10.1), which words what is left anew.
- Updates within 750 milliseconds (configurable) are coalesced. One logical change produces one announcement even when a watch and a request both match. When the change also makes false a value the call is still saying, and the announcement does not give the new value itself, the call corrects that value in a line of its own. That line leaves out the answers that the announcement has already given; a corrected line price still names the quantity, and any discount, it is for. A count, a sum, or an answer that names the highest or lowest price or the largest quantity rests on the values of every line it was worked out from, so a change of any of them is corrected too. It does not count as having told the values it does not say: a correction that is owed for one of them still comes.
- That correction takes an optional alert's place in the queue and waits like one, but no alert setting turns it off. While speech is paused it is said as a direct answer, after every other answer that waits (but ahead of the closing words when the call ends), so it comes before an interrupted outcome that waits to be said again. An optional alert about the same change that the pause holds back is said once speech is on again. A quantity or a discount that the correction has already given is then heard a second time, unless a pending confirmation had held that alert back as well.
- Repeat re-renders the last answer from the latest state, so amounts are fresh. When a request's outcome is the last thing the call said, leaving out the keypad menu's lines, 7 and a spoken repeat say the latest request's status as it stands then, without the offer to withdraw it. They say it too in place of an answer that said "Nothing was sent." when a request was sent after that answer. They also say it in place of an answer that said a request was not withdrawn, once that request has been withdrawn, approved or closed, or another request has been sent. 7 and a spoken repeat pass over the keypad menu's lines, "You have left the keypad menu." among them, and say the last answer that is not one of them; a line that closes the menu for another reason, such as that the bill cannot be read, is repeated.
- An outcome that was interrupted is kept and replayed at the next pause in the conversation, before any optional alert or line of the reading, and on keys 6 and 7. It waits while the caller is still speaking, but at most 10 seconds after the last sign of them; while speech is paused, voices count for nothing here. A line about an open state is not replayed once the request has left that state; the newer status is said instead.
- When a key or spoken words are handled before a waiting line has been sent, the call can say that line without a sentence that names a key or words to say, or not say it, where they would no longer do what the sentence says. The first time the welcome and the solo start line are said, the welcome's first three sentences, and the sentence that the cashier is simulated, are never left out for this reason.
- A platform `error` message is recorded without values and unsent speech is queued again. A line that was queued again after an error is not queued a second time. A line queued again goes behind what waits at its priority, except a question that the call asked back: that goes ahead of the answers and readings queued after it, so a new reading, or the line about a key, still comes after it. Three errors in a row produce the feed-loss notice; a key pressed between two errors starts the count again. The consent gate's own speech is handled in section 9.4.
- Help and repeat work without the language model.
- All speech is short, complete text produced after server validation. Model text is never streamed to the caller.

### 9.3 Playback tracker

The tracker answers one question: has this utterance finished playing?

| Variant | Use | Behaviour |
|---|---|---|
| Fail-closed | The default, for live calls too. Section 17 says when a live call may have the other | Always answers "unknown". The consent gate never arms, for a yes or for a key. The question is read again, unless a key asks for it at most twice in a row. Then the caller is told that the request cannot be sent, unless the 45 seconds are up before that. |
| Scripted | Tests, and the development-only typed caller | In tests, completion and interruption are driven by the test. In a typed call, an utterance is complete only when the terminal reports that it has shown the line to its end. It never reports the end of a question by itself, so the time of a yes runs from the end of the whole message (section 9.1). No setting selects this variant, and a phone call never gets it. |
| Event-observing | Selected by `PLAYBACK_TRACKER=event` | Judges playback from the platform's speech events, in the order that live calls have shown (section 20). It answers "finished" only when the platform has reported everything sent for one stretch of speech as played to its end, "interrupted" when the stretch was cut off, and "unknown" while the stretch still plays and when anything is missing, out of order or in another form. For a line that has no answer yet it also tells whether that line is certainly still playing or waiting to be played, and in any doubt it says that this is not certain; the consent gate asks this only for a yes (section 9.4). It takes "finished" back when something out of place follows, and the consent gate asks for the answer again at a yes and at a key (section 9.4). With it a phone call can send and withdraw a request, by voice or by key. It also tells when the question alone was heard to its end, but only when the platform reports a piece of the played text that ends with the question; otherwise the end of the whole message is taken for a yes (section 9.1). It has run on six live calls: four with the keypad test flow, which sends nothing, and two with the conversation, on which a spoken yes sent a request six times (section 20). |

Sending the final text token is never treated as proof that playback completed.

### 9.4 Consent gate

The gate is the only path from a draft to a sent request, and from an open request to a withdrawal.

- A confirmation is single-use and bound to the call, the subject (a draft, or a withdrawal of a request), the target version and the readback utterance.
- The target version of a request about a line is the version of that line. For an addition it is one more than the number of lines that the bill has ever had of that item, removed ones included, and there is none while the item is on the bill. So an item that came on the bill after the readback changes it, also when it is off the bill again, and the yes sends nothing. For a topic alone it is a constant. While the register cannot be read there is no target version, and nothing is sent.
- States: reading, armed, consumed, cancelled, expired.
- The gate arms only when the tracker reports that the readback finished, plus a guard window (default 300 ms). Digits other than 2 that arrive earlier are discarded: an early or buffered 1 sends nothing. A 2 or a clear spoken no cancels in every state, also early and when completion is uncertain: a draft is discarded, or a withdraw offer ends with the request kept open. Nothing is sent or withdrawn.
- While factual replies are withheld, because the source is stale or a gap is open, no readback of a draft is spoken: the call says a fixed line in its place, on which the gate never arms, the draft stays, and "repeat" or 7 has the request read back once a fresh snapshot has arrived. Meanwhile, a line that names 7 for that draft says "to try again" in place of its words for hearing the request again; the call chooses these words each time it sends the line, from the view as it then reads it and from what it can tell of the draft. A key that the gate does not act on while the draft waits unread gets a line that is chosen in the same way: while the bill cannot be checked, the fixed line in its form that names 7 and 2; once it can, that the key did not count and how to hear the request ([FEATURES.md](FEATURES.md#68-fixed-lines), section 6.8).
- When armed: 1 sends once, except while the call is still working out a caller utterance heard in full since the readback began. A 1 pressed in that wait is handled as a yes that does not count (below): it sends nothing, and it is answered with the same line and a new reading, on which the gate arms again. That ends the wait. Until the new reading has been sent, every key but 2 and star changes nothing and adds no line, so a quick double press in that wait cannot send.
- The wait also ends when the call has worked out the words, when 7, a re-prompt, an answer that did not count or a silence has the readback read again, or when the confirmation ends. A replay after an interruption does not end it. A 1 that is discarded, for example as too early, ends it as well, unless the call has asked something back for the words. Words that the call answers with a question back count as not worked out. That holds too when the question back comes only after a silence has had the readback read again: the wait, which that reading ended, starts again.
- This point and the next do not hold for an offer of the call's own, described below. When the caller's words were understood and answered, or refused with a reason, the gate reads the question again right after that line, once for the same words. It does not after a change that was refused because the checkout is closed or the call is not connected to one: the request that waits could not be sent either. The question is read again, too, after the recovery prompt, "I can't help with that." or "I could not use all of what you said." The wait is then over (the one exception is under the limit of readings, below). Words that were answered, or refused with a reason, set the count of failures for this question back to none, and so does a question that the call asks back. The recovery prompt, "I can't help with that." and "I could not use all of what you said." each count as a failure. "You can use the keypad instead.", after two questions back in a row on the same task, counts as the second failure in a row, so the question after it names its keys.
- "Okay" and a few words like it, said alone, are no yes. While a confirmation waits, a closed list reads them without the model: the caller hears "Please say yes or no." and then the question again, and it counts as a failure. [FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5, has the list and the cases in which these words go to the model instead.
- A line that the call has said by itself since the question, such as the connection notice, does not disarm the gate for a 1 and brings no new reading at once. 2 cancels, 7 repeats the readback and re-arms after it finishes. Other digits send nothing.
- When armed, a clear spoken yes sends once too, on the same path as a 1. It needs more than a 1 does: by the rule of section 9.1 its words must come late enough after the question to have been begun after it, and the call has sent no line since the question but "Please say yes or no." The second is asked again directly before the consent. [FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5, has every condition, the words for each yes that does not count, the silence lines and the rule for naming the keys.
- The session offers a final prompt to the gate before anything else. A clear yes or no to the waiting question goes no further: the language model never sees it. The one exception is a yes to a question that the call has asked back. When that question is the last line sent and, by the rule of section 9.1, the yes began after it, the yes goes to the dialog as its answer and is never offered to the gate. The mark on a question back can only lead a yes away from the gate.
- A yes that does not count is answered with a line and a new reading, in every state of the gate, with two exceptions. If the target has changed, the confirmation ends. If the limit of readings is reached (below), the caller hears that it still cannot be told whether they heard the whole question, and nothing is read. The yes itself is not counted as an interruption; a report that it cut off the reading is. The draft's expiry does not move, and nothing of that yes is kept.
- With the event-observing tracker, a yes whose words arrive while the message is certainly still playing or waiting to be played came too early. The caller hears "That may have come too early, so nothing was sent. Let me ask again.", or the words for an offer to withdraw, and the question. The same holds when an unfinished prompt or other words just before the yes have cost that reading. Such a yes never sends or withdraws anything, and it is not counted towards the limit of readings, so it can be asked for again until the 45 seconds are up, as a yes that cut the message off can. The readings it asks for are played one after another. The gate does not ask the tracker this for a silence. So when several readings wait, and playing them takes longer than the call waits in silence, the call says by itself that it could not confirm the end of the message and reads the question again, within that limit. What was handed to the platform is not taken back when the 45 seconds are up, so the line that says so can be heard later. When the playback is in doubt, for example after a key during the message, an unknown event or a platform `error`, and always with the fail-closed tracker, a yes that finds the reading still in flight is answered with the line that the end of the message could not be confirmed, and is counted towards that limit. One that finds the reading cut off, or lost to an unfinished prompt or other words, is answered with the line that it may have come too early. It is counted only while the tracker has told nothing of any reading of this question. Once the call has said that it still cannot tell, a yes hears that line again.
- An unfinished prompt that comes in the guard window, after the whole message has been reported as played to its end, counts as an interruption, as it does during the reading. The question is read again after the wait described below, and until that new reading has finished and its guard window has passed, a 1 does not count. A clear yes that comes after the first guard window and before the new reading is still judged by the time of its words (section 9.1), against the reading that was heard, and can count. The unfinished prompt is a sign of when it was begun, like any other. Such a yes does not count after a 1, a 7 or an `interrupt` message in between, after complete words in that guard window, once something has put the end of the reading in doubt, or when that was the third interrupted reading, after which the call stops replaying.
- An `interrupt` and complete words in the guard window act as they do during the reading. So do 2, which cancels, and star. Any other key in that window, 7 included, is discarded: it does not count and does not interrupt the reading, so nothing is read again for it, and the gate still arms on time.
- Speech that interrupts a readback, other than a clear no, cancels the confirmation, and the readback is replayed before the gate can arm again. The draft itself stays, unless the speech is a new request, which replaces it. The call then says once, before the new readback, that the old request was cancelled and nothing was sent, unless the new one only corrects it ([FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5). That line is not part of the readback, and the gate arms only on the end of the readback. After three interrupted readbacks of one draft the call stops replaying, says nothing was sent (for a withdraw offer, that the request was not withdrawn), and offers "repeat" or 7, "no" or 2, or the keypad menu. Words that the call answers, refuses, cannot help with or did not catch have the question read again all the same, within the same 45 seconds; a sound without words does not.
- An interrupted readback is read again after the quiet window (`ALERT_QUIET_MS`, 1.5 seconds by default) once the caller's words are complete. While their end is not reported, the gate waits at most 5 seconds after the last sign of speech, or the quiet window if that is longer. The 5 seconds are a constant chosen without a live call. A key pressed at the end of the wait, within the coalescing window (`COALESCE_MS`, 0.75 seconds by default), can delay the reading by up to that window.
- When a platform `error` arrives and the readback in flight was the last thing sent, it is read again as a new utterance. Only the new reading can arm the gate. If the platform did play the first, the caller hears it twice, and a yes or a 1 after the first sends nothing. The refused reading is not counted as an interruption, and the draft's expiry does not move. A reading that was itself read again for an error is not read again for another.
- A draft ends by consent, by 2 or a clear spoken no, by opening the keypad menu once three interrupted readings have stopped the replays, by pause, by expiry after 45 seconds, by being replaced by a new request, when its target line changes, or when the call ends, the lane is reset or cancelled, or the cashier completes the checkout. No other speech ends it, except an offer of the call's own, which the next point describes.
- After a question that the data cannot answer (`noData`), alone in its sentence, the call drafts the topic `itemQuestion` and reads it back in the same message as "I don't have that information." It names an item only when the model's reply gives exactly one, that item has an active line, and the caller's words bear it out: they name it and ask about no other item on the bill, or they name none and point at one, and it is the item spoken of before, or nothing was spoken of that they could mean. In every other case it names no item. The draft passes this gate like any other. Two things end it sooner. Words that are no answer to it, "okay" among them, drop it without a comment and are answered as if it had not been there. 10 seconds of silence (`OFFER_LAPSE_MS`) end it with "All right, nothing was sent." They count from the reported end of the last reading that is queued, or from its estimated end, after everything sent before it, when none is reported. Only a reading that the caller asked for ("repeat", "which keys", 7), one after an answer that did not count, and one after the reading sent last was cut off start the estimate and the count anew. The estimate follows the reports: a line that is reported as played to its end or as cut off is over, with everything sent before it, and what was sent after it counts from that report. While the time allowed for the reading still runs, it is set anew from there, sooner or later than before. After a key during the message that leaves the playback in doubt, the end of the question asked again is not reported to the dialog, so the 10 seconds count from its estimated end. After one such key, with nothing else waiting to be said, that is before the 45 seconds are up, and the offer ends with its own line. A reading that the gate repeats by itself starts neither; a report that it was played to its end restarts the count, unless a sound of the caller has come since. So on a call that is never told the end of a message, the offer ends 10 seconds after the estimated end of its first reading. The estimate only ever ends the offer: no yes and no 1 counts because of it. A sound without words starts the 10 seconds from that sound, and not before the time allowed for a message that may still be playing is over. While the platform reports that the caller is speaking, the offer is kept for at most 10 seconds after the last sign of the caller (`SPEAKING_AT_MOST_MS`); then the 10 seconds of silence run. A key other than 1, 2, 7 and star that comes after the message has finished leaves the count as it runs. "Repeat", "which keys" and a yes that did not count keep the offer. When the gate ends it because its 45 seconds are up or its item changed, the call says the same "All right, nothing was sent." in place of the lines for a request. No offer is made beside another question or request, while a confirmation waits, while a request is open or that cannot be told, while the bill cannot be checked, on a closed checkout, or while speech is paused. On a call that is ending the offer cannot be opened, and the question gets the plain answer ([FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5). The log has `topicOffered` and `offerLapsed`, without the topic, the item or any words.
- While a confirmation is pending, digits other than 1, 2 and 7 do nothing to the request and are not treated as hotkeys. The call may say that the key did not count, or read the request again.
- The same gate guards withdrawal. Pairing does not use it (section 6.7), so with the fail-closed tracker a live call can still pair, hear the bill read, ask questions and hear alerts. Only sending and withdrawing a request are blocked.
- A partial, mixed or unclear answer never confirms a request or a withdrawal. Neither does an early key, nor a yes that, by the rule of section 9.1, may have begun too early. That rule relies on two assumptions about the platform, and on the guard window for the time that sound takes on its way, all named there. The call cannot tell who spoke, so a clear yes from someone nearby, said after the question has ended, can count as the caller's and put a request on the cashier's screen. This risk is accepted: the cashier still decides. No words approve, decline, apply or close a request, and none edits the bill. The spoken yes at the store and lane readback only asks for the connection (section 6.7).
- If completion is uncertain the gate stays closed and the question is read again, at most twice in a row unless a key asks for it. After that the call says that it still cannot tell, and reads nothing more by itself, also not after words that it answered or could not take up. From the second failure in a row for the question on, with the failures before the limit counted, the line for words that it could not take up gives "repeat" or 7 and "no" or 2 ([FEATURES.md](FEATURES.md#68-fixed-lines), section 6.8). Until a reading is known to have finished, help asked for in speech then offers no yes, only the no and questions about the bill, or the no alone for a request while the bill cannot be checked. "Repeat" or 7 has the question read again. This holds for an armed gate too. At a yes and at every key other than 2 and star it asks the tracker again whether the readback finished, and at a yes and a 1 once more directly before the consent. If the answer is no longer "finished", nothing is sent or withdrawn, the caller is told that it could not be confirmed that the message finished playing, and the readback is read again. Only a yes or a fresh 1 after the new reading counts. An armed gate does not act on such news by itself, also when a platform `error` arrives: it asks the tracker at the next answer, or after about 5 seconds of silence.

### 9.5 Pause mode

- New speech is discarded in the application and pending drafts are cancelled.
- While speech is paused, a `config` message asks the platform to let only keys interrupt messages. Requested updates, the reading of the bill and keypad controls keep working.
- The caller is told that the microphone may still send audio to providers.

## 10. Dialog and services

- Keypad maps per context are data tables. The same tables drive the tests, and the keypad documentation is checked against them. The maps are specified in [FEATURES.md](FEATURES.md).
- A key with no action in the current context gets one short fixed prompt pointing to what 0 does there, where 0 does anything, at most once in 10 seconds. The exceptions are 8 and 9 on a staffed call, which are ignored silently except where digits are typed (at the welcome they get this prompt, like any other key with no action); star while a quantity is typed, which clears the digits without a word; and digits other than 1, 2 and 7 while a request waits, which do not get this prompt.
- The reading of the bill, exact keys, totals, request status, alert events and all confirmations bypass the language model. So do the spoken choices at the welcome and in the pairing, "go back" in the code entry among them, a clear yes or no to a readback or an offer to withdraw, "okay" and the words like it in answer to one (except in the cases of section 9.4, which [FEATURES.md](FEATURES.md#65-confirmation-discipline), section 6.5, lists), "I'm finished" with the phrases like it, the yes and the no to "Shall I go on?", and the short sentences for help, the keys, a repeat, the status, "stop listening", how much of the bill is read, "what did I miss" and "stop" ([FEATURES.md](FEATURES.md#62-key-map), section 6.2): closed lists in the application read them.
- Voice code reaches the rest of the system only through four facades: query (read-only facts with freshness guards), draft (create, read back, expire, cancel), request (submit through the gate, status, withdraw through the gate) and session (pairing steps, starting a solo demo, the three solo signals). None of them can write to the register.
- While a request is open, a new change request is not drafted: the caller is told a request is already open and, in answer to speech, that they can ask for its status, or, in answer to a key or while speech is paused, that 6 gives it. A request to remove, change or check an item that is not on the bill is not drafted either.
- An addition is drafted only from an `addDraft` of that very item in the reply, alone or among several requests, and with the quantity of that `addDraft`. The application decides from the bill what it is. An item with an active line gets a relative change of that quantity, with every check that such a change has. An item of the store without one is drafted as an addition, unless the caller's own words are a question, a report or a negation, or take the item away or ask to check it. Some words that ask for no addition, such as "reduce the filter coffee", do not stop a wrong `addDraft` (EC-INT-54), and some that do ask for one, such as "get me a filter coffee off the shelf", are refused as not on the bill (EC-INT-55). Where the words ask to have one item of the store that is not on the bill, and name it, a resolution that would end in "not on the bill" becomes the recovery prompt, and a question of the call that waits stays open (EC-INT-52). The words choose that line and never make a request. A counting unit alone ("a bag") names no item that is off the bill. When the words fit several items, the call asks which one is meant, whichever was proposed; so it does for "add a coffee" with one coffee on the bill and another only in the store's list. Words for more of what is there ("one more coffee") stay a relative change. The quantity must follow from a number that the caller said, and is one when none was said, also for "some"; one that does not follow makes the reply unusable. No number follows from "a couple of", "a few", "several", "lots of", "a bunch of", "a handful of", "twice", "thrice" or "double", so these give no addition, whatever number the reply has. That list is closed: "many" and "a lot of" are not in it, and with them a proposal of one is read back (EC-INT-48). A number above 99 is refused with the limit of an addition, one to ninety-nine, and words that set a price are refused as for a line.
- An answer to that question is an addition by the same rule. The usual checks cannot tell what a number in the words was said of, so a wrong number that was said of something else can be read back. When the words that led to the question were not all kept, an answer that only names the item needs those words: any reply that proposes something for it, or says that an item or a count is missing, is refused as not all heard, and the question is over. An answer that asks by itself is read back when the reply holds the `addDraft` (EC-INT-46). Otherwise, when an answer names one item offered and does not refuse it, and the reply finds no request, or only a quantity or a change of that item, or a change of another item that the words do not hold, the caller gets the recovery prompt and the question stays open. The caller does not hear that the item is not on the bill. An answer that asks or tells something ("is there filter coffee?", "it is the filter one") gets the same, also when the reply holds the `addDraft` (EC-INT-51). A question offers an addition only when the words that began its task ask to have an item, so after "remove coffee" the line "not on the bill" stays for an answer that only names the item, also when the reply holds the `addDraft` (EC-INT-23). An answer that names none of the items, such as "that one", adds nothing. A proposed addition is dropped with "All right. Nothing was sent." when the answer holds "not" or a short form of it, "never", "maybe", "perhaps" or "later", and names no item on the bill. An answer that also names one can begin a task of its own, for which this check is not made: with tea on the bill, "maybe add the filter one and one more tea" is read back as one filter coffee when the reply holds the addition, and the tea is named as still to be asked. "Filter coffee later" and "no filter coffee" get the same line in place of "not on the bill" when the reply finds no request or only a quantity or a change of the item. "I don't want the filter coffee" gets "Nothing was sent." for a clarification that names no change, and "I can't help with that." for a reply that it cannot help; the question is over in both cases. A refusal in other words can still be read back when the reply wrongly proposes the addition; nothing is sent without a yes or a 1 that passes the gate. Another request that the reply holds goes first, and the item is named as still to be asked. When the reply holds the addition as well and the words go on to nothing else, the order in the reply decides: an addition that comes first is read back, a bag that comes first is read back instead, and a removal of the tea that comes first leads to the recovery prompt, with the question kept. The item is not named when the answer holds one of the words of denial above, "none" or "zero", or a no that the call knows. The question has no time limit. It is over once other words of the caller have been answered, but not by words that were not understood (unless they name only other items on the bill), a repeat, help, or a key that only tells something. It is also over as soon as any confirmation is opened after it, by words or by keys, whatever becomes of that confirmation.
- A topic can come from a question or a plain sentence. Words that only decline it, or say that it need not be done, refuse it, and words that only confirm or approve never become one. An `itemQuestion` is taken as a question instead when the words are only a question, name no person who could be asked and do not ask to have somebody asked: as `quantity` when they ask how many there are or why so many, and otherwise as `noData` (EC-INT-04, EC-INT-38). [FEATURES.md](FEATURES.md#f04-clarification-and-request-types), F04, has the limits. The item is the one that the reply refers to for that topic, and never another. It counts only for `itemQuestion` and `itemReplacement`, only when it has an active line, and only when the caller's words name it, or name none and point at it; otherwise the topic goes alone. So it does for "remove the bread and ask the cashier about it" when the reply gives the tea. When the words name only other items for the topic than the one proposed, the caller gets the recovery prompt and nothing is drafted (EC-INT-53).
- An addition replaces a waiting addition of the same item as a correction. A topic corrects nothing: when it replaces a waiting request of the caller, that one is told as cancelled first (section 9.4).
- One utterance can hold several questions and requests. The first three questions are answered, in the order asked, as one line. Then only the first request is taken up, as if it had been said alone. The first is the one that comes first in the caller's words, whatever order the reply has; where the words do not show the order, the reply's order stands. A request that the reply leaves out is not taken up, but is named with the others where the application finds it in the words. The others are named as still to be asked, two or more topics each by fixed words of its own, and nothing is drafted for them, also when the first is refused.
- A request that the caller tied to a condition is drafted without it. Directly before the readback the call says "I can't pass on a condition, so this is the request without it." The sentence is not part of the readback: a repeat and every later reading leave it out, and it is not said when no readback follows. Rules recognise the condition; one put in a way that they do not know is left out without that sentence.
- "Shall I go on?" after a part of a long list is asked only while no draft and no offer to withdraw waits, speech is not paused and the keypad menu is closed. The consent gate is never offered the answer to it. The place in the list is kept with the versions of the lines on the bill. It is dropped with the caller's next words or key, with a confirmation that comes to wait, and with the end of the link.
- A separate probe flow (greeting, one question through the model, the spoken sample total, and a consent probe that takes keys alone and sends nothing) runs only when `VOICE_FLOW` is `probe`. Its keypad test stays open for 120 seconds, and for 120 seconds again after star, so that there is time to press a key and speak several times. A draft and an offer to withdraw stay open for 45 seconds. It exists for the first live-call checks in section 20.
- Queries answer from the current snapshot. Unknown data and zero are different answers. "No item discount is listed" is said only with fresh and complete discount data, when the store's offers can be read and none waits. Totals are never hard-coded. A total that would be after a change is worked out from the snapshot by the rules of the domain package, is never stored, and is said with the words that the bill has not changed. It is given only when the same sum over the lines as they are gives the register's own total.
- While the bill cannot be read, because the source is stale or a gap is open, 3, 4 and 5 say why the answer is unavailable; a spoken question about the bill hears only "I cannot check the bill right now.", which the words for a request that waits for its answer can follow.
- A record of facts already spoken, by revision, lets the session correct a value that was stale when it was said (section 9.2). A value that may have been playing when the bill could no longer be read is compared once, when the bill can be read again.
- Relative changes ("one fewer") arrive as a `relativeQuantityDraft` carrying only the count the caller said. The application computes the absolute target from the current quantity and checks it is between 0 and 99. With no count, or a count that does not agree with the words, the caller is asked "How many should remain?". The readback always states the absolute target.
- The development-only typed caller is a terminal that connects to the running local server. The server gives a typed call the same call session, dialog, consent gate, facades and teardown as a phone call, over the same register. Three things differ. The call comes over a development-only socket with no platform signature: the server checks that the handshake looks like the terminal's own, which is a guard for a development server and not a sign-in. It has no caller's number, so all typed calls share the one limit on code entries of callers whose number is withheld. And the terminal's report that a line has been shown takes the place of a playback signal (section 9.3), so a typed call proves nothing about consent on a live call.

### 10.1 The reader

`voice/dialog/reading/` reads the bill aloud, as [FEATURES.md](FEATURES.md#f03-bill-read-aloud-watches-alerts-pause-and-repeat), F03, describes. It reads through the query facade, writes nothing and makes no request to the language model. Its words are templates in `voice/templates/reading/`.

- **What is kept.** For each item (SKU and variant) the quantity, line price and discount last told, and for the bill the total and the offers told. There is no list of events. What is left to say is the bill as it is now, compared with what was told. So a duplicate event changes nothing, a change that was undone before it was told leaves nothing, and scans that come faster than speech are put together by themselves. The record is kept at every setting, so going back to every item tells the difference once.
- **One line at a time.** A line is queued only when the lines before it are over and nothing holds the reading, and it is worded as it is sent. So a notice, an outcome or an answer waits at most for one line.
- **Order.** First the items on the bill at the start, three to a line, with "Shall I go on?" after six. Then changes, up to four in a sentence. Then the total, with the offers not told yet, once nothing else is left and no write has come for `BILL_TOTAL_PAUSE_MS`. Then, once in a call, how to change the reading.
- **What holds it,** in this order: the call is ending; the bill cannot be read; a confirmation waits, or the gate cannot say; the keypad menu is open; the caller's words are still being worked out; something else waits to be said; a question of the call waits for its answer, for 8 seconds at most; the caller is speaking, or the quiet window after that is not over; a line is still being said. It looks again after each event, and every now and then while something is left, so that an end that was never reported does not leave the shopper without the bill.
- **Told.** Every line that the call sends and that states a fact of the bill is followed, answers, outcomes and corrections among them. What it stated counts as told when the line is over and was not cut off. A line is over when the playback tracker reports its end, or, where the tracker reports none, when the time that its words take by the estimate has passed: 1 second and 0.45 seconds for each word. After a key, a line that is not reported as cut off within half a second is taken as over by then, unless it was sent less than a second before the key. A line that was cut off, refused, or lost in a platform error has told nothing. What it was about is said again, even when the bill is back to what was told before it, since the shopper may have heard a part.
- **With `PLAYBACK_TRACKER=fail-closed`** no end is ever reported, so the reading goes by the estimate alone. "Told" then means sent, not reported as cut off, and the estimated time over. It is no proof that the shopper heard the line. Nothing of this touches the consent gate, which never uses the estimate to take a readback as finished.
- **Noise.** After three lines in a row that were cut off, refused or lost with no word and no key, what is left is said one sentence at a time, and each try waits for 5 seconds of quiet.
- **The line at Ready.** The reader does not word it. But when that line was cut off or refused, the reader says when it may come again: at every setting, and before any line of its own. It waits for what holds the reading, with two exceptions. It does not wait for the answer to a question that was itself cut off, nor for other lines in the queue, where it takes its own place. The outcomes dialog then words it from the bill as it is. It is said again three times at most.
- **What is left as the checkout is completed.** At `items` the conversation asks the reader for the lines it still had to say of the items (`untold`), before it stops the reader. It gets the difference between the bill and what was told, with what is being said now counted as told, up to four changes in a line and as many lines as it takes. The total, the store's offers and the line after the first total are not in it. The lines are worded as the announcement arrives and are sent as answers, ahead of the final bill and the closing words, since a line of the reading would be dropped once the call is ending. An outcome that still waits then is worded without the bill, so it has told nothing of its change, and the change is in these lines. A fault leaves these lines out and nothing else. There are none when the bill cannot be read, and when the checkout is cancelled or the lane is reset.
- **The final bill.** The conversation keeps whether the line at Ready was held and never sent, was cut off or refused and not said again, or was said without the total because the bill could not be read and the same line had not been heard with it before. When the checkout is then completed, the outcomes dialog says the final bill before the closing words. It words that line as the announcement arrives, since the link ends in the same step and the bill cannot be read after that. For a yes, a no or a “stop” after a cut there are two limits. Both are compared with the moment of the cut, count from when the line was sent and the lines before it were over, and are assumed and not measured. Once the words before the offer have had 250 milliseconds each, a no is an answer to it. Once they are over by the estimate above, the total counts as heard. After any other cut, or a refusal, the line counts as not heard until it is said again. The message that ends the call goes out with the closing words, so nothing can be said again after it: a line that is still playing then, and is cut off, is lost. What live calls have shown of lines sent right before that message is in section 20, item 2.
- **Settings.** `items` (the default), `totals` and `nothing`, for the length of the call. At `items` the alerts and the watch say nothing of their own. A value that was heard to its end, by the tracker's report, is then not corrected, since the reading tells the new one. At the other two settings alerts and corrections work as section 9.2 describes.
- **Logs.** `billRead` with the kind of line, `readingLevel` with the setting, and `readingFailed` with a step. No item, count or amount.

## 11. Language model adapter

### 11.1 Interface

`IntentProvider.propose(context, signal)` returns a parsed intent or a typed failure (`timeout`, `invalid`, `refused`, `unavailable`). Two implementations exist: a scriptable fake for local mode and tests, and a live provider. Production refuses to start with the fake.

A provider can also have `prepare(signal)`, which the live one has and the fake one does not. It sends one small request with the same model, settings and reply format as a question, and the fixed words "what is the total" with no product and no earlier turn. It takes no context, so nothing of a call, a basket or a caller can be in it. Its reply is checked and dropped. It is there because the provider compiles a reply format before the first request that uses it, and keeps the result for at most 24 hours after its last use.

- The server prepares the model as it starts listening, and again when a call connects if the last reply that could be used, to a preparation or to a question, came more than one hour ago (`PREPARE_AGAIN_AFTER_MS`). One hour is well under 24, since 24 hours is the longest the result is kept, not the shortest.
- One preparation runs at a time, and nothing waits for it: not the start, a call or a question.
- It has a limit of its own, 30 seconds (`PREPARATION_TIMEOUT_MS`), not the limit of a question, since it exists to wait for a slow first request. It is aborted when the server closes.
- A preparation that failed is not repeated by itself. The first call that connects a minute or more after the failure (`PREPARE_PAUSE_AFTER_FAILURE_MS`) sends one again, so an outage does not get one more request with every call.
- It leaves one log line, with its duration and `ok` or the class of its failure. A failure changes nothing else.
- Only the server's own entry point turns it on. An app built any other way, as in the tests, sends no such request, and neither does a server with the fake provider.

### 11.2 Intent schema

```ts
type Intent =
  | { kind: "query"; field: "quantity" | "unitPrice" | "linePrice" | "size" | "discount" | "total" | "repeats" | "changes" | "status"; ref?: string }
  | { kind: "watch"; ref: string }
  | { kind: "alerts"; repeats?: boolean; discounts?: boolean }
  | { kind: "reading"; level: "items" | "totals" | "nothing" }
  | { kind: "quantityDraft"; ref: string; absoluteQuantity: number }
  | { kind: "relativeQuantityDraft"; ref: string; delta: number }
  | { kind: "removeDraft"; ref: string }
  | { kind: "reviewDraft"; ref: string; subject: "price" | "discount" }
  | { kind: "addDraft"; ref: string; quantity: number }
  | { kind: "topicDraft"; topic: RequestTopic; ref?: string }
  | { kind: "questions"; questions: OpenQuestion[] }
  | { kind: "several"; questions: OpenQuestion[]; requests: Request[] }
  | { kind: "clarify"; change?: "item" | "count" | "range"; ref?: string }
  | { kind: "help" | "repeat" | "stopWatch" | "finish" | "nonsense" | "unsupported" };

type OpenQuestion = {
  ask:
    | "quantity" | "size" | "unitPrice" | "linePrice" | "discount" | "offer" | "onBill" | "line"
    | "itemCount" | "unitCount" | "sum" | "dearest" | "cheapest" | "mostUnits"
    | "total" | "totalBeforeDiscounts" | "discountsTotal" | "changes" | "status"
    | "totalIfQuantity" | "totalIfChange" | "totalIfRemoved" | "totalIfOffer"
    | "noData";
  of: "named" | "all" | "discounted" | "offered" | "several" | "removed" | "store";
  refs: string[];
  number: number;
};

type RequestTopic =
  | "itemQuestion" | "itemReplacement" | "itemNotInStore" | "bag" | "packingHelp"
  | "payment" | "receipt" | "wait" | "talk";
```

A `Request` is one of the six drafts, or a `clarify` whose `change` says what the request lacks: a single item, a count, or a count that a line can hold.

- `query` is one plain fact. `questions` is any other question, or several. `several` is two or more tasks of which at least one is a request.
- In a question, `of` says which items are meant: those in `refs`, all on the bill, those with a discount, those with an offer that is not on the bill yet, those with more than one unit, those taken off, or those that the store sells and that are not on the bill. `refs` is empty unless `of` is `named`. `number` is 0 except for `totalIfQuantity` and `totalIfChange`.
- `reading` sets how much of the bill is read aloud: every item, only the total, or nothing. The common wordings are read from a closed list before the model is asked, so it sees only the others. Like a change of the alerts it sends, cancels and withdraws nothing.
- `noData` is a question about the bag or an item that neither the bill nor the store's list can answer. The call says so and, where it can, offers to ask the cashier (section 9.4).
- `nonsense` is for words that make no sense together, or are no words. It gets the recovery prompt, with the same steps as an invalid reply, and no question about an item. The log line of the resolution has the fixed reason `notUnderstood`. A `clarify` with no `change` is for words that make sense but leave open what is meant, and the caller is asked which item.
- `addDraft` carries 1 to 99 units of an item. The reference can be one of the store's other items or one on the bill; the application decides what it becomes (section 10). `topicDraft` takes a reference only for `itemQuestion` and `itemReplacement`. One with `itemQuestion` is answered as a question when the words are only a question (section 10).
- A list holds at most 24 entries. A longer one makes the reply invalid. That the call answers three questions at a time is a rule of the application, not of the schema.

The live provider does not fill in this type directly. It fills in a smaller form: a list of questions and a list of requests, or one of the other kinds by name. The form has one choice between shapes, every property is required, and it holds closed lists of words. The provider limits how many optional properties and choices a schema can hold and how large it can be once compiled, and it does not take a range for a number or a longest length for a list. The application checks those itself as it turns the form into an intent:

- One plain fact becomes a `query`, and one request becomes its draft. Two or more tasks with a request become `several`.
- The names `readItems`, `readTotals` and `readNothing` become a `reading` with its level. They carry nothing else, so the form gained no property for them. `nonsense` too is one more name among the replies that carry nothing else.
- In a request, `do` is `setQuantity`, `changeQuantity`, `remove`, `checkPrice`, `checkDiscount`, `add` or `callCashier`, and `topic` is one of the nine topics or `none`. `callCashier` becomes a `topicDraft`, and with `none` the form is invalid. With several items it goes without an item. `add` becomes an `addDraft`, of one unit when its number is 0. A topic beside any other request is left out.
- A request without one clear item, without a count, or with a count out of range becomes a `clarify` that says so. A question about a named item without an item becomes a plain `clarify`.
- An extra that changes nothing is left out, such as a number beside a question that uses none. A form that contradicts itself is invalid.

`finish` means that the caller is done with the call or has nothing more to ask. It never means payment. A wish to pay, or a question about paying, is a request for the cashier's help with the topic `payment`, and the call reads back "Ask the cashier about paying?" No line says that a payment was made. `unsupported` is left for words that only approve or confirm something, that tell the call to approve, send or override by itself, or that have nothing to do with the store, the checkout or shopping. In a solo demo `finish` does exactly what key 8 does (section 13). On a staffed call it changes nothing, and the call says "The cashier finishes the checkout." In the keypad menu it gets the menu's answer to speech. While a draft or an offer to withdraw waits for its answer, it is answered as `unsupported`, the question is read again (section 9.4 has the one exception), and nothing is sent, cancelled or withdrawn. The common phrases for it are read from a closed list before the model is asked.

### 11.3 Request and validation

- Context sent: recent relevant turns, the names and sizes of the items on the bill with short-lived references (`r1`, `r2`, ...), those of the store's other items (`s1`, `s2`, ...), any pending clarification, and the redacted utterance. Of a pending clarification go its kind and the references of the items that the question offered, in the order offered, those on the bill (`r...`) and those of the store (`s...`). An item that is in neither list sent is left out. Nothing else goes with them. At most 12 items of each kind go, those that the caller named first. The store's items are left out when its list cannot be read, and no item is sent while the bill cannot be checked. No quantity, price, discount or offer is sent, so the model cannot state one. Phone numbers, codes, session keys and long digit runs are never sent. A transcript is never used as a cashier note.
- The live provider is called through its official SDK's structured-output helper with a Zod schema, so the reply is constrained to the form of section 11.2. The strict intent schema still decides.
- Validation after the reply, in this order: strict parse of the form (unknown properties rejected); the intent schema, with the quantity range 0 to 99, and 1 to 99 for an addition; per-kind field requirements; every reference is one that was sent; then the application's checks against the caller's own words and the line's current state. An invented reference is rejected. For a relative draft, `delta` must be a non-zero whole number and the computed target must be between 0 and 99.
- The check against the words can refuse a proposed request or have a question asked. It can also decide which line the caller hears. It never makes a request and never alters one. No list of sentences or verbs is a condition for a draft. What follows is for a change or a review of a line; section 10 has the checks of an addition and a topic. Nothing is drafted when the item is not on the bill or the words name another one, when two items fit, when a new quantity does not follow from a number that was said, when part of the words was cut or taken out, when the check recognises the words as a question, a report or a negation, when they decline a question that the call asked back, or when the proposal is of another kind than the words ask for ([FEATURES.md](FEATURES.md#f04-clarification-and-request-types), F04).
- That check goes by rules, and people say things in more ways than rules know. For words that it recognises as a question, a report or a negation, no change, review or addition is drafted, whatever the reply proposes; the tests hold this for the sentences they list. A question, a report, a negation or the words of someone else, put in a way that it does not recognise, can still be read back as a request when the reply wrongly proposes one. That sends nothing: the caller hears the exact request, and only a clear yes or a fresh 1 after it sends it (section 9.4).
- Where the words hold a name that the application does not know, or an unknown verb right before the item, there is nothing to compare. The proposal is then read back as it is, and the caller's answer decides. A condition in the words is not checked (section 10).
- A discount query without an item lists all discounts, and the store's offers that are not on the bill yet. For a question about one item that is asked alone, the item that the caller's words name comes before the one in the reply, and words that fit two items on the bill bring a question back. Among several tasks in one sentence the references of the reply stand. A question there that has none is about the items that the words name, each of them when the words fit several. Only when the sentence names nothing, and speaks of no cheapest or dearest item, is it about the item spoken of last. When that leaves the item open, the answer is "I'm not sure which item you mean. Please ask about it by name." A follow-up such as "the instant one" can resolve an outstanding clarification. A new item reference or an ambiguous pronoun discards the previous assumption.
- The request uses a low reasoning-effort setting, an output limit of 1792 tokens, a client timeout of `MODEL_TIMEOUT_MS` (default 3000) and no automatic retries, so a slow reply cannot exceed the budget. The request is aborted when its turn is invalidated.
- The output limit is at least twice the length of a reply with three questions about every item that can be sent, with room for reasoning on top. A test checks that.
- The stop reason is checked before the content is read. A refusal or a truncated reply is a typed failure.
- On two consecutive clarifications on the same task, the caller gets a short recovery prompt and the keypad options. On timeout or invalid output, the caller gets a short recovery prompt that at the first failure asks to hear the words again and names no key, and that gives the keypad options from the second failure in a row on ([FEATURES.md](FEATURES.md#61-speaking-rules), section 6.1, says what counts). While a readback or an offer to withdraw waits for its answer, the prompt names no key, and the question is read again right after it, from the second failure in a row on with its keys. Once the call has reached its limit of readings (section 9.4) it no longer reads the question again by itself. The prompt then asks to hear the words again at the first failure in a row for that question, and names no key. From the second failure in a row on, and always after two clarifications in a row on the same task, it says how to hear the question again ("repeat" or 7) and how to end it ("no" or 2).
- Raw model payloads are never written to application logs. Logs record latency, outcome class and intent kind only.

While a question is with the model, and when its answer is lost:

- A caller who has had no answer 1.5 seconds after the question was handed on (`WAITING_LINE_AFTER_MS`) hears "One moment." once for that question. It is said only while the question is still open: not after a newer question, a key, an interruption or a pause, not once the call is ending, and not once the bill can no longer be checked or can be checked again, since either change gives the question up. It is never what 7 or a spoken repeat says again, and the reply latency (section 16) measures the time to the answer, not to this line.
- It is not said while a draft or an offer to withdraw waits for its answer. The consent gate reads an interrupted readback again at about the same moment, and arms only once that reading is reported as played to its end. Another line beside the reading could be played in one stretch with it, and so delay the arming or have the readback read once more.
- An answer or a failure line can be cut off by the caller's voice before any of it was heard. The server takes that as certain only when the platform reports the interruption and has sent no event about the call's own speech since the line was sent, on a call where it has reported speech before. If the caller's new words are then no new question (an unsupported request, words that could not all be used, a failure, or a question back that has no item to offer and is not about a change), and their sentence held no other question or request, the lost line is said again first, once, worded from the current state, and then the line for the new words as always: the recovery prompt, the refusal or the question back. When both would be the same failure line, it is said once. Only the last answer is kept for this, with no limit of time. A new question or any other task is answered alone, and drops the lost line, as a key does. A question back is never said again this way, and while a confirmation is pending nothing of this applies.
- The lost line is dropped when, since it was sent, the call has said an outcome, a safety line, a correction of a value (section 9.2), or any line that states one of the facts it stated. That is decided as the line is about to be sent, since an outcome can be waiting ahead of it. The answer to a request to follow an item is also dropped by any alert, which may have told that following ended. "One moment." drops nothing, and an alert about something else drops no other line. When the lost line was the status of a request, an outcome that waits to be said again is said in its place.
- The caller's voice ends a question that is still being worked out. If neither words nor a key follow within 5 seconds of the caller's last sign (`WORDS_AWAITED_MS`), the caller hears "I did not catch that. Please say it again." once, or the line with the keypad if this is the second failure in a row. Nothing is said for it while a draft or an offer to withdraw waits for its answer, or while speech is paused.
- The keypad test flow (`VOICE_FLOW=probe`) says "One moment." by the same rule, but never says a lost line again: the readback of its test request follows its one answer at once and is pending from then on. When a sound of the caller has ended its question and neither words nor a key follow within the same 5 seconds, it says once "I did not catch that. Please ask your question again." It says this only before its keypad test has opened, and not while speech is paused.

### 11.4 Model choice

The model is configuration (`AI_MODEL`). A phone conversation needs a low-latency model that reads the intent correctly. `claude-opus-5-5` was chosen on 22 December 2026 after one comparison run of the 97 scripted utterances that `fixtures/utterances.json` held at that time (`scripts/model-compare.mjs`):

| Model | Correct intents | Median response | 95th percentile | Slowest |
|---|---:|---:|---:|---:|
| `claude-haiku-5-5` | 88 of 97 | 957 ms | 1800 ms | one timeout, at 3011 ms |
| `claude-sonnet-5-5` | 97 of 97 | 1382 ms | 1877 ms | 2217 ms |
| `claude-opus-5-5` | 97 of 97 | 1106 ms | 1560 ms | 1925 ms |

This was one run of typed text, not speech from a phone call. It measures the model alone, not the time a caller waits. It used a reply format in which a reply held one task.

On 1 January 2027 `claude-opus-5-5` was run once more, again with typed text, on the 199 utterances that the list held that day. In the form of that day a reply could already hold several questions and requests. 186 of the 199 replies were as expected. After the first request the median was 1318 ms and the slowest 2987 ms.

On 2 January 2027 it was run once on the 225 utterances that the list held then, again with typed text. The provider accepted the present form, in which a reply can also hold an addition, a request for the cashier's help, or `nonsense`. 211 of the 225 replies were as expected. None timed out and none was invalid. The first request took 4238 ms. Of the others the median was 1878 ms, the 90th percentile 2213 ms, the 95th 2768 ms and the slowest 4358 ms. The longest reply had 292 of the 1792 output tokens allowed. The clearest mistake was "Why two?", asked about the coffee, which came back as a request to ask the cashier.

The form is the same since that run. The application now answers such a question itself (section 10). The prompt and the list have changed, and the new ones have not been tried on a live model:

- The prompt now says that how many there are of an item, or why so many, is a question of quantity. Words that fit several items make one request that lists them all. A wish to ask the cashier about an item that is not named is a request for help without an item.
- The list now has 240 utterances.

### 11.5 Time limit on live calls

The default of `MODEL_TIMEOUT_MS` is 3000. On the first live call the one question asked was given up at that limit, after 3078 ms, with no reply. Whether the first use of the reply format was the cause is not known.

The value proposed for the host is `MODEL_TIMEOUT_MS=6000`:

- It is about 1.4 times the slowest reply after the first request in the latest run, of 2 January 2027 (4358 ms). The first request of that run took 4238 ms. So there is still room for a slow reply, but less than the two earlier runs suggested.
- The caller does not wait in silence for it: "One moment." comes after 1.5 seconds, so at most about 4.5 seconds follow it before the recovery prompt.
- A longer limit would mostly make a caller wait longer for a failure, with the keypad there all the time.

The four live calls of 29 and 30 December 2026 were made with it. Each had one question for the model, and the answers took between 1.0 and 1.3 seconds, so none of them came near the limit.

The log of the two calls of 31 December 2026, with build `6221566`, has 18 replies of the model. 17 took between 899 and 1242 ms, and one took 2500 ms. The limit set on the host is not in that log. In that build a reply held one task, so these times say nothing about the present form. They are the server's own times and not how long a caller waited.

## 12. Cashier register (web)

- Screen: lane label, pairing state, catalog and scan buttons, itemised basket, discount control, running total, a persistent request panel, Ready, End and Reset controls, the chime setting, and the earlier requests. A visible "simulated register, synthetic data" label is always shown. A caller transcript is never rendered.
- The order for reading and for Tab is Lane, Pairing, Catalog, Basket, Discounts, Total, Requests, Checkout, the chime setting, Earlier requests. The document, the columns on the screen and the Tab key keep the same order. The chime setting is in no section. A section with no control that is on has no Tab stop, and Earlier requests never has one.
- Requests holds the newest request, open or closed, as a card, and above it any older one that is still open. All others are closed and stand under Earlier requests, one entry each: item and size, what was asked, and the status in words. They are sorted by arrival, the newest first. They have no controls and are not folded, and the page sets no limit to their number. A closed card stays in Requests, with its result and its controls off, until the next request arrives. The lines for requests that closed while the page was disconnected stand first in Requests, above the unresolved marker and the card.
- With the page at its top and text at its normal size, all controls of an open card and Ready, End and Reset are in the window at 1280 by 720, 1440 by 800 and 1920 by 1000 pixels, whatever the number of earlier requests. In a low window the card and the checkout are set closer for this. The refusal of a press on a card, a line for a request that closed while the page was disconnected, or a second open card takes more height. The lower checkout buttons can then be below the window at the two smaller sizes.
- A request card shows the item and size, unit price, existing and requested quantities, status and actions. A card for a topic shows its topic as the title, the item and size when it has a line, the status and the actions, and no price or quantity. Card types and actions are specified in [FEATURES.md](FEATURES.md).
- An open card for a quantity or a removal also shows the change as two large numbers with an arrow between them: from the quantity the request was made against to the one asked for, or to 0 for a removal. For an addition they go from 0 to the quantity asked for. A review and a topic have no numbers, and neither has a closed card.
- A bill line that an open request is about is marked. It is yellow across the whole bill, and under the item's name it says what is asked: "Shopper asks for 1" (with the quantity asked for), "Shopper asks to remove this", "Shopper asks for a price review", "Shopper asks for a discount review", "Shopper has a question about this" or "Shopper asks for a different one". An addition and a topic alone mark no line. With more than one open request on a line, the words are those of the oldest. Only the requests of the basket shown mark a line. The mark goes when no open request is about the line any more. If the line's latest request was verified and the line is still there, the yellow fades to white once, in 1.6 seconds; with reduced motion, and after any other end, it goes at once. If the computer's reduced-motion setting is switched while the page is open, the fade can play again for lines verified since the page last connected.
- At most one button is filled in: what the cashier most likely does next. It is the first of these that applies:
  1. **Accept caller**, while a caller waits to be accepted;
  2. the first control of the oldest open request card, while that control is on;
  3. **Load sample**, while no lane is open or after the lane's session has ended;
  4. **End** on a READY basket with no open request, while a call is linked or the pairing is idle;
  5. **Issue code** or **Issue new code**, while a code can be issued and no approved request is still waiting for its result;
  6. **Ready for review** on a SCANNING basket with no open request, while a call is linked.

  Only the requests of the basket shown count. On a READY basket with no open request, the pairing decides between 4 and 5:
  - Idle: End. The caller may have heard the total and hung up, and a new code would link the next caller to this bill. The page cannot tell this from a basket marked ready before any call. Issue code is on as well.
  - After a void code: Issue new code.
  - While a code is out or being used (issued, reserved, or confirmed with no pending caller): nothing, because End would close the basket under that caller.

  No button is filled in when none of the six applies, for example while a code waits for its caller, or while an approved change is on its way to the register. The same holds on a closed basket, while a lane is being opened and while the connection is lost. After connecting or reconnecting, nothing is filled in on an open lane until the server's first acknowledgement on that connection: the pairing state, a pending caller and every open card are sent before it, so only then has everything arrived. Load sample does not wait for it. The register can still refuse a press of the filled-in button, in words: when a message that changes things is still on its way to the page, or while the source is stale, because a request whose bill line has changed then stays open until the source is live again. The fill is emphasis only: the words, name, role, state, size and place of a button do not change with it, so no button moves because the fill comes or goes. The other buttons work as before.
- A press changes the page, so the page keeps room for the change where it stands in two or three columns, with text at its normal size and at twice that size. There, after a press on a control of an open card, on **Accept caller**, **Reject caller**, **Issue code** or **Issue new code**, on **Start empty** or **Load sample** when a lane is opened for the first time or after the session has ended, or on **Load sample** for a new basket, no other control that is on comes to lie where the pressed one was. The second click of a double-click there does not act on something else. This is how:
  - The unresolved marker and the status on an open card have room for the longer of two wordings, the one before and the one after **Check with shopper**. The wording that does not apply is neither seen nor given to a screen reader.
  - In two and three columns the Requests section has the same least height with no request, with an open card and with a closed one. It covers the heading, the unresolved marker, one card and a refusal below it, and the usual open cards fit in it. So Checkout stays in its place when a card closes, and no checkout button comes under the pointer. It also stays when a card arrives, so no control of the new card lies where **Ready for review** was. The least height does not count the lines for requests that closed while the page was disconnected. Such a line moves the card and Checkout down by its own height, the same with no card, an open one and a closed one, until a Reset or a reload. So Checkout keeps one place beside it too. What does not fit in the least height makes the section higher, and Checkout then stands lower until it goes: a second open card, a card whose text takes more lines than there is room for, or a refusal below a high card.
  - In one column the section has no such least height, and Checkout does not keep its place. Room is kept there only after a card has closed, at the foot of the section, until the next request opens. How much depends on how the last card closed. A verified quantity or removal gets less than a request that was declined, reviewed with no change or ended in another way, because the button that approves it is the highest on the card. A verified review gets the least, because its card had no large numbers above that button. This room does not cover every case in one column, as the list below says.
  - The Pairing section keeps room at its foot while a call is linked, and more while the code is void because the cashier rejected the caller, so that the scan buttons stay below.
  - The note of a new basket has space above it and room for two lines, so that the Load sample button under it stands below the place where Start empty was. The Lane section keeps a little room at its foot while a lane is held, so that Issue code stays below the place where Load sample was.

  The room is worked out for the layouts and the text of this page. It is no lock: a press on a control that is on always counts. Another control can still come to lie where the pressed one was in six cases:
  - after a press while the idle warning is shown, on **Stay signed in** or on another button that sends a command, because the warning then goes and what is below it comes up. A scan button can then lie where **Issue code** or **Load sample** was;
  - when opening a lane fails, and when a lane is opened after that, because the message about the failure comes and goes above the buttons;
  - after **Load sample** has opened a lane, for the moment until the sample lines arrive. The Load sample button of the new basket can lie there. It asks for the same lines, and the register loads them only once;
  - after a press that closes the newer of two open cards. A checkout button or the chime setting can then lie where a control of that card was. This is rare: only one open request is allowed per basket, so it takes a change from before a Reset that is still not confirmed, and a newer request;
  - where the page is one column, for example a checkout button after **Remove Bread**, because the bread line leaves the bill above and what is below comes up. The page is one column where it is narrower than 54rem, which is 864 pixels at the normal text size;
  - where the page is scrolled to its end or near it. When it gets so much shorter that it cannot stay scrolled as far, the browser moves it down under the pointer. After **Decline**, while the refusal of an earlier press is shown, the card's own first button can then lie there.
- Yellow means that a shopper is waiting for the cashier: a pending caller, an open request card and the bill line it is about. Green is used only for the status of a verified request. Each is also said in words: "Pending caller:", the status on the card, the words on the bill line, and "Verified".
- With forced colours, where these grounds are not drawn, the marked line stands between two heavy rules, an open card has a thick solid edge and a closed one a thin dashed edge, and the edge of the filled-in button is twice as heavy as that of the outlined ones beside it, inside the same outer size.
- State is a reducer over server events that checks revisions and ignores duplicates. After a reconnect the snapshot replaces the basket, catalog, cards and pairing. The server sends only the open cards again, so a closed card and the earlier requests are gone then, as after a reload. A Reset on an open connection keeps them. The page keeps the refusals it shows and quantities typed but not sent, and says which open requests closed while it was disconnected: "The request for Tea, 250 g closed while the register was disconnected. This page was not told how. Check the basket." For a topic it names the topic and leaves out the last sentence. When Reset brings a new basket, the refusals of scans, quantities, removals and discounts that are on the page go with the old one, and that of a card command stays.
- A refused scan, quantity, removal, discount or card command is shown in words in its own section and announced once, when the register's answer reaches the page; an answer still due when the connection is lost does not come after the reconnect. A refusal that is on the page goes when the next command of its kind is sent. A scan or a card command sent before a new basket arrived and refused after it is still shown; but a quantity, a removal or a discount sent then and refused after it is not, because it names a line that is gone.
- The page shows the source as Live or Stale. It sends its heartbeat on a chained timer, every 5 seconds by default, and the server takes the register as stale after 15 seconds without one, also by default. A browser may slow the timers of a hidden page. Chrome's developers describe, in an article of January 2021 (section 21), that a page hidden for more than five minutes and silent for 30 seconds may have chained timers such as this one checked only once a minute. The article does not say how a page with an open WebSocket, which this page has, is treated. A page is hidden, for example, while another tab of its window is in front or while its window is minimised; a browser may count further cases, such as a page of which nothing can be seen. The register may then count as stale between two heartbeats: the line changes between Live and Stale, and the call says that there is a connection problem and gives no bill details until the next heartbeat arrives. So keep the register page visible during a call. This has not been tried in a browser with this page.
- `CardRendered` is sent after the card is painted. A chime is optional; its failure never affects delivery. Its box stands after Checkout, with a note that each new request is shown on the page and announced, with or without the chime.
- Accessibility: semantic HTML and native controls; every action reachable by keyboard in a logical order; a polite live region announces new cards, status changes and requests that closed while the page was disconnected; a request that becomes an earlier one is not announced; neither that nor a new card moves keyboard focus; a card is never shown in a disappearing toast; meaning is never carried by colour or sound alone; visible focus and sufficient contrast.
- What a screen reader gets of the emphasis: the words under the item's name are hidden from it, so that the row's header stays the item's name alone. The same words follow the size in the next cell, in brackets. The table does not announce the mark; the request card is announced. The two large numbers on a card are hidden too, because the card's Request line says the same in words. Which button is filled in is not told.
- Controls for an expired or stale request are disabled. An unresolved marker stays visible while scanning continues.
- All text from the server and the catalog is rendered escaped.

## 13. Solo mode

- Each solo call gets a fresh, empty basket with no lane and no browser. Nothing on the web side can address it. The simulated cashier scans the sample into it, up to 114000 paise.
- The scans follow a fixed list, `SOLO_SCANS`: COF-I, RIC, COF-I, BRD, TEA. Each is an ordinary `Scan` through the cashier adapter. The dialog asks for the next one through the session facade, 1 second after the last line is over and while nothing holds it (F06). The answer says that the simulated cashier goes on, that a request is open, or that the list is done. It does not say whether the register took the scan. A scan that the register refuses is tried three times in all and then left out. For each unit that an addition put on the bill, counted once its card shows the request as verified by its command, the next scan of that item still to come in the list is left out.
- The simulated cashier's capability allows five actions: `Scan`, `CardRendered`, `ApplyRequest`, `CloseReview` and `Ready`. A `Scan` is allowed only for an item of its list, and every action only while the register's basket is the one it was issued for. It cannot load the sample, edit a line, decline, end, reset or pair.
- Each solo demo has a register of its own: an event bus, a basket store, a request service and a cashier adapter, built by the same code as the staffed register's and shared neither with it nor with any other solo demo.
- The simulated cashier is a backend actor with a capability scoped to solo mode and to one basket. It acknowledges delivery into its own inbox, and acts on a request only after a confirmed submission. It begins its review by itself, about 5 seconds after the receipt line and anything said after it are over (`REVIEW_AFTER_MS`). Anything the caller does starts the 5 seconds again. The review does not begin while the call is working out what the caller said or while an offer to withdraw waits; from 30 seconds after the receipt (`REVIEW_AT_LATEST_MS`) only such an offer holds it back. Key 9 starts it at once, but not while an offer waits or in the keypad menu. The simulated cashier uses the normal approval and commit path and cannot bypass authorisation.
- Policy: approve valid quantity and removal requests and valid additions; mark a topic as seen with `CloseReview`; for a rice discount review apply the fixture offer if it is eligible and not already present; close any other review with no change. It never declines.
- Key 8, or "I'm finished" in speech, marks the synthetic checkout ready only when no request is open and the list is scanned. Before that the rest is scanned first, a quarter of a second apart, and the checkout is then marked ready by itself. On a staffed call 8 and 9 have no action, except where digits are typed (see [section 10](#10-dialog-and-services)), and no simulated actor exists for a staffed call.
- The next scan, keys 8 and 9, "I'm finished" and the review that begins by itself reach the simulated cashier as signals through the session facade. Voice code never imports the solo module.
- After the review total the call ends after about 10 seconds of quiet, but not while something of the bill is left to read. Any speech or keypress cancels the countdown.
- The call says explicitly that the cashier is simulated.

## 14. Security and privacy controls

| Area | Control |
|---|---|
| Telephony endpoints | Signature validation on every webhook and on the socket handshake; account SID check; one-use relay token; one socket per call |
| Browser endpoints | Opaque session in a cookie that is `HttpOnly`, `Secure` in production and `SameSite=Strict`; `Origin` allowlist on the register socket; strict command parsing; rate limits |
| Separation | Signed telephony endpoints are separate from cashier controls. Commands from an unexpected source are blocked. |
| Pairing | Section 6.7. No product audio before both sides confirm. |
| Sessions | Each visitor gets only their own sandbox. Idle sessions expire after 30 minutes with a warning 2 minutes before. A session with an active caller is extended automatically: the idle timer does not run while a call is linked. The warning offers a control to stay signed in. The shopper is told about an unresolved request before the session ends (End, Reset or cancellation by the cashier), when the call is still up. Orphaned lane data is removed promptly. |
| Data minimisation | No customer data beyond what telephony requires. No application-level recording, persistent transcripts or payment fields. Provider processing and retention may still occur, and the call says to avoid personal or payment details. |
| Untrusted text | Caller text and catalog text are untrusted: escaped when rendered, and passed to the model only as data. The model has no tools. |
| Production surface | No debug routes, development tools, arbitrary dialling or shell or model tools in production. The probe flow runs only when `VOICE_FLOW` is `probe` and follows every production rule. |
| Development routes | Registered in local mode only. The routes that put a request or a fault on a lane, and the typed caller's socket, refuse (403) a request from an address that is not loopback, one with a forwarding header, and one whose `Host` is not loopback. A forward that adds no header and carries a loopback `Host` is not told apart from this computer. This is a guard for a development server, not a sign-in. |
| Secrets | Read from the environment only. The example settings file holds no secret and no real account value. It lists every setting, with a default where there is one. The file is `.env.example`. Real `.env` files are never committed. Production refuses to start with mock providers, missing secrets or a non-HTTPS public URL. |
| Logs | Headers, cookies, signatures, query strings, pairing-code digits, keypad digits and phone numbers are redacted. No raw model payloads. |

Every HTTP answer carries the same security headers. The 101 answer that opens a WebSocket does not.

- `Content-Security-Policy`: `default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`. When `PUBLIC_BASE_URL` is set, `connect-src` also names the WebSocket address of that origin: `wss:` for an https URL, `ws:` for an http one. `font-src` is there because the page's font files come from this server. A font written into the stylesheet as a `data:` address is refused, so the build keeps every asset a file of its own (`assetsInlineLimit: 0` in `apps/web/vite.config.ts`).
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`, `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Resource-Policy: same-origin`.
- `Permissions-Policy` turns off the accelerometer, camera, display capture, geolocation, gyroscope, magnetometer, microphone, MIDI, payment and USB.
- `Strict-Transport-Security: max-age=31536000`, in production only.

Limits of these controls:

- Some older browsers do not read `'self'` as covering WebSockets. Without a public URL, as in local mode, such a browser may refuse the register socket.
- An upgrade request to something that is not a WebSocket is refused. A client that asks for the page with `Upgrade: h2c` gets 404.
- The scans of source and bundle see a phone number only in these forms: a plus sign with 8 to 15 digits; a `tel:` link; ten digits grouped 3-3-4; and the Indian mobile form (ten digits that begin with 6, 7, 8 or 9, written together or as 5-5, alone or after 0 or 91). Even in these forms a number can be missed, for example when a letter, a digit, an underscore, a hyphen or a full stop stands directly beside it. A number written another way is not seen, for example 10 or 11 plain digits outside the Indian mobile form, or plain digits with 00 in front. The log scan reports such plain digits, as digits that could be a code. All three are run by hand; no workflow runs them.

## 15. Configuration

| Key | Purpose | Default in local mode |
|---|---|---|
| `APP_MODE` | `local` or `production` | `local` |
| `PORT` | Listening port | 3000 |
| `PUBLIC_BASE_URL` | Externally visible HTTPS origin, used for signature validation and TwiML | none; required in production |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER` | Telephony account, signing secret and published number | none; required in production |
| `AI_PROVIDER` | `fake` or `anthropic` | `fake` |
| `AI_MODEL`, `AI_API_KEY` | Live model ID and key | none; required in production |
| `SESSION_SECRET` | Cookie signing secret | generated per start in local mode; required in production |
| `PLAYBACK_TRACKER` | `fail-closed` or `event` | `fail-closed` |
| `VOICE_FLOW` | `full`, or `probe` for the first live-call checks | `full` |
| `MODEL_TIMEOUT_MS` | Language model timeout | 3000 |
| `CONSENT_GUARD_MS` | Guard window after playback before the gate arms. Also used to judge when the first words after the link, or a spoken yes, began (section 9.1) | 300 |
| `PAIR_ACCEPT_MS` | Time the cashier has to accept a pending caller | 30000 |
| `WELCOME_REPEAT_MS`, `CODE_ENTRY_IDLE_MS` | Silence before the welcome menu repeats; idle time before a partial code is cleared | 8000, 10000 |
| `ALERT_QUIET_MS`, `COALESCE_MS` | Quiet window before an optional alert or a line of the reading; window for coalescing updates | 1500, 750 |
| `BILL_TOTAL_PAUSE_MS` | How long nothing is scanned or changed before the call says the total of the bill it has read aloud | 2000 |
| `HEARTBEAT_MS`, `STALE_AFTER_MS` | Console heartbeat interval and staleness threshold | 5000, 15000 |
| `SESSION_IDLE_MS`, `SESSION_WARN_MS` | Idle expiry and warning lead time | 1800000, 120000 |
| `SOLO_END_QUIET_MS` | Quiet time before a solo call ends after the review total | 10000 |
| `RATE_WINDOW_MS`, `PAIR_ATTEMPTS_PER_WINDOW`, `LANES_PER_IP_PER_WINDOW` | Rate-limit window and limits | 600000, 5, 10 |
| `TRUSTED_PROXY_COUNT` | How many proxies in front of the server each add the address they saw to `X-Forwarded-For`, 0 to 10. It decides which address the limit on new lanes counts | 0 |

`PLAYBACK_TRACKER`: with `fail-closed`, the default, no phone call can send or withdraw a request, by voice or by key. With `event` one can. A release that is to send requests sets `event` (section 17).

`TRUSTED_PROXY_COUNT`:

- At 0 the header is ignored and the address of the connection counts. Behind a host's proxy that is one address for everyone, so all visitors share one limit of 10 new lanes in 10 minutes.
- It must equal the real number of proxies. A larger number lets a visitor choose the address that is counted.
- Above 0, the server's port must be reachable only through those proxies.
- The right number for the chosen host is not stated on its public pages. It has to be measured on the deployed copy before it is set. Until then it is 0.

The request deadlines of section 6.5 (45, 5, 2, 10 and 120 seconds, and the 90-second code validity) are fixed by the specification. They are constants, not configuration.

Local mock mode (`npm run dev:mock`) starts with no secrets. Scripts: `dev:mock`, `dev`, `lint`, `typecheck`, `test`, `test:e2e`, `test:blockers`, `build`, `start`, `dev:caller`.

## 16. Logging and metrics

- Structured logs with a per-call internal handle. No call SID, phone number or code digit appears in logs.
- Two latency measurements are taken in the server: from a final caller prompt to the first outbound text of the reply, and from a verified register change to the outbound correction text. Phone-audio latency is observed separately by a person (see [TEST_PLAN.md](TEST_PLAN.md)).
- Each one is a log line with the message `latency` and the fields `measure` (`reply` or `correction`) and `durationMs`. It holds no call identifier, text or key. `scripts/latency-summary.mjs` reads such lines and prints the sample size, the median and the slowest. There is no metrics HTTP route.
- `reply` counts prompts outside pause, fixed answers included, so it is not the model's response time. A prompt that gets no answer of its own gives no time. `correction` includes the coalescing window (`COALESCE_MS`, 750 ms by default). Typed calls are not measured.
- Each spoken answer to a waiting readback or offer to withdraw leaves one line with the event `spokenAnswer` and two fixed words. `answer` is `yes`, `no` or `unclear`. `result` is what came of it: `consented`, `cancelled`, `unclear`, `not-armed`, `uncertain`, `began-early`, `start-unknown`, `held` (earlier words were still being worked out), `not-last-said` (the call had said something else since the question) or `stale` (the item or the request had changed). The line never holds the words or how many there were. It has no time field of its own: like every log line it carries the time it was written, and `began-early` and `start-unknown` say how the start of the answer stood to the end of the question.
- Log lines are JSON, one object per line. The level is a number (30 is info, 40 warn, 50 error).

## 17. Deployment

- One container built from a pinned `node:24` slim image: `npm ci`, `npm run build`, `npm start`. The fixture is bundled into the build.
- Host requirements: always on (no sleep on idle), exactly one instance, HTTPS and long-lived secure WebSockets, a stable public URL, secrets held in the host's secret store, a health check on `/healthz`.
- State: the host is Railway.
  - On 22 December 2026 a copy of `main` was deployed by hand with `VOICE_FLOW=probe`, which sends no request to a cashier. It answered `/healthz` then.
  - Hosted copies with that flow took the seven live calls of 28 to 30 December 2026.
  - On 31 December 2026 the hosted copy ran build `6221566` with the whole conversation and `PLAYBACK_TRACKER=event`, and took two calls. What was built after that is not deployed.
  - No number and no address is published.
- Deploys are triggered manually or from a dedicated `release` branch, never automatically from `main`. The host's automatic deploys are turned off. There is no `release` branch yet.
- The host documents that it keeps logs for 7 days on its Hobby plan and 30 days on Pro, so the log of a measured call has to be saved within that time. It reads single-line JSON. In the logs exported on 31 December 2026 the message stands under `message` and the level is a word, though this server writes `msg` and a number. `latency-summary.mjs` reads such a log.
- The container sets no call-flow or tracker value. A start-up log line states both.
- `VOICE_FLOW`: a release deployment leaves it unset or sets `full`. The value `probe` is set on the host only for the first live-call checks and removed afterwards.
- `PLAYBACK_TRACKER`: with `fail-closed`, the default, no phone call can send or withdraw a request; pairing, the reading of the bill, questions and alerts still work. With `event` a phone call can send and withdraw one, so a release that is to send requests sets it.
  - A release runs with `event` only after the first-live-call observations are recorded and the log of a live call has shown the speaking events to say `on` and `off` (section 20). Both are done ([evidence/first-live-call.md](evidence/first-live-call.md)), and two calls with the conversation have run with it ([evidence/T17-demo-calls-31-december.md](evidence/T17-demo-calls-31-december.md)).
  - The keypad test flow sends no request whatever happens, so it may run with `event` in any case.
  - When the text reported as played does not match what was sent, white space aside, the readback is not taken as finished. How long after the platform's report a caller hears the end of a message was not measured.
- A deploy or restart ends every call and session in progress. When a running server answers a callback that reports the failed relay session of a call still in progress, the caller hears the line of section 8.4, which says to call again and ask for a new code. If no server answers it, that line is not said. New sessions start clean.
- A passing health check does not prove that calls work. A test call is the only proof.

## 18. Performance targets

Engineering targets, not claims: a median under 2 seconds from the caller's final question to the first spoken response, and under 2 seconds from a verified register change to the correction audio when the caller is quiet. Measurement is defined in [TEST_PLAN.md](TEST_PLAN.md): at least 10 calls, reporting sample size, median and slowest, with server-emission latency kept separate from observed phone-audio latency. No call has been measured for the latency sheet yet, so there is no result against either target.

## 19. Decisions

Decisions that cost money or need an account belong to the project owner.

| Decision | Choice or recommendation | Why | Owner decision |
|---|---|---|---|
| Host | Railway (Hobby plan, about $5 per month including usage credit) | Its documentation states that WebSocket connections are exempt from duration and inactivity limits; services do not sleep unless serverless mode is enabled; a stable subdomain is provided. Render ($7 per month for an always-on instance) is the alternative. Fly.io is cheaper, but its WebSocket timeouts were not confirmed. | Decided |
| Language model | `claude-opus-5-5` | All 97 scripted intents correct, and faster than `claude-sonnet-5-5` in the comparison of section 11.4. List prices per million input and output tokens, as of 3 November 2026: `claude-haiku-5-5` $0.10 and $0.50, `claude-sonnet-5-5` $2 and $10, `claude-opus-5-5` $4 and $20. | Decided on 22 December 2026 |
| Speech language and voice | `en-US` recognition; no voice is set, which leaves it to the speech provider's default | Solo callers are most likely to be judges. Another language or voice is a change of code, and none has been compared by ear. | Decided for the voice |
| Phone number | A US local number | Simple pricing: $1.15 per month and $0.0085 per minute inbound. Calls from India are international calls for the caller. | Yes |
| Licence | MIT | Already in the repository. | Decided |

## 20. Unverified items and first-live-call observations

These could not be settled from documentation, so they are recorded from live calls before the consent gate is trusted. Nine live calls have been made. Seven ran the keypad test flow: three on 28 December 2026, two on 29 December and two on 30 December. The first live-call checks made on them are recorded in [evidence/first-live-call.md](evidence/first-live-call.md). Two ran the conversation, on 31 December, with build `6221566`. Their record is [evidence/T17-demo-calls-31-december.md](evidence/T17-demo-calls-31-december.md), and it is not a pass of T17. The log holds the type, the field names, the event name and the time of each message. From the calls of 29 December on it also says `on`, `off` or `other` for a speaking event, and why the event-observing tracker gave or took back an answer. From the calls of 30 December on it says whether each prompt was final, and its turn state. It never holds a word, a key or the text played. Where a count stands below without another date, it is of the calls of 28 December.

1. The payload shapes of the speaker events and the tokens-played events.
   - Observed: three events, each an `info` message for which the log names the fields `type`, `name` and `value` and no other. `agentSpeaking` comes as the call's own speech begins and stops, `tokensPlayed` as a piece of it has been played, and `clientSpeaking` as the caller begins and stops to speak. No other `info` event came.
   - Observed: `clientSpeaking` came in pairs, one pair for each of the 11 final prompts, and the second event was always the last message before its `prompt`. In 8 pairs the first event came 0.5 to 1.8 seconds before the `prompt` and the second 0 to 2 ms before it. In 3 pairs both came together, 0 to 3 ms before the `prompt`. So the event can come soon after the caller begins to speak, or only with the words; for a short answer it mostly came only with the words (item 9). The closing quiet of a solo demo takes it as a sign that the caller is speaking, by its name alone. The check of the first words after the link and of a spoken yes (section 9.1) also takes it as a sign, and the first of the two rules takes it as the beginning of speech only with the value `on`. When it comes late, speech cancels the quiet only once its words arrive or it interrupts the call's own speech.
   - Observed on the calls of 29 and 30 December: both speaking events came in pairs, and the first of each pair always said `on` and the second `off`. The two calls of 31 December showed the same values. For most short answers of the caller both came with the words, when the speech was over. The platform's reference of its messages does not describe these values. On the same calls the text that `tokensPlayed` reported for speech heard to its end was the text sent, white space aside.
   - Not confirmed: that the events have no further field, and what kind of value `value` is. The log writes a field name only when it is 1 to 40 ASCII letters, so any other would not show. It names no field inside `value`, which is so for a text, and just as well for a list, an empty object or an object with names of another kind.
2. Whether any event reliably indicates that an utterance finished playing, and how an interrupted utterance is reported.
   - Observed: speech is reported in stretches. One `agentSpeaking` opens a stretch, 0.2 to 1 second after the text was sent. `tokensPlayed` comes about once for each sentence, as it ends; two short sentences can share one, which also happened on the later calls. One more `agentSpeaking` closes the stretch. Texts sent close together, or while another one plays, share a stretch.
   - Observed in one stretch of six pieces on the first call of 30 December: each report came about as long after the one before it as its own piece takes to say, 1.08 seconds for a piece of 20 characters and 1.93 seconds for one of 40. The first, for a piece of 47 characters, came 1.99 seconds after the stretch opened, and the stretch closed 4 ms after the last. That fits pieces that are reported as they end.
   - Observed: the two ways a stretch closes differ in their order. Speech that was played to its end (9 times) closed 0 to 1 ms after its last `tokensPlayed`, with no `interrupt`. Speech that a key or the caller's voice cut off (7 times) closed first; one more `tokensPlayed` and then an `interrupt` followed, all within 6 ms. Speech that the caller's voice cut off before its audio began (twice) had only the `interrupt`.
   - Observed on the calls of 31 December: after each of the six requests, a text sent while another one already played joined its stretch and was reported as played to its end.
   - Worked out from the calls of 31 December: the platform reports the end of a question by itself when another sentence follows it. A readback has that form, and this decides from when the time of a yes runs (section 9.1). Each of the six readbacks was reported in three pieces, 2.1 to 2.5 seconds apart. The "yes" came 1.93 to 3.28 seconds after the report of the whole message, and 4.03 to 5.48 seconds after that of the middle piece. With the default guard window it needs 3.42 seconds, and with the shortest one 3.12. The window that was set on the host is not in the log. Counted from the whole message, none of the six would have counted with the default window, and five not with any window. All six counted, so the time ran from the earlier report. The log holds no text that says so. Six of six on two calls is an observation and not a promise: when no such report comes, the time runs from the end of the whole message.
   - Observed at the end of six calls with the keypad test flow, on each of which two lines and then the message that ends the call went out within 0.05 seconds. On four, one on 28 December, one on 29 December and both on 30 December, the stretch with the two lines closed as played to its end, and the connection ended about 1 second later. On the other two, one on 28 and one on 29 December, it ended 1 to 2.3 seconds after that message, before the stretch had closed. The log does not say whether the caller hung up.
   - Not observed: more than two lines before that message, and the end of a call with the conversation. On neither call of 31 December did the server send that message.
3. Whether a keypress during playback produces an `interrupt` message, and whether such digits are delivered immediately or buffered.
   - Observed: it does, and a key is not held back until the speech has ended. All 6 keys pressed while the call spoke cut the speech off. The closing `agentSpeaking` came 2 to 8 ms after the `dtmf` message, and the `interrupt` 3 to 14 ms after it. The 4 keys pressed in silence brought no `interrupt`. On the second call of 30 December 3 more keys were pressed while the call spoke, one of them over the answer to the question, and the same followed: the closing event after 1 to 2 ms, the `interrupt` after 5 to 6 ms. None of the 15 keys pressed in silence on 29 and 30 December brought one.
   - Observed: the server answers a key at once, so 4 of those 6 times it had already sent new speech when the `interrupt` for the old speech came, and so it had all 3 times on the second call of 30 December. The call session therefore does not take such an `interrupt` to be about anything sent after the key. It does when a `clientSpeaking` came between the two, since the caller's voice may then be the cause; on these calls none did.
   - Observed on the second call of 30 December: a key 0.23 seconds after the reported end of a message, so within the guard window at its default of 0.3 seconds, was refused.
   - Not observed: a key in the last milliseconds of a message, or in silence between the sending of a text and its first audio; and whether a key is reported as it is pressed or as it is released.
4. Whether a per-message non-interruptible setting also blocks keypad interruption (pause mode needs the keypad to keep working).
   - Observed for the session setting that pause mode uses, `interruptible` set to `dtmf`: 3 final prompts came while the call spoke, and none cut it off. The 2 keys pressed while it spoke did, and were received.
   - Not tried: the per-message setting.
5. Which form of the relay URL validates the WebSocket handshake signature.
   - Observed on the live calls: the signature matched the check for the relay URL as the TwiML gives it, which the log names as `form` `wss-url`. This check also accepts the same URL with port 80 written out, and without a port that the configured origin names, and the log does not tell these apart.
6. Whether trial accounts can use ConversationRelay, and the maximum call duration. Not settled by the calls so far. The longest, on 31 December, lasted at least four and a half minutes.
7. Recognition quality for the catalog words with the chosen language setting. Not judged on any call.
8. What the platform does with a text it refuses: whether it sends an `error` message, and when. No `error` message came on these calls.
9. How soon the platform reports that the caller speaks, and how soon it hands the words over.
   - Observed on the two calls of 30 December, the first with prompts that are not final: they came with the turn state `interim`, and final ones with `end`. `start` never came. The same was so on 31 December.
   - Observed: the first sign of a short answer mostly came together with its words, 0 to 3 ms before them. On 31 December it came 1 to 7 ms before each "yes" to a readback. For longer sentences, and at times for a short one, it came earlier: 0.3 to 1.8 seconds before them on the calls up to 30 December, and up to 4.6 seconds on 31 December.
   - Observed once, on the first call of 30 December: words said over a line were not held back. The first sign came while the line played, the line stopped within milliseconds, and the words came 0.8 seconds after the first sign. On one call of 28 December it looked otherwise: the words of a whole question came about 25 ms after the greeting had ended, with no sign before that end. They cannot have been begun after it, so there the words may have been held back or handed over late.
   - The times from a key to the words of an answer are in section 9.1, with what rests on them.
   - Not observed: how late a sign is by itself, against the moment at which the caller began.

The event-observing tracker is built from the sequences in items 1 to 3. It answers that speech was played to its end only when the stretch closed in the first of the two ways in item 2. It takes that answer back when a message that is out of place follows before the next stretch has opened in order, such as a second closing event, an event it cannot read or an `error`. It passes the consent-gate tests against sequences in the observed order (`fixtures/relay/speech/`, with made-up texts). On the four calls of 29 and 30 December it ran in the keypad test flow (`VOICE_FLOW=probe`), which sends no request whatever happens. It judged every stretch of speech that played to its end as finished, and each stretch that was cut off as interrupted: once by the caller's voice and three times by a key. A 1 pressed after the keypad test message was accepted on each of the four. On the last of them a key about half a second before the end of that message was refused; the half second is worked out from the next reading of the same lines.

On the two calls of 31 December it ran with the conversation. A plain spoken yes sent a request six times: two in a solo demo and four at a staffed checkout. No phone call has shown yet: a 1 that sends a request, a withdrawal, a "no" to a readback, a yes that came too early and is refused, or pause, a key or an interruption with the conversation. `PLAYBACK_TRACKER` stays `fail-closed` by default, and with it a phone call sends and withdraws nothing, by voice or by key; section 17 says when a release runs with `event`.

## 21. Sources

Checked on 6 December 2026 unless a date is given.

- Twilio ConversationRelay: TwiML reference <https://www.twilio.com/docs/voice/twiml/connect/conversationrelay>; WebSocket messages <https://www.twilio.com/docs/voice/conversationrelay/websocket-messages>; onboarding <https://www.twilio.com/docs/voice/conversationrelay/onboarding>; best practices <https://www.twilio.com/docs/voice/conversationrelay/best-practices>; voice configuration <https://www.twilio.com/docs/voice/conversationrelay/voice-configuration>; mid-call configuration <https://www.twilio.com/docs/voice/conversationrelay/dynamic-configuration> (checked on 7 December 2026)
- Twilio tutorial for responding to incoming calls <https://www.twilio.com/docs/voice/tutorials/how-to-respond-to-incoming-phone-calls> (checked on 7 December 2026)
- Twilio webhook security <https://www.twilio.com/docs/usage/webhooks/webhooks-security>
- Twilio US voice pricing <https://www.twilio.com/en-us/voice/pricing/us>; India voice guidelines <https://www.twilio.com/en-us/guidelines/in/voice>
- Node.js release schedule <https://github.com/nodejs/release#release-schedule>
- npm registry, for the main package versions in section 3
- Railway <https://railway.com/pricing>, <https://docs.railway.com/networking/public-networking/specs-and-limits> and, for logs, <https://docs.railway.com/guides/structured-logging-production> (the last two checked on 25 December 2026); Render <https://render.com/pricing> and <https://render.com/docs/websocket>; Fly.io <https://docs.fly.io/about/pricing>
- `connect-src` and WebSockets <https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/connect-src> (checked on 25 December 2026)
- Playwright continuous integration guide <https://playwright.dev/docs/ci>
- Chrome for Developers on the slowing of timers in hidden pages <https://developer.chrome.com/blog/timer-throttling-in-chrome-88> (article of January 2021, checked on 25 December 2026)
- Anthropic API reference for structured outputs, models and prices <https://platform.claude.com/docs> (reference dated 3 November 2026; model IDs and prices are rechecked when the key is set up)
