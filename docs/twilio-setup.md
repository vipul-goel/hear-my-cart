# Twilio setup and first live call

This guide shows how to run the server as a container on a public host and point a Twilio phone number at it. It describes the server as built today. Nothing here deploys anything for you.

Nine live calls have been made. Seven, from 28 to 30 December 2026, ran the short test call (`VOICE_FLOW=probe`). Two, on 31 December 2026, ran the shopper's conversation with build `6221566` ([record](evidence/T17-demo-calls-31-december.md)). Nothing built after `6221566` has been heard on a phone.

## What the server does on a call today

The server answers an incoming call with TwiML that connects the call to a ConversationRelay socket at `wss://<your public origin>/voice/relay`. The `VOICE_FLOW` setting picks one of two call flows. A third, one line and then the end of the call, is what a call gets in place of the conversation when the server cannot connect it to the register's services.

- `VOICE_FLOW` unset, or `full`: the shopper's conversation. This is the default. The caller hears the welcome, which asks them to say "demo" for a solo demo, or "code" if they have a code from the cashier. 1 and 2 do the same.
  - "Demo" or 1 starts a solo demo, which is on no checkout lane. The call says that the cashier is simulated. Its bill begins empty, and the call reads each item as the simulated cashier scans it, then the total. If the demo cannot start, the caller hears "The solo demo could not start on this call." and the choices again.
  - "Code" or 2 opens the code entry, where the caller says or types the six-digit code from the register page. The call then asks whether to connect to that lane. After a yes or 1, and once the cashier accepts the caller, the call is paired with that lane. It reads what is on the bill, then each item as it is scanned, each change and the total.
  - On both, the caller can ask about the bill. A caller whose question has had no answer after 1.5 seconds hears "One moment." once.
  - `PLAYBACK_TRACKER` decides whether requests can be sent ([settings](#server-configuration-for-production)).
  - If the server cannot connect a call to the register's services, the caller hears one line saying that the full conversation is not available yet, and the call ends.
- `VOICE_FLOW=probe`: a short test call for the first live-call checks. The caller hears a greeting and may ask one question. The question goes to the language model, and the caller hears what kind of request it was understood as, or which class of failure happened. If that takes longer than 1.5 seconds, the caller first hears "One moment." once. A key other than `*` pressed at this stage skips the question; `*` pauses speech interpretation, as described below. Then the caller hears the total of the sample bill, computed from the demo basket. Then a keypad test starts: a message asks for the 1 key, and the test stays open for 120 seconds. Last, the caller hears a result line and a goodbye, and the call ends. Nothing is sent anywhere by the keypad test.

With `PLAYBACK_TRACKER` unset (the value `fail-closed`) the keypad test cannot succeed. The server never takes a message as finished, so the gate never arms. Keys behave like this:

- A key other than 2 or `*`, pressed during the test message or after it, as long as that reading was not interrupted, gets the line "I could not confirm that the message finished playing, so nothing was sent. I will read it again." and the test message is read again. This holds for 1, 7, `#` and every other digit. A 2, pressed at any point of the keypad test, whether or not a reading was interrupted, cancels the test: the caller hears "The keypad test was cancelled. Nothing was sent." and the goodbye, and the call ends. With this tracker, that is the way to end the keypad test early.
- `*` pauses speech interpretation, and a second `*` resumes it. This works during the question and during the keypad test. On pause the caller hears "Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Press star to resume." On resume the caller hears "Speech is on again."
- While paused, the server drops every recognised sentence (`prompt` message), so nothing the caller says is acted on. Keys still work. The server also sends the platform a `config` message that lets only keys interrupt its speech (`interruptible` set to `dtmf`), and sets it back to `any` on resume. The vendor's mid-call configuration page says this applies to speech that starts after the change. An `interrupt` message from the platform still counts as speech over the test message, paused or not, with one exception. A key pressed over the call's speech cuts that speech off, and the platform sends an `interrupt` for it. When the server can tell that an `interrupt` belongs to such a key, it does not count against anything sent after the key, so the new reading of the test message goes on. The server takes it as the key's only when it comes within 0.1 seconds of the key, after one report that the call's speech stopped and with no report of the caller's voice in between. That relies on the speaking events saying `on` and `off`, as they did on the four keypad test calls whose log shows it. In any other case the `interrupt` counts as speech.
- `*` pressed to pause during the keypad test ends the open test. The caller hears no "cancelled" line and the call does not end. A new keypad test starts at once, after the pause line: the test message is read again, and the test stays open for a fresh 120 seconds. Resuming leaves an open keypad test as it is.
- If the caller speaks during the test message, the server counts that reading as interrupted. It reads the message again once the platform has reported the caller's finished sentence (a final `prompt` message) and the quiet window has passed. The quiet window is `ALERT_QUIET_MS`, 1.5 seconds by default. If the platform has not reported the end of the sentence within 5 seconds of the last `interrupt` message or unfinished `prompt` message, the message is read again at that point, even if the caller is still talking (the wait is the quiet window instead if that is set longer than 5 seconds). The 5 seconds are a fixed number, chosen before any live call. So a sentence that goes on for longer than that without another such message is read over, and the new reading counts as interrupted too as soon as the platform sends another `interrupt` message or any `prompt` message (while speech is paused the server drops every `prompt` message, so only another `interrupt` message counts): one long sentence then counts twice, and three times if it also runs over the reading after that. While speech is paused the server drops the report of the sentence's end, so after the first or second interrupted reading the message is read again about 5 seconds after the last `interrupt` message (or after the quiet window, if that is set longer), however soon the sentence ends (unless `*` resumes speech and a `prompt` message comes after that), and only another `interrupt` message counts. A key other than 2 or `*` pressed inside the gap after the first or second interrupted reading gets "The message was interrupted, so the key did not count. Nothing was sent." There is one exception. That line waits 0.75 seconds before it goes out (`COALESCE_MS`, 750 milliseconds by default), and a reading that falls due in that time waits behind it. So if such a key comes in the last 0.75 seconds before the message is due to be read again, and a second key other than 2 or `*` comes after the message is due but before the first key's line has gone out, the second key gets the "could not confirm" line instead, which then comes before the reading. Nothing is sent either way. This depends on the platform reporting the caller's speech while the assistant is speaking, which it did on the keypad test calls.
- After a keypad test's third interrupted reading, the caller hears a line saying so instead of the message once the wait runs out, unless 2, 7 or a pausing `*` is pressed, or the test times out, before that line has gone out. The line is: "The message was interrupted three times, so nothing was sent. Press 7 to hear the message again, or 2 to cancel the keypad test." The test call has no keypad menu, so `#` does nothing. From a keypad test's third interrupted reading on, also in that wait, 2 cancels the test and the call ends, 7 reads the message again (in that wait, or before that line has gone out, instead of that line, which is then not said until a later reading is interrupted), `#` does nothing, and any other digit, 1 included, gets the "interrupted" line. But once 7 has started a reading, a key other than 2 or `*` gets the "could not confirm" line described above until a reading is interrupted again.
- With no accepted key, the test ends after 120 seconds with "The keypad test timed out. Nothing was sent." and the goodbye.

Two result lines exist in the code but cannot be heard with this tracker: "Your key arrived after the message finished. That is what a valid confirmation looks like. Nothing was sent." and "Your key came too soon, so it did not count. Nothing was sent." Do not expect them on a live call with the default setting. With `PLAYBACK_TRACKER=event` they can be heard. Then a 1 pressed after the test message has been played to its end, and the guard window after it has passed (`CONSENT_GUARD_MS`, 0.3 seconds by default), gets the first. On each of the four keypad test calls made with this setting a 1 was accepted in this way. A key other than 2 or `*` pressed in that window gets the second. Such a key pressed while the test message is still playing gets the "could not confirm" line instead, and the message is read again. So does such a key pressed after the message has ended, a 1 included, when something the platform reported since has put that end in doubt. The test sends nothing in any of these cases.

The server places no outbound calls.

## Account prerequisites

- An upgraded Twilio account is assumed. Whether a trial account can use ConversationRelay is not verified by this project.
- In the console's voice settings, accept the addendum for the predictive and generative AI/ML features. The vendor's onboarding page lists this as a required step for ConversationRelay. Console labels may differ from the ones used here.
- A voice-capable phone number that can receive calls, reachable by the people who will call it.
- Usage notifications and spend limits on the Twilio account and on the language-model account, so a mistake cannot run up cost.
- The server places no outbound calls, so no outbound permissions are needed.

## Server configuration for production

Set these on the host. Never write a value into a file in the repository, and keep every secret in the host's secret store. [`.env.example`](../.env.example) lists every key with its allowed values.

| Key | What to put there |
|---|---|
| `APP_MODE` | `production`. The image already sets it. Production mode listens on every interface. |
| `PORT` | Leave unset to listen on 3000, which the image exposes. Set it only if the host requires another port. |
| `PUBLIC_BASE_URL` | The public https origin of the host, with no path, query or fragment, for example `https://voice.example.com`. The webhook URLs entered in the console must start with exactly this origin. |
| `TWILIO_ACCOUNT_SID` | The account identifier. It starts with `AC`. |
| `TWILIO_AUTH_TOKEN` | The account's signing secret. At least 32 characters. Secret. |
| `TWILIO_PHONE_NUMBER` | The published number, in international format. |
| `SESSION_SECRET` | A long random secret, at least 32 characters, with no spaces. Secret. |
| `AI_PROVIDER` | The live provider value listed in `.env.example`. The fake provider is refused in production. |
| `AI_MODEL` | The identifier of the language model to use. |
| `AI_API_KEY` | The key for that model account. Secret. |
| `VOICE_FLOW` | Leave unset for a normal deployment, which gives the `full` flow, the shopper's conversation. Set to `probe` only for the first live-call checks, and remove it afterwards. |
| `PLAYBACK_TRACKER` | `event` for a release that may send requests. Unset gives `fail-closed`, the default. With `fail-closed`, pairing, the bill read aloud, questions and alerts work, and nothing is sent or withdrawn: the server never takes a readback as finished, and the call says so. With `event` a call can also send and withdraw a request, by a spoken yes or by 1. The server then judges from the platform's playback events when a readback has finished. When the text reported as played is not what was sent, white space aside, the readback does not count as finished. The [conditions for `event`](TEST_PLAN.md#9-first-live-call-checks) are met ([observations](evidence/first-live-call.md)). The calls of 31 December ran with it, and a spoken yes sent a request six times. No 1 has sent one on a phone call, and nothing has been withdrawn. How long after the platform's report a caller hears the end of a message was not measured. The test call (`VOICE_FLOW=probe`) sends nothing with either value. |
| `TRUSTED_PROXY_COUNT` | Leave unset, which gives 0. It is the number of proxies in front of the server that each add the address they saw to `X-Forwarded-For`, and it decides whose address the limit on new lanes counts. At 0 behind a host's proxy, all visitors share one limit of 10 new lanes in 10 minutes. Set it only once the number has been measured on the deployed host, and only if every request comes through those proxies: a number that is too high lets a visitor choose the address that is counted. |

If a required key is missing or malformed, the server refuses to start. It prints one `KEY: message` line per problem to standard error, never a value, and exits with code 1.

The other keys in `.env.example` are timing and rate settings with working defaults.

With a live language model, the server also sends the model one small request of its own as it starts, and again when a call connects more than an hour after the model's last usable reply. After such a request has failed, the first call that connects a minute or more later sends one again, unless the model has answered a question since. Such a request has fixed words and nothing of a call in it, and no call waits for it ([technical requirements](TRD.md#111-interface)).

## Host requirements

- Always on. No sleeping when idle.
- Exactly one instance. State lives in memory, so two instances or a load balancer across instances will break calls.
- HTTPS, and long-lived secure WebSockets.
- A stable public URL.
- Secrets held in the host's secret store.
- A health check on `GET /healthz`, which answers exactly `{"ok":true}`.
- Deploys started by hand, or from a dedicated `release` branch, never automatically from `main`.

State: a copy was deployed by hand on Railway on 22 December 2026 with `VOICE_FLOW=probe`. It answered `/healthz` then. Hosted copies with that setting took the seven calls of 28 to 30 December. On 31 December the hosted copy ran build `6221566` with the whole conversation. Nothing built after it is deployed. Automatic deploys are off. No number or address is published. How many of the host's proxies add an address is not stated on its public pages and has not been measured.

The host keeps logs for a limited time: its documentation says 7 days on the Hobby plan and 30 days on Pro. Save the log of a test call within that time. The server writes each log line as one JSON object with a number as its level (30 is info, 40 a warning, 50 an error). In the logs exported on 31 December 2026 the level was a word, such as `info`. The host matches levels by name, and its level filter has not been tried on these lines, so search for the message instead.

A deploy or restart ends every call in progress. A passing health check does not prove that calls work. A test call does.

## Building and running the container

The image must be built once, and `/healthz` checked, before a number points at it. The project's automated checks do not build the image.

Build it from the repository root:

```
docker build -t hear-my-cart .
```

Run it with the keys above supplied by your host or, for a local trial, by an environment file you keep outside the repository. Use placeholder values for a local trial, never real ones:

```
docker run --rm -p 3000:3000 --env-file <your env file> hear-my-cart
```

Then check the health route:

```
curl -s http://127.0.0.1:3000/healthz
```

The answer must be `{"ok":true}`. The image has no health check of its own, because it has no HTTP client. Use the host's health check on `/healthz`.

## Webhook URLs

The server registers two webhooks. Both accept POST only.

| Webhook | Method | URL |
|---|---|---|
| A call comes in | POST | `<your public origin>/voice/incoming` |
| Call status changes | POST | `<your public origin>/voice/status` |

These steps follow the vendor's tutorial on answering incoming calls, for the current console. Console labels may differ from the ones used here.

1. Open Numbers & senders and select the number.
2. Open the number's Configuration details tab.
3. Under Voice and emergency address, choose Edit configuration details, then select the region to configure.
4. In the voice configuration dialog, choose the option that covers webhooks, TwiML Bins, Functions and Studio Flows.
5. For the primary method, choose to use webhooks, and enter `<your public origin>/voice/incoming` as the URL. Make sure the method is POST. The tutorial does not show where the method is set.
6. Enter `<your public origin>/voice/status` as the status callback URL, with the method POST. The tutorial does not cover this field, so its label in the console may differ.
7. Save.

The relay socket is not entered in the console. The TwiML the server returns names it as `wss://<your public origin>/voice/relay`. The same status path is also the action URL in that TwiML. It answers with a hang-up. Only a callback that reports a failed relay session while the call is still in progress (`SessionStatus` is `failed` and `CallStatus` is `in-progress`) gets a line before the hang-up, in the platform's own voice: "This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code."

The speech settings are fixed in the server: language `en-US`, keypad detection on, input reported while the assistant is speaking, and prompts sent before a sentence is complete, each with its turn state. The server takes an unfinished prompt only as a sign that the caller is speaking, never as an answer. Nothing about them is set in the console.

## How signatures are checked

Every webhook and the socket handshake must carry a valid `X-Twilio-Signature` header. The server checks it with the account's signing secret.

- The URL that is checked is built from `PUBLIC_BASE_URL` and the fixed path. It is never built from the request's `Host` header or any forwarded header. So the URL entered in the console must be exactly the public origin plus the path, with the same scheme, host, port and letter case.
- The account named in a webhook must match `TWILIO_ACCOUNT_SID`.
- A failure gets a 403 with an empty body.
- What must match is the URL entered in the console and `PUBLIC_BASE_URL` plus the path. The console URL carries no query string and no trailing slash.
- No setting turns the check off.
- The signature of the socket handshake is checked for the `wss://` relay URL as the TwiML gives it. That URL has a port only when `PUBLIC_BASE_URL` names one. When it has none, the check also accepts a signature over the same URL with port 80 written out; when it has one, also over the URL without that port. The documentation does not say which URL is signed. On the live calls the signature matched this check. The first match after a start is logged once as `relay handshake signature form`, with `form` `wss-url`, whichever of these URLs was signed.

## Checking that it works

1. Health: `GET <your public origin>/healthz` answers `{"ok":true}`.
2. Start-up line: the log shows `server started` with the fields `mode`, `port`, `voiceFlow`, `playbackTracker`, `aiProvider` and `webBuild`. Check that `mode` is `production` and that the two flow values are the ones you intend.
3. Unsigned webhook: this request must get a 403 with an empty body, and the log must show `voice webhook refused`:

   ```
   curl -i -X POST <your public origin>/voice/incoming -d 'CallSid=placeholder'
   ```

4. Test call: with `VOICE_FLOW=probe`, call the number. Walk through the checks in [the first live-call record](evidence/first-live-call.md), which also lists what the test call can and cannot show.
5. Values of the playback events: make a test call with `VOICE_FLOW=probe` and `PLAYBACK_TRACKER=event`, and let the test message play to its end without a key or a word. The test call sends no request whatever happens. Then look in the log for these lines:
   - `relay message received` lines with `name` `agentSpeaking`, and `speaking` `on` and `off`. A `speaking` of `other` means that the event says something else than the server assumes.
   - `the playback of sent speech was judged`, event `playbackJudged`, with `answer` `finished` and `reason` `played`. Another `reason` says what left the doubt or cut the speech off; the list below explains each.

   Before the server runs the conversation again, choose the value of `PLAYBACK_TRACKER` by the [settings table](#server-configuration-for-production): `event` if calls may send requests, unset if not.

The logs carry no key digit, transcript, phone number or call identifier. Most lines about one call carry a `call` field: a short handle of lower-case letters that the server makes up, not the platform's call identifier. Some lines have none, among them `call status received`, `incoming call not connected`, the refusals of a webhook, a handshake or a socket, `intent proposal`, `model preparation`, and the error lines marked so below. Every line has the logger's `time` field. Log messages worth knowing:

- `incoming call admitted`, `incoming call not connected`, `voice webhook refused`
- `call status received`: one line for every status callback the server accepted. Fields: `outcome`, which is `ended`, `already-ended`, `unknown-call` or `not-over`, and `answer` `connection-lost` only when the callback was answered with the line about the lost connection.
- `relay handshake refused`, `relay handshake signature form`, `relay socket refused`, `relay call connected`, `relay connect failed`, `relay call ended`
- `call torn down`: one line at the end of every connected call that had the register's services, the test call included. Fields: `event` `callTornDown`, `source` (`socket` or `status`, whichever ended the call first), and `outcome`: `ended`, `endedLater` (the end waited for a step that was under way) or `linkKept` (the call's requests could not be ended, so its link to the lane stays until the cashier's End or Reset).
- `relay message received`: one line for every text message from the relay other than a repeated `setup`, while the call is connected, in arrival order, written before the server acts on the message. When the server drops a binary frame or a repeated `setup` while the call is connected, it writes a `relay frame dropped` line instead, with `reason` `binary-frame` or `repeated-setup`. Fields: `event` `relayMessage`; `relayType`, the type as the server read it (`prompt`, `dtmf`, `interrupt`, `info`, `error`, or `observed` for a message whose type or fields the server does not list); `fieldNames`, the message's own top-level field names as sent, sorted. For an `info` message the line also has `valueFieldNames`, the field names one level inside its `value`, and `name`, the event's own top-level `name` when that is 1 to 32 ASCII letters (how such a name is written is described below the list). A `name` inside `value` is never read. For an `info` event named `agentSpeaking` or `clientSpeaking` the line also has `speaking`: `on` or `off` when the event's `value` is exactly that word, and `other` when it is anything else or missing. For a `prompt` message the line also has `part`, which is `final` or `unfinished`, and `turnState`, which is `start`, `interim`, `end`, or `none` when the message gave none of these. For an `observed` message the line also has `reportedType`, the type the message gave. Apart from the `name` of an `info` event and what `speaking`, `part` and `turnState` say, the line never holds a value: not the words heard, not the key. So the log shows which messages arrived, in which order and when, and, for each `info` event whose name is logged as sent, which event it was.
- `speech was sent`: one line for every utterance the socket accepted. Fields: `event` `speechSent`, `sentId`, `priority`, and `gate`, which is true for what the confirmation gate speaks itself: a readback, an offer to withdraw a request, and the keypad-test message among them. Never the text.
- only with `PLAYBACK_TRACKER=event`, how the server judged the playback of its own speech. These lines never hold a text, a value or a key:
  - `the playback of sent speech was judged`: event `playbackJudged`, one line for all the utterances judged together. Fields: `sentId`, that of the last of them; `answer`, which is `finished`, `interrupted` or `unknown`; and `reason`. The reason is `played` for `finished`, and `cutOff` or `cutBeforeAudio` for `interrupted`. For `unknown` it says what left the doubt: `textShorter`, `textLonger`, `textSpacing`, `textDiffers` or `sameWords` when the text reported as played did not settle it; `key`, `interrupt`, `platformError` or `otherEvent` for what came at the wrong moment; `order` for an event that was missing, repeated or out of order; `value` or `fields` for an event in another form than the server expects;
  - `the end of sent speech is in doubt again`: event `playbackTakenBack`, when the server takes a `finished` back. `answer` is then `unknown`, and `reason` is one of `interrupt`, `platformError`, `order`, `value`, `fields` or `otherEvent`;
  - `a new playback event shape was seen`: event `playbackEventShape`, once in a call for each shape of an event, with type and field names only.
- `speech interpretation changed`: event `speechInterpretation`, with `state` `paused` or `resumed`, each time `*` pauses or resumes.
- from the shopper's conversation, these events:
  - at the welcome: `welcomeChosen`, `welcomeRepeated`, `welcomeUnanswered`, and `soloNotStarted` when a choice of the demo, by key or speech, did not start one. Later, in a solo demo that did start, `soloSignalRefused` (with `reason`) each time the simulated cashier does nothing for 8, 9 or "I'm finished"; `soloReviewBegan` when it begins its review by itself; `soloReviewUnclear` when the server could not tell whether to begin a review; and `soloReviewFailed` when the simulated cashier could not be asked for one. While the items are scanned, `soloScanUnclear` when the server could not tell whether to go on, and `soloScanFailed` when the simulated cashier could not be asked to;
  - while pairing: `pairingCodeAccepted`, `pairingCodeRefused` (with `refusal`), `pairingAttemptsUsed`, `pairingUnavailable`, `pairingConfirmed`, `pairingConfirmRefused` (with `refusal`), `pairingRejected`, `pairingLinked`, `pairingNotCompleted`. A caller over the limit of code entries also gives a `pairing code entry refused` line, with `outcome` `refused` and `reason` `rateLimited`. These events are the same for a key and for speech. No line says that digits of a code are held, or how many;
  - once paired, or in a solo demo: `conversationLinked` (with `mode`, which is `staffed` or `solo`), `speechBegunBefore` each time words of the caller may have begun before that and so were not used, `draftReadBack` when a change or a review is read back, `additionReadBack` when an item to add is, `topicReadBack` when a request for the cashier's help is, `topicOffered` when the call itself offers to ask the cashier after a question it cannot answer, `offerLapsed` when that offer ends in silence (none of these five names the item, the topic or anything said), `draftRefused` (with `reason`) for a request of any kind, `withdrawalOffered`, `spokenAnswer` for each spoken answer to a waiting readback or offer to withdraw (with `answer`, which is `yes`, `no` or `unclear`, and `result`, one fixed word for what came of it; the [technical requirements](TRD.md#16-logging-and-metrics) list the results; never the words said, how many, or when), `consentGiven`, `confirmationEnded` (with `reason`), `requestSent`, `requestSendRefused` (with `reason`), `requestWithdrawn`, `withdrawalRefused` (with `reason`);
  - while the bill is read aloud: `billRead` for each line (with `kind`: `empty`, `opening`, `items`, `total`, `left` or `afterTotal`), `readingLevel` when the caller sets how much is read (with `reads`: `items`, `totals` or `nothing`), and `readingFailed` (with `step`). They never hold an item, a count or an amount;
  - at the end: `callEndRequested`, `callEndSent`, `conversationEnded`, `callSessionEnded` (with `reason`). In a solo demo, `soloQuietOver` comes before them when the call ends itself after the quiet that follows a review total. `soloQuietFailed` means that the server could not tell whether to end the call, so the call goes on;
  - when a part of it fails: `conversationFailed`, `welcomeFailed`, `pairingDialogFailed` and `draftDialogFailed`, each with `step`.
- `intent proposal`: one line for each question sent to the language model, with `durationMs`, `outcome` (`ok` or the class of failure) and `intentKind`, which is null after a failure. `utterance resolved`: what the conversation made of the words, with `resolution` and sometimes `reason`.
- `model preparation`: one line for each request the server sends the language model on its own, at its start or as a call connects, with `durationMs` and `outcome` (`ok` or the class of failure). A failure changes nothing else.
- `latency`: one line for each measured time, with `measure` and `durationMs`. `reply` runs from a caller's final words to the first text sent in answer, fixed answers included, so it is not the language model's own time. "One moment." does not count as an answer. `correction` runs from a verified change on the register to the text that tells the caller, and includes the time for which updates are gathered (`COALESCE_MS`, 0.75 seconds by default). A spoken question that gets no answer of its own gives no line. The lines have no `call` field. `node scripts/latency-summary.mjs <log file>` prints the sample size, the median and the slowest of each. It reads a log exported from the host.
- limits on the register page's socket, each without a `call` field: `register socket cut off: its session has too many`, `register socket over its command limit`, `register socket cut off: it sends too many messages` and `register socket cut off: it does not take what it is sent`. The limits are in the [technical requirements](TRD.md#72-register-protocol).
- `the full conversation is not available`: event `fullFlowUnavailable`, when a call with the default flow got no register services.
- errors of the connection between calls and the register's services. Each line except the one about the caller key has an `err` field: the error, with sensitive values removed.
  - `the voice wiring could not be attached` and `the end of calls cannot be heard`, both at start-up and without a `call` field. After either, no call gets the register's services;
  - `the facades of a call could not be built`: this one call gets no register services;
  - `the caller key of a call could not be made; its code entries share the limit for withheld numbers`, with `outcome` `withheld` and `reason` `callerKeyFailed`;
  - `a step of a call teardown failed`, with `step`;
  - without a `call` field: `a call-end listener failed`, `A listener of a call failed; the other listeners still ran.`, `A pairing step of a call failed.`, `A submit of a call failed; nothing was sent.`, `A withdrawal of a call failed.`, `A discard of the draft of a call failed.`, `A discard of the draft of a call could not be put off.`, `The query facade of a call could not be closed.`, `The draft facade of a call could not let go of its draft.` and `A subscription of a call could not be ended.` Four of these lines do have a `call` field when they come from a solo demo: the ones about a listener and a subscription, as the call goes over to its demo, and the ones about a submit and a withdrawal, in the demo.
- errors of a solo demo: `A solo demo could not be built.` (a caller who is still on the call then hears that the demo could not start), `A step of the start of a solo demo failed.`, `A listener of a solo demo failed; the other listeners still ran.`, `A part of a solo demo could not be closed; the others still were.` and `The simulated cashier of a solo demo failed at a signal.`, each with a `call` and an `err` field; and `A step of the simulated cashier failed.`, with `step` and no `call` field. `step` is `Scan` when an item of the demo could not be scanned. The line comes once for each item, and the item is tried three times in all and then left out.
- from the test call, events `probeStage`, `probeQuestion`, `probeModelOutcome`, `probeAnswerDropped`, `probeKey` (stage only), `probeGateKey`, `probePause` (`state` `paused` or `resumed`), and at the end of the call one `probeEventShape` line per distinct shape of an `info` message or of a message the server's schema does not know. These shape lines hold top-level field names only, once per shape, with no order or count.

Field names in these lines are letters only. A name that is not letters only, or is longer than 40 letters, is left out. A name of 32 to 40 letters is shown as `[redacted]`. The `name` of an `info` event follows a stricter rule: a name of 1 to 31 ASCII letters is logged as sent, a name of 32 letters shows as `[redacted]`, and any other name is left out, so that line has no `name` field. This covers a name with a digit, a space or any other character that is not an ASCII letter, an empty name, a name longer than 32 letters, and a `name` that is not text.

## Troubleshooting

| Symptom | What to check |
|---|---|
| `voice webhook refused` or 403 on the webhooks | The URL in the console must equal `PUBLIC_BASE_URL` plus the path, character for character. Check the scheme, host, port, trailing slash and letter case. Check that `TWILIO_AUTH_TOKEN` and `TWILIO_ACCOUNT_SID` belong to the account that owns the number. |
| `relay handshake refused` | The same URL and secret checks apply. Check that `PUBLIC_BASE_URL` is the origin the platform reaches for the socket. |
| `relay socket refused` | The `reason` field says why: `not-setup`, `setup-timeout`, `wrong-account`, or a refusal by the call store such as a token mismatch. The socket is closed with code 1008. For `not-setup`, the same line says what the first message was: `frameKind` is `text` or `binary`. For a text frame it also has the fields of `relay message received`: `relayType`, `fieldNames`, `reportedType` when `relayType` is `observed`, and `valueFieldNames`, `name` and, for a speaking event, `speaking` when `relayType` is `info`, and `part` and `turnState` when it is `prompt`. As on that line, an `info` event's name of 1 to 31 ASCII letters is logged as sent, a 32-letter name shows as `[redacted]`, and any other name is left out. A `setup` the server could not read shows as `relayType` `observed` with `reportedType` `setup`. When the message's own type is `setup`, the line also has three lists: `unlistedFields` (fields the server does not list), `mistypedFields` (listed fields whose value has the wrong type) and `missingFields` (required fields that are absent). No value other than an `info` event's name and what `speaking`, `part` and `turnState` say is logged. A first `setup` message with a top-level field the server does not list is refused this way. Report the reason and those field lists from this one line. Two limits: a field name of 32 to 40 letters shows as `[redacted]`, and a name that is not letters only, or is longer than 40 letters, is left out, so a `setup` refused only for such a field gives three empty lists. |
| `relay connect failed` | The call was accepted but could not be started. Look at the lines just before it, and at the configuration. |
| No keypad events | The TwiML sets keypad detection and input reporting while the assistant is speaking. A key message that reached the server shows as `relay message received` with `relayType` `dtmf`, followed on the test call by `probeKey` or `probeGateKey`. If no `dtmf` line appears, no key message arrived in a form the server knows. A key message of another shape shows as `relayType` `observed`, with its `reportedType` and `fieldNames`, and on the test call as a `probeEventShape` line at the end of the call. Check the platform's call diagnostics. |
| The call fails to dial in | Check that the account is upgraded, that the number can receive voice calls, and that carrier access from the caller's country is allowed. |
| The call connects and drops at once | Look for `relay socket refused`, `relay handshake refused` or `relay connect failed`. Then check the platform's call diagnostics for an error about the TwiML. This build sets no voice: the TwiML names the text-to-speech provider and has no `voice` attribute. The vendor's TwiML reference says that a default voice of the named provider is used when none is given. On the live calls so far the call's speech was played. |
| The caller hears that the call lost its connection to the service | The platform reported that the relay session failed while the call was still in progress, for example because the server restarted or the socket dropped. The log shows `call status received` with `answer` `connection-lost`. Look at the lines before it, and at whether the server restarted. |
| The caller hears that the full conversation is not available yet | `VOICE_FLOW` is unset or `full`, and the server could not connect the call to the register's services. The log shows `the full conversation is not available`. Look for `the facades of a call could not be built` just before it, and for `the voice wiring could not be attached` or `the end of calls cannot be heard` at start-up. The test call does not need those services: it runs with `VOICE_FLOW=probe`. |
| On the test call, the caller hears "The language service is not available right now", "took too long", "gave an answer I could not use" or "declined to answer" | The language-model call failed in one of four ways: unavailable, timeout, invalid or refused. Check `AI_PROVIDER`, `AI_MODEL`, `AI_API_KEY`, the model account's budget, and the host's network access. Do not add custom headers to the model client through the host's environment. The log line `probeModelOutcome` has an `outcome` field. |
| The server does not start | Read the `KEY: message` lines on standard error. Each names one key and what is wrong with it. |

## Sources

Vendor pages this guide relies on:

- https://www.twilio.com/docs/voice/conversationrelay/onboarding
- https://www.twilio.com/docs/usage/webhooks/webhooks-security
- https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- https://www.twilio.com/docs/voice/twiml/connect/conversationrelay
- https://www.twilio.com/docs/voice/conversationrelay/dynamic-configuration
- https://www.twilio.com/docs/voice/tutorials/how-to-respond-to-incoming-phone-calls
