# T17 Live end-to-end call: record of the two demo calls of 31 December 2026

One record for two calls: a solo demo and a staffed checkout. They were the first phone calls with the conversation. **They are not a pass of T17.** The exercise and the pass condition are under T17 in section 5 of [the test plan](../TEST_PLAN.md).

"Log" means the server's saved log of the calls. It holds no spoken words, no total and no key value. "Observer" marks what rests on the observer's own word. Times are UTC.

## Record

| Field | Value |
|---|---|
| Test ID | T17 |
| Date | 31 December 2026 |
| Build reference | `6221566` (tag `rc-1`), on the hosted copy, with `VOICE_FLOW` unset and `PLAYBACK_TRACKER=event` |
| Device | The observer's own mobile phone |
| Browser | Not noted |
| Steps | Solo demo, 08:02:51 to 08:04:51: chose the demo by speech, asked about the bill, asked for another quantity, said "yes", waited for the outcome, asked for a review, said "yes", waited, asked about the bill again, said they were finished. Staffed checkout, to 08:12:20: said the code, confirmed the connection by speech, was accepted by the cashier, asked about the bill, and made four requests with a "yes" to each. The saved log of this call begins at 08:07:50, after the welcome |
| Observed result | See the tables below |
| Result | **Blocked: not a complete run.** The totals were not written down step by step, no interruption was made, no second phone took part, and the build is older than the release. A run on the release follows |
| Observer | The project owner |

## Human-observed part

| Clause | Observed | Result |
|---|---|---|
| T17, human-observed part: the totals heard at each step of the solo sequence | Not written down | Blocked: not recorded |
| T17, human-observed part: whether the server shows a live model invocation (count only) | Yes: 4 replies in the solo demo, 14 in the staffed call (log) | Pass, on this build |
| T17, human-observed part: whether the card appeared and the register event occurred | Staffed: the card appeared on the register (observer). Over both calls six requests were sent, and the log shows a verified change of the register for five. For the sixth, the third on the staffed call, only that its outcome was told | Pass, on this build, for those five |
| T17, human-observed part: the staffed session with an unscripted paraphrase | Not noted. The log holds no words | Blocked: not recorded |
| T17, human-observed part: the one interruption | None was made | Blocked: not run |
| T17, human-observed part: whether a second user or independent phone repeated it | No | Blocked: not run |
| T17, pass condition: how each request was confirmed, in each session | By a spoken "yes" each time: twice in the solo demo, four times on the staffed call | Pass, on this build |
| T17, pass condition: the total path, heard in each session | Staffed: the phone said the new total (observer). The totals themselves were not written down for either call | Blocked: not recorded |

## What the observer reported

- Solo demo: the first "yes" worked, and so did the second, which was said quickly.
- Staffed call: the card appeared, and the phone said the new total.
- No key was needed on either call. Nothing was confusing. That is one person's impression.
- Three things did not work as hoped. They are in the next section but one.

## What the log shows

| | Solo demo | Staffed call |
|---|---|---|
| How it was chosen | By speech | Not in the saved part of the log. The code was accepted from spoken digits |
| Key messages | None | None in the saved part |
| Readbacks, spoken answers that counted as a yes, requests sent | 2, 2, 2 | 4, 4, 4 |
| Requests followed by a verified change of the register | 2 | 3 |
| Replies of the language model | 4, in 899 to 1227 ms | 14: 13 in 985 to 1242 ms, one in 2500 ms |
| Speech cut off | None. The call ended during the last line, before its end was reported | None |

- The times of the replies are the server's own. They are not how long a caller waited, and they are not in [latency.md](latency.md), which stays empty.
- In the solo demo the simulated cashier began each review by itself, 5 seconds after the line that the request had been received was over.

## What did not work

- Help named only the coffee and the total as things to ask about (observer).
- A question whether any item has a discount was not answered with the store's offer (observer).
- A list of the items could not be had (observer).
- From 08:09:53 on, five sentences on the staffed call were not served (log). One got a reply of the model that the server could not use. Two in a row were taken as unclear. Two were refused as something that the call cannot help with. Which sentences these were is not in the log.

Builds after `6221566` changed help, the answers about discounts and offers, and lists of items. No phone call has tried these changes.

## The end of the question

A readback is the question and then one sentence that says how to answer. A "yes" is judged by how long after the end of the question its words arrive ([TRD.md](../TRD.md#91-input-modes-and-turns), section 9.1). Before these calls it was open whether the platform reports the end of the question by itself when another sentence follows. No line of the log says it. It is worked out from the times:

| Readback | From the report of the middle piece to the "yes" | From the report of the whole message to the "yes" |
|---|---:|---:|
| Solo demo, first | 5.48 s | 3.28 s |
| Solo demo, second | 4.56 s | 2.46 s |
| Staffed call, first | 4.64 s | 2.44 s |
| Staffed call, second | 4.29 s | 2.19 s |
| Staffed call, third | 4.03 s | 1.93 s |
| Staffed call, fourth | 4.22 s | 2.12 s |

- Each readback was reported as played in three pieces, 2.1 to 2.5 seconds apart.
- With the default guard window a "yes" needs 3.42 seconds from the end that the time runs from. With the shortest window that can be set it needs 3.12 seconds. The value set on the host is not in the log.
- Counted from the end of the whole message, none of the six would have been accepted with the default window, and five not with any window. All six were accepted.
- So the time ran from an earlier report, and the server takes an earlier one only when the reported text ends with the question.

This was seen six times out of six, on two calls. It is not a promise of the platform. The rule and its fallback, the end of the whole message, are unchanged.

The first sign of each "yes" came only 1 to 7 ms before its words, as for most short answers on the calls before.

## What these calls do not show

- Anything built after `6221566`. That includes the bill read aloud as it is scanned, the open questions, items added by request and requests for the cashier's help.
- A 1 that sends a request, a withdrawal, or a "no" to a readback.
- A "yes" that came too early and was refused. None came too early.
- Pause or a key on a call with the conversation.
- How long a caller waits for an answer.

## Follow-up

| # | Follow-up | Owner |
|---|---|---|
| 1 | Run T17 on the release: the solo sequence with the total written down at each step, and a staffed session with an unscripted paraphrase and one interruption | The project owner |
| 2 | Repeat it from a second phone or with a second person, if possible | The project owner |

Left out, as section 10 of [the test plan](../TEST_PLAN.md) asks: what the caller said, the code, phone numbers, call identifiers and the address of the host.
