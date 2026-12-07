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

- (a) Nothing logs one line per inbound message. At the end of the call the logs list each distinct event shape once, with no time and no count. Only two kinds of message leave a shape line: an `info` message, and a message whose type or fields the server's schema does not know. For an `info` message the line holds an empty reported type and its top-level field names only. The event's name is a value, so it is not logged, and neither are field names nested inside a value. Two different `info` events with the same top-level fields give one line and cannot be told apart. For an unknown message the line holds its reported type and its top-level field names. A well-formed `setup`, `prompt`, `dtmf`, `interrupt` or `error` message leaves no shape line and no line of its own. Whether playback events tell an early key from a fresh one can be recorded only in part.
- (b) The test call has no pause. The `*` key does nothing in it, so pause mode cannot be observed.
- (c) No voice is configured. The TwiML has no `voice` attribute, and the speech provider's default voice is used. Whether the platform accepts that is unverified until the call.
- (d) Which of the three relay URL forms the platform signs is unknown until the call. The log labels are `wss-url`, `wss-url-with-port` and `https-url`.
- (e) A message with any top-level field the server's schema does not list is treated as an unknown event. For the first message (`setup`) that refuses the call, with `relay socket refused`.
- With the fail-closed tracker the gate never arms, so a key gets the "could not confirm" line, or the "interrupted" line after speech. The "arrived after" and "arrived before" lines cannot be heard.

## Open items

| # | Item | What to record | How it can be seen with the test call as built | Observed | Result |
|---|---|---|---|---|---|
| 1 | Payload shapes of speaker events and tokens-played events | Reported type and field names of each | The `probeEventShape` lines at the end of the call (limit a). If the speaker and tokens-played events arrive as `info` messages, the logs show only their top-level field names, not which event each one was. This item can therefore be recorded only in part with the build as it is. | | |
| 2 | Whether any event reliably marks the end of playback, and how an interrupted utterance is reported | Which event, if any, and its field names | Only distinct shapes of `info` and unknown messages are logged (limit a). Timing against the audio heard is by ear and cannot be tied to a log line. | | |
| 3 | Whether a keypress during playback produces an `interrupt` message, and whether digits arrive at once or later | Whether the key reached the server; any sign that the key press was reported as an interruption | `probeKey` and `probeGateKey` lines show that a key reached the server. A normal `interrupt` message leaves no line of its own, so whether one arrived cannot be told from the logs; a shape line appears only if it carries a field the schema does not list (limit a). Immediate versus buffered delivery cannot be told from the logs. | | |
| 4 | Whether a per-message non-interruptible setting also blocks keypad interruption | Whether keys still work while speech cannot interrupt | Cannot be observed: the test call has no pause (limit b). | | |
| 5 | Which relay URL form validates the handshake signature | The form label | `relay handshake signature form`, field `form`. Logged once per form (limit d). | | |
| 6 | Whether trial accounts can use ConversationRelay, and the maximum call duration | Account type; whether the call connected; how long it can last | Call connects or does not; the call's own duration. The maximum duration is not tested by this call. | | |
| 7 | Recognition quality for the catalog words with the chosen language setting | By ear: how well catalog words were recognised | The question goes to the language model and the caller hears the kind of request. Say a catalog word in the question and note by ear whether the kind fits. The text is never logged. | | |

## First live-call checks

| Check | What the observer does | What is recorded | How it can be seen with the test call as built | Observed | Result |
|---|---|---|---|---|---|
| Event payload shapes | Makes a short call with speech and keypresses | Field names of speaker events, tokens-played events, `prompt`, `dtmf`, `interrupt` and `info` messages | `probeEventShape` lines at the end of the call: top-level field names of `info` and unknown messages only (limit a). Recorded only in part. | | |
| Playback-finished signal | Listens to a test message to the end without input | Whether any event marks the end of playback, and its timing against the audio | Only distinct shapes of `info` and unknown messages are logged (limit a). Timing is by ear. | | |
| Early key versus fresh key | Presses 1 during the test message; later presses 1 after it ends | Whether the early digit is reported during speech, buffered or lost; whether the two can be told apart | `probeKey` and `probeGateKey` lines. With the fail-closed tracker both get the "could not confirm" line, so they cannot be told apart by what is heard. Recorded only in part (limit a). | | |
| Interruption by speech | Talks over the test message | Whether playback stops and an `interrupt` message arrives, with its fields | By ear: does the audio stop, and is the message read again after about 1.5 seconds of quiet? A key other than `*` pressed inside that gap gives `probeGateKey` with gateResult `discarded` and the "interrupted" line. Whether the server got an `interrupt` or a `prompt` message cannot be told from the logs. | | |
| Keypresses during speech | Presses a key during the test message and during an ordinary answer | Whether a `dtmf` message arrives during speech, and whether a keypress interrupts playback or emits `interrupt` | `probeKey` and `probeGateKey` lines show that a key reached the server. A normal `interrupt` message leaves no line of its own (limit a). | | |
| Pause mode | Presses `*`, then speaks during a message | Whether the message continues and keys still work | Cannot be observed: `*` does nothing in the test call (limit b) | | |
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
