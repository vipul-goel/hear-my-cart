# Hear My Cart demo plan

> Status: the software in this runbook is built, and the speech it quotes is what the call says. Today only section 4, the local demo without a phone, can be shown from start to end. The seven live phone calls made so far, from 28 to 30 December 2026, ran only the keypad test flow (`VOICE_FLOW=probe`). With the default settings no phone call can send a request to a cashier, so sections 2 and 3 cannot be completed on a phone ([section 5](#5-what-can-be-shown-after-each-stage-of-the-build)).

This is a runbook. Use it to demonstrate Hear My Cart alone or with a second person, and to check that the demonstration shows what it should.

- Feature definitions: [FEATURES.md](FEATURES.md).
- Test definitions (T01 to T18): [TEST_PLAN.md](TEST_PLAN.md).
- Edge cases: [EDGE_CASES.md](EDGE_CASES.md).
- Architecture: [TRD.md](TRD.md).
- Demo data: [../fixtures/basket.json](../fixtures/basket.json).

## 1. What the demo proves

**Core test.** A shopper hears each item as it is scanned, without asking, and so that two packets of instant coffee are on the bill. The shopper asks for one. The shopper gets an acknowledgement while the quantity is still two. After the cashier acts, the shopper hears that the bill now shows one. The shopper then asks about the rice discount and hears the final register total. A judge calling alone completes the same sequence.

What the demo is meant to show:

- The caller knows the bill without asking: every item, count and price, every discount and the total, while the cashier scans.
- The caller hears facts from the register, not guesses.
- A request is sent only by a clear spoken yes or a fresh press of 1 after a readback.
- The bill is reported as changed only after the register changes.

### Real and simulated

| Part | Real or simulated | Notes |
|---|---|---|
| Phone call | Real | An ordinary phone dials a real number. Speech runs through Twilio ConversationRelay. |
| Language model | Real | It interprets speech and proposes a structured intent. It never writes to the register, confirms a request or speaks directly. |
| Server logic | Real | Validation, the consent gate, request lifecycle, comparison with register state and spoken templates. |
| Cashier console | Real software, simulated register | A web page. It is not connected to any till, payment terminal or store system. |
| Register and bill | Simulated | One fictional store. Rupee prices, synthetic items. |
| Data | Synthetic | See [../fixtures/basket.json](../fixtures/basket.json). No real purchases or people. |
| Cashier in staffed mode | A person | The presenter or a second person uses the console. |
| Cashier in solo mode | Simulated | A backend actor limited to that one solo basket. It uses the same approval rules as a person. It cannot act on a staffed request. |
| Payment | Not present | The demo ends at a review total. Nothing is paid or verified as paid. |

### Three ways to run it

"Real" says what each part is in a run on a phone. The first two ways need a phone number, a host, and a playback tracker that may be set to `event` ([TRD.md](TRD.md), section 17). One hosted copy was deployed by hand on 22 December 2026 and answered its health check then. It was set to the probe flow of the first live-call checks, which sends nothing to a cashier. The seven live calls of 28 to 30 December 2026 were made to hosted copies with that flow.

| Mode | Call | Model | Register | Cashier | Use |
|---|---|---|---|---|---|
| Solo (section 2) | Real | Real | Simulated | Simulated | Judges, and anyone with only a phone |
| Staffed (section 3) | Real | Real | Simulated | A person | The full demonstration, and the video |
| Local mock (section 4) | None. A typed caller stands in for the phone. | Mock provider | Simulated | A person on the register page, or the simulated cashier in a solo demo | Development and fallback. Never a real call. |

## 2. Solo path, phone only

**Prerequisite:** an ordinary phone. No sign-in, no website, no second person. Dial the demo number published with the project; none is published yet. Your carrier may charge for the call.

Each call starts with an empty basket of its own. The simulated cashier scans five items into it, and the total is then ₹1,140. The totals of the paths below count from that last scan. Calls do not affect each other.

What a phone call can and cannot do today is in [section 5](#5-what-can-be-shown-after-each-stage-of-the-build), in the Solo mode row.

**Rules for the caller**

- Wait for each prompt to finish before you answer or press a key. A key pressed early sends nothing. A clear "no", or a 2, while a request or a withdraw offer is being read back cancels it, and nothing is sent.
- Every step of the path below can be done by speaking; the keys in it are another way. No phone call has yet shown that a spoken "yes" to a readback is taken ([section 11](#11-open-points)).
- At a readback, wait until the call has finished speaking, then say "yes", or press 1. A "yes" said over the message, or one that comes so soon that it may have been begun too early, is asked for again. That can also happen to one said straight after the message, above all when the phone platform does not report the end of the question by itself. If the call asks you again, wait about three seconds after it has finished before you say "yes", or press 1.
- Say a plain "yes". A longer answer needs more time, so it is asked for again more easily. A "yes" with other words, apart from a few polite ones such as "please" or "thank you", does not count. Neither does one that came after the call had said something else. Nothing is sent then.
- Withdrawing a request works the same way.
- The call cannot tell who spoke. A clear "yes" from someone nearby, after the question has ended, can count as yours. The cashier still decides.
- Other speech during a readback cancels the pending confirmation. The readback plays again and nothing is sent.
- If you say something after a readback has finished, a 1 pressed straight after it may not count. The call then says "Nothing was sent yet. Let me ask again." and reads the question again. Answer after that.
- If the call says "I did not catch that. Please say it again.", say it again. It says this when your first words may have begun before the demo started, and it can ask this of a new sentence too: one that comes sooner than 2.52 seconds, plus 0.6 seconds for each word (a digit counts as two), after the demo started, or one begun within 2.52 seconds after you said "demo". Hearing the first line out before you speak is mostly enough. The same holds after the cashier has accepted you. It also says this about 5 seconds after a sound of yours, such as a cough, has cut off a question that it was still working out. The second time in a row it names the keypad instead.
- You may speak while the bill is read. The call stops, answers you, and reads the rest after that. To follow the path below, listen until you have heard the total.
- If you lose your place, press 0 for help or 7 to hear the last message again. "What did I miss?" gives what of the bill you were not told.
- A readback that is not confirmed within 45 seconds expires. Ask again.

### What a caller hears without doing anything

After "demo" or 1 the caller only listens. The times are an estimate, counted from the start of the first line: 1 second for each line and 0.45 seconds for each word, as the server estimates them, and the pauses between the lines. They have not been measured on a phone.

| From about | What is scanned | What the call says | Total on the bill |
|---|---|---|---|
| 0 s | | "This is a solo demo, and the cashier is simulated." | ₹0 |
| 6 s | | "Nothing is scanned yet. I will read each item as it is scanned." | ₹0 |
| 14 s | Instant coffee | "Instant coffee, two hundred grams, two hundred forty rupees." | ₹240 |
| 20 s | Rice | "Rice, five kilos, four hundred rupees." | ₹640 |
| 25 s | Instant coffee | "Instant coffee again. Two packets now, four hundred eighty rupees." | ₹880 |
| 31 s | Bread | "Bread, four hundred grams, one hundred rupees." | ₹980 |
| 36 s | Tea | "Tea, two hundred fifty grams, one hundred sixty rupees." | ₹1,140 |
| 43 s | | "Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it." | ₹1,140 |
| 59 s | | "You can ask me anything about it, or say only totals, or stop reading." | ₹1,140 |

The last line ends after about 66 seconds. Then the call is quiet until the caller speaks or presses a key. It does not end by itself before a review total.

### Expected path

| Step | The caller does | Expected speech | Basket state and total |
|---|---|---|---|
| 1 | Dial. Listen to the welcome. | "Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call. To try the demo, say demo. If you have a code from the cashier, say code." No items are named. | Nothing disclosed yet. |
| 2 | Say "demo", or press 1. Then listen. | "This is a solo demo, and the cashier is simulated." Then the scans and the total, as in the table above. | Empty at first. After the last scan: instant coffee ×2, rice ×1, bread ×1, tea ×1. **₹1,140** |
| 3 | Say: "How many coffees?" | A short answer from the register: "Instant coffee. Two packets are on the register." The register is never described as having a mistake. | Unchanged. **₹1,140** |
| 4 | Say: "Ask them to make it one." | A readback of the exact item, the current quantity and the new quantity: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." | Unchanged. Coffee still ×2. **₹1,140** |
| 5 | Wait until the call has finished speaking. Say "yes", or press **1**. | "Sending your request." Then: "The simulated cashier received your request and is checking it." This is the acknowledgement. The bill has not changed. | Coffee still ×2. **₹1,140** |
| 6 | Wait. | About 5 seconds later the simulated cashier approves by itself. If the register takes more than 2 seconds: "Approved. I’m waiting for the register." Then, once the register shows the change: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." | Coffee ×1. **₹900** |
| 7 | Say that you want the rice discount reviewed, for example "Ask them to check the rice discount." | A readback of the exact review type: "Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it." | Unchanged. **₹900** |
| 8 | Wait until the call has finished speaking. Say "yes", or press **1**. | "Sending your request." Then: "The simulated cashier received your request and is checking it." | Unchanged. **₹900** |
| 9 | Wait. | The simulated cashier applies the ₹40 rice offer by itself. Once the register shows it: "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Then: "Ask about another item, or say, I'm finished." | Rice line has a ₹40 discount. **₹860** |
| 10 | Say "I'm finished", or press **8**. | The review total is read from the register: "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" A "yes" reads the whole bill. After that line and about 10 seconds of quiet, the call says "The solo demo is finished, so this call will end now. Thank you, and goodbye." and ends. Nothing says paid. Any speech or keypress during the quiet returns to the conversation. | Ready for review. **₹860** |

The total spoken at each step is read from the register. It is not a fixed phrase, so a different total means the register differs.

The review begins about 5 seconds after the call has said that the request was received. If you speak or press a key in that time, the 5 seconds start again. You can press 9 to start it at once, but you do not need to. With nothing waiting, 9 gets "Nothing is waiting for the simulated cashier." "I'm finished" and key 8 give the review total only when no request is open. Before the last scan they get "The simulated cashier scans the rest first. Then you will hear the review total.", and the review total follows by itself. While a request is open, the call answers "I'm finished" with "A request is still open, so the review total cannot start yet. You can ask for its status." After key 8 the last sentence is "Press 6 for its status."

### Reverse order

Start a fresh call. The rice review comes first.

| Step | The caller does | Expected speech | Basket state and total |
|---|---|---|---|
| 1 | Dial, then say "demo" or press 1. Listen until you have heard the total. | As steps 1 and 2 above. | **₹1,140** |
| 2 | Ask for the rice discount review. Wait until the call has finished speaking. Say "yes", or press **1**. | "Sending your request." Then: "The simulated cashier received your request and is checking it." | **₹1,140** |
| 3 | Wait. | The rice discount is applied and the total is read from the register. | Coffee ×2. Rice discount ₹40. **₹1,100** |
| 4 | Say: "How many coffees?" Then: "Ask them to make it one." Wait until the call has finished speaking. Say "yes", or press **1**. | An answer of two packets, then the readback, then "Sending your request." and the simulated cashier line. | **₹1,100** |
| 5 | Wait. | "Your bill now shows one packet." followed by the current total. | Coffee ×1. Rice discount ₹40. **₹860** |
| 6 | Say "I'm finished", or press **8**. | The review total, ₹860. | **₹860** |

### Unscripted questions worth trying

These show that the call is not a fixed script. They change nothing unless stated.

| Say | What to look for |
|---|---|
| "How much is the bread?" then "And the whole line?" | Unit price and line price are told apart. |
| "Why are there two coffees?" | A factual answer about instant coffee, the only coffee on the bill. No request is drafted. |
| "What is the total?" or press 3 | The total from the register. |
| "Are there any discounts?" or press 5 | Discounts on the register are listed, and the store's offers that are not on the bill yet, named as offers. Unknown data is never spoken as none. |
| "What changed?" or press 4 | The last changes, up to three, since the call began. In a solo demo each scan is one. |
| "Only totals", "stop reading", then "read every item", while items are scanned | The reading changes as asked. Back at every item, the call tells what has changed since, once. |
| "What did I miss?" | What of the bill was not told yet, or "Nothing is new on your bill.", then the total. |
| "Remove the bread." Then say "no", or press 2, at the readback. | A readback. The no or the 2 cancels it. No request is sent. The bill is unchanged. |
| "Make the coffee two." | The quantity is already two, so no card is sent. |
| Ask "What is the total?" while a readback is playing. | The total, then the request read again. Nothing is sent. |
| At a new readback, cut it off with a sound without words, such as a cough. Do the same at the next two readings. | After the first and the second sound the readback plays again. After the third the call stops replaying, says that nothing was sent, and offers "repeat" or 7, "no" or 2, or the keypad menu. If the phone platform takes a sound for words, the call says that it did not catch them or cannot help, and reads the request again. |
| Cut in while a reply is speaking. | The reply stops. Your new speech is handled. |
| "Ask them to check the price of the tea." | A readback. Once the request is sent, the simulated cashier closes the review by itself, with no change: "The cashier reviewed the price of tea and made no change. The unit price of tea is one hundred sixty rupees, for one box." This does not change the checkpoints. |

If you confirm a removal or another change, your totals leave the checkpoint path for that call. Hang up and call again for a fresh basket.

**Keypad only.** If speech is not working, use the keypad: 3 total, 4 last changes, 5 discounts, 6 request status, 7 repeat, 0 help, `*` pause or resume speech interpretation (but not in the keypad menu, which `#` opens), `#` guided request menu. In the guided menu, 1 chooses an item, 2 moves to the next, 0 goes back. Then 1 sets a quantity, 2 removes, 3 reviews a price and 4 reviews a discount. Enter a new quantity followed by `#`. Every change still gets a readback, and a fresh 1 sends it as a clear "yes" does. 1 at the welcome starts the demo, and 8 gives the review total. Key meanings are in [FEATURES.md](FEATURES.md).

## 3. Staffed path

Two roles: the cashier uses the console in a browser, the caller uses a phone. One person can do both, but a second person shows more clearly that the cashier decides. The cashier scans by hand on the register page while the caller listens.

**Prerequisites:** a browser, an ordinary phone, the demo number and a quiet room. Keep the console and the phone's speaker apart, so the caller does not hear the chime.

Keep the register page visible during a call: no other tab in front of it, and its window neither minimised nor covered by another window. A browser may slow a hidden page so much that the call says that there is a connection problem. The call says that a card is on the cashier's screen only after the page has shown it.

### Main run

| Step | Cashier does | Caller does | Expected speech and screen | Basket state and total |
|---|---|---|---|---|
| 1 | Open the register. Choose **Start empty**. Scan nothing yet. | | The console shows a lane label and no lines. | Empty. **₹0** |
| 2 | Issue a code. Read the phone number and the six-digit code to the caller. | | The code appears only on this console. It is valid for 90 seconds. | **₹0** |
| 3 | | Dial. | The welcome, as in solo step 1. Nothing about the basket is said. | **₹0** |
| 4 | | Say "code", or press **2**. | "Please say the six-digit code from the cashier." | Not disclosed. |
| 5 | | Say the six digits, or type them. | The code is submitted on the sixth digit. `*` clears the entry. The call says the lane and the store: "That is Lane 4821 at Hear My Cart Demo Store. Shall I connect you?" The number is the one in the lane label that the console shows. | Not disclosed. |
| 6 | | Say "yes", or press **1**. | "Waiting for the cashier to accept." The console shows a pending caller on the matching lane. | Not disclosed. |
| 7 | Click **Accept caller**. Then scan by hand: instant coffee, rice, instant coffee, bread, tea. | Listen. | "Connected." and "Nothing is scanned yet. I will read each item as it is scanned." Then each item, in the words of the solo table in section 2. Items scanned faster than the call speaks are told together, for example "Bread, one hundred rupees, and tea, one hundred sixty rupees." If you pause for a few seconds, the call says the total so far, and the offer on the rice with it if the rice is scanned by then. After the last scan: the total, with that offer if it was not told before, then, if it was not said before, "You can ask me anything about it, or say only totals, or stop reading." The console shows the lane as paired. | Instant coffee ×2, rice ×1, bread ×1, tea ×1. **₹1,140** |
| 8 | | Say: "How many coffees?" | "Instant coffee. Two packets are on the register." | **₹1,140** |
| 9 | | Say: "Ask them to make it one." | "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." | Coffee ×2. **₹1,140** |
| 10 | | Wait until the call has finished speaking. Say "yes", or press **1**. | Caller hears "Sending your request." The console shows a request card without taking keyboard focus: instant coffee, 200 g, unit price, 2 changing to 1, status, and the actions Change to 1, Check with shopper and Decline. There is an optional chime and an accessible live announcement. When the console reports the card as rendered, the caller hears: "Your request is on the cashier’s screen." | Coffee still ×2. **₹1,140** |
| 11 | Click **Change to 1**. | Listen. | If the register takes more than 2 seconds the caller hears "Approved. I’m waiting for the register." Once the register shows the change: "Your bill now shows one packet. Your current total is nine hundred rupees." | Coffee ×1. **₹900** |
| 12 | | Ask for the rice discount review. Wait until the call has finished speaking. Say "yes", or press **1**. | "Sending your request." A card appears: check rice discount, with Apply ₹40.00 Rice discount, Reviewed, no change, Check with shopper and Decline. | **₹900** |
| 13 | Review the card. Click **Apply ₹40.00 Rice discount**. | Listen. | "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." The card closes as verified. | Rice discount ₹40. **₹860** |
| 14 | Click **Ready for review**. | Listen. | Ready is blocked while any request is open. With none open: "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" A "yes" reads the whole bill. Nothing says paid. | **₹860** |
| 15 | Click **End: complete the simulated checkout**. | Listen. | "The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye." Then the call ends. If the line in step 14 was cut off and not heard since, the item count and the total come before these words. | **₹860** |

One scan takes the call about 4 to 5 seconds to say, and the new total follows about 2 seconds after it. To begin with a full bill instead, choose **Load sample** in step 1. It is offered only on a fresh basket. By the estimate the caller then hears three items from about 1.5 seconds after "Connected." begins, the tea from 11.5 seconds, the total with the offer from about 16 to 31 seconds, and the last line until about 38 seconds. These times have not been measured on a phone.

Reverse order works in staffed mode too. Request the rice review first (₹1,140 to ₹1,100), then the coffee change (₹1,100 to ₹860).

### Manual-correction variant

Shows that the register, not the card, decides what is true. Run steps 1 to 10 first.

| Step | Cashier does | Caller does | Expected | Basket state and total |
|---|---|---|---|---|
| M1 | Do not click the card. Set the instant coffee quantity to 1 on the register. | Listen. | The request closes as verified, with the cashier's own edit as the origin. The caller hears: "Your bill already shows one." The card's buttons are disabled. | Coffee ×1. **₹900** |
| M2 | Try to click **Change to 1** on the closed card. | | Nothing happens. The quantity is not reduced again. | **₹900** |

### Other cashier choices (optional)

| Cashier does | Caller hears | Notes |
|---|---|---|
| Check with shopper | "The cashier would like to check the item with you." | The request stays open. The 120-second pre-approval clock is not reset. |
| Decline | "The cashier declined your request for instant coffee. Two packets are on the register." | Quantity is reported only if it is fresh. |
| Ready while a request is open | "Your basket cannot be marked ready yet, because your request for rice is still open. You can ask for its status." While speech is paused, the last sentence is "Press 6 for its status." | Said once for a request. The basket stays in scanning. |
| The caller sends a request while the basket is Ready | The normal request speech. | The basket stays Ready. End is blocked while the request is open. If the cashier applies a change, the basket returns to scanning and the review total is withdrawn. |
| Edit the basket after Ready | "Your basket changed after it was marked ready, so the earlier review total no longer stands.", then the current total. Then the edit is read like any other change. When the edit is an approved request, that request's outcome tells it, and gives the total. | The basket returns to scanning. A 7 pressed over the first line says "Your basket is no longer marked ready.", the current total and "Shall I read every item?" |
| Do nothing for 120 seconds | "Your request for instant coffee expired before the cashier acted on it. You can make a new request." | Expired cards cannot be used. |

### Alerts variant (optional)

Alerts are for a caller who does not want every item read. Use a new lane and **Start empty**. The caller says "Stop reading." Scan instant coffee once (₹240): the call says nothing. The caller turns on repeat alerts by speech. Scan instant coffee again (₹480). The caller hears a short neutral note about the repeat, only because alerts are on. This leaves the checkpoint path, so use it on its own lane.

### Pairing checks (optional)

| Try | Expected |
|---|---|
| A wrong code | Pairing does not complete. Nothing about any basket is said. |
| Three wrong codes | "That code was not accepted. Pairing is not available on this call.", then the choices of the welcome. If the third code was spoken, the call says the digits that it heard between the two sentences. |
| Wait over 90 seconds | The code is void. The console shows an "Issue new code" button. Codes are not reissued automatically. The button is shown after any void code: expiry, a rejection by either side, or an acceptance that never came. It is not offered while the lane is linked to a call. |
| Confirm with "yes" or 1, then do not accept for 30 seconds | The code is void and the caller hears that pairing did not complete. The console shows "Issue new code". |
| Say "no" or press 2 at the pairing confirmation | The link is not made. Nothing is disclosed. |

### Second lane in parallel

Needs a second caller and a second private browser session, for example a separate profile or private window. Place the two windows so that neither covers the other.

| Step | Do | Expected |
|---|---|---|
| P1 | In the second session, create another lane with **Start empty**. Issue a code. | A different lane label and a different code. No page lists the lanes. |
| P2 | Pair the second phone with the second lane's code, and scan the items there. | The first call and its console are not affected, and the first caller hears none of these scans. |
| P3 | Run the main run on both lanes at the same time. Use different actions, for example coffee on lane A and the rice review on lane B. | Each console shows only its own cards. Each caller hears only its own basket. Totals on one lane never move because of the other. |
| P4 | Press Reset on one lane. | That lane starts a new generation. The other lane is untouched. Reset is never reported as a successful checkout. |

Cross-lane isolation tests are defined in [TEST_PLAN.md](TEST_PLAN.md) (T01).

## 4. Local demo without a phone

**This is not a real call.** There is no telephone line, no Twilio and no real speech. Say so on screen and aloud whenever it is shown. A typed call runs on the local server, in the same call session as a phone call, with the same dialog logic, register and cashier console.

**It proves nothing about a live call.** Above all, it does not show that a phone call can send a request. In a typed call the terminal tells the server when it has shown a line to its end, and only after that does a yes or a 1 send a request. On a phone call the server would have to judge that from the platform's events, and by default it does not.

| Item | Detail |
|---|---|
| Server and console | `npm run dev:mock`. It starts with no secrets and uses mock providers. The console is the web page at the address that Vite prints: http://localhost:5173, or another port if that one is in use. |
| Typed caller | `npm run dev:caller`, in a second terminal while the server runs. A development-only keypad and text caller. A sentence on its own line is speech, and a line that starts with `/` presses keys. The [README's Quickstart](../README.md#quickstart) has the details. |
| Cashier | The same console as in section 3, opened in a browser. In a solo demo the cashier is simulated. |
| Language model | A mock provider stands in. A typed phrase that the mock does not know shows its limits. It proves nothing about the real model. |
| Not available in production | The typed caller and debug routes are development only. A production build refuses mock providers. |

In both runs below, type a 1 that sends a request only after the whole readback is on the screen. `(more)` at the end of a sentence means that more of the line is to come. A 1 typed too early sends nothing, and the call says so. Type `/1` again once the readback has ended. A typed `yes` sends the request too, by the same rule as a spoken one. The terminal does not report the end of the question by itself, so the time runs from the end of the whole readback. Once the whole readback is on the screen, count to four, then type `yes` and press Enter. If you begin to type before the readback has ended or in the first 0.6 seconds after it, or press Enter less than about 3.5 seconds after it, nothing is sent, and the call asks again. `/1` has no such wait. Your first question also needs a pause: wait until the bill and its total have been read, and about three seconds more, before you type. In a solo demo that takes about 28 seconds from the first line, worked out from the speed at which the terminal shows the words.

The runs use keys where a key and speech do the same. You can type `demo` for `/1` at the welcome, `code` for `/2`, `yes` for `/1` at the lane question and, after the wait above, after a readback, and `I'm finished` for `/8`. If the call says "I did not catch that. Please say it again.", type the sentence again.

### Staffed run by typing

Keep the register page visible: the call says that a card is on the cashier's screen only after the page has shown it.

| Step | On the register page | In the second terminal | What follows | Total |
|---|---|---|---|---|
| 1 | | | In the first terminal, run `npm run dev:mock`. | |
| 2 | Open the address that Vite prints, normally http://localhost:5173. Click **Start empty**. Scan nothing yet. | | The page shows a lane label and an empty basket. | ₹0 |
| 3 | Click **Issue code**. | | The page shows six digits. They are valid for 90 seconds. | ₹0 |
| 4 | | `npm run dev:caller` | The welcome. | ₹0 |
| 5 | | `/2` | "Please say the six-digit code from the cashier." | ₹0 |
| 6 | | `/` and the six digits, without spaces or with them | The call says the lane and the store, then "Shall I connect you?" | ₹0 |
| 7 | | `/1` | "Waiting for the cashier to accept." | ₹0 |
| 8 | Click **Accept caller** within 30 seconds. Then click **Scan Instant coffee, 200 g**, **Scan Rice, 5 kg**, **Scan Instant coffee, 200 g**, **Scan Bread, 400 g** and **Scan Tea, 250 g**. | | "Connected." and "Nothing is scanned yet. I will read each item as it is scanned." Then each scan, alone or together with others, the total with the offer on the rice, and once "You can ask me anything about it, or say only totals, or stop reading." | ₹1,140 |
| 9 | | `How many coffees?` | "Instant coffee. Two packets are on the register." | ₹1,140 |
| 10 | | `Ask them to make it one.` | The readback: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." | ₹1,140 |
| 11 | | `/1` after the readback, or `yes` after a count of four | "Sending your request." A card appears on the page. Then: "Your request is on the cashier’s screen." | ₹1,140 |
| 12 | Click **Change to 1** on the card. | | "Your bill now shows one packet. Your current total is nine hundred rupees." | ₹900 |
| 13 | | `Ask them to check the rice discount.` | The readback: "Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it." | ₹900 |
| 14 | | `/1` after the readback, or `yes` after a count of four | A second card appears on the page, and the call says the same lines as in step 11. | ₹900 |
| 15 | Click **Apply ₹40.00 Rice discount** on the card. | | "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." | ₹860 |
| 16 | Click **Ready for review**. | | "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" | ₹860 |
| 17 | Click **End: complete the simulated checkout**. | | "The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye." The call ends and the command exits. | ₹860 |

**Limit on codes.** All typed calls of a server together can enter five codes in 10 minutes (the default), and a correct code counts too. After that the call says "Too many codes have been tried. Please try again later." Wait, or stop the server and start it again, which ends every lane.

### Solo run by typing

With `npm run dev:mock` running, run `npm run dev:caller` in a second terminal. No browser is needed. The solo demo has a bill of its own, apart from every lane. It begins empty.

| Step | Type | What the call says | Total |
|---|---|---|---|
| 1 | `/1` after the welcome, then nothing for about 28 seconds | "This is a solo demo, and the cashier is simulated." Then the scans, the total and the last line, in the words of the first table in section 2. | ₹0, then ₹1,140 after the last scan |
| 2 | `How many coffees?` | "Instant coffee. Two packets are on the register." | ₹1,140 |
| 3 | `Ask them to make it one.` | The same coffee readback as in the staffed run. | ₹1,140 |
| 4 | `/1` after the readback, or `yes` after a count of four | "Sending your request." Then: "The simulated cashier received your request and is checking it." | ₹1,140 |
| 5 | Nothing, or `/9` to start the review at once | After about 5 seconds: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." | ₹900 |
| 6 | `Ask them to check the rice discount.` | The same rice readback as in the staffed run. | ₹900 |
| 7 | `/1` after the readback, or `yes` after a count of four | The same two lines as in step 4. | ₹900 |
| 8 | As in step 5 | "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Then the same last line as in step 5. | ₹860 |
| 9 | `I'm finished`, or `/8` | "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" | ₹860 |
| 10 | Nothing | About 10 seconds of quiet after the terminal has shown the review total to its end, the call says "The solo demo is finished, so this call will end now. Thank you, and goodbye." and ends. | ₹860 |

For the reverse order, type the rice request first after the total, then `/1` or `yes` as in step 4, and wait for the review (₹1,100). Then type the two coffee sentences and `/1` or `yes` in the same way, and wait again (₹860).

### What the mock provider does not take

The mock provider follows keyword rules, so it does not take every sentence that the live model is meant to take.

- "And the whole line?" and "Why are there two coffees?" get "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.", and from the second time in a row "I can't help with that. Press 0 for help." While a request is open, the first answer says "and how your request stands" in place of the change.
- "Turn on alerts." and "Watch the rice." get the same answer. Only speech turns on alerts or follows an item, and no key does, so neither can be shown with the mock provider. "Only totals.", "Stop reading.", "Read every item." and "What did I miss?" need no provider and can be shown.
- "Ask them to make it one." needs an item to refer to. As the first sentence of a call it gets "Which item do you mean?"
- "How much is the bread?" gets the line price. "What is the unit price of the bread?" gets the unit price.

### Other ways to run it

- **A card without a caller.** A development-only route, `POST /api/dev/lanes/:lane/requests`, puts a request card on a lane in place of a caller's confirmed request. `:lane` is the lane label, URL-encoded. The JSON body for one instant coffee is `{"sku":"COF-I","proposal":{"kind":"setQuantity","quantity":1}}`, and for the rice discount review `{"sku":"RIC","proposal":{"kind":"discountReview"}}`. The cashier's clicks and the totals are the same as in the staffed run. With no call on the lane, nobody hears the outcome. The route refuses (403) a request from another address, one with a forwarding header, and one whose `Host` is not a loopback name. It cannot tell a forward that adds no header and keeps a loopback `Host`, so do not expose the development server. The route does not exist in production.
- **The browser tests**, `npm run test:e2e -- tests/e2e/staffed`. A scripted caller pairs with the console in a browser, sends the requests and hears the outcomes, with the same checkpoints. They stop before Ready and End.
- **The typed caller in tests**, `npm test -- tests/integration/typed-caller`. The terminal's own program runs against the whole server, with a cashier on the real register socket, for the staffed and the solo path.
- **The solo path in tests**, `npm test -- tests/integration/solo`. A scripted caller goes through section 2.

Rules for showing it:

- Label every screen recording: "Local mock mode. Not a real call."
- Never put it in a real-call section of the video, and never describe it as live.
- Use it for rehearsing the cashier steps, for showing the console, and as a fallback in section 7.
- Mock results are not evidence for live tests such as T17.

## 5. What can be shown after each stage of the build

Stages are in build order. A stage can be shown once it is done. Nothing at an earlier stage is a real call unless the table says so.

| Stage | What can be demonstrated | How to show it | What is not yet real |
|---|---|---|---|
| Workspace | The project starts in mock mode with no secrets. The sample fixture loads. Logs are redacted. | `npm run dev:mock`. Open the health endpoint. Run lint, type check and the test command. | No call, register, console or model. |
| Voice and model adapters | The signed Twilio webhook and WebSocket paths, the model adapter behind configuration, and a mock caller that drives the real path with typed speech and keys. | Run `npm test -- tests/integration/voice`: its tests use the mock caller, and some show a request with a wrong signature rejected. With a number and a host, the probe flow is for a first live call: greeting, two-way speech, one model reply, interruption and a harmless keypad readback. | No basket or register. Seven live calls have run the probe flow. On the first three the one question asked got no answer in time; on the four later ones the model answered the question of each in 1.0 to 1.3 seconds. The default playback tracker fails closed, so by default no request can be confirmed on a live call, by voice or by key. |
| Register and request logic | The arithmetic checkpoints (₹1,140, ₹900, ₹860, and ₹1,100 in the reverse order), the request lifecycle, stale and manual-edit handling, simulated write results. | Run the domain tests and show their named results. Show the checkpoint table. | No screen, no phone. Write results are simulated. |
| Cashier console | Lane creation, scans, quantity and discount controls, pairing controls, the persistent request card with its actions, keyboard use, screen-reader announcements and render receipts. | Open the console. Create a lane, load the sample, scan, change a quantity, apply the rice offer. Use only the keyboard. Run the browser tests. | No caller. Any card shown comes from tests or development tooling, not a phone. |
| Shopper conversation | The bill read aloud as it is scanned, how much of it is read, questions, clarification, watches and alerts, help, pause, the keypad, readback and fresh consent. No direct edit by voice. | Use the typed caller in mock mode. From section 2's unscripted list, the mock provider understands "How much is the bread?", "What is the total?", "Are there any discounts?", "What changed?", "Remove the bread.", "Make the coffee two." and "Ask them to check the price of the tea." It does not understand "And the whole line?" or "Why are there two coffees?". Try an early 1, an early "yes" and a cancel with "no" or 2 at a readback: none of them sends anything. Then a fresh 1 after a readback, or a clear "yes" after a count of four, sends the request (section 4). With the mock provider the typed caller cannot show watches or alerts, because the mock does not understand a request for one. For those, run `npm test -- tests/integration/voice/conversation`, which uses simulated calls. | No real speech and no live model. A typed call shows consent only with the terminal's own report that a line has been shown. Live consent is not shown until a phone call has sent a request. |
| Staffed flow | Pairing, the full request lifecycle with the console, committed outcomes, decline, withdraw, review, stale state and a second lane. | By hand: the staffed run in section 4, typed in a terminal against the console. Then try **Decline** on a card, or 6 and then 1 in the call to withdraw a request. In tests: run the browser tests in `tests/e2e/staffed`: a scripted caller and the console pair, correct the coffee and apply the rice offer, and other tests run the manual correction and two lanes at once. Run the tests in `tests/integration/staffed` for decline, withdraw, review, stale state, Ready and End. | The caller types, or is scripted in the tests; neither is a phone call, and with the default settings a phone call cannot send a request. Nothing is spoken: no live call has run this flow yet. |
| Solo mode | A phone-only judge path with the simulated cashier, both fixture orders, and refusal of key 9 on a staffed call. | By hand: the solo run in section 4, typed in a terminal, in both orders. In tests: run `npm test -- tests/integration/solo`: a scripted caller goes through section 2 in both orders, with the same totals. The tests in `tests/integration/staffed` show that 8 and 9 do nothing on a staffed call. | The caller types, or is scripted in the tests. In a typed call the terminal tells the server when a readback has been shown, and in the tests a stand-in tells it that the readback has finished. A phone call has neither. The default playback tracker fails closed, so with it a phone call sends no request, and the steps of section 2 can be followed on one only up to the first readback, in either order. While that readback waits, neither 8 nor "I'm finished" gives the review total. Say "no" or press 2 to cancel the request, then say "I'm finished" or press 8: the review total is still ₹1,140. With the event-observing tracker a phone call can send a request, but no call has yet: that tracker has run on phone calls only with the keypad test flow, which sends nothing. Needs the live number and model to count as the real demo. Mock results are not live results. |
| Release candidate | The whole product on the deployed host: real number, real model, signed adapter, clean build, and the automated, accessibility and outage checks. | Run sections 2 and 3 on the hosted number. Run the rehearsal checklist in section 6. Show the clean-clone steps. | This stage has not been reached. A copy deployed by hand on 22 December 2026, with the probe flow, answered its health endpoint then. The seven live calls of 28 to 30 December 2026 were made to hosted copies with that flow, not with the whole product. Human-observed results exist only after someone has done them and recorded them. Nothing about participant feedback, screen-reader checks or response times is real until then. |

## 6. Rehearsal checklist

Run this before any recording or live demo. Tick an item only when you have seen it happen. Record what you saw. Do not fill in results in advance. Evidence rules are in [TEST_PLAN.md](TEST_PLAN.md).

**Environment**

- [ ] The release you will demonstrate is deployed, and you have noted its reference. The service is not restarted after the last rehearsal. A restart ends every session.
- [ ] The health endpoint answers. This alone does not prove calls work.
- [ ] The number is the one you will show. A real call connects from a phone outside your development network.
- [ ] The live configuration is in use. The model provider is the real one, not the mock. Production refuses mock providers.
- [ ] Spend limits and balances for telephony and the model cover the session.
- [ ] Both the console and the call show that the register is simulated and the data is synthetic.
- [ ] Notifications are off. The browser shows no saved logins, tokens, keys or personal numbers.

**Solo path**

- [ ] Say "demo" and then nothing. Every item is heard once, coffee the second time as "Instant coffee again. Two packets now", then the total ₹1,140. Write down how long it takes and what was hard to follow.
- [ ] Run the expected path on an ordinary phone: say "demo", hear the scans and the total, ask about coffee, request one, say "yes", wait, ask for the rice review, say "yes", wait, say "I'm finished". Say each "yes" once the call has finished speaking. Check the totals ₹1,140, ₹900, ₹860.
- [ ] Run the reverse order. Check ₹1,140, ₹1,100, ₹860.
- [ ] Press 1 before the readback ends. Nothing is sent.
- [ ] Say "yes" before the readback ends. Nothing is sent, and the question comes again.
- [ ] Press 1 after the readback has ended. One request is sent, as after a "yes".
- [ ] Interrupt a reply by speaking. It stops and your new speech is handled.
- [ ] Ask at least two unscripted questions.
- [ ] Use the keypad-only route to make the coffee change (section 2).
- [ ] Two calls at once are each scanned from an empty bill to ₹1,140 and do not affect each other.
- [ ] Speak while an item is read. The call stops and answers, and the item is read again.
- [ ] Say "I'm finished" before the last scan. The rest is scanned and read, and the review total follows.

**Staffed path**

- [ ] The register page stays visible for the whole call: no other tab in front of it, and its window neither minimised nor covered by another window.
- [ ] Pairing: correct code, wrong code, expired code, and a shopper rejection.
- [ ] The cashier scans slowly, then several items quickly. Every item is heard once, alone or together with others, and the total matches the screen.
- [ ] While a readback waits, the cashier scans an item. It is heard only after the answer.
- [ ] Main run, steps 1 to 15. The caller never hears "on the cashier's screen" before the card is shown.
- [ ] The card appears without taking keyboard focus. The chime is optional. The page works without sound.
- [ ] Manual-correction variant: the caller hears "Your bill already shows one." and the card does nothing.
- [ ] Ready is blocked while a request is open.
- [ ] A second lane runs at the same time without crossing over.
- [ ] End closes the call.

**Live-call checks** (the details are in [TRD.md](TRD.md) and [TEST_PLAN.md](TEST_PLAN.md))

- [ ] The playback tracker is the event-observing one, and it recognises the playback events of a real call. It may be set only after the first live-call observations are recorded and the log of a live call has shown the speaking events to say `on` and `off`. Both are done: the observations are in [the record](evidence/first-live-call.md), and the logs of four calls have shown those values. The default is still the other one, which fails closed. The keypad test flow (`VOICE_FLOW=probe`) sends no request with either tracker. With the default no request can be sent, and a live request cannot be shown.
- [ ] A fresh press of 1 after the readback sends exactly one card. A press during the readback does not.
- [ ] A plain "yes", said about three seconds after the call has finished speaking, sends exactly one card. A "yes" during the readback sends none. Note whether one said straight after the message is taken or asked for again.
- [ ] Note whether digits pressed during speech are buffered, and whether a key interruption is reported. These are observed on live calls and are not documented.
- [ ] Keep calls short. The maximum call duration is unverified.

**Recording**

- [ ] The audio from the phone is audible. Captions match what is said.
- [ ] Pairing codes, secret keys, tokens, personal numbers and notifications cannot be seen or heard.
- [ ] Every edit is labelled. No result is cut, reordered or re-recorded to look better.
- [ ] Run the whole script once with the caller not looking at a screen; the register page stays visible.
- [ ] Time the final cut. It is under three minutes.

## 7. Fallbacks

A result is never faked. Do not type a total, edit the register to match a spoken line, or present a mock as a call. If a step cannot be shown live, say so and show what is real.

| Failure | What the product does | What the presenter does |
|---|---|---|
| Telephony outage | No call connects. The console and health endpoint may still work. | Check the telephony provider's status and the number. Say that calls are unavailable. Show the local mock demo (section 4), labelled "Not a real call". Show earlier footage of a real call only if it exists, labelled with the date it was recorded. |
| Language-model timeout or outage | After a configurable timeout (starting at 3 seconds) or invalid output, the caller hears "Sorry, I didn't catch that. Please say it again." From the second failure in a row on, and after repeated ambiguity, the call names the keypad. The reading of the bill, keys, totals, request status, alerts and confirmations do not use the model. Help and repeat work without it. | Say that the model is slow or unavailable. Use the keypad: 3 for the total, 6 for status, `#` for the guided request menu. Finish the correction by keypad and hear the fresh total. Do not rephrase repeatedly to hide the fault. |
| Service restart during a call | A restart ends every session. In-memory state is gone. Nothing carries into a new basket. If the call is still up and a running server answers the platform's callback about the lost connection, the caller is told to call again and ask the cashier for a new code. | Say that the session ended. Hang up. Call again. The cashier creates a new lane and a new code. Do not try to resume. |
| Noisy line or misrecognition | Unclear speech gets a clarification. After two in a row on the same task, the keypad menu is offered. A request is read back in full, so a mishearing is caught. Only a clear "yes" or a fresh 1 after the readback sends. | Say the phrase again, more slowly, or move somewhere quieter. Say "no" or press 2 to cancel a wrong readback. Use the keypad menu. Do not say "yes" or press 1 on a readback that is wrong. |
| Cashier console disconnect | The console reconnects, and the server sends the current state and any open cards again, with the same card ID. After about 15 seconds with no heartbeat the register source shows as stale, and the caller is not given a current total until it resynchronises. A card not seen within 5 seconds is reported to the caller as awaiting acknowledgement. A request not approved within 120 seconds expires. | Reload the console page. Check that the card is there once. If the request expired, make a fresh one. If the lane was reset, issue a new code on it, call again and pair. If the service restarted, create a new lane first. Say what happened. |
| A "yes" or the consent key does not register | An early press is discarded. A "yes" said over the message, or one that comes so soon that it may have been begun too early, is not taken; that can also happen to one said straight after it. After a "yes" that does not count, or a 1 pressed while the call is still working out your words, the call says so and asks again. No card is sent. The readback expires after 45 seconds. | Wait until the call has finished speaking. Say only "yes", or press 1 once. If the call asks again, wait about three seconds after it has finished before you say "yes", or press 1. If nothing happens, press 7 to hear the readback again, then press 1. Do not send the request any other way. If it still fails, say so and move to the local demo, labelled as not a call. |

Other unresolved states are spoken honestly. After approval, "Approved. I’m waiting for the register." means the register has not changed yet. After 10 seconds without a verified change, the caller hears "I can’t confirm the change yet. Please check with the cashier." Do not click the card again. A possibly applied change is never retried blindly. Check the register total and wait for the result.

## 8. Judging criteria evidence map

Only claim evidence for steps that were actually run and observed.

| Criterion | What in the demo evidences it | Where |
|---|---|---|
| Baseline pass: theme fit and use of the required tools | A voice AI agent on a real phone number, using Twilio ConversationRelay for speech and a language model for interpretation. | Sections 2 and 3. Video shots 1 to 5. |
| Technology | One call shows a live connection, language-model interpretation, an interruption, a consent gate that takes only a clear yes or a fresh keypress after the readback, and a register event that triggers a correction. Webhook and socket signatures are validated and invalid ones are rejected. | Section 3 steps 9 to 11. Rehearsal live-call checks. Signature tests are in [TEST_PLAN.md](TEST_PLAN.md) (T15), shown only if they have been run. |
| Design | A shopper hears the whole bill without asking and completes the task without looking at a screen. They clarify an item and can recover by keypad. Short answers, speech for every step, keys named when speech fails or the caller asks. | Section 2. Keypad-only route. Section 7 rows for noise and model failure. |
| Impact | A real question, a requested correction and the recorded result: "Your bill now shows one packet." The hypothesis (that this helps blind and low-vision shoppers at a staffed checkout) is stated as a hypothesis. Observed feedback is reported only if participants took part. | Video shots 3 to 7. Open points. |
| Innovation | The shopper chooses what to hear, asks for a change, and can follow its actual outcome. The bill is reported as changed only after the register changes. | Section 3 steps 10, 11 and M1. |
| Presentation | A video under three minutes, a quick solo script anyone can run with only a phone, access without sign-in, accurate captions, and a clear label that the data is synthetic. | Section 2. Section 9. |

## 9. Video outline

Rules:

- Under three minutes. Aim for about 2 minutes 50 seconds.
- A real phone call in the first 10 to 15 seconds.
- One interruption, one natural follow-up and the correction.
- Synthetic data and simulated register labelled on screen. Any edit labelled.
- Accurate English captions. Audible phone audio.
- Hide pairing codes, secret keys, tokens, personal numbers and notifications. The published demo number may be shown. Personal numbers stay hidden.
- Original or permitted visuals and speech. No music or logos you have no right to use.
- Publish as public. Check playback, captions and length from a signed-out browser.
- Say who benefits and how Twilio and the language model make it work. State the limits.

| Time | Shot | What is on screen and heard |
|---|---|---|
| 0:00 to 0:12 | The call starts | A phone dials. The welcome plays. Label: "Synthetic data. Simulated register." The caller's own number is hidden. |
| 0:12 to 0:30 | Pairing | The cashier issues a code (hidden). The caller says "code", says the six digits (hidden) and says "yes". The cashier accepts. The caller hears "Connected.", and then the bill is read. Label any time compression. |
| 0:30 to 0:45 | Question and interruption | While the bill is read, or after it, the caller asks how many coffees. During the reply, or during the help list from key 0, the caller cuts in. The reply stops. |
| 0:45 to 1:05 | Natural follow-up | The caller asks the assistant to make it one. The readback is heard and captioned. The caller says "yes" once it has ended. "Sending your request." |
| 1:05 to 1:25 | The card, before any change | The card appears on the console, and the caller hears that it is on the cashier's screen. The register still shows two. |
| 1:25 to 1:50 | The correction | The cashier clicks Change to 1. The register moves from two to one. The caller hears "Your bill now shows one packet. Your current total is nine hundred rupees." The register total is ₹900. |
| 1:50 to 2:15 | Rice discount | The caller asks for a rice discount review and says "yes" once the readback has ended. The cashier applies ₹40. The total is ₹860. |
| 2:15 to 2:30 | Ready and end | The cashier clicks Ready. The caller hears the review total. The cashier clicks End. Nothing says paid. |
| 2:30 to 2:45 | Who and how | A caption card or voice-over: who benefits, how the call, the model and the register fit together, and that this is a simulation. |
| 2:45 to 2:55 | Try it yourself | A card: call the number, say "demo", and follow the solo steps. End label: "Synthetic demo. No real store, no real payment." |

If the time runs over, drop the rice discount shot, not the correction.

## 10. Claims the demo must not make

The demo, the video and the written materials must not claim:

- A retailer partnership, pilot or deployment.
- An accessibility endorsement or certification, or that blind or low-vision people approved it.
- Verified payment, or any payment at all. Never say "paid". The demo ends at a review total.
- Savings data, or that the discount saves real money. The ₹40 offer is synthetic.
- Tests that did not happen. Do not cite a test, a participant session, a screen-reader check or a response time unless it was run and recorded.

Also do not:

- Describe a mock or typed run as a real call.
- Say the register is a real till, or that prices are a real store's.
- Say a change happened before the register shows it.
- Give response-time figures without the sample size, median and slowest from recorded runs.

## 11. Open points

1. The spoken words are built, and this plan quotes them. [FEATURES.md](FEATURES.md#68-fixed-lines) lists the fixed lines. The live calls so far ran only the keypad test flow, so the conversation with these lines has not been heard on a phone yet.
2. A live request, sent by voice or by key, can be shown only with the event-observing playback tracker. It may be set, since the observations of the first live calls are [recorded](evidence/first-live-call.md) ([TRD.md](TRD.md), section 17). It is not the default: the default one fails closed. Neither a spoken "yes" nor a 1 has sent a request on a phone call yet. A call still has to show whether the platform reports the end of a question by itself when another sentence follows it, and whether a plain "yes" is then taken. On the live calls so far, digits pressed during playback were not held back until its end, and each one brought a report of the interruption ([TRD.md](TRD.md), section 20).
3. Whether the telephony account can use ConversationRelay on a trial plan, and the maximum call duration, are unverified.
4. How the phone audio is captured for the video, and which captioning tool is used.
5. No participant feedback exists yet. The Impact row rests on the observed call only.
6. The timings in section 9 are estimates. Fix them against the first full recording.
