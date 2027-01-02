# T06 Consent gate: record

Empty template. Copy it to `docs/evidence/T06-consent-gate.md` and fill the copy. Never pre-fill it.

Kind: **both** (automated and human). The exercise, pass condition and clause split are under T06 in section 5 of `docs/TEST_PLAN.md`.

## Record

| Field | Value |
|---|---|
| Test ID | T06 |
| Date | |
| Build reference | |
| Device | |
| Browser | |
| Steps | |
| Observed result | |
| Result | |
| Observer | |

## Automated part

The recorded test run is the evidence.

| Run reference (CI run or saved output) | Commit | Commands | Date | Result |
|---|---|---|---|---|
| | | | | |

## Human-observed part

First, the checks of section 9 of `docs/TEST_PLAN.md`, recorded in `docs/evidence/first-live-call.md`.

| Clause | Observed | Result |
|---|---|---|
| Section 9 checks: early key, fresh key, buffered digits, interruption by speech, keys during speech (reference to that record) | | |

Then, with the event-observing tracker, the exercise of T06, repeated on a live call, with rows for each step in the order the exercise lists them.

| Step of the T06 exercise | What was done and heard | Card appeared on the register | Result |
|---|---|---|---|
| Answer yes before the question ends | | | |
| Give a partial answer | | | |
| Give a mixed answer | | | |
| Give an unclear answer | | | |
| Press 1 early | | | |
| Deliver buffered digits | | | |
| Interrupt the readback | | | |
| Let it expire | | | |
| Cancel by saying no | | | |
| Cancel with 2 | | | |
| Confirm a fresh draft twice by voice: first yes | | | |
| Confirm a fresh draft twice by voice: second yes | | | |
| Confirm a fresh draft twice by key: first 1 | | | |
| Confirm a fresh draft twice by key: second 1 | | | |

Leave out what section 10 of `docs/TEST_PLAN.md` lists under sanitisation.
