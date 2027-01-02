# Hear My Cart

Hear My Cart is a phone voice agent for blind and low-vision shoppers at a staffed checkout. The shopper calls from an ordinary phone and hears the grocery bill as the cashier scans it: each item with its price, each change, each discount and the total, without asking. Then they can ask about the bill. And they can ask the cashier for a correction, for another item of the store, or for help. The cashier decides, and the call says that the bill has changed only after the register shows the change.

It is an entry for the Twilio Voice AI Hackathon. It uses synthetic data and a simulated register.

## Status

- **It runs on your own computer today**, without a phone, a key or an account. A typed caller stands in for the phone, and the whole path works: pair with a lane, hear the bill as it is scanned, ask, request a change, have the cashier apply it, hear the new total.
- **The bill read aloud as it is scanned has not been heard on a phone yet**, nor has anything else built after `6221566`: open questions such as lists, counts and offers, several tasks in one sentence, an item to add, and the cashier's help. As calls, these have run only typed and in automated tests.
- **Two phone calls have run the conversation**, on 31 December 2026, with build `6221566`: one solo demo and one staffed checkout. A spoken "yes" sent a request six times, and the call told the outcome each time.
  - The solo path was chosen by speech, and the code of the staffed call was spoken. Nobody wrote down the totals. [The record](docs/evidence/T17-demo-calls-31-december.md) has the rest.
  - No phone call has shown a key pressed in the conversation, so no 1 that sends a request either. None has shown a withdrawal, a "no" to a readback, or a "yes" refused as too early, and none pause, an interruption or a second phone with the conversation.
  - Seven earlier calls, from 28 to 30 December 2026, ran the short keypad test call (`VOICE_FLOW=probe`), which sends nothing.
- **By default no phone call can send a request to a cashier**, nor to the simulated cashier of a solo demo. Hearing the bill, questions and alerts work without this. The host has to set `PLAYBACK_TRACKER=event`, as it did for the two calls; [Limitations](#limitations) says why.
- **No check with a screen reader has been made yet.** Automated accessibility checks run in a browser.

## Quickstart

You need Node.js 24.21 or later in the 24 line (see `.nvmrc`), npm 11 and a clone of this repository. Local mode needs no secrets and no environment file.

Install the dependencies from the lockfile:

```
npm ci
```

Start local mode: the server on http://127.0.0.1:3000 with a mock language model that contacts nothing, and the development server for the register page.

```
npm run dev:mock
```

Open the register page at the address that Vite prints: http://localhost:5173, or another port if that one is in use. Click **Load sample**. The page shows a lane, four items and the total ₹1,140.00.

To type a call, leave `npm run dev:mock` running and start the typed caller in a second terminal:

```
npm run dev:caller
```

You read the welcome, one sentence at a time. Then type:

- `/1` for a solo demo with a simulated cashier; no browser is needed;
- `/2` for a staffed checkout. Click **Issue code** on the register page, type `/` and the six digits, then `/1`, and click **Accept caller**.

You can say these too: `demo`, or `code`, then the six digits, then `yes` at the lane and `yes` or `no` after a readback.

After that, type nothing for a while and watch the call read the bill. In a solo demo the bill begins empty, and the simulated cashier scans five items one by one. The call reads each, then the total of ₹1,140 and a last line on what you can say. That takes about 25 seconds, worked out from the speed at which the terminal shows the words. In a staffed call the items that you loaded are read at once. Scan another item on the register page, and the call reads it by itself.

About three seconds after the last line, try `How many coffees?`, then `Ask them to make it one.` If you ask earlier in a solo demo, the answer is for what is scanned so far, and the scans go on after it. When the whole readback has been shown, type `/1` to send the request, or count to four and type `yes`. In a solo demo, the simulated cashier then reviews it by itself, about 5 seconds after the call says that it was received; `/9` starts the review at once. [Section 4 of the demo plan](docs/DEMO_PLAN.md#4-local-demo-without-a-phone) goes through both calls step by step.

### The typed caller

- **Speech** is a sentence on its own line. If the call says "I did not catch that. Please say it again." to your first words in a demo or after the cashier accepted, type them again: it cannot tell that you began them after that, for example because they were pasted, were begun within 2.52 seconds after your last sentence, or came sooner than 2.52 seconds, plus 0.6 seconds for each word (a digit counts as two), after the demo started or the cashier accepted.
- **Keys** are a line that starts with `/`. `/1` presses 1, `/*` presses star and `/12#` presses 1, 2 and the hash key. `/help` shows this again.
- **Hang up** with `/hangup`, Ctrl-C or the end of the input.
- Every line it prints starts with `[mock call]`. `(more)` at the end of a sentence means that the call has not finished the line.
- A 1 counts only after the whole readback has been shown, and a moment more (0.3 seconds by default). A 1 typed before that sends nothing, and the call says so. A `yes` needs a longer wait: count to four after the readback, then type it and press Enter. It does not count if you begin to type it before the readback has ended or in the first 0.6 seconds after it, if you press Enter less than about 3.5 seconds after it, or if the call has said anything since the question but "Please say yes or no." The call then asks again.
- Typed lines from a file or a pipe wait until the call is quiet, which is about one second after its last line. A sentence waits longer, with the default settings about 3 seconds and 0.6 seconds more for each word (a digit counts as two), so that a `yes` after a readback and the first sentence of a demo count. In a solo demo the call is also quiet between two scans, so a line from a pipe can be taken before the bill is complete. To see what an early 1 does, type it at the keyboard.
- If no server is running, it says so and exits. It refuses to start when `APP_MODE` is `production`, or when a setting in its environment is not valid.

A typed call is not a phone call. The server runs it in the same call session, but the terminal reports when a line has been shown to its end. On a phone call the server would have to work that out from the platform's messages, and by default it does not. So it does not show that a phone call can send a request.

The call runs on the server, so `VOICE_FLOW` and the language model are settings of the server. The typed caller reads its own environment, not a `.env` file: `PORT` to find the server, and `MODEL_TIMEOUT_MS` and `CONSENT_GUARD_MS` for how long piped lines wait.

### What the mock language model understands

It follows keyword rules:

- asking for help, a repeat or the total, and questions about discounts, offers and changes: `Which offers am I missing?`, `What changed?`;
- how many there are of an item, its price or its size: `How many coffees?`, `How much is the bread?`;
- the whole bill, counts, sums and what the total would be: `What is on my bill?`, `How many items are in my bag?`;
- a new quantity or a removal: `Remove the bread.`, or `Ask them to make it one.` right after a question about the coffee;
- a price or discount review: `Ask them to check the rice discount.`;
- an item to add: `Add one filter coffee.`;
- the cashier's help, for example with a bag, paying, the receipt, packing, a damaged item or an item that the store's list does not have: `Ask them about the tea.`, `Add oat milk.`; and, from a short closed list, things one asks a person at the checkout, such as where the exit is, a complaint, feeling unwell or a lost phone: `Where is the nearest exit?`, which is read back as a wish to talk with the cashier;
- several of these in one sentence.

How much of the bill is read needs no language model, so it works here too: `Only totals.`, `Stop reading.`, `Read every item.` and `What did I miss?`

To most other sentences the call answers, on the sample bill, "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.", and from the second time in a row "I can't help with that. Press 0 for help." It cannot turn on alerts or follow an item, and no key does.

### The built page

```
npm run build
npm start
```

The first command builds the register page into `apps/web/dist`. The second starts the server alone, in local mode when no environment is set. Open http://127.0.0.1:3000 for the page; http://127.0.0.1:3000/healthz answers `{"ok":true}`. Stop `npm run dev:mock` first, as both use port 3000.

## What a call does

- **Welcome.** It says that the caller is talking to an automated AI assistant and that the store is a simulation, asks them not to say personal or payment details, and asks for a choice: "demo" for a solo demo, or "code" for a staffed checkout. 1 and 2 do the same.
- **Pairing.** The caller says or types the six-digit code that the cashier reads out, hears the lane and the store, and says "yes" or presses 1. The cashier then accepts. Until then the call says nothing about the bill.
- **The bill, read aloud.** The call reads what is on the bill already, and then each item as it is scanned, each change, each discount and, after a short pause, the total. When scans come faster than it can speak, it puts them together and leaves none out. It is silent while the caller speaks, and reads nothing while a request waits for its yes. Callers say "only totals", "stop reading" or "read every item" to change how much is read, and "what did I miss" for what they did not hear.
- **Questions.** By speech, or with 3 for the total, 4 for the latest changes and 5 for the discounts and the offers that are not on the bill yet. Up to three questions in one spoken sentence are answered. To a question that the bill and the store's list cannot answer, the call says "I don't have that information." and, when that was the only question and no request is open, offers to ask the cashier. That offer is sent only by a yes or a 1, and is given up after 10 seconds of silence or when the caller says something else. 7 repeats, 0 gives help, star pauses speech (but not in the keypad menu) and the hash key opens a keypad menu. Callers who have turned the reading down can turn on alerts or follow one item instead, by speech only.
- **Requests.** A new quantity, a removal, a price review or a discount review, and, by speech only, an item of the store to add or the cashier's help. Help is about one of nine topics: a question about an item, a different one of an item, an item that is not in the store's list, a bag, packing, paying, the receipt, waiting a moment, or talking with the shopper. The cashier sees the topic, and the item if it is about one on the bill, but nothing else that the caller said.
- **The yes.** The call reads the request back as a question and says how to answer it. Only a clear "yes" or a fresh press of 1 after that sends it, and a clear "no" or 2 cancels it. The server decides whether a "yes" counts, never the language model: it must be the whole answer, and it must come late enough to have been begun after the question had ended. So wait until the voice has stopped, then say a plain "yes". One said over the message, or so soon that it may have been begun too early, is asked for again. The 1 key has no such limit once the message has finished. [Section 6.5 of the features](docs/FEATURES.md#65-confirmation-discipline) has the whole rule, and [section 9.1 of the technical requirements](docs/TRD.md#91-input-modes-and-turns) says what it rests on. The call cannot tell who spoke, so a clear "yes" from someone nearby at that moment can count too; the cashier still decides. 6 gives the status of a request and offers to withdraw it until the cashier approves it. On a phone call with the default settings nothing is sent; a typed call sends it.
- **The outcome.** The cashier applies the change, checks with the shopper or declines. The call says that the bill has changed only after the register shows it. A request for help changes nothing on the bill: the cashier marks it as done, and the call says only that.
- **The end.** The cashier marks the basket ready. The call says how many items are on the bill, what was taken off and the total, and offers to read every item. Then the cashier ends the call. Nothing is ever paid.
- **Solo demo.** The caller gets an empty bill of their own, and the simulated cashier scans the sample items one by one, up to ₹1,140. Once a request has been sent, the simulated cashier begins its review without being asked, about 5 seconds after the call says that the request was received. Anything the caller says or presses in that time starts the 5 seconds again, but 9 can start the review at once. It adds an item that was asked for, and leaves out one scan of that item still to come for each unit added. It marks a request for help as seen, and nobody acts on it. "I'm finished" or 8 gives the review total; before the last scan, the rest is scanned first. About 10 seconds of quiet after it end the call.

Every key is in the [keypad guide](docs/keypad.md). The [judge guide](docs/judge-guide.md) goes through the solo demo.

## Real and simulated

| Part | What it is |
|---|---|
| Server | Real: the call logic, the confirmation by voice or key, the life of a request, the comparison with the register and the spoken sentences. |
| Register page | Real software for a simulated register. It is connected to no till, payment terminal or store system. |
| Store, items, prices, discounts | Simulated: one fictional store, in [`fixtures/basket.json`](fixtures/basket.json). |
| Cashier | A person at the register page in a staffed checkout. Simulated in a solo demo. |
| Phone and speech | Built for Twilio ConversationRelay. Used on nine live calls: seven with the short keypad test call, two with the conversation. In local mode a typed caller stands in. |
| Language model | A live model when one is configured. A mock with keyword rules in local mode and in tests. Production refuses the mock. |
| Payment | None. The demo ends at a review total. |

## What the AI does

The language model has one job: it turns a caller's sentence into a proposed list of questions and requests of fixed kinds, such as a question about the total, a request to make the coffee one or a request for a bag. Or it says that the caller wants more or less of the bill read aloud. The server checks that proposal against a strict schema, the caller's own words and the current bill, and drops what does not fit. The server takes up one request at a time.

The model never:

- writes a spoken fact. Every item, count and amount comes from fixed sentences filled from the register and the store's list;
- changes the bill, or confirms, sends, approves or withdraws a request;
- chooses a lane or a call;
- receives the code when the caller says or types it to pair, or the caller's number. At the welcome and during pairing the server reads speech itself, from fixed lists of words. It also removes long runs of digits from what the caller says before the model gets it.

The reading of the bill, keys, totals, request status, confirmations and alerts that are already on work without it. If it is slow or fails, the call asks the caller to say it again, and names the keypad from the second failure in a row on. A correction can be prepared by keys alone.

The chosen model is `claude-opus-5-5`: in its latest run, on 1 January 2027 and with typed text, 186 of 199 replies were as expected. The reply form, the prompt and the list of sentences have changed since, and the present ones have not been tried on a live model; [section 11.4 of the technical requirements](docs/TRD.md#114-model-choice) has the figures.

## Setting up the phone side

You need a Twilio account with a voice number, a key for the language model, and a host with HTTPS that runs exactly one instance and never sleeps. In short:

1. Build the image from the [`Dockerfile`](Dockerfile) and run it on the host.
2. Set the production settings in the host's secret store. The server refuses to start without them, or with the mock language model.
3. Check that `/healthz` answers.
4. Point the number's two webhooks at `/voice/incoming` and `/voice/status`.
5. For the first call, set `VOICE_FLOW=probe`: a short test call that sends nothing to a cashier.

[Twilio setup and first live call](docs/twilio-setup.md) has every step, setting and log line, and what to check when a call fails.

## The hosted copy

On a hosted copy, a cashier opens the page at the host's public address and gets a lane, and a shopper calls the number that is connected to it. Neither signs in. A solo demo needs only the phone.

State: a copy was deployed by hand on Railway on 22 December 2026, with `VOICE_FLOW=probe`. With that setting a call gets the short test call, not the conversation. Hosted copies with it took the seven calls of 28 to 30 December 2026. On 31 December the hosted copy ran build `6221566` with the whole conversation. Automatic deploys are off, and the version described here is not deployed. There is no public number or address to try yet, so use local mode.

## Limitations

- **The reading of the bill has not been tried on a phone call.** A line counts as told when it is over and nothing cut it off. With the default settings no end is reported, so the call goes by its estimate: it cannot know that the caller heard the line. "What did I miss" goes by the same record. Whether the lines are easy to follow at a real checkout, and how often shop noise cuts them off, is not known.
- **A corrected value.** When a value changes while the call is saying it, the call then says the current one. If the caller cuts that off, the reading of the bill tells the new value. When the caller has turned the reading down, the call may not say it again by itself; asking again gives it.
- **Timing by estimate.** The server estimates from the number of words how long a sentence plays. It uses this to read the bill one line after the other when the platform does not report the end of a line, to correct a value that changes while it is being said, to time the simulated cashier's review, to notice that nobody has answered a readback whose end it cannot tell, and to count the quiet at the end of a solo demo. After an interrupted readback it waits at most 5 seconds for the caller to finish. The estimate has not been compared with a real call line by line. It allows 1 second and 0.45 seconds for each word, which is more time than the lines took whose length the logs of the two calls of 31 December show.
- **Requests from a phone.** With `PLAYBACK_TRACKER=fail-closed`, the default, a phone call sends no request, by voice or by key. The server then never takes its own speech on a phone as finished, so no spoken yes and no 1 counts. It says "I could not confirm that the message finished playing, so nothing was sent. I will read it again." The other value, `event`, judges the end of a readback from the platform's speech events. On the two calls that used it with the conversation, the platform reported the question as played while the sentence on how to answer still followed, on all six readbacks. That is worked out from the times in the log. It is an observation, not a promise. When that report does not come, the time of a "yes" runs from the end of the whole message, so one said soon after it is asked for again. The keypad test flow (`VOICE_FLOW=probe`) sends no request with either value.
- **A repeated readback.** If the phone platform reports an error, the call may read a request twice. A yes or a 1 after the first reading then sends nothing.
- **Limit on codes.** After three wrong codes a call goes back to the welcome. A caller can enter five codes in 10 minutes by default, and a correct one counts too. All typed calls of one server share those five.
- **Memory only.** One process holds everything. A restart or deploy ends every call and lane.
- **Quiet register.** If the page sends no signal for 15 seconds, the call says that there is a connection problem and gives no bill details until the signal is back. A browser may delay the signal of a hidden page that long, for example a page with another tab in front or in a minimised window, so keep the register page visible during a call. This has not been tried in a browser with this page.
- **Shared limit on new lanes.** An address may open 10 new lanes in 10 minutes. Behind a host's proxy all visitors share that limit while `TRUSTED_PROXY_COUNT` is 0. The right value for the host is not known and has to be measured first.
- **Response time.** How long a caller waits for an answer has not been measured on any call.
- **Alerts, and how much of the bill is read,** can be changed only by speech, so not while speech is paused. The same holds for asking for another item of the store or for the cashier's help: the keypad menu offers neither.
- **English only**, one store, whole units, rupees. No voice is set. Twilio's reference says that the speech provider's default voice is then used.
- **What others receive.** The speech and model providers may process and keep audio and text under their own terms, also while speech is paused. The server keeps no recording or transcript.

## Checks

| Command | What it does |
|---|---|
| `npm run lint` | ESLint, then the format check |
| `npm run typecheck` | TypeScript over all packages |
| `npm test` | Unit, specification and integration tests |
| `npm run test:blockers` | Only the tests whose names carry a release-blocker ID: T01, T06, T07, T08, T09, T13 and T15 |
| `npm run test:e2e` | Builds the page, then runs the browser tests in Chromium. It starts the server itself. |

Before the first browser test, install the browser:

```
npx playwright install chromium
```

No test contacts Twilio or a language model. GitHub Actions runs lint, the type check, the tests, the browser tests, the build and the link check on every push to `main` or a `build/` branch. The [test plan](docs/TEST_PLAN.md) says what the tests cover, and what only a person can check.

## Scripts

| Command | What it does |
|---|---|
| `node scripts/check-links.mjs` | Checks that relative links in this file and in `docs/` lead to a file |
| `node scripts/scan-source.mjs` | Looks for secrets and phone numbers in the files git tracks |
| `node scripts/scan-bundle.mjs` | The same for the built page; run `npm run build` first |
| `node scripts/scan-logs.mjs <file or folder>` | The same for saved logs, and for pairing codes |
| `node scripts/audit-history.mjs` | Looks for secrets and phone numbers in the git history: the commits, files, messages and author data reachable from `HEAD`, the remote branches and the tags. It also looks for email addresses, home folders, tunnel hosts, signed links and log files, and checks the text of `LICENSE`. It knows only what was fetched, so run it in a full clone right after `git fetch --tags`. It refuses a shallow clone. |
| `node scripts/latency-summary.mjs <log file>` | Sample size, median and slowest of the response times in a server log |
| `node scripts/model-compare.mjs --provider fake` | Checks the comparison script itself: each of the 225 sentences in `fixtures/utterances.json` gets a scripted, correct answer. It says nothing about any model, the mock included. `--help` explains a run against a live model, which costs money. |
| `node scripts/clean-clone.mjs` | Clones this repository, as committed, into a temporary folder. There it runs `npm ci`, lint, the type check, the tests, the build and the link check, then starts local mode and checks that the server and the page answer. It downloads every npm package again and takes as long as all these steps together. `--e2e` adds the browser tests, with the browser already installed. It removes the folder at the end, unless `--keep` is given. |
| `node scripts/third-party-notices.mjs` | Writes `docs/third-party-notices.md` from the lockfile and the installed packages; run `npm ci` first. `--check` writes nothing and says whether the file is up to date. |
| `node scripts/probe-health.mjs --url <origin>` | Asks a running server once for `/healthz`, with a time limit that `--timeout <seconds>` sets. It passes only for status 200 with exactly `{"ok":true}`. A pass does not prove that calls work. |

A scan prints the file, the line and the kind of what it finds, never the value. The history scan also names the commit, and for a finding outside a file it names the part of the commit or tag, such as its message. The scans of the source, the built page and the history see a phone number only in these forms: a plus sign with 8 to 15 digits; a `tel:` link; ten digits grouped 3-3-4; and the Indian mobile form (ten digits that begin with 6, 7, 8 or 9, written together or as 5-5, alone or after 0 or 91). Even in these forms a number can be missed, for example when a letter, a digit, an underscore, a hyphen or a full stop stands directly beside it. A number written another way is not seen, for example 10 or 11 plain digits outside the Indian mobile form, or plain digits with 00 in front. The log scan reports such plain digits, as digits that could be a code. It also reports the port in the start line of the page's development server (Vite, started by `npm run dev:mock`), as digits that could be a code. No workflow runs the scans on this repository, the clean clone or the health probe. The link check is a step of the workflow, and `npm test` includes the `--check` of the third-party notices.

## Configuration

[`.env.example`](.env.example) lists every setting with its allowed values and local default. The secret ones are empty there. Never put real values in that file, and never commit a real `.env` file. [Twilio setup](docs/twilio-setup.md) says what production needs.

## Folders

- `apps/server`: the server. `apps/web`: the register page.
- `packages/contracts`: shared schemas and types. `packages/domain`: the rules of the basket, requests, pairing and lanes.
- `fixtures`: the demo basket, sample relay messages and scripted sentences.
- `tests`: test support, integration tests and browser tests. Unit tests are beside the code.
- `scripts`: the scripts above, and `scan-shared.mjs`, which the scans share.
- `docs`: the documents below.

## Documents

- [Features](docs/FEATURES.md): what the product does, and the words it says
- [Technical requirements](docs/TRD.md): architecture, interfaces, security and configuration
- [Test plan](docs/TEST_PLAN.md) and [edge cases](docs/EDGE_CASES.md)
- [Demo plan](docs/DEMO_PLAN.md): how to show it
- [Judge guide](docs/judge-guide.md) and [keypad guide](docs/keypad.md)
- [Twilio setup and first live call](docs/twilio-setup.md), with [the record of the first seven calls](docs/evidence/first-live-call.md)
- [The two demo calls of 31 December 2026](docs/evidence/T17-demo-calls-31-december.md): what they showed, and what they did not
- [Deploying a release](docs/deploy.md): the steps for any host, how to check each, and how to roll back
- [Evidence](docs/evidence/README.md): the records of the live calls, empty templates and sheets for the other checks, and how to make a record
- [Accessibility checklist](docs/accessibility-checklist.md): the manual checks, none performed yet

## Licence

MIT. See [`LICENSE`](LICENSE). The third-party packages and their licences are listed in [third-party notices](docs/third-party-notices.md).
