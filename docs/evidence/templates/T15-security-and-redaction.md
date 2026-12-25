# T15 Security and redaction: record

Empty template. Copy it to `docs/evidence/T15-security-and-redaction.md` and fill the copy. Never pre-fill it.

Kind: **both** (automated and human). The exercise, pass condition and clause split are under T15 in section 5 of `docs/TEST_PLAN.md`.

## Record

| Field | Value |
|---|---|
| Test ID | T15 |
| Date | |
| Build reference | |
| Device | |
| Browser | |
| Steps | |
| Observed result | |
| Result | |
| Observer | |

## Automated part

The recorded test run is the evidence. The source, bundle and log scans are run by a person, as the automated coverage of T15 says.

| Run reference (CI run or saved output) | Commit | Commands | Date | Result |
|---|---|---|---|---|
| | | | | |
| Source scan | | | | |
| Bundle scan, after a build | | | | |
| Log scan | | | | |

## Human-observed part

| Clause | Observed | Result |
|---|---|---|
| T15, human-observed part: which URL form validated the socket signature (section 9) | | |
| T15, human-observed part: invalid signatures rejected on the deployed host (section 9) | | |
| T15, human-observed part: no digits in the logs (section 9) | | |
| T15, human-observed part: the demo video reviewed before publication | | |

Do not copy any log line that could hold a value. Leave out what section 10 of `docs/TEST_PLAN.md` lists under sanitisation.
