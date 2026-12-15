# Hear My Cart

Hear My Cart is a phone voice agent that lets blind and low-vision shoppers hear, question and correct a grocery bill at a staffed checkout. It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status: under construction

This project is under construction. The server can answer a phone call, but only with a short test call or with a line that says the full conversation is not available yet. The shopper's conversation is built, but nothing connects a phone call to a basket yet, so it runs only in automated tests with simulated calls and services, and in a typed caller for local development. No live call has been made yet. The phone parts have been run only with simulated calls: in automated tests and in the typed caller.

What exists today:

- A workspace with shared packages (`contracts`, `domain`) and two apps (`server`, `web`).
- Strict shared schemas, including the configuration schema.
- The demo basket, in [`fixtures/basket.json`](fixtures/basket.json).
- The domain rules, including exact paise arithmetic, the scheduler kernel, the basket, register commands, the request lifecycle, reconciliation and pairing.
- The register page at `/`, for the cashier: open a lane, scan items, change quantities, apply the rice offer, issue a pairing code, act on request cards, and use Ready, End and Reset. Request cards are announced to screen readers.
- A server with a health check.
- The register's server side: `POST /api/demo/lanes` opens a lane and a cookie session for one browser, and the `/register/events` socket carries the lane's basket, pairing state and request cards to the page and the cashier's commands to the simulated register.
- A development-only route that creates a confirmed request and its card on a lane, and routes that set a lane's faults, for tests. None of them is registered in production.
- A telephony adapter for Twilio ConversationRelay: signed webhooks for incoming calls and call status, the relay socket, a call session with a speech queue, and a keypad confirmation gate.
- A language-model adapter that turns one spoken question into a proposed intent, such as a question about the bill or a change to a quantity, plus a fake provider for local mode.
- The shopper's conversation, for a call that has its basket and services. The welcome says that the caller is talking to an automated AI assistant in a simulated store, asks them not to say personal or payment details, and offers 1 for a solo demo over the sample bill and 2 for a staffed checkout, which says it is not available yet. Then the caller can ask about the bill by speech, or press 3, 4 and 5 for the total, the latest changes and the discounts. They can turn on alerts and follow an item, open a keypad menu with the hash key to correct an item without speaking, pause with star, get help with 0 and hear the last answer again with 7. A change is read back and sent only after a fresh press of 1 once the readback has finished; 6 gives the status of the request and offers to withdraw it while the cashier has not approved it. Every amount and item it says comes from templates over the bill, never from the language model.
- Three call flows: the conversation above, which runs only when a call has its basket and services (in automated tests and in the typed caller); one that says the full conversation is not available yet, which a phone call with the full voice flow gets for now; and a short test call for the first live call. [Twilio setup](docs/twilio-setup.md) gives the steps for that call.
- A typed caller for local development, `npm run dev:caller`: typed sentences and keys go to the server's own call session, through a stand-in for the relay socket. With the default voice flow the session runs the shopper's conversation, over a demo basket that exists only in that process; with `VOICE_FLOW=probe` it runs the short test call. It connects to no register and sends no request, and it refuses to start in production mode.
- A `Dockerfile` for the server.

What does not exist yet:

- A phone call that reaches a basket: nothing gives a phone call its basket and services yet, so a call with the full voice flow hears that the full conversation is not available yet.
- Pairing from the phone: the register page can issue a pairing code, but a caller cannot enter it yet.
- Requests from the phone: only the automated tests, with simulated services, send a request from the conversation. A phone caller cannot send one, and request cards on the register page come only from the development-only route.
- The solo demo's simulated cashier: 1 at the welcome starts a solo demo, but nothing acts on its requests or its review total yet.
- Some messages to the caller: the notice when the register page has not acknowledged a request card, the message when Ready is refused, the review total, the notice that the review total no longer stands after an edit, and the closing words when the cashier completes the checkout are not built.

Most documents in [`docs/`](docs/) are specifications of the intended product, and much of what they describe is not built. Two describe the build as it is: [Twilio setup](docs/twilio-setup.md), and [the first live-call record](docs/evidence/first-live-call.md), which stays empty until that call is made.

## Requirements

- Node.js 24 (see `.nvmrc`; the `engines` field asks for 24.21 or later in the 24 line)
- npm 11

## Quickstart

Install the dependencies from the lockfile:

```
npm ci
```

Start local mode. This runs the server with the fake intent provider and no secrets on http://127.0.0.1:3000, together with the Vite development server for the web page. Vite prints its own address, and it forwards `/healthz`, `/api`, `/register` and `/voice` to the server.

```
npm run dev:mock
```

Talk to the shopper's conversation by typing, with no phone, or to the short test call when `VOICE_FLOW=probe` is set. A sentence on its own line is speech. A line that starts with `/` presses keys: `/1` presses 1, `/*` presses star and `/12#` presses 1, 2 and the hash key. `/hangup`, or the end of the input, hangs up. Every line it prints starts with `[mock call]`. It reads its settings from the environment it is started with, not from a `.env` file, so export a setting in the shell or give it before the command, as in `VOICE_FLOW=probe npm run dev:caller`. Speech that the call sends to an intent provider goes to the fake intent provider unless `AI_PROVIDER` is set to the live provider. The fake intent provider contacts nothing and follows keyword rules: it understands asking for help, a repeat or the total, a question about discounts, and simple sentences that name an item as the bill does, such as `how many instant coffees` or `make the instant coffee one`, or that refer back to the one item just named, such as `make it one` right after `how many instant coffees`. The live provider also needs `AI_MODEL` and `AI_API_KEY`; if either is missing, the typed caller refuses to start, as it does in production mode. Its playback tracker cannot tell when speech finished playing, so a 1 after a readback never sends anything. Phone calls use the same tracker by default; [Twilio setup](docs/twilio-setup.md) says when to change it.

```
npm run dev:caller
```

Build the web page into `apps/web/dist`:

```
npm run build
```

Start the server alone. With no environment set it runs in local mode on http://127.0.0.1:3000, answers `GET /healthz` with `{"ok":true}`, and serves the built web page at `/` if you have run the build.

```
npm start
```

## Checks

```
npm run lint
```

```
npm run typecheck
```

```
npm test
```

## Configuration

Local mode needs no secrets and no environment file. [`.env.example`](.env.example) lists every configuration key with its allowed values and local default. Keys that hold secrets are left empty there. Never put real values in that file, and never commit a real `.env` file. Production mode needs the server's public address, the telephony and language-model keys, and a session secret; [Twilio setup](docs/twilio-setup.md) lists each key. No live call has been made in production mode yet.

## Folders

- `apps/server`: the server.
- `apps/web`: the web page.
- `packages/contracts`: shared schemas and types.
- `packages/domain`: the domain rules: paise arithmetic, the scheduler kernel, the catalog, the basket, register commands, the request lifecycle, reconciliation, pairing, the event log and the lane states.
- `fixtures`: the demo basket, sample relay messages and sample utterances.
- `tests`: shared test support, and the integration and browser tests.
- `docs`: specifications, the Twilio setup guide and the first live-call record.

## Specifications

- [Features](docs/FEATURES.md)
- [Technical requirements](docs/TRD.md)
- [Test plan](docs/TEST_PLAN.md)
- [Edge cases](docs/EDGE_CASES.md)
- [Demo plan](docs/DEMO_PLAN.md)

## Setup and records

- [Twilio setup and first live call](docs/twilio-setup.md)
- [First live call: record](docs/evidence/first-live-call.md)

## Licence

MIT. See [`LICENSE`](LICENSE).
