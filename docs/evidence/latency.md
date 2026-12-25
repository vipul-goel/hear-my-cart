# Latency: ten-call sheet

This sheet is empty until calls are measured. Fill it in place. Never pre-fill it. The two targets and the rules are in section 11 of [the test plan](../TEST_PLAN.md).

| Field | Value |
|---|---|
| Build reference | |
| Date | |
| Device (phone, without identifiers) | |
| Observer | |

## How the numbers are taken

**Server emission.** Save the host's log for the measured calls, outside the repository, then run `node scripts/latency-summary.mjs <saved log>`. It reads the lines with the message `latency` and prints, for `reply` and for `correction`, the sample size, the median and the slowest, in milliseconds. What `reply` and `correction` measure is in section 11 of the test plan.

- A log line has no call identifier. Note the clock time at the start and end of each call, so that its lines can be found. Give the script a file that holds only the measured calls, each period once.
- The host keeps logs for a limited time: 7 days on Railway's Hobby plan and 30 days on Pro ([TRD.md](../TRD.md), section 17). Save the log the same day.

**Phone audio.** A person times it, from the end of the question to the first audible word, and from the register change to the start of the correction audio. No app-level recording is made.

The two kinds of figure are never combined. Record every failure and miss, with what happened.

## Calls

At least ten calls. Add rows for more.

### Server emission

| Call | Start (clock time) | End (clock time) | `reply` times (ms) | `correction` times (ms) | Failures and misses |
|---|---|---|---|---|---|
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |
| 4 | | | | | |
| 5 | | | | | |
| 6 | | | | | |
| 7 | | | | | |
| 8 | | | | | |
| 9 | | | | | |
| 10 | | | | | |

### Phone audio

| Call | Start (clock time) | Question to first audible word | Register change to correction audio | Failures and misses |
|---|---|---|---|---|
| 1 | | | | |
| 2 | | | | |
| 3 | | | | |
| 4 | | | | |
| 5 | | | | |
| 6 | | | | |
| 7 | | | | |
| 8 | | | | |
| 9 | | | | |
| 10 | | | | |

## Summary

### Server emission

| Target | Sample size | Median | Slowest |
|---|---|---|---|
| Question to first spoken response (`reply`) | | | |
| Register change to correction (`correction`) | | | |

### Phone audio

| Target | Sample size | Median | Slowest |
|---|---|---|---|
| Question to first audible word | | | |
| Register change to correction audio | | | |
