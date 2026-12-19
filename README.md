# Hear My Cart

Hear My Cart is a phone voice agent that lets blind and low-vision shoppers hear, question and correct a grocery bill at a staffed checkout. It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status: under construction

This project is under construction. With the default voice flow, a phone call runs the shopper's conversation: the caller can pair with a checkout lane by code, or start a solo demo with a sample bill of its own, then ask about the bill and turn on alerts. A phone call cannot send a request yet, to a cashier or to the simulated cashier of a solo demo, because the server cannot tell when its own speech has finished playing. No live call has been made. The phone parts have been run only with simulated calls in automated tests. The conversation, without the phone parts, also runs in a typed caller for local development, where a request can be sent.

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
- The shopper's conversation, which a phone call runs with the default voice flow. The welcome says that the caller is talking to an automated AI assistant in a simulated store, asks them not to say personal or payment details, and offers 1 for a solo demo and 2 for a staffed checkout.
- The solo demo on a phone call. After 1 the call says that the cashier is simulated, and has a sample bill of its own, apart from every lane and every other call. Questions, alerts and their keys work as on a paired call. 8 has the simulated cashier mark the sample checkout ready, and the call gives the total. If the caller then says nothing and presses nothing for about 10 seconds (the default), the call says that the demo is finished and ends. A key, or speech that reaches the server, stops that: the call goes on, and the 10 seconds count again only after the review total has been said again. The server cannot tell when the total has finished playing, so it counts the 10 seconds from an estimate based on the number of words. 9 has the simulated cashier review a request that was sent. A phone call cannot send a request yet, so on a phone call 9 says that nothing is waiting for the simulated cashier; a review after 9 has happened only in automated tests and in typed calls.
- Pairing from the phone. After 2 the caller types the six-digit code that the register shows, hears the lane and the store, and presses 1. The cashier then accepts the caller on the register. Until then the call says nothing about the bill. After three wrong codes the call goes back to the welcome, and the number of codes a caller can try in 10 minutes is limited.
- Questions and alerts on a paired call. The caller can ask about the bill by speech, or press 3, 4 and 5 for the total, the latest changes and the discounts. They can turn on alerts and follow an item, open a keypad menu with the hash key, pause with star and get help with 0. 7 says the last answer again. Every amount and item the call says comes from templates over the bill, never from the language model.
- Two things a paired call says without being asked: that the register has gone quiet, and the current value when the value it is saying has changed. While it is connected to the server, the register page sends it a signal every 5 seconds. After 15 seconds without one (both times are defaults), the call says, once for each such loss, that there is a connection problem and that it cannot give bill details. Until the signal is back it says no amount and no quantity from the bill: 3, 4 and 5 say that the register has stopped sending updates, and a spoken question about the bill is told that the call cannot check the bill. When the register changes a value that the call may still be saying, the call then says the current one, unless another line has already said it. The server cannot tell when its speech has finished playing, so it goes by an estimate from the number of words in each line; the estimate has not been compared with a real call. If the caller cuts the new value off, the call does not say it again by itself; asking the same question again gives it.
- Requests, so far only in automated tests and in typed calls. A change is read back, and it is sent only after a fresh press of 1 once the readback has finished. The call then says when the request is on the cashier's screen and what came of it. It says that the bill has changed only after the register shows the change. 6 gives the status of the request and offers to withdraw it while the cashier has not approved it. 7 gives that status too, without the offer, when the request's outcome was the last thing the call said. The tests use a stand-in that reports when speech has finished, and in a typed call the terminal reports when it has shown a line to its end; what a phone call does instead is in the next list.
- The end of a call. Ready gives the caller the review total, an edit after Ready tells them that it no longer stands, and End after Ready gives closing words and ends the call. While a request is open, the register refuses Ready, and End after Ready, and the call says why, once for each request. End carries the state its button showed; if the basket is in the other state when the register takes it, End is refused, nothing changes and the call says nothing about it. After a Reset, or End before Ready, the call says so, tells the caller to call again and ask the cashier for a new code, and ends. If the platform reports that the call's connection to the server failed while the call is still in progress, the server answers with one line for the platform to say in its own voice, and then a hang-up.
- Three call flows: the conversation above, which is the default; a line that says the full conversation is not available yet, which a call gets only when the server cannot connect it to the register's services; and a short test call for the first live call, with `VOICE_FLOW=probe`. [Twilio setup](docs/twilio-setup.md) gives the steps for that call.
- A typed caller for local development, `npm run dev:caller`. It connects a terminal to the local server that is already running, and the server runs the call in the same call session as a phone call. Typed sentences stand for speech and typed keys for the keypad. A typed call can pair with a lane on the register page, or start a solo demo, and it can send requests in both. It is not a phone call, and it does not show that a phone call can send a request: in a typed call the terminal tells the server when a line has been shown to its end, and a phone call has no such signal yet. The command refuses to start in production mode, and a server in production mode has no typed calls.
- A `Dockerfile` for the server.

What does not exist yet:

- Sending a request from a phone call. With the default playback setting, `PLAYBACK_TRACKER=fail-closed`, the call never learns that a readback has finished. A press of 1 sends nothing: the call says that it could not confirm that the message finished playing, and reads the request again. The other setting, `event`, does not recognise any playback event yet, so it sends nothing either. Until this changes, request cards on the register page of a running server come only from a typed call or from the development-only route, and only in local mode.

Most documents in [`docs/`](docs/) are specifications of the intended product, and some of what they describe is not built. Four describe the build as it is: [Twilio setup](docs/twilio-setup.md), the [judge guide](docs/judge-guide.md) to the solo demo, the [keypad guide](docs/keypad.md), and [the first live-call record](docs/evidence/first-live-call.md), which stays empty until that call is made.

## Requirements

- Node.js 24 (see `.nvmrc`; the `engines` field asks for 24.21 or later in the 24 line)
- npm 11

## Quickstart

Install the dependencies from the lockfile:

```
npm ci
```

Start local mode. This runs the server with the fake intent provider and no secrets on http://127.0.0.1:3000, together with the Vite development server for the web page. Vite forwards `/healthz`, `/api`, `/register` and `/voice` to the server on port 3000.

```
npm run dev:mock
```

Open the register page at the address that Vite prints: http://localhost:5173, or another port if that one is in use. If you built the page with `npm run build` before you started the server, the server also serves that build at http://127.0.0.1:3000.

To type a call with no phone, leave `npm run dev:mock` running and start the typed caller in a second terminal:

```
npm run dev:caller
```

- **Speech**: a sentence on its own line.
- **Keys**: a line that starts with `/`. `/1` presses 1, `/*` presses star and `/12#` presses 1, 2 and the hash key. `/help` shows this again.
- **Hang up**: `/hangup`, Ctrl-C or the end of the input.
- **What the call says** appears one sentence at a time. `(more)` at the end of a sentence means that the call has not finished the line. Every line the command prints starts with `[mock call]`.
- **Sending a request**: a 1 counts only after the whole readback has been shown, and a moment more (0.3 seconds by default). A 1 typed before that sends nothing, and the call says so.
- **Typed lines from a file or a pipe** wait until the call is quiet. To see what an early 1 does, type it at the keyboard.

If no server is running, the command says so in one sentence and exits. It also refuses to start when `APP_MODE` is `production`, or when a setting in its environment is not valid; it then names the setting.

The call runs on the server, so `VOICE_FLOW` and the intent provider are settings of the server, not of the typed caller. For the short test call, start the server with `VOICE_FLOW=probe npm run dev:mock`. The typed caller reads its own environment, not a `.env` file. It uses `PORT` to find the server (3000 by default), and two timings, `MODEL_TIMEOUT_MS` and `CONSENT_GUARD_MS`, to decide how long lines from a file or a pipe wait.

`npm run dev:mock` always uses the fake intent provider. It contacts nothing and follows keyword rules. It understands:

- asking for help, a repeat or the total, and questions about discounts;
- a question about how many there are of an item, or its price: `How many coffees?`, `How much is the bread?`;
- a new quantity or a removal: `Remove the bread.`, or `Ask them to make it one.` right after a question about the coffee;
- a price or discount review: `Ask them to check the rice discount.`

To most other sentences the call answers "I can't help with that. Press 0 for help." [Section 4 of the demo plan](docs/DEMO_PLAN.md#4-local-demo-without-a-phone) goes through a whole typed call, staffed and solo, from ₹1,140 to ₹860.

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
- `docs`: specifications, the Twilio setup guide, the judge guide, the keypad guide and the first live-call record.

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
