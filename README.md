# Hear My Cart

Hear My Cart is a phone voice agent that lets blind and low-vision shoppers hear, question and correct a grocery bill at a staffed checkout. It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status: under construction

This project is under construction. With the default voice flow, a phone call runs the shopper's conversation: the caller can pair with a checkout lane by code, or start a solo demo with a sample bill of its own, then ask about the bill and turn on alerts. A phone call cannot send a request yet, to a cashier or to the simulated cashier of a solo demo, because the server cannot tell when its own speech has finished playing. No live call has been made. The phone parts have been run only with simulated calls: in automated tests, and in a typed caller for local development.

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
- The solo demo on a phone call. After 1 the call says that the cashier is simulated, and has a sample bill of its own, apart from every lane and every other call. Questions, alerts and their keys work as on a paired call. 8 has the simulated cashier mark the sample checkout ready, and the call gives the total. If the caller then says nothing and presses nothing for about 10 seconds (the default), the call says that the demo is finished and ends. A key, or speech that reaches the server, stops that: the call goes on, and the 10 seconds count again only after the review total has been said again. The server cannot tell when the total has finished playing, so it counts the 10 seconds from an estimate based on the number of words. 9 has the simulated cashier review a request that was sent. A phone call cannot send a request yet, so on a phone call 9 says that nothing is waiting for the simulated cashier; a review after 9 has happened only in automated tests.
- Pairing from the phone. After 2 the caller types the six-digit code that the register shows, hears the lane and the store, and presses 1. The cashier then accepts the caller on the register. Until then the call says nothing about the bill. After three wrong codes the call goes back to the welcome, and the number of codes a caller can try in 10 minutes is limited.
- Questions and alerts on a paired call. The caller can ask about the bill by speech, or press 3, 4 and 5 for the total, the latest changes and the discounts. They can turn on alerts and follow an item, open a keypad menu with the hash key, pause with star and get help with 0. 7 says the last answer again. Every amount and item the call says comes from templates over the bill, never from the language model.
- Two things a paired call says without being asked: that the register has gone quiet, and the current value when the value it is saying has changed. While it is connected to the server, the register page sends it a signal every 5 seconds. After 15 seconds without one (both times are defaults), the call says, once for each such loss, that there is a connection problem and that it cannot give bill details. Until the signal is back it says no amount and no quantity from the bill: 3, 4 and 5 say that the register has stopped sending updates, and a spoken question about the bill is told that the call cannot check the bill. When the register changes a value that the call may still be saying, the call then says the current one, unless another line has already said it. The server cannot tell when its speech has finished playing, so it goes by an estimate from the number of words in each line; the estimate has not been compared with a real call. If the caller cuts the new value off, the call does not say it again by itself; asking the same question again gives it.
- Requests, so far only in automated tests. A change is read back, and it is sent only after a fresh press of 1 once the readback has finished. The call then says when the request is on the cashier's screen and what came of it. It says that the bill has changed only after the register shows the change. 6 gives the status of the request and offers to withdraw it while the cashier has not approved it. 7 gives that status too, without the offer, when the request's outcome was the last thing the call said. The tests use a stand-in that reports when speech has finished; what a phone call does instead is in the next list.
- The end of a call. Ready gives the caller the review total, an edit after Ready tells them that it no longer stands, and End after Ready gives closing words and ends the call. While a request is open, the register refuses Ready, and End after Ready, and the call says why, once for each request. End carries the state its button showed; if the basket is in the other state when the register takes it, End is refused, nothing changes and the call says nothing about it. After a Reset, or End before Ready, the call says so, tells the caller to call again and ask the cashier for a new code, and ends. If the platform reports that the call's connection to the server failed while the call is still in progress, the server answers with one line for the platform to say in its own voice, and then a hang-up.
- Three call flows: the conversation above, which is the default; a line that says the full conversation is not available yet, which a call gets only when the server cannot connect it to the register's services; and a short test call for the first live call, with `VOICE_FLOW=probe`. [Twilio setup](docs/twilio-setup.md) gives the steps for that call.
- A typed caller for local development, `npm run dev:caller`: typed sentences and keys go to the server's own call session, through a stand-in for the relay socket. With the default voice flow the session runs the shopper's conversation, where 1 starts a solo demo over a sample basket that exists only in that process, and no pairing code is accepted; with `VOICE_FLOW=probe` it runs the short test call. It connects to no register and sends no request, and it refuses to start in production mode.
- A `Dockerfile` for the server.

What does not exist yet:

- Sending a request from a phone call. With the default playback setting, `PLAYBACK_TRACKER=fail-closed`, the call never learns that a readback has finished. A press of 1 sends nothing: the call says that it could not confirm that the message finished playing, and reads the request again. The other setting, `event`, does not recognise any playback event yet, so it sends nothing either. Until this changes, request cards on the register page of a running server come only from the development-only route.
- A simulated cashier in the typed caller. The solo demo starts there, but it sends no request, and 8 and 9 both say that nothing is waiting for the simulated cashier.

Most documents in [`docs/`](docs/) are specifications of the intended product, and some of what they describe is not built. Four describe the build as it is: [Twilio setup](docs/twilio-setup.md), the [judge guide](docs/judge-guide.md) to the solo demo, the [keypad guide](docs/keypad.md), and [the first live-call record](docs/evidence/first-live-call.md), which stays empty until that call is made.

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
