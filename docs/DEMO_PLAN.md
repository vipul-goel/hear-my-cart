# Hear My Cart demo plan

> Status: the software in this runbook is built, and the speech it quotes is what the call says. Two phone calls on 31 December 2026 ran the conversation as it was then (build `6221566`): one solo demo and one staffed call. On them a spoken "yes" sent a request six times ([the record](evidence/T17-demo-calls-31-december.md)). Nothing built after that has been heard on a phone, above all the bill read aloud as it is scanned. With the default settings no phone call can send a request, so sections 2 and 3 need a host with `PLAYBACK_TRACKER=event`. Section 4, the local demo, needs no phone.

This is a runbook. Use it to show Hear My Cart alone or with a second person, and to check that the demonstration shows what it should.

- Feature definitions: [FEATURES.md](FEATURES.md).
- Test definitions (T01 to T18): [TEST_PLAN.md](TEST_PLAN.md).
- Edge cases: [EDGE_CASES.md](EDGE_CASES.md).
- Architecture: [TRD.md](TRD.md).
- Demo data: [../fixtures/basket.json](../fixtures/basket.json).

## 1. What the demo proves

**Hear the bill.** A blind or low-vision shopper hears each item as it is scanned, with its price, then the discounts on offer and the total. They ask for nothing. So they know that two packets of instant coffee are on the bill.

**Then ask.** The shopper asks how many coffees there are, and hears the count from the register.

**Then request.** The shopper asks for one coffee. The call says that the request has been received while the bill still shows two. After the cashier acts, the call says that the bill now shows one, and the new total. The shopper can also ask for another item of the store, or for the cashier's help.

Three things hold all through:

- The caller hears facts from the register, not guesses.
- A request is sent only by a clear spoken yes or a fresh press of 1 after a readback.
- The bill is reported as changed only after the register changes.

### Real and simulated

| Part | Real or simulated | Notes |
| --- | --- | --- |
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

| Mode | Call | Model | Register | Cashier | Use |
| --- | --- | --- | --- | --- | --- |
| Solo (section 2) | Real | Real | Simulated | Simulated | Judges, and anyone with only a phone |
| Staffed (section 3) | Real | Real | Simulated | A person | The full demonstration, and the video |
| Local mock (section 4) | None. A typed caller stands in for the phone. | Mock provider | Simulated | A person on the register page, or the simulated cashier in a solo demo | Development and fallback. Never a real call. |

The first two ways need a phone number and a host with `PLAYBACK_TRACKER=event` ([TRD.md](TRD.md), section 17). On 31 December 2026 the hosted copy ran build `6221566` with the whole conversation and that setting. The build that this plan describes is newer and is not deployed.

## 2. Solo path, phone only

**You need** an ordinary phone. No sign-in, no website, no second person. Dial the demo number published with the project; none is published yet. Your carrier may charge for the call.

Each call has a bill of its own. It begins empty, and a simulated cashier scans five items into it, up to ₹1,140. Calls do not affect each other.

### Judge path

| Step | Do this | You should hear | Total |
| --- | --- | --- | --- |
| 1 | Dial, and listen. | "Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call. To try the demo, say demo. If you have a code from the cashier, say code." |  |
| 2 | Say "demo". Then only listen. It is your turn when you have heard the total of one thousand one hundred forty rupees. | The bill, item by item, as in the list below. You do not have to ask for anything. | ₹0, then **₹1,140** |
| 3 | Say "How many coffees?" If you hear "I did not catch that. Please say it again.", say the question again. | "Instant coffee. Two packets are on the register." | ₹1,140 |
| 4 | Say "Ask them to make it one." | "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." Nothing has been sent. | ₹1,140 |
| 5 | Wait until the voice has stopped, count to three, and say "yes". | "Sending your request." Then: "The simulated cashier received your request and is checking it." The bill has not changed yet. | ₹1,140 |
| 6 | Wait. Say nothing. | After about 5 seconds: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." | **₹900** |
| 7 | Say "Add a filter coffee." | "Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? Please say yes to send it, or no to cancel it." If the call asks "Which coffee do you mean: instant coffee or filter coffee?", say "The filter one." | ₹900 |
| 8 | Wait until the voice has stopped, count to three, and say "yes". | The same two lines as in step 5. | ₹900 |
| 9 | Wait. | "Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand one hundred sixty rupees." Then the last line of step 6. | **₹1,160** |
| 10 | Say "I'm finished". Then say nothing. | "Your basket is marked ready for checkout. Five different items are on your bill, one of each. Your current total is one thousand one hundred sixty rupees. Shall I read every item?" After about 10 seconds of quiet: "The solo demo is finished, so this call will end now. Thank you, and goodbye." The call ends. Nothing says paid. Speech or a key in that quiet keeps the call going. | ₹1,160 |

What you hear in step 2, in this order:

| What is scanned | What the call says | Total on the bill |
| --- | --- | --- |
|  | "This is a solo demo, and the cashier is simulated." | ₹0 |
|  | "Nothing is scanned yet. I will read each item as it is scanned." | ₹0 |
| Instant coffee | "Instant coffee, two hundred grams, two hundred forty rupees." | ₹240 |
| Rice | "Rice, five kilos, four hundred rupees." | ₹640 |
| Instant coffee | "Instant coffee again. Two packets now, four hundred eighty rupees." | ₹880 |
| Bread | "Bread, four hundred grams, one hundred rupees." | ₹980 |
| Tea | "Tea, two hundred fifty grams, one hundred sixty rupees." | ₹1,140 |
|  | "Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it." | ₹1,140 |
|  | "You can ask me anything about it, or say only totals, or stop reading." | ₹1,140 |

This takes between half a minute and a little over a minute. That is worked out from the number of words, and nobody has timed it on a phone. After the last line the call is quiet until you speak or press a key.

Every total is read from the register when it is said. A different total means that the register differs.

**With the default settings** (`PLAYBACK_TRACKER=fail-closed`) the "yes" in step 5 sends nothing, and the call says so. Say "no", and hear "Request cancelled. Nothing was sent." Then say "I'm finished": the review total is ₹1,140.

### Coffee, then the rice discount

This is the sequence of T17. Make a fresh call. The bill must go from ₹1,140 to ₹900 and ₹860.

1. Do steps 1 to 6 of the judge path. The total is **₹900**.
2. Say "Ask them to check the rice discount." You hear: "Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it."
3. Wait until the voice has stopped, count to three, and say "yes". You hear the two lines of step 5.
4. Wait. You hear: "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Then the last line of step 6. The total is **₹860**.
5. Say "I'm finished". You hear: "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" Stay quiet, and the call ends as in step 10.

An observer of T17 writes down the total heard at each step.

### Reverse order

Make a fresh call and do steps 1 and 2 of the judge path (**₹1,140**). Ask for the rice review, say "yes" and wait (**₹1,100**). Then do steps 3 to 6 (**₹860**), and say "I'm finished".

### If something goes differently

- **The call asks the question again after your "yes".** The "yes" came too early, had other words with it, or came after the call had said something else. Nothing was sent. Wait about three seconds after the voice has stopped, then say only "yes", or press 1. A 1 needs no such wait once the message has finished, unless you have just said something. Then you can hear "Nothing was sent yet. Let me ask again.", and the question once more: press 1 after that reading.
- **You hear "I did not catch that. Please say it again."** Say it again. This can happen to the first sentence after "demo", when the call cannot tell that you began it after the demo had started.
- **You hear a total and "You can ask me anything about it, or say only totals, or stop reading." before the tea.** A sound or a key held up the next scan. Wait for the tea and the total of one thousand one hundred forty rupees. That sentence does not come again.
- **You spoke while the bill was being read.** That is allowed. The call stops, answers, and then reads what you missed. To get the totals above, listen until the total first.
- **You are lost.** Say "What did I miss?", or press 0 for help or 7 to hear the last message again.
- **You want to cancel.** Say "no", or press 2, at any time during a readback. A readback that nobody answers is dropped after 45 seconds.
- **You said "I'm finished" too early.** Before the last scan the call says "The simulated cashier scans the rest first. Then you will hear the review total." While a request is open it says "A request is still open, so the review total cannot start yet. You can ask for its status."
- **The review does not begin.** Speech or a key within the 5 seconds starts them again. Be quiet, or press 9 to start it at once.
- **Somebody near you says a clear "yes" after the question.** It can count as yours. The cashier still decides.

### Unscripted questions worth trying

These show that the call is not a fixed script. They change nothing unless stated.

| Say | What to look for |
| --- | --- |
| "What is on my bill?" | The whole bill, then the total. |
| "How much is the bread?" then "And the whole line?" | Unit price and line price are told apart. |
| "Why are there two coffees?" Only right after the first total, before step 4. | A factual answer about the instant coffee. No request is drafted. |
| "What is the total?" or press 3 | The total from the register. |
| "Are there any discounts?" or press 5 | Discounts on the bill, and the store's offers that are not on it yet, named as offers. Unknown data is never spoken as none. |
| "What changed?" or press 4 | The last changes, up to three. In a solo demo each scan is one. |
| "Only totals", "stop reading", then "read every item", while items are scanned | The reading changes as asked. Back at every item, the call tells what has changed since, once. |
| "What did I miss?" | What of the bill was not told yet, or "Nothing is new on your bill.", then the total. |
| "When does the tea expire?" | "I don't have that information. Ask the cashier about the tea? Please say yes to send it, or no to cancel it." Say "no". |
| "I need a bag." | "Ask the cashier for a bag? Please say yes to send it, or no to cancel it." After a "yes" and the review: "The simulated cashier has seen your request. In this demo nobody acts on it." The bill stays the same. |
| "Remove the bread." Then say "no", or press 2, at the readback. | No request is sent. The bill is unchanged. |
| "Make the coffee two." Only right after the first total, before step 4. | The quantity is already two, so no card is sent. |
| Ask "What is the total?" while a readback is playing. | The total, then the request read again. Nothing is sent. |
| Cut in while a reply is speaking. | The reply stops. Your new speech is handled. |
| "Ask them to check the price of the tea." | After a "yes": "The cashier reviewed the price of tea and made no change. The unit price of tea is one hundred sixty rupees, for one box." |

If you confirm another change, your totals leave the paths above for that call. Call again for a fresh bill.

**Keypad only.** If speech is not working, 1 at the welcome starts the demo and the bill is read as before. 3 gives the total, `#` opens the menu for a request, a fresh 1 sends it, and 8 gives the review total. For one coffee press `#`, 1, 1, 1, `#`. An item to add and the cashier's help can be asked for only by speech. Every key is in the [keypad guide](keypad.md).

## 3. Staffed path

**Two people:** a cashier at a computer with a browser, and a caller with an ordinary phone. The cashier needs no knowledge of the page. Sit in a quiet room. Put the phone on speaker, so that the cashier can hear it, a little away from the computer. While the call waits for an answer the cashier says nothing: a clear "yes" from them can count as the caller's.

**Before the call**

- The page's address: ____________ (ask whoever runs the host; none is published yet).
- The number to call: ____________ (ask for it too; none is published yet).
- Have a bag ready, or pretend to.
- The cashier opens the page. The heading is "Hear My Cart register". On a wide screen the left column has Lane, Pairing and Catalog, the middle one Basket, Discounts and Total, and the right one Requests, Checkout and Earlier requests.
- The button that is most likely the next step is filled. On the first page that is **Load sample**. Do not use it for this run.
- Keep the page visible during the whole call: no other tab in front of it, and its window neither minimised nor covered. A browser may slow a hidden page so much that the call reports a connection problem.

### Main run

| Step | Cashier | Caller | What you should see and hear | Total |
| --- | --- | --- | --- | --- |
| 1 | Under Lane, click **Start empty**, not **Load sample**. Scan nothing. Give the caller the number. |  | A lane label appears. Basket says "The basket is empty." | ₹0 |
| 2 | Wait. Issue no code yet. | Dial, and listen to the welcome. Then say "code". | The welcome ends: "To try the demo, say demo. If you have a code from the cashier, say code." After "code": "Please say the six-digit code from the cashier." The phone now waits as long as you need. | ₹0 |
| 3 | Under Pairing, click **Issue code**. Read only the six digits to the caller, in one go, and say nothing else. | Listen to the cashier. | The code is on this page only. It is valid for 90 seconds, which must cover steps 4 and 5. A phone on speaker may take the digits from the cashier's voice. If it names the lane by itself, go on with step 5. | ₹0 |
| 4 |  | Say the six digits. | For example: "That is Lane 4821 at Hear My Cart Demo Store. Shall I connect you?" The number is the one in the lane label. | ₹0 |
| 5 | Say nothing. | Say "yes". | "Waiting for the cashier to accept." Under Pairing the page shows a pending caller. | ₹0 |
| 6 | Within 30 seconds click **Accept caller**. Then wait for the second sentence. | Listen. | "Connected." Then: "Nothing is scanned yet. I will read each item as it is scanned." | ₹0 |
| 7 | Under Catalog, click these five, one by one: **Scan Instant coffee, 200 g**, **Scan Rice, 5 kg**, **Scan Instant coffee, 200 g** again, **Scan Bread, 400 g**, **Scan Tea, 250 g**. Click the next one as the phone begins to read the one before. | Listen. Ask for nothing until the tea. | "Instant coffee, two hundred grams, two hundred forty rupees." "Rice, five kilos, four hundred rupees." "Instant coffee again. Two packets now, four hundred eighty rupees." "Bread, four hundred grams, one hundred rupees." "Tea, two hundred fifty grams, one hundred sixty rupees." | **₹1,140** |
| 8 | Do nothing until step 11. | **Interrupt:** while the phone reads the tea or the total, say "How many coffees?" | The phone stops and answers: "Instant coffee. Two packets are on the register." Then it says again what you cut off. Listen on until it has given the total of one thousand one hundred forty rupees. The offer on the rice and "You can ask me anything about it, or say only totals, or stop reading." follow it, unless they came with an earlier total. | ₹1,140 |
| 9 | Do nothing. | **In your own words,** ask for one instant coffee in place of two. Do not read a sentence from a page. | "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." If it does not understand you, say "Ask them to make the instant coffee one." | ₹1,140 |
| 10 | Do nothing, and say nothing. | Wait until the voice has stopped, count to three, and say "yes". | "Sending your request." A card appears under Requests: "Instant coffee, 200 g", marked "New request", with 2 and 1. Then: "Your request is on the cashier’s screen." Basket still shows two. | ₹1,140 |
| 11 | On the card, click **Change to 1**. Do not touch Basket: the click changes it. | Listen. | Basket shows one first. Then: "Your bill now shows one packet. Your current total is nine hundred rupees." | **₹900** |
| 12 | Say nothing. | Say "I need a bag." Wait until the voice has stopped, count to three, and say "yes". | "Ask the cashier for a bag? Please say yes to send it, or no to cancel it." After the "yes", the two lines of step 10. The new card has the title "A bag" and the buttons **Done**, **Check with shopper** and **Decline**. | ₹900 |
| 13 | Hand over the bag, or pretend to. Then click **Done** on the card. | Listen. | "The cashier marked your request as done." The bill has not changed. | ₹900 |
| 14 | Under Checkout, click **Ready for review**. | Listen to the end. Then say "no". | "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is nine hundred rupees. Shall I read every item?" After "no": "All right." A "yes" reads the whole bill. | ₹900 |
| 15 | When the phone is silent, click **End: complete the simulated checkout**. The page does not wait for the caller's answer, and a line that is cut off now is lost. | Listen. | "The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye." The call ends. Nothing says paid. | ₹900 |

Good to know:

- If the code runs out, or the phone says that pairing did not complete, the cashier clicks **Issue new code**. If the phone is back at the choices of the welcome, the caller says "code" again. Then go on from step 4 with the new digits.
- Items scanned faster than the phone speaks are told together, for example "Bread, one hundred rupees, and tea, one hundred sixty rupees." None is left out.
- If you stop scanning for about 2 seconds, the phone gives the total so far. The offer on the rice comes with the first total after the rice is scanned.
- "You can ask me anything about it, or say only totals, or stop reading." is said once in a call. If it came with an earlier total in step 7, or was cut off, it does not come again: go on with step 9 once you have heard the total of one thousand one hundred forty rupees.
- If the phone says "I did not catch that. Please say it again.", say it again. This can happen to the first sentence after "Connected."
- If the register takes more than 2 seconds after step 11, the caller hears "Approved. I’m waiting for the register."
- Keys do the same as the words: 2 for "code", the six digits, 1 for "yes" and 2 for "no". `*` clears the digits typed so far.

### Rice discount (optional)

After step 11 the caller says "Ask them to check the rice discount.", and "yes" after the readback. On the card the cashier clicks **Apply ₹40.00 Rice discount**. The caller hears: "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Steps 12 to 15 follow, with **₹860** as the total.

The reverse order works too: the rice review first (₹1,100), then the coffee (₹860).

### Manual-correction variant

Shows that the register, not the card, decides what is true. Run steps 1 to 10 first.

1. The cashier does not touch the card. In the Basket line of the instant coffee they type 1 and click **Set quantity**. The caller hears "Your bill already shows one.", and a moment later "Your current total is nine hundred rupees." The total is **₹900**, and the card's buttons are off.
2. The cashier tries **Change to 1** on the closed card. Nothing happens, and the total stays ₹900.

### Other cashier choices (optional)

| Cashier does | Caller hears | Notes |
| --- | --- | --- |
| **Check with shopper** | "The cashier would like to check the item with you." For a bag or other help: "The cashier would like to check with you." | The request stays open. Its 120 seconds go on. |
| **Decline** | "The cashier declined your request for instant coffee. Two packets are on the register." | The bill is unchanged. |
| **Ready for review** while a request is open | "Your basket cannot be marked ready yet, because your request for rice is still open. You can ask for its status." | Said once for a request. For a bag or other help no item is named: "because your request is still open." |
| Changes an item after Ready | "Your basket changed after it was marked ready, so the earlier review total no longer stands.", then the current total, then the change. | The basket is being scanned again. Click **Ready for review** again at the end. |
| Nothing for 120 seconds | "Your request for instant coffee expired before the cashier acted on it. You can make a new request." | The card's buttons are off. |

A caller can also send a request after Ready. End waits until it is settled.

To begin with a full bill, choose **Load sample** in step 1. The phone then reads the four items right after "Connected.", three in the first line, and then the total with the offer.

### Alerts variant (optional)

Alerts are for a caller who does not want every item read. Use a new lane and **Start empty**. The caller says "Stop reading." Scan instant coffee once (₹240): the call says nothing. The caller turns on repeat alerts by speech. Scan instant coffee again (₹480): the caller hears a short neutral note about the repeat.

### Pairing checks (optional)

| Try | Expected |
| --- | --- |
| A wrong code | Pairing does not complete. Nothing about any bill is said. |
| Three wrong codes | "That code was not accepted. Pairing is not available on this call.", then the choices of the welcome. After a spoken code the digits that the call heard come between the two sentences. |
| Wait over 90 seconds | The code is void. The page shows **Issue new code**. |
| Say "yes" to the lane, and do not accept for 30 seconds | The code is void, and the caller hears that pairing did not complete. |
| Say "no" to the lane | The link is not made. Nothing is disclosed. |

### Second lane in parallel

Needs a second caller and a second private browser session, for example another profile or a private window. Place the two windows so that neither covers the other.

1. In the second session click **Start empty**, then **Issue code**. The lane label and the code are different ones.
2. Pair the second phone with that code, and scan there. The first caller hears none of it.
3. Do different things on both lanes at once, for example the coffee on one and the rice review on the other. Each page shows only its own cards, and each caller hears only their own bill.
4. On one lane, under Checkout, click **Reset: cancel this basket and start a new one**. That lane starts again, and its call ends. This is not a finished checkout, and the call does not say that it is. The other lane is untouched.

Cross-lane isolation tests are defined in [TEST_PLAN.md](TEST_PLAN.md) (T01).

## 4. Local demo without a phone

**This is not a real call.** There is no telephone line, no Twilio and no real speech. Say so on screen and aloud whenever it is shown. A typed call runs on the local server, in the same call session as a phone call, with the same dialog logic, register and cashier console.

**It proves nothing about a live call.** In a typed call the terminal tells the server when it has shown a line to its end. On a phone call the server has to judge that from the platform's events, and by default it does not.

| Item | Detail |
| --- | --- |
| Server and console | `npm run dev:mock`. It needs no secrets and uses a mock language model. The console is the page at the address that Vite prints: http://localhost:5173, or another port if that one is in use. |
| Typed caller | `npm run dev:caller`, in a second terminal while the server runs. A sentence on its own line is speech. A line that starts with `/` presses keys. The [README's Quickstart](../README.md#quickstart) has the details. |
| Not available in production | The typed caller and debug routes are development only. A production build refuses the mock model. |

Three rules for typing:

- **Listen first.** Type nothing until the bill and its total of ₹1,140 have been shown, and then nothing new for about three seconds. The last line, "You can ask me anything about it, or say only totals, or stop reading.", is said once in a call. If it came with an earlier total, do not wait for it.
- **To send a request** type `/1` once the whole readback is on the screen. `(more)` at the end of a sentence means that more is to come. You can type `yes` in its place: count to four after the readback, then type it and press Enter. If either comes too early, nothing is sent, and the call says so.
- **If the call says "I did not catch that. Please say it again."**, type the sentence again.

`/1` and `/2` at the welcome stand for `demo` and `code`, `/1` at the lane question for `yes`, and `/8` for `I'm finished`.

### Solo run by typing

Run `npm run dev:mock` in one terminal and `npm run dev:caller` in a second one. No browser is needed.

| Step | Type | What the call says | Total |
| --- | --- | --- | --- |
| 1 | `demo` after the welcome. Then nothing for about 25 seconds, worked out from the speed of the terminal, and three seconds more | "This is a solo demo, and the cashier is simulated." Then the scans, the total and the last line, in the words of the list in section 2. | ₹0, then ₹1,140 |
| 2 | `How many coffees?` | "Instant coffee. Two packets are on the register." | ₹1,140 |
| 3 | `Ask them to make it one.` | "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." | ₹1,140 |
| 4 | `/1`, or `yes` after a count of four | "Sending your request." Then: "The simulated cashier received your request and is checking it." | ₹1,140 |
| 5 | Nothing, or `/9` to start the review at once | "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." | ₹900 |
| 6 | `Add a filter coffee.` | "Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? Please say yes to send it, or no to cancel it." | ₹900 |
| 7 | As in steps 4 and 5 | "Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand one hundred sixty rupees." | ₹1,160 |
| 8 | `I'm finished` | The review total, as in step 10 of the judge path. | ₹1,160 |
| 9 | Nothing | After about 10 seconds the call says "The solo demo is finished, so this call will end now. Thank you, and goodbye." and ends. | ₹1,160 |

For the path of T17 type `Ask them to check the rice discount.` in step 6. The total is then ₹860. For the reverse order type that sentence right after the total (₹1,100), and then the two coffee sentences (₹860).

### Staffed run by typing

Keep the register page visible: the call says that a card is on the cashier's screen only after the page has shown it.

| Step | On the register page | In the second terminal | What follows | Total |
| --- | --- | --- | --- | --- |
| 1 | Click **Start empty**, then **Issue code**. |  | A lane label and six digits, valid for 90 seconds. | ₹0 |
| 2 |  | `npm run dev:caller`, then `code` | The welcome. Then: "Please say the six-digit code from the cashier." | ₹0 |
| 3 |  | `/` and the six digits | The lane and the store, then "Shall I connect you?" | ₹0 |
| 4 |  | `/1` | "Waiting for the cashier to accept." | ₹0 |
| 5 | Click **Accept caller** within 30 seconds. Then scan as in step 7 of section 3. |  | "Connected." and "Nothing is scanned yet. I will read each item as it is scanned." Then each item, the total with the offer, and the last line. If you stop scanning for about 2 seconds before the tea, the offer and the last line can come with an earlier total, and then not again. | ₹1,140 |
| 6 |  | `How many coffees?` | "Instant coffee. Two packets are on the register." | ₹1,140 |
| 7 |  | `Ask them to make it one.` | The coffee readback. | ₹1,140 |
| 8 |  | `/1`, or `yes` after a count of four | "Sending your request." A card appears. Then: "Your request is on the cashier’s screen." | ₹1,140 |
| 9 | Click **Change to 1**. |  | "Your bill now shows one packet. Your current total is nine hundred rupees." | ₹900 |
| 10 |  | `I need a bag.`, then `/1` or `yes` as in step 8 | "Ask the cashier for a bag? Please say yes to send it, or no to cancel it." Then the two lines of step 8, and the card "A bag". | ₹900 |
| 11 | Click **Done**. |  | "The cashier marked your request as done." | ₹900 |
| 12 | Click **Ready for review**, and later **End: complete the simulated checkout**. |  | The review total and the closing words of section 3. The call ends and the command exits. | ₹900 |

For the rice discount type `Ask them to check the rice discount.` after step 9, and click **Apply ₹40.00 Rice discount** (₹860).

**Limit on codes.** All typed calls of a server together can enter five codes in 10 minutes (the default), and a correct code counts too. After that the call says "Too many codes have been tried. Please try again later." Wait, or start the server again, which ends every lane.

### What the mock provider does not take

The mock provider follows keyword rules, so it does not take every sentence that the live model is meant to take. In the staffed run, use the sentence of step 7 and not your own words.

- "And the whole line?" and "Why are there two coffees?" get "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.", and from the second time in a row "I can't help with that. Press 0 for help."
- "Turn on alerts." and "Watch the rice." get the same answer, so neither can be shown here. "Only totals.", "Stop reading.", "Read every item." and "What did I miss?" need no provider and can be shown.
- "Ask them to make it one." needs an item to refer to. As the first sentence of a call it gets "Which item do you mean?"
- "How much is the bread?" gets the line price. "What is the unit price of the bread?" gets the unit price.

### Other ways to run it

- **A card without a caller.** A development-only route, `POST /api/dev/lanes/:lane/requests`, puts a request card on a lane in place of a caller's confirmed request. `:lane` is the lane label, URL-encoded. The JSON body for one instant coffee is `{"sku":"COF-I","proposal":{"kind":"setQuantity","quantity":1}}`, and for the rice discount review `{"sku":"RIC","proposal":{"kind":"discountReview"}}`. With no call on the lane, nobody hears the outcome. The route refuses (403) a request from another address, one with a forwarding header, and one whose `Host` is not a loopback name. It cannot tell a forward that adds no header and keeps a loopback `Host`, so do not expose the development server. The route does not exist in production.
- **The browser tests**, `npm run test:e2e -- tests/e2e/staffed`. A scripted caller pairs with the console in a browser, sends the coffee and the rice request and hears the outcomes. They stop before Ready and End.
- **The typed caller in tests**, `npm test -- tests/integration/typed-caller`. The terminal's own program runs against the whole server, with a cashier on the real register socket.
- **The solo demo in tests**, `npm test -- tests/integration/solo`. A scripted caller goes through the requests of section 2.

Rules for showing it:

- Label every screen recording: "Local mock mode. Not a real call."
- Never put it in a real-call section of the video, and never describe it as live.
- Mock results are not evidence for live tests such as T17.

## 5. What can be shown after each stage of the build

Stages are in build order. Only the last one is a phone call.

| Stage | What can be shown | How | What it is not |
| --- | --- | --- | --- |
| Workspace | The project starts with no secrets. The sample fixture loads. | `npm run dev:mock`, the health endpoint, lint, type check and tests. | A call or a register. |
| Voice and model adapters | The signed Twilio webhook and socket, the model adapter, a mock caller. A request with a wrong signature is rejected. | `npm test -- tests/integration/voice`. With a number and a host, the keypad test flow (`VOICE_FLOW=probe`). Seven live calls from 28 to 30 December 2026 ran it. It sends nothing. | The conversation. |
| Register and request logic | The totals ₹1,140, ₹900, ₹860, and ₹1,100 in the reverse order. Stale and manual edits. | The domain tests. | A screen or a phone. |
| Cashier console | Lanes, scans, quantities, discounts, pairing, request cards, keyboard use. | Open the page and use it, also with the keyboard alone. The browser tests. | A caller. No check with a screen reader has been made. |
| Shopper conversation | The bill read aloud as it is scanned, questions, readbacks, consent, pause, the keypad. | The typed runs of section 4. An early `/1`, an early `yes` and a "no" send nothing. For alerts, which the mock model does not understand, `npm test -- tests/integration/voice/conversation`. | Real speech or a live model. |
| Staffed flow | Pairing, every outcome of a request, two lanes. | The staffed run of section 4. Try **Decline**, and 6 and then 1 to withdraw. Tests in `tests/e2e/staffed` and `tests/integration/staffed`. | A phone call. |
| Solo mode | The judge path with the simulated cashier, in each order. | The solo run of section 4. Tests in `tests/integration/solo`. | A phone call. |
| Release candidate | The whole product on a host: real number, real model. | Sections 2 and 3, and the checklist of section 6. | Reached once, with build `6221566`, on two calls on 31 December 2026. They are not a pass of T17 ([the record](evidence/T17-demo-calls-31-december.md)). The present build has not been run on a host. |

**What the two calls settled.** The solo demo can be chosen by speech. At a staffed checkout the code can be spoken, and so can the yes to the lane. A plain spoken "yes" can send a request, in a solo demo and at a staffed checkout. Each of the six requests was followed by its outcome.

**What no phone call has shown yet.**

- Any key pressed in the conversation, so also a 1 that sends a request.
- A withdrawal, or a "no" to a readback.
- A "yes" that came too early and was refused.
- Pause, an interruption, or a second phone, with the conversation.
- The totals at each step. Nobody wrote them down.
- Everything built after `6221566`: the bill read aloud as it is scanned, the scans of the solo demo one by one, lists, counts, offers and what-if questions, several tasks in one sentence, an item added, the cashier's help, and the offer to ask the cashier.

## 6. Rehearsal checklist

Run this before any recording or live demo. Tick an item only when you have seen it happen, and write down what you saw. Evidence rules are in [TEST_PLAN.md](TEST_PLAN.md).

**Before the call**

- [ ] The release you will show is deployed, and you have noted its reference. Nobody restarts the service after the last rehearsal: a restart ends every session.
- [ ] The start-up line of the log shows `voiceFlow` as `full` and `playbackTracker` as `event`. With the default tracker no request can be sent.
- [ ] The health endpoint answers. This alone does not prove that calls work.
- [ ] A call from a phone outside your network connects to the number you will show. The live model is in use.
- [ ] Balances and spend limits for telephony and the model cover the session.
- [ ] Notifications are off. The browser shows no saved logins, tokens, keys or personal numbers.

**Solo path**

- [ ] Say "demo" and then nothing. Every item is heard once, coffee the second time as "Instant coffee again. Two packets now", then ₹1,140. Write down how long it takes and what was hard to follow.
- [ ] The judge path: ₹1,140, ₹900, ₹1,160.
- [ ] Coffee, then rice: ₹1,140, ₹900, ₹860. Reverse order: ₹1,140, ₹1,100, ₹860.
- [ ] Ask at least two questions that are not in the script.
- [ ] Speak while an item is read. The call stops and answers, and the item is read again.
- [ ] Make the coffee change with the keypad alone.
- [ ] Two calls at once do not affect each other.

**Staffed path**

- [ ] The main run, steps 1 to 15, with a cashier who has only section 3 to go by.
- [ ] The cashier scans slowly, then several items quickly. Every item is heard once, and the total matches the screen.
- [ ] The cashier scans an item while a readback waits. It is heard only after the answer.
- [ ] The caller never hears "on the cashier's screen" before the card is shown. The basket shows one before the caller hears it.
- [ ] The card appears and takes no keyboard focus. The page works without sound: the chime is optional.
- [ ] The manual-correction variant, a wrong code, and a second lane.

**Not yet seen on a phone** (details in [TRD.md](TRD.md) and [TEST_PLAN.md](TEST_PLAN.md))

- [ ] A fresh 1 after a readback sends exactly one card. A 1 during the readback sends none.
- [ ] A "yes" during the readback sends none, and the question comes again. Note whether a "yes" straight after the message is taken or asked for again.
- [ ] A "no" cancels. A sent request can be withdrawn.
- [ ] `*` pauses speech, and the bill is still read. A second `*` resumes it.

**Recording**

- [ ] The phone's audio is audible. Captions match what is said.
- [ ] Codes, keys, tokens, personal numbers and notifications cannot be seen or heard.
- [ ] Every cut and speed-up is labelled. No result is cut, reordered or recorded again to look better.
- [ ] Run the whole script once with the caller not looking at a screen.
- [ ] The final cut is under three minutes.

## 7. Fallbacks

A result is never faked. Do not type a total, edit the register to match a spoken line, or present a mock as a call. If a step cannot be shown live, say so and show what is real.

| Failure | What the product does | What the presenter does |
| --- | --- | --- |
| Telephony outage | No call connects. The console and health endpoint may still work. | Check the telephony provider's status and the number. Say that calls are unavailable. Show section 4, labelled "Not a real call". Show earlier footage of a real call only if it exists, labelled with its date. |
| Language-model timeout or outage | The caller hears "Sorry, I didn't catch that. Please say it again." From the second failure in a row on, the call names the keypad. The reading of the bill, keys, totals, request status, alerts and confirmations do not use the model. | Say that the model is slow or unavailable. Let the bill be read. Use 3 for the total, 6 for the status and `#` for a request. Do not rephrase again and again to hide the fault. |
| Service restart during a call | Every session ends, and nothing carries over. The caller is told to call again and ask the cashier for a new code, if a running server answers the platform's callback. | Say that the session ended. Hang up. The cashier opens a new lane and issues a new code. Call again. |
| Noisy line or misrecognition | Unclear speech gets a question back. After two in a row the keypad menu is offered. Every request is read back in full, so a mishearing is caught. | Say it again, more slowly, or move somewhere quieter. Say "no" or press 2 to a wrong readback. |
| Cashier console disconnect | The console reconnects and gets the current state and open cards again. After about 15 seconds without a signal the caller gets no current total until it is back. A card not seen within 5 seconds is reported to the caller as not yet confirmed. | Reload the page. Check that the card is there once. If the request expired, make a new one. If the service restarted, open a new lane first. |
| A "yes" or a 1 does not register | Nothing is sent. The call says so and asks again. The readback is dropped after 45 seconds. | Wait about three seconds after the voice has stopped. Say only "yes", or press 1 once. If nothing happens, press 7 to hear the readback again, then 1. If it still fails, say so and move to section 4. |

After an approval, "Approved. I’m waiting for the register." means that the register has not changed yet. After 10 seconds without a verified change, the caller hears "I can’t confirm the change yet. Please check with the cashier." Do not click the card again. Check the register total and wait for the result.

## 8. Judging criteria evidence map

Only claim evidence for steps that were actually run and observed.

| Criterion | What in the demo evidences it | Where |
| --- | --- | --- |
| Baseline pass: theme fit and use of the required tools | A voice AI agent on a real phone number, using Twilio ConversationRelay for speech and a language model for interpretation. | Sections 2 and 3. Video shots 1 to 5. |
| Technology | One call shows register events that are spoken as they happen, language-model interpretation, an interruption, a consent gate that takes only a clear yes or a fresh keypress after the readback, and a register event that triggers a correction. | Section 3, steps 7 to 11. Signature tests are in [TEST_PLAN.md](TEST_PLAN.md) (T15), shown only if they have been run. |
| Design | A shopper hears the whole bill without asking, and completes the task without looking at a screen. Short answers, speech for every step, keys named when speech fails or the caller asks. | Section 2. Section 7, rows for noise and model failure. |
| Impact | The bill heard as it is scanned, a requested correction and the recorded result: "Your bill now shows one packet." That this helps blind and low-vision shoppers at a staffed checkout is stated as a hypothesis. Feedback is reported only if participants took part. | Video shots 3 to 6. Section 11. |
| Innovation | The shopper does not have to ask the cashier what is being billed. They choose how much to hear, ask for a change, and follow its actual outcome. | Section 3, steps 7 to 11 and the manual-correction variant. |
| Presentation | A video under three minutes, a solo path for anyone with a phone, access without sign-in, accurate captions, and a clear label that the data is synthetic. | Sections 2 and 9. |

## 9. Video outline

Rules:

- Under three minutes. This outline comes to 2 minutes 47 seconds, worked out from two calls and not timed, so every shot can stay in.
- A real phone call from the first second. The lane is empty when the call connects.
- One interruption, one natural follow-up and the correction stay in.
- Synthetic data and simulated register labelled on screen. Every cut and every speed-up is labelled on screen.
- Say who benefits and how Twilio and the language model make it work. State the limits. Shot 10 does both.
- Accurate English captions. Audible phone audio.
- Hide pairing codes, secret keys, tokens, personal numbers and notifications. The published demo number may be shown.
- Original or permitted visuals and speech. No music or logos you have no right to use.
- Publish as public. Check playback, captions and length from a signed-out browser.

**The script**

| Shot | Time | On screen | The call says | People say |
| --- | --- | --- | --- | --- |
| 1. The call starts | 0:00 to 0:13 | A phone dials. Beside it the register page with an empty lane. Label: "Real phone call. Synthetic data. Simulated register." | The welcome, whole. |  |
| 2. Connecting | 0:13 to 0:23 | The cashier clicks **Accept caller**. Label on the cut: "Shortened: code and lane check". | "Please say the six-digit code from the cashier." Cut. "Connected." "Nothing is scanned yet. I will read each item as it is scanned." | Caller: "Code." |
| 3. The bill, without asking | 0:23 to 0:35 | The cashier scans four times, the instant coffee twice. The bill and its total grow. The caller only listens. | "Instant coffee, two hundred grams, two hundred forty rupees." "Rice, five kilos, four hundred rupees." "Instant coffee again. Two packets now, four hundred eighty rupees." "Bread, four hundred grams, one hundred rupees." |  |
| 4. The interruption, and the total | 0:35 to 0:59 | The cashier scans the tea. The caller speaks over it, and the call stops. The page shows ₹1,140.00. | "Tea, two hundred fifty …" It stops. "Instant coffee. Two packets are on the register." "Tea, two hundred fifty grams, one hundred sixty rupees." "Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it." "You can ask me anything about it, or say only totals, or stop reading." | Caller: "How many coffees?" |
| 5. The follow-up | 0:59 to 1:18 | The caller, not looking at a screen. The card appears at the end. | "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." "Sending your request." "Your request is on the cashier’s screen." | Caller: "Ask them to make the instant coffee one." Later: "Yes." |
| 6. The correction | 1:18 to 1:27 | The card, and two packets still on the bill. The cashier clicks **Change to 1**. The bill changes to one and ₹900.00 before the phone says so. | "Your bill now shows one packet. Your current total is nine hundred rupees." |  |
| 7. The rice discount | 1:27 to 1:53 | The card. The cashier clicks **Apply ₹40.00 Rice discount**. The page shows ₹860.00. | "Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it." The two lines after a yes. "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." | Caller: "Ask them to check the rice discount." Later: "Yes." |
| 8. A request of another kind | 1:53 to 2:13 | The card "A bag". The cashier hands over a bag and clicks **Done**. | "Ask the cashier for a bag? Please say yes to send it, or no to cancel it." The two lines after a yes. "The cashier marked your request as done." | Caller: "I need a bag." Later: "Yes." |
| 9. Ready and end | 2:13 to 2:28 | The cashier clicks **Ready for review**, then **End: complete the simulated checkout**. | "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" "The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye." |  |
| 10. Who and how | 2:28 to 2:42 | One drawing: phone, Twilio, server, register. Label with the limits: "Simulated register and store. English only. No payment. Not yet tried with shoppers." Change the last one if that changes. |  | Voice-over: "Hear My Cart is for blind and low-vision shoppers. Twilio turns speech into text and back. A language model works out what the shopper asks. Every price and total comes from the register, and the cashier decides." |
| 11. Try it | 2:42 to 2:47 | A card: "Call, say demo, and listen.", with the number once one is published. "Synthetic demo. No real store, no real payment." |  |  |

**Shots 3 and 4.** Scan without a long pause. If you stop for about 2 seconds, the call gives the total so far, and the offer on the rice and "You can ask me anything about it, or say only totals, or stop reading." can come with it. They are then missing from shot 4. Go on with shot 5 once you have heard the total of one thousand one hundred forty rupees.

**How the times were worked out.** They are not timed. The call is taken to speak about four words a second, a pace worked out from the two calls of 31 December 2026, and people three. A single word of a person counts as half a second. The welcome, a readback of an item, the two lines after a "yes" and an outcome have a length from the range seen on those calls. The pauses are allowances, not measurements: 2 seconds before the reply to a sentence and before the total, 3 before a "yes" and 1 after it, 1.5 of quiet between the answer to an interruption and the line that was cut off, half a second between two lines, and 1.5 for dialling or for a click and what follows. Shots 6, 8 and 10 hold the picture for 3 seconds, 1 second and 1 second more, and shot 11 stands for 5. Each shot is rounded up to a whole second.

| Shot | Words: call | Words: people | Seconds of speech: call | Seconds of speech: people | Seconds of pauses and clicks | Sum | Rounded up |
| --- | --: | --: | --: | --: | --: | --: | --: |
| 1 | 44 | 0 | 11.5 | 0 | 1.5 | 13.0 | 13 |
| 2 | 22 | 1 | 5.5 | 0.5 | 4.0 | 10.0 | 10 |
| 3 | 32 | 0 | 8.0 | 0 | 3.5 | 11.5 | 12 |
| 4 | 67 | 3 | 16.8 | 1.0 | 6.0 | 23.8 | 24 |
| 5 | 35 | 9 | 9.4 | 3.2 | 6.0 | 18.6 | 19 |
| 6 | 13 | 0 | 3.6 | 0 | 4.5 | 8.1 | 9 |
| 7 | 54 | 8 | 14.8 | 2.8 | 7.5 | 25.1 | 26 |
| 8 | 34 | 5 | 9.0 | 1.8 | 8.5 | 19.3 | 20 |
| 9 | 47 | 0 | 11.8 | 0 | 3.0 | 14.8 | 15 |
| 10 | 0 | 37 | 0 | 12.3 | 1.0 | 13.3 | 14 |
| 11 | 0 | 0 | 0 | 0 | 5.0 | 5.0 | 5 |
| **All** | **348** | **63** |  |  |  |  | **167, or 2:47** |

**If it runs over,** leave out in this order, and say nothing of what was left out as if it had been shown:

1. The rice discount, shot 7: 2:21. The total in shot 9 is then nine hundred rupees.
2. The request of another kind, shot 8: 2:01.

**What never goes:** the bill heard without asking (shots 3 and 4), the correction (shots 5 and 6), and the register changing before the phone says so (shot 6).

## 10. Claims the demo must not make

The demo, the video and the written materials must not claim:

- A retailer partnership, pilot or deployment.
- An accessibility endorsement or certification, or that blind or low-vision people approved it.
- Verified payment, or any payment at all. Never say "paid". The demo ends at a review total.
- Savings data, or that the discount saves real money. The ₹40 offer is synthetic.
- Tests that did not happen. Do not cite a test, a participant session, a screen-reader check or a response time unless it was run and recorded.
- That something works on a phone because it worked on the two calls of 31 December 2026, when it was built after them.

Also do not:

- Describe a mock or typed run as a real call.
- Say the register is a real till, or that prices are a real store's.
- Say a change happened before the register shows it.
- Give response-time figures without the sample size, median and slowest from recorded runs.

## 11. Open points

1. The bill read aloud as it is scanned, and everything else built after `6221566`, has not been heard on a phone ([section 5](#5-what-can-be-shown-after-each-stage-of-the-build)). Whether the lines are easy to follow at a checkout is not known.
2. On the two calls of 31 December 2026 the platform reported the end of the question by itself in all six readbacks, as worked out from the times in the log, and a plain "yes" was taken each time. Six of six is an observation, not a promise. When the report does not come, the time of a "yes" runs from the end of the whole message ([TRD.md](TRD.md), sections 9.1 and 20).
3. A request can be sent by phone only with `PLAYBACK_TRACKER=event`. It is not the default.
4. The present reply form of the language model has been tried on a live model with typed text only, on 2 January 2027. "Add a filter coffee." and "I need a bag." were read as expected. The prompt has changed since and has not been tried on a live model ([TRD.md](TRD.md#114-model-choice), section 11.4).
5. Whether a Twilio trial account can use ConversationRelay, and the maximum call duration, are unverified.
6. How the phone audio is captured for the video, and which captioning tool is used.
7. No participant feedback exists yet.
8. The times in section 9 are worked out. Correct them against the first full recording.
