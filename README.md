# Hear My Cart

Hear My Cart is a phone voice agent that lets blind and low-vision shoppers hear, question and correct a grocery bill at a staffed checkout. It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status: under construction

This project is under construction. The server can answer a phone call, but only with a short test call or with a line that says the full conversation is not available yet. No live call has been made yet. The phone parts have been run only in automated tests with simulated calls.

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
- Two call flows: one that says the full conversation is not available yet, and a short test call for the first live call. [Twilio setup](docs/twilio-setup.md) gives the steps for that call.
- A `Dockerfile` for the server.

What does not exist yet:

- The full phone conversation: hearing the bill, asking about items, alerts and requests.
- Pairing from the phone: the register page can issue a pairing code, but a caller cannot enter it yet.
- Requests from the phone: a caller cannot send one, and request cards come only from the development-only route. The keypad confirmation gate is used only by the keypad test in the test call, which sends nothing.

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
