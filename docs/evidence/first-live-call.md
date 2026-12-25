# First live call: record

This record is empty until the first live call has been made. Fill it in place afterwards. Never pre-fill it. The checks come from [TEST_PLAN.md](../TEST_PLAN.md) and the open items from [TRD.md](../TRD.md). The setup is in [the Twilio setup guide](../twilio-setup.md).

## Record

| Field | Value |
|---|---|
| Test ID | |
| Date | |
| Build reference | |
| Device | |
| Browser | |
| Steps | |
| Observed result | |
| Result | |
| Observer | |

## Configuration

No secrets, numbers or hosts.

| Item | Value |
|---|---|
| Host type | |
| `voiceFlow` in the start-up line | |
| `playbackTracker` in the start-up line | |
| Speech language | |

## What the test call can and cannot show

- (a) Every text message from the relay other than a repeated `setup`, while the call is connected, leaves one `relay message received` line, in arrival order, with the logger's `time`; a binary frame or a repeated `setup` leaves a `relay frame dropped` line instead, with `reason` `binary-frame` or `repeated-setup`. The line holds `relayType` (the type as the server read it, or `observed` for a message it does not list), `fieldNames` (the message's top-level field names), `valueFieldNames` for an `info` message (the field names one level inside its `value`), `reportedType` for an `observed` message, and `name` for an `info` message: the event's own top-level `name`, the one value the line can hold. A name of 1 to 31 ASCII letters is logged as sent, a name of 32 letters shows as `[redacted]`, and any other name is left out, so that line has no `name`. Each utterance the server sent leaves one `speech was sent` line with `sentId`, `priority` and `gate` (true for the keypad-test message and the gate's own lines), never the text. So the order and timing of messages and of sent speech can be recorded, and which `info` event each line is. Two `info` events whose names are left out or shown as `[redacted]` can be told apart only by their field names, order and time against what was heard. No line shows any other value, such as whether a `prompt` was a finished sentence. The `probeEventShape` lines at the end of the call still list each distinct `info` or unknown shape once, by field names only.
- (b) In the test call `*` pauses speech interpretation and a second `*` resumes it. Each change leaves a `speech interpretation changed` line and a `probePause` line, each with `state` `paused` or `resumed`. While paused, the server drops recognised speech and sends the platform a session `config` message with `interruptible` `dtmf`, so that only keys may interrupt its speech; resume sets `any` again. This is a session setting, not a per-message one. The vendor's mid-call configuration page says the change applies to speech that starts after it. A pause during the keypad test ends the open test without the "cancelled" line and starts a new one at once.
- (c) No voice is configured. The TwiML names the text-to-speech provider and has no `voice` attribute. The vendor's TwiML reference says a default voice of that provider is used in that case. Not yet seen on a live call.
- (d) Which of the three relay URL forms the platform signs is unknown until the call. The log labels are `wss-url`, `wss-url-with-port` and `https-url`.
- (e) A message with any top-level field the server's schema does not list is treated as an unknown event. For the first message (`setup`) that refuses the call, with `relay socket refused`. That line names the fields: `unlistedFields`, `mistypedFields` and `missingFields`, never a value.
- With the fail-closed tracker the gate never arms, so in the keypad test a key other than 2 or `*` gets the "could not confirm" line, or the "interrupted" line while the wait before the next reading runs after an interrupted reading, except that from a keypad test's third interrupted reading on, 2 cancels the test and the call ends, 7 reads the message again with no line, and `#` does nothing; once 7 has started a reading, a key other than 2 or `*` gets the "could not confirm" line again until a reading is interrupted again. A 2 pressed at any point of the keypad test cancels the test: the "cancelled" line and the goodbye are heard, the call ends, and the log shows `probeGateKey` with gateResult `cancelled`. The "arrived after" and "arrived before" lines cannot be heard.

## Open items

| # | Item | What to record | How it can be seen with the test call as built | Observed | Result |
|---|---|---|---|---|---|
| 1 | Payload shapes of speaker events and tokens-played events | Reported type and field names of each | The `relay message received` lines: `relayType`, `fieldNames`, `valueFieldNames` and `name` for `info`, `reportedType` for `observed` (limit a). If these events arrive as `info` messages, their names, field names, order and times can be recorded, and the `name` shows which event each line is. Where a line has no `name`, or `[redacted]`, name the event only where its field names alone show which it is. | | |
| 2 | Whether any event reliably marks the end of playback, and how an interrupted utterance is reported | Which event, if any, and its field names | Compare the order and `time` of the `relay message received` lines with the `speech was sent` line of the test message (`gate` true) and with what was heard. A line that comes each time a message ends is a candidate. Its `name` tells it apart from another event with the same field names, unless the name is left out or shown as `[redacted]` (limit a). | | |
| 3 | Whether a keypress during playback produces an `interrupt` message, and whether digits arrive at once or later | Whether the key reached the server; any sign that the key press was reported as an interruption | A `relay message received` line with `relayType` `dtmf` shows that the key arrived, and when. If the observer pressed the key without speaking, a line with `relayType` `interrupt` next to it shows that the key press was reported as an interruption. The time of the `dtmf` line against the `speech was sent` line of the test message, and against when the message was heard to end, shows whether the key arrived during the message or after it. | | |
| 4 | Whether a per-message non-interruptible setting also blocks keypad interruption | Whether keys still work while speech cannot interrupt | The build tests this with a session `config` message, not a per-message setting (limit b). Press `*` (`speech interpretation changed`, `state` `paused`), then press a key while the new keypad-test message plays. A `relayType` `dtmf` line and a `probeGateKey` line show that the key reached the server. Whether the key stopped the audio is by ear. | | |
| 5 | Which relay URL form validates the handshake signature | The form label | `relay handshake signature form`, field `form`. Logged once per form (limit d). | | |
| 6 | Whether trial accounts can use ConversationRelay, and the maximum call duration | Account type; whether the call connected; how long it can last | Call connects or does not; the call's own duration. The maximum duration is not tested by this call. | | |
| 7 | Recognition quality for the catalog words with the chosen language setting | By ear: how well catalog words were recognised | The question goes to the language model and the caller hears the kind of request. Say a catalog word in the question and note by ear whether the kind fits. The text is never logged. | | |

## First live-call checks

| Check | What the observer does | What is recorded | How it can be seen with the test call as built | Observed | Result |
|---|---|---|---|---|---|
| Event payload shapes | Makes a short call with speech and keypresses | Field names of speaker events, tokens-played events, `prompt`, `dtmf`, `interrupt` and `info` messages | `relay message received` lines: `fieldNames` of every message, `valueFieldNames` and `name` of `info` messages (limit a). The `name` shows which `info` event each line is, within the limits in (a). | | |
| Playback-finished signal | Listens to a test message to the end without input | Whether any event marks the end of playback, and its timing against the audio | Order and `time` of the `relay message received` lines after the `speech was sent` line of the test message, against what was heard (limit a). Which event marks the end can be told by its `name`, field names and timing; where the name is left out or shown as `[redacted]` (limit a), by field names and timing only. | | |
| Early key versus fresh key | Presses 1 during the test message; later presses 1 after it ends | Whether the early digit is reported during speech, buffered or lost; whether the two can be told apart | `relay message received` lines with `relayType` `dtmf`, with their times, and the `probeGateKey` lines. With the fail-closed tracker both keys get the "could not confirm" line, so they cannot be told apart by what is heard. Whether the playback events around each key differ can be read from the order, names and field names of the lines (limit a). | | |
| Interruption by speech | Talks over the test message | Whether playback stops and an `interrupt` message arrives, with its fields | By ear: does the audio stop? With `ALERT_QUIET_MS` at its default, is the message read again once the sentence has ended and about 1.5 seconds of quiet have passed, or about 5 seconds after the interruption if the end has not been reported by then, even while the observer is still talking (a later report, or an `interrupt` before it, counts again, and the message is read about 1.5 seconds after the report; while speech is paused the server drops the report of the sentence's end, so the message is read about 5 seconds after the last `interrupt` message, however soon the sentence ends, unless `*` resumes speech and a `prompt` message comes after that; a key other than 2 or `*` pressed in the last 0.75 seconds of a wait delays the reading by up to 0.75 seconds, so it comes at most about 2.25 or 5.75 seconds after; after a keypad test's third interrupted reading, the "interrupted three times" line comes instead of the message, unless 2, 7 or a pausing `*` is pressed, or the 45 seconds of the test run out, before that line has gone out)? The log shows a `relayType` `interrupt` line, a `prompt` line or both, with their fields and times; the next `speech was sent` line with `gate` true is the reading again or, after the third interrupted reading, the "interrupted three times" line, except in the case of two keys at the very end of a wait, described next, where it is the "could not confirm" line. A key other than 2 or `*` pressed inside the gap after the first or second interrupted reading gives `probeGateKey` with gateResult `discarded` and the "interrupted" line, except in this case: that line waits 0.75 seconds before it goes out (`COALESCE_MS`, 750 milliseconds by default) and a reading that falls due in that time waits behind it, so if such a key comes in the last 0.75 seconds before the message is due to be read again, and a second key other than 2 or `*` comes after the message is due but before the first key's line has gone out, the second gives gateResult `reprompted` and the "could not confirm" line, and that line, not the reading, is the next `speech was sent` line with `gate` true; nothing is sent either way; from a keypad test's third interrupted reading on, also in the wait before the "interrupted three times" line, 2 cancels the test and 7 reads the message again (in that wait, or before that line has gone out, instead of that line, which is then not said until a later reading is interrupted), and the log then shows gateResult `cancelled` or `repeating`, not `discarded`; once 7 has started a reading, a key other than 2 or `*` gives `reprompted` until a reading is interrupted again. | | |
| Keypresses during speech | Presses a key during the test message and during an ordinary answer | Whether a `dtmf` message arrives during speech, and whether a keypress interrupts playback or emits `interrupt` | `relay message received` lines with `relayType` `dtmf` and `interrupt`, with their times against the `speech was sent` lines, show whether a key arrived during speech and whether an `interrupt` came with it. Whether playback stopped is by ear. | | |
| Pause mode | Presses `*`, then speaks during a message | Whether the message continues and keys still work | `speech interpretation changed` with `state` `paused` (limit b). By ear: does the keypad-test message that follows go on while the observer speaks? A `prompt` line still appears in the log while paused; the server drops it. A `relayType` `dtmf` line and a `probeGateKey` line show that keys still work. A second `*` gives `state` `resumed`. | | |
| Socket signature URL form | Places a call to the deployed host | Which URL form validates the handshake signature | `relay handshake signature form` (limit d) | | |
| Invalid signatures | Sends a webhook request and a socket handshake with a wrong signature | That both are rejected | 403 with an empty body; `voice webhook refused` and `relay handshake refused` | | |
| No digits in logs | Reviews the application logs after the call | That no digits, phone numbers, transcripts or secrets appear | Read the whole log of the call | | |

## The call itself

| Item | Observed | Result |
|---|---|---|
| Greeting heard | | |
| Speech works both ways | | |
| One language-model response (what kind of request, or which failure) | | |
| The spoken amount for the sample bill | | |
| A key was received, with no digit in the logs | | |
| Invalid webhook and socket signatures were refused | | |
| Logs reviewed | | |

## Sanitisation

- No phone numbers other than the published demo number, and no pairing codes, secrets, tokens or transcripts.
- Describe speech by its meaning, or quote only fixed product wording, never what a caller said.
- Screenshots crop out codes, numbers and URLs with tokens.

## Overall result

| Item | Value |
|---|---|
| Overall result (pass, fail or blocked) | |

## Follow-up

| # | Follow-up | Owner |
|---|---|---|
| | | |
