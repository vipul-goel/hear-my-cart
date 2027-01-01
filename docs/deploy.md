# Deploying a release

This guide is for any host that meets the [requirements of the design](TRD.md#17-deployment). Each step says what to do and how to check it. It is a procedure, not a record: no step here is reported as done. The seven live calls made so far, from 28 to 30 December 2026, ran only the keypad test flow (`VOICE_FLOW=probe`), so a release has not been heard on a phone yet.

**What a release can do today:** with the settings of this guide no phone call can send or withdraw a request, by voice or by key. With `PLAYBACK_TRACKER` unset the server never takes a readback as finished, so neither a spoken yes nor a 1 counts, and the call says so. With `event` a phone call can send and withdraw a request both ways, but none has yet: `event` has run on phone calls only with the keypad test flow, which sends nothing. A phone caller can ask about a bill, hear a change read back and hear the review total.

The Twilio account, the webhooks and the full list of settings are in [Twilio setup and first live call](twilio-setup.md). This guide links there and does not repeat it.

## Order of the steps

1. [Choose the version and keep a way back](#1-choose-the-version-and-keep-a-way-back)
2. [Set up the host](#2-set-up-the-host)
3. [Set the environment and secrets](#3-set-the-environment-and-secrets)
4. [Deploy and check](#4-deploy-and-check)
5. [Measure the proxy count](#5-measure-the-proxy-count), before the address is given to anyone
6. [Point the number at the host and remove tunnels](#6-point-the-number-at-the-host-and-remove-tunnels)
7. [Make test calls](#7-make-test-calls)
8. [Read and keep the logs](#8-read-and-keep-the-logs)

Then know [what a restart does](#what-a-restart-or-deploy-does) and [how to roll back](#rolling-back).

## 1. Choose the version and keep a way back

Deploy one reviewed commit, started by hand or from a dedicated `release` branch. Never let `main` deploy by itself.

Write down, outside the repository, the commit you deploy, the host's identifier of the deployment and the names of the settings you changed. Do the same for the version you replace. Never write a secret down there.

Check: the host shows the commit you chose as the one it built, and automatic deploys are off.

## 2. Set up the host

| Requirement | How to check it |
|---|---|
| Exactly one instance. State is in memory, so a second instance breaks calls and lanes. | The host's settings show one replica, with no automatic scaling. |
| Always on. No sleeping when idle. | Any sleep or "serverless" mode is off. A mode switched off after a deploy may need another deploy to take effect. |
| A stable public https URL with long-lived secure WebSockets. | The URL does not change between deploys. The proxy carries WebSockets without cutting idle ones off. |
| A health check on `GET /healthz`. | The host's health check is set to that path. |
| The server's port is reachable only through the host's proxy. | No direct public port or TCP forwarding to the service is configured. |
| Secrets are in the host's secret store. | No secret is in the repository, the image or a build setting. |

The server listens on `PORT`, or 3000 when it is unset. If the host injects its own `PORT`, leave it to the host.

Some hosts suggest variables read from environment files in the repository. Do not accept suggestions taken from [`.env.example`](../.env.example): it holds local-mode values.

## 3. Set the environment and secrets

Set the values in [server configuration for production](twilio-setup.md#server-configuration-for-production): `APP_MODE`, `PUBLIC_BASE_URL`, the three Twilio keys, `SESSION_SECRET`, `AI_PROVIDER`, `AI_MODEL` and `AI_API_KEY`. `AI_PROVIDER` takes the live value listed in `.env.example`, and `AI_MODEL` names the language model. Make `SESSION_SECRET` a new random value of at least 32 characters.

Three settings decide how a call behaves:

| Setting | For a release | Value to see in the start-up line |
|---|---|---|
| `VOICE_FLOW` | Remove it, or set `full`. The value `probe` is only for the first live-call checks. | `voiceFlow` is `full` |
| `PLAYBACK_TRACKER` | Leave it unset. With `event` a phone call can send and withdraw a request, by a spoken yes or by 1; no phone call has done so yet. It may be set for a release only after the first live-call observations are recorded and the log of a live call has shown the speaking events to say `on` and `off`. Both are done: the observations are in [the record](evidence/first-live-call.md), and the logs of four calls have shown those values ([section 20 of the technical requirements](TRD.md#20-unverified-items-and-first-live-call-observations)). How long after the platform's report a caller hears the end of a message was not measured. The keypad test flow (`VOICE_FLOW=probe`) is not a release: it sends no request whatever happens, so it may run with `event` in any case. When the text reported as played does not match what was sent, white space aside, the readback is not taken as finished. | `playbackTracker` is `fail-closed` (with `event`, it is `event`) |
| `TRUSTED_PROXY_COUNT` | Leave it unset until [step 5](#5-measure-the-proxy-count). | not in the line |

Do not add environment variables that change the headers the language model client sends.

Check: the server refuses to start when a required key is missing or malformed, and prints one `KEY: message` line per problem. A started server has printed the line in step 4.

## 4. Deploy and check

1. Deploy the chosen commit.
2. Check the health route. The answer must be exactly `{"ok":true}`:

   ```
   curl -s <origin>/healthz
   ```

3. In the host's log, find the message `server started`. It has the fields `mode`, `port`, `voiceFlow`, `playbackTracker`, `aiProvider` and `webBuild`. Expect `mode` `production`, `voiceFlow` `full`, `playbackTracker` `fail-closed`, `aiProvider` the live value and `webBuild` `served`.
4. Check that an unsigned webhook is refused. It must get 403 with an empty body, and the log must show `voice webhook refused`:

   ```
   curl -i -X POST <origin>/voice/incoming -d 'CallSid=placeholder'
   ```

5. Open `<origin>` in a browser. The register page shows the label "Simulated register, synthetic data". Get a lane and check that the bill updates when you scan.

A passing health check says that the process answers HTTP. It does not prove that calls work, that the WebSockets pass the proxy or that the language model key is valid. The register page tests the browser's WebSocket; [a test call](#7-make-test-calls) tests the rest.

## 5. Measure the proxy count

By default an address may open 10 new register lanes in 10 minutes. `TRUSTED_PROXY_COUNT` tells the server how many proxies in front of it each add the address they saw to `X-Forwarded-For`, and so which address that limit counts.

- **While it is 0** (unset), the header is ignored and the server counts the address of the connection. Behind a host's proxy that is the proxy, so **all visitors share one limit of 10 new lanes in 10 minutes**. If several people, for example judges, open the register page in the same 10 minutes, the eleventh request for a lane is refused until an earlier one is 10 minutes old. The phone-only solo demo needs no lane.
- **If it is too high**, a visitor can send a forged `X-Forwarded-For` and choose the address that is counted, so the limit stops nothing.
- **If it is too low** (above 0), the server counts a proxy's address, and visitors share a limit again.

The server does not log or show the address it counts, or the header. Its request line has only the method, route, status and duration. So the number is measured by behaviour, on the deployed copy. You need one computer and two networks, for example home internet and a phone's mobile data. Check first that the two have different public addresses.

Each round needs an empty count. Changing a setting and redeploying gives one; otherwise wait 10 minutes after the last accepted request. Replace `<origin>` with the value of `PUBLIC_BASE_URL`; the `Origin` header must match it, or the answer is 403.

**Test A, forged addresses, from network 1.** Eleven requests, each with a different made-up address:

```
for i in 1 2 3 4 5 6 7 8 9 10 11; do
  curl -4 -s -o /dev/null -w '%{http_code}\n' -X POST <origin>/api/demo/lanes \
    -H 'Origin: <origin>' -H 'Content-Type: application/json' \
    -H "X-Forwarded-For: 192.0.2.$i" -d '{}'
done
```

**Test B, a second address, at once afterwards, from network 2.** One request:

```
curl -4 -s -o /dev/null -w '%{http_code}\n' -X POST <origin>/api/demo/lanes \
  -H 'Origin: <origin>' -H 'Content-Type: application/json' -d '{}'
```

201 means a lane was given. 429 means the limit was reached.

Run both with the value 0 first, as a starting point. Then set 1, redeploy and run both again.

| Test A | Test B | Meaning | What to do |
|---|---|---|---|
| Ten 201, then 429 | 201 | The server counts each visitor's own address, and the forged ones are not read. | Keep this value. |
| Ten 201, then 429 | 429 | Both networks are counted as one address: the value is too low, or the two networks share a public address. | Check the two addresses. If they differ, try the next number. At 0 this result is expected. |
| All eleven 201, at value 0 | any | The header is not read at 0, so the proxy connects from several addresses. | Go on to 1. |
| All eleven 201, above 0 | any | Either a forged address was counted (too high), or the counted address changes between requests. | Empty the count (redeploy, or wait 10 minutes), then run test A without the `X-Forwarded-For` line. Exactly ten 201 then 429 means the value is **too high**: go back to the last lower value. Still no 429 means the counted address varies: remove the setting, redeploy and leave it unset. |
| 403 or another answer | any | The request itself is wrong, or the server is not up. | Fix the `Origin` header or the deployment, then repeat. |

With the value 0 the first row can also appear, if the proxy connects from several addresses. That is not the visitor's address, so go on to 1. From 1 upward, stop at the first value that gives the first row. Do not try a higher one. If no value gives it, leave the setting at 0. Visitors then share the limit or, where the proxy connects from several addresses, there is one count for each of those addresses.

Three limits of this method. It shows how the proxy behaved on the day it was run, so repeat it after a change of host, plan, domain or proxy, and whenever the host announces a change. A proxy that replaces the whole header gives the first row for more than one value, which is why you stop at the first. And below the true number the server counts a proxy's address: if that address differs between your two test networks but is shared by others near each of them, the first row appears although visitors still share a limit. A visitor cannot forge that address.

The lanes that the tests open expire when idle, and a redeploy removes them.

## 6. Point the number at the host and remove tunnels

1. Set both webhooks as in [webhook URLs](twilio-setup.md#webhook-urls). Both use POST and start with exactly `PUBLIC_BASE_URL`.
2. Remove every tunnel used for local trials. Check that neither webhook, nor any fallback URL on the number, nor `PUBLIC_BASE_URL` names a tunnel. Stop the tunnel program.

Check: the console shows only the host's origin, and the next call appears in the host's log as `incoming call admitted`.

## 7. Make test calls

Use a phone outside your development setup. Note the time of each call, so that you can find its lines.

1. **Signature and socket.** The log shows `incoming call admitted` and `relay call connected`, and on the first call after a server start also `relay handshake signature form`, which is written once, with `form` `wss-url`. A refusal shows as `voice webhook refused` or `relay handshake refused`. Never turn signature checking off; no setting does.
2. **Simulation labels.** The welcome says that this store is a simulation. After 1, the call says that the cashier is simulated, and then reads five items as they are scanned, and the total of ₹1,140.
3. **The language model.** Press 1, listen until you have heard the total, and ask "How many coffees?". The log shows `intent proposal` with `outcome` `ok`. A failure class there points at the key, model or budget.
4. **Fresh, separate calls.** Call twice. Each starts with an empty bill of its own, which reaches ₹1,140 when you change nothing. To check that two lanes stay apart, get two lanes in two browser profiles, pair a call with each, and scan an item on one only: only that call reads it.
5. **What cannot work yet.** With `PLAYBACK_TRACKER` unset, a "yes" or a 1 after a readback sends nothing, and the call says so. That is expected. Do not report a request as sent or a bill as changed by phone.

## 8. Read and keep the logs

The server writes each line as one JSON object. The level is a number (30 info, 40 warning, 50 error), while some hosts match level names, so their level filter may not find these lines. **Search for the message text instead.** The messages are listed in [checking that it works](twilio-setup.md#checking-that-it-works). Look for `request failed`, `relay socket refused`, `relay connect failed`, `the full conversation is not available` and lines with `level` 40 or 50.

A host keeps logs for a limited time. For Railway, its documentation says 7 days on the Hobby plan and 30 on Pro. Save the log of any call you need within that time, outside the repository. These tools read a saved file:

```
node scripts/scan-logs.mjs <log file>
node scripts/latency-summary.mjs <log file>
```

The first reports text that looks like a secret, a phone number or a pairing code. The second prints response times. Neither has been tried on a log exported from a host.

## What a restart or deploy does

A deploy, restart, crash or setting change that redeploys empties the memory:

- Every call in progress ends. If a running server answers the platform's callback about the failed session, the caller hears that the call lost its connection, and to call again and ask the cashier for a new code. If none answers, that line is not said.
- Every lane, bill, pairing code, request and cashier session is gone. A register page that was open needs a new lane.
- The counts behind the rate limits start again.

Do not deploy while someone is being shown the service.

## Rolling back

1. Use the host's rollback to the deployment you noted in step 1, or deploy the noted commit by hand. A rollback ends calls and lanes like any deploy.
2. A host's rollback may restore the old settings along with the old version. Railway's documentation says that rolling back a removed deployment, within its image retention time, restores the previous image, settings and variables. So after any rollback or redeploy, read the `server started` line again and check `voiceFlow` and `playbackTracker`. That line does not show `TRUSTED_PROXY_COUNT`, which can also come back old: look at it in the host's settings, and if it changed, repeat [step 5](#5-measure-the-proxy-count).
3. Repeat the checks of steps 4 and 7.

Hosts keep old images for a limited time. For Railway its documentation says that the image of a removed deployment is kept for 72 hours on Hobby and 120 on Pro; after that a redeploy rebuilds from the original source. Never roll back to a deployment made with `VOICE_FLOW=probe` for a release.
