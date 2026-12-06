# Hear My Cart

Hear My Cart is a phone voice agent that lets blind and low-vision shoppers hear, question and correct a grocery bill at a staffed checkout. It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status: under construction

This project is under construction. It cannot take a phone call yet.

What exists today:

- A workspace with shared packages (`contracts`, `domain`) and two apps (`server`, `web`).
- Strict shared schemas, including the configuration schema.
- The demo basket, in [`fixtures/basket.json`](fixtures/basket.json).
- Exact paise arithmetic and the scheduler kernel.
- An accessible page shell.
- A server skeleton with a health check.

What does not exist yet:

- The phone flow.
- The register screen.
- Pairing a caller with a cashier.
- Requests and their confirmation.
- The live telephony and language-model connections.

The documents in [`docs/`](docs/) describe intended behaviour. They are specifications, not a description of what runs today.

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

Local mode needs no secrets and no environment file. [`.env.example`](.env.example) lists every configuration key with its allowed values and local default. Keys that hold secrets are left empty there. Never put real values in that file, and never commit a real `.env` file. Live mode, with real telephony and a live language model, is not built yet.

## Folders

- `apps/server`: the server.
- `apps/web`: the web page.
- `packages/contracts`: shared schemas and types.
- `packages/domain`: money arithmetic and the scheduler kernel.
- `fixtures`: the demo basket.
- `tests`: shared test support.
- `docs`: specifications.

## Specifications

- [Features](docs/FEATURES.md)
- [Technical requirements](docs/TRD.md)
- [Test plan](docs/TEST_PLAN.md)
- [Edge cases](docs/EDGE_CASES.md)
- [Demo plan](docs/DEMO_PLAN.md)

## Licence

MIT. See [`LICENSE`](LICENSE).
