# Hear My Cart feature specification

> Status: this document describes the system as it is built. Nine live phone calls have been made. Seven, from 28 to 30 December 2026, ran the keypad test flow (`VOICE_FLOW=probe`), which sends nothing. Two, on 31 December 2026, ran the conversation with build `6221566` ([record](evidence/T17-demo-calls-31-december.md)). What was built after that, such as the bill read aloud as it is scanned, has been tested with scripted and typed callers only. The acceptance criteria are conditions to meet, not test results.

This document states what Hear My Cart does for the people who use it. Related documents:

- [TRD.md](TRD.md): architecture, data model, interfaces, security controls, configuration and deployment.
- [TEST_PLAN.md](TEST_PLAN.md): the definitions of tests T01 to T18 and how each is verified.
- [EDGE_CASES.md](EDGE_CASES.md): the edge-case catalogue.
- [DEMO_PLAN.md](DEMO_PLAN.md): demo scripts and fallbacks.

## 1. Outcome and scope

### Who it is for

- A blind or low-vision shopper at a staffed grocery checkout, using an ordinary phone.
- The cashier at that checkout, using the register.
- A hackathon judge calling alone with only a phone.

### Outcome

First of all, the shopper knows the bill without having to ask, as a sighted shopper sees it on the screen: which items and how many, their prices, the discounts and the total, while the cashier scans. With an ordinary phone the shopper can:

- hear each item, each change, each discount and the total as the register shows them;
- ask about any of it;
- request a correction, ask for an item of the store to be added, or ask for the cashier's help;
- hear whether the bill actually changed.

The cashier keeps scanning and approves the exact change from the register. The shopper needs no app, visual code, account or browser.

### Core test

1. Hear, without asking, that two packets of coffee are on the bill.
2. Request one.
3. Receive an acknowledgement while the quantity is still two.
4. Hear that it became one after the cashier acts.
5. Ask about the rice discount.
6. Hear the final register total.
7. Complete the same sequence as a judge calling alone (solo mode).

### P0 release scope

| Area | In scope |
|---|---|
| Store and data | One fictional store, English, INR, whole-unit packaged goods, tax-inclusive fixed prices, item discounts |
| Sessions | One active call per basket, one open request at a time, multiple isolated baskets |
| Delivered parts | A real Twilio phone number, a live language model, a React register simulator, solo mode, local mock adapters |

Every feature in this document is P0 unless it is listed in [section 9](#9-optional-features-p1).

### Real and simulated

| Part | Real or simulated |
|---|---|
| Phone call | Real. An ordinary call to a Twilio number, connected through ConversationRelay. |
| Speech recognition and speech synthesis | Real, through the speech providers configured for the call. |
| Language model | Real on hosted calls. A fake intent provider is used only in local mock mode and tests. |
| Store, products, prices and discounts | Simulated. One fictional store with synthetic data from [../fixtures/basket.json](../fixtures/basket.json). |
| Register | Simulated. A web register simulator, not a point-of-sale system. |
| Cashier | A real person in staffed mode. A backend simulated cashier in solo mode. |
| Checkout | Simulated. The call ends before payment. Nothing is paid. |

This table says what each part is on a phone call. With the default settings no phone call can send a request to a cashier. With `PLAYBACK_TRACKER=event` one can, and two live calls with build `6221566` have ([section 6.5](#65-confirmation-discipline)). Requests are also sent in tests and, in local mode, by the typed caller of [section 3.3](#33-local-development) and by a development route that puts a request card on a lane ([DEMO_PLAN.md](DEMO_PLAN.md#other-ways-to-run-it)).

The price rules apply to this demo only. They are not a general model of real retail pricing.

## 2. Actors and authority

| Actor | Can do | Cannot do |
|---|---|---|
| Shopper | Hear and query their own bill; say how much of it is read aloud; set alerts; prepare requests and confirm them with a clear spoken yes or by keypad; withdraw a request that is not yet approved | Change the register; approve prices; pay; access another basket |
| Cashier | Edit the synthetic bill; review, decline or apply an exact change; mark the basket ready; end the session | Mark a change verified without a matching register update |
| AI (the language model) | Interpret spoken requests, context and preferences; propose a structured intent | State facts on its own; write to the bill; confirm a request; choose a session; send any action to a cashier |
| Application | Validate; authorise; query the current register; route confirmed cards; compare the resulting state; speak templated facts | Infer a shelf price, product eligibility, a shopper's purchases or a separate payment-terminal amount |
| Simulated cashier | Exercise the same cashier rules in an isolated solo demo | Operate in staffed mode; access another caller's data |

Consequences of this table:

- Every fact the caller hears is a fixed template filled from the current register state. Model text is never streamed to the caller.
- The reading of the bill, exact keys, totals, request status, alert events and all confirmations work without the language model.
- Only the cashier, or the simulated cashier in solo mode, can approve, decline, apply or close a request. Voice input cannot.
- Authority comes from the authenticated channel. A role, lane or price claimed by a browser is never trusted.
- The simulated cashier uses the same approval and commit path as a human cashier. It cannot bypass authorisation.

## 3. Journeys

### 3.1 Staffed checkout with a real call

On a phone call with the default settings, this journey stops at step 10: the readback is heard, and step 11 sends nothing ([section 6.5](#65-confirmation-discipline)). With `PLAYBACK_TRACKER=event` step 11 sends the request. The typed caller can follow all of it.

1. The cashier opens the demo register. It allocates one private lane for that browser.
2. The cashier creates a synthetic basket and chooses Start empty or Load sample.
3. The cashier offers to read the published demo phone number and a one-time pairing code aloud. The code is shown only on this cashier's register. The shopper can save the number for future use.
4. The shopper calls. The welcome identifies the AI and the store simulation, asks the caller to avoid personal or payment details, and asks for a choice: “demo” for a solo demo, or “code” for a staffed checkout. No items are disclosed before pairing.
5. The shopper says “code” or presses 2, then says the six-digit code or types it on the keypad.
6. The call reads the store and lane back and asks whether to connect. The shopper says yes or presses 1 to connect, or says no or presses 2 to reject.
7. The register shows a pending caller. The cashier accepts it on the matching lane. The link goes live only after both confirmations. Refusal, timeout or failed pairing reveals nothing.
8. The call says “Connected.” and reads what is already on the bill, three items to a line, then the total. On an empty bill it says “Nothing is scanned yet. I will read each item as it is scanned.” As the cashier goes on, it reads each scan, change, removal and discount, and the new total after a pause. Once, after the first total, it says “You can ask me anything about it, or say only totals, or stop reading.” A shopper who has turned the reading down can turn on repeat and discount alerts, or follow one item.
9. The shopper asks “How many coffees?” and hears the quantity on the register.
10. The shopper says “Ask them to make it one.” The call reads back the exact item, unit and change, and says how to answer.
11. The shopper waits until the call has finished speaking and says “yes”, or presses 1. Only this confirmation sends the request.
12. The cashier sees a persistent card without losing keyboard focus. The caller hears “Sending your request.” and then, once the register confirms it rendered the card, “Your request is on the cashier’s screen.”
13. The cashier chooses Change to 1, Check with shopper or Decline.
14. Only a matching register update produces “Your bill now shows one.” The correction is announced even if the shopper has turned the reading and all alerts off.
15. The cashier marks the basket Ready. The call says how many items are on the bill, what was taken off it and the review total, and asks “Shall I read every item?” A yes reads the whole bill.
16. If the cashier edits a ready basket, it returns to scanning, the previous review total is withdrawn, and the update is announced.
17. The cashier presses End. The call speaks closing words and then ends, before payment. The call never says paid or payment verified.

### 3.2 Solo judge, phone only

There is no sign-in, pairing, second player or website. On a phone call with the default settings, this journey stops at the readback of step 4, as in section 3.1. The typed caller can follow all of it.

1. The judge calls and says “demo”, or presses 1, at the welcome.
2. An empty basket starts for this call only. The call says “This is a solo demo, and the cashier is simulated.” and “Nothing is scanned yet. I will read each item as it is scanned.” The simulated cashier scans instant coffee, rice, instant coffee again, bread and tea, one by one. The call reads each, then the total of ₹1,140. The judge has to do nothing for this.
3. The judge asks about coffee and hears that two packets are on the register.
4. The judge asks for one. The call reads the request back. The judge waits until the call has finished speaking and says “yes”, or presses 1.
5. The call says “The simulated cashier received your request and is checking it.”
6. The judge waits. About 5 seconds later the simulated cashier approves by itself, through the normal approval and commit path. The call reports the verified result with the new total, ₹900.
7. The call says “Ask about another item, or say, I'm finished.” While speech is paused it says “Speech is paused. Press star to resume, or 8 for the review total.” instead.
8. The judge requests a rice discount review, says yes or presses 1 after the readback as in step 4, hears the receipt line and waits. The simulated cashier applies the ₹40 offer if it is eligible and not already present. The total becomes ₹860.
9. The judge says “I'm finished”, or presses 8. The synthetic checkout is marked ready, and the review total is read with the offer to read every item.
10. The call ends after about 10 seconds of quiet.

The expected path is: say “demo”, listen to the scans and the total, ask about coffee, request one, say “yes”, wait for the outcome, request a rice discount review, say “yes”, wait for the outcome, say “I'm finished”. Each step of this path can be done by speech. On a phone call a spoken “yes” has sent requests, on two calls with build `6221566`; a 1 has not yet ([TRD.md](TRD.md), section 20). 1 at the welcome and after each readback, 9 for the review at once and 8 for the review total work too. Wait until the call has finished speaking before answering, and say a plain “yes”. A “yes” said over the readback, or one that comes so soon that it may have been begun too early, sends nothing, and the question is read again. That can also happen to one said straight after the readback ([section 6.5](#65-confirmation-discipline)). In a typed call, count to four after the readback before you begin to type a “yes” ([DEMO_PLAN.md](DEMO_PLAN.md)). A 1 pressed before the readback has finished is discarded; after it, a 1 needs no such wait.

Unscripted questions, clarification, declines and corrections are supported. Solo rules are in [F06](#f06-request-outcomes).

### 3.3 Local development

1. A developer starts local mock mode. It needs no secrets.
2. The developer opens the register in a browser and creates a lane.
3. A development-only typed caller and keypad simulator stands in for the phone. It drives the same orchestrator, register projections and cashier screen as a real call.
4. Tests use a fake intent provider and a deterministic fake clock.
5. Production never exposes debug endpoints, never presents a mocked call as a real one, and refuses to start with mock providers or missing secrets.

Commands and configuration are in [TRD.md](TRD.md).

## 4. Demo data

### Catalog

The data comes from [../fixtures/basket.json](../fixtures/basket.json). Item names carry sizes and units. Every catalog item has a variant; the demo uses the single variant `std`.

| SKU | Product | Unit price | Paise | Starting quantity in the sample basket |
|---|---|---:|---:|---:|
| COF-I | Instant coffee, 200 g packet | ₹240 | 24000 | 2 |
| RIC | Rice, 5 kg bag | ₹400 | 40000 | 1 |
| BRD | Bread, 400 g loaf | ₹100 | 10000 | 1 |
| TEA | Tea, 250 g box | ₹160 | 16000 | 1 |
| COF-F | Filter coffee, 200 g packet | ₹260 | 26000 | 0 (catalog only; used to create an ambiguity) |

### Starting basket

- Load sample creates four lines: instant coffee ×2, rice ×1, bread ×1, tea ×1. The total is 114000 paise (₹1,140).
- Start empty creates a basket with no lines and a running total of zero.
- A fresh basket is revision 0 of the current generation. Load sample is offered only then.
- Each solo call starts with its own empty basket. The simulated cashier scans the sample items into it one by one: instant coffee, rice, instant coffee, bread, tea. After the last scan the basket is the sample basket, and the checkpoint totals count from there.
- To demonstrate a repeat while scanning: start empty and scan an item twice. The call reads the second scan as, for example, “Instant coffee again. Two packets now, four hundred eighty rupees.” To demonstrate a repeat alert: say “only totals”, scan an item once, enable alerts, then scan it again.
- The fixture declares its currency (INR) and whether its data is complete. Unsupported currency or incomplete data is spoken as unavailable, never as zero.

### Arithmetic rules

- Amounts are stored as integer paise.
- Line amount = quantity × unit price, less any applied line discount. A line's net amount is never negative.
- Register total = sum of extended line prices less applied line discounts. There is no additional tax or fee. Prices are tax-inclusive and fixed for this demo.
- Scans of the same SKU and variant add to one active line.
- Removal sets the quantity to zero. The removed line is kept as a tombstone in the active session for reconciliation.
- A line re-added after full removal gets a fresh identity.
- Rice offer: a fixed ₹40 (4000 paise) discount on the rice line, whatever its quantity. It applies at most once per line identity and only while the quantity is positive. Removing the line removes the discount. A re-added rice line starts without it and may receive it once.
- The register rejects negative amounts, non-integers, unknown SKUs and quantities outside 0 to 99.
- Spoken replies never contain a hardcoded total. They read the current snapshot. A register record can itself be wrong, and the call reports what the register shows.

### Checkpoint totals

Coffee corrected first:

| Checkpoint | Instant coffee quantity | Rice discount (paise) | Total (paise) |
|---|---:|---:|---:|
| Initial | 2 | 0 | 114000 |
| One coffee removed | 1 | 0 | 90000 |
| Rice offer applied | 1 | 4000 | 86000 |

Rice corrected first:

| Checkpoint | Instant coffee quantity | Rice discount (paise) | Total (paise) |
|---|---:|---:|---:|
| Initial | 2 | 0 | 114000 |
| Rice offer applied | 2 | 4000 | 110000 |
| One coffee removed | 1 | 4000 | 86000 |

## 5. Features

Each feature lists the requirement, its behaviour, acceptance criteria and the tests that verify it. Test definitions are in [TEST_PLAN.md](TEST_PLAN.md).

### F01 Pairing and isolated baskets

**Requirement.** A call pairs with exactly one isolated basket, or creates a fresh, empty solo demo basket.

**Behaviour**

- The welcome asks for a choice by speech: “demo” for solo, “code” for staffed. A six-digit code said there is checked at once. The keys work too: 1 for solo, 2 for staffed, and 0 to repeat the choices. Any other key gets the fixed prompt for a key with no action.
- With no choice, the choices are repeated after 8 seconds of silence, the second time with the keys 1 and 2. After two unanswered repeats the call says goodbye and ends. While the platform reports that the caller is speaking, a repeat or the goodbye waits, but no longer than until 30 seconds after the last line.
- Before a mode is chosen, and in staffed mode before pairing completes, no item is disclosed and caller speech is never sent to the language model. The application reads it from closed lists of words. Words that it does not understand get a fixed line, one for each place: the welcome, the code entry and the readback. In the code entry and at the readback, a caller who says “help” hears what to say there ([section 6.8](#68-fixed-lines)). The one exception, after part of a spoken code, is below. While the call waits for the cashier, any speech gets the line that it is waiting.
- Words that were begun before the link are not sent to the language model either, as far as the call can tell when they began. The first words after the link, or after a solo demo has started, are used only if they certainly began after it. Otherwise the call says “I did not catch that. Please say it again.” When the call cannot tell when words began, they are not used, however late they come. So the shopper can be asked to repeat a sentence that was in fact new, and can be asked more than once; the second time in a row the line names the keypad instead ([section 6.8](#68-fixed-lines)). The first words are asked for again when they come sooner than 2.52 seconds, plus 0.6 seconds for each word (a digit counts as two), after the link or the start of the demo. Hearing the first line out before speaking is mostly enough. Words begun within 2.52 seconds after other words, such as “demo”, may be asked for again too. The call judges this from times. How it does so, and when it could still be wrong, is in [TRD.md](TRD.md), section 9.1.
- Staffed pairing takes a six-digit code, said or typed, then reads store and lane back for the shopper to confirm. A partial typed code is cleared after 10 seconds without a digit and the prompt is repeated; this does not count as an attempt. `#` there gets the short fixed prompt for a key with no action, at most once in 10 seconds; the digits typed stay, and the 10 seconds without a digit still count from the last digit.
- A spoken code can come at once or in groups of digits. Six digits said together are the whole code. After a group, once the caller has been quiet for 3 seconds, the call says how many digits it has. It drops them and asks for all six again after 10 seconds in which the caller does nothing, at the latest 30 seconds after the last digit; also after a correction such as “no” or “sorry”, `*`, a number it cannot be sure of, or more than six digits. A group of two to five digits that begins with all the digits it has may be the code begun again, so then too it drops them and asks for all six. Asking to hear the prompt again drops them too. Other words without a number leave the digits as they are. None of this counts as an attempt. Spoken and typed digits never make one code together.
- After the prompt for the code the call says nothing unprompted before the first digit, and no timer of the code entry runs until a digit is said or typed. The caller can leave the code entry by voice, with “go back”, “take me back”, “let me go back”, “I don't have a code” or “I have no code”, said as a whole sentence. The call then says “Going back.” and the choices of the welcome. The digits it had are dropped, and no attempt is counted. “No” or “back” alone does not leave, and no key does. The caller also leaves with an accepted code, after three failed codes, by going over the limit of code entries, or by hanging up. A fault while a code is checked can also send the call back to the welcome.
- A wrong code with attempts left gets “That code was not accepted.”, then the prompt for the code again, and the call stays in the code entry. If the code was spoken, the call also says the digits that it heard. The third wrong code goes back to the welcome. A caller over the limit of code entries hears “Too many codes have been tried. Please try again later.” and goes back to the welcome.
- The connect-or-reject choice is a spoken yes or no, or the ordinary menu keys 1 and 2. A yes counts only once the question has been sent and is not known to have been cut off unheard; otherwise the call asks again. If the caller gives no sign for about 5 seconds after the question, the call says “Please say yes or no.”, once for each time it has asked. This yes only asks for the connection. It never sends or withdraws a request. If the shopper's 1 is accepted before the call has started to say the store and lane, the call still says them first, without the question, unless it has gone back to the welcome by then. It then says that it is waiting for the cashier, or that it is connected if the cashier has already accepted. Digits typed as part of the six-digit code are never read as this choice.
- The cashier must then accept the pending caller on the matching lane, within 30 seconds (configurable). Otherwise the code is void and the caller hears that pairing did not complete. The link is live only after both confirmations.
- After a no or 2 at the readback the call says “Not connected. Ask the cashier for a new code to try again.” After a yes or 1 that the pairing refuses, for example because the code expired during the readback, or when the pairing ends while the call waits for the cashier, the call says “Pairing did not complete. Ask the cashier for a new code to try again.” Either way it goes back to the welcome.
- Each time pairing leads back to the welcome, the call says why, then the choices, and the usual timing of the welcome applies.
- Code rules, attempt limits, rate limits and code reissue are in [section 8](#8-privacy-and-safety).
- Each basket has one active call at most. Many baskets can run at once, each isolated from the others.
- Relay tokens, pairing reservations, cards and action versions belong to one basket generation. After Reset none of them works.
- Solo mode creates a fresh, empty basket for each call, and the simulated cashier scans the sample items into it. The simulated cashier exists only in solo mode and only for that basket.
- On a staffed call 8 and 9 are ignored silently, except where digits are typed. At the welcome they get the fixed prompt, like any other key with no action.

**Acceptance criteria**

1. Before pairing completes, no item name, quantity, price or total is spoken on a staffed call.
2. Speech at the welcome or during pairing produces no request to the language model. The application reads it from closed lists: it makes the choice, gives the code or answers the readback, or it gets a fixed line. Only words that it does not understand, without a number and after part of a code was said, get no line of their own: the call keeps the digits and, once the caller is quiet, says how many it has.
3. The code is checked only when the sixth digit is entered or said; a `*` before then clears the digits so far.
4. A wrong, expired, consumed or void code links no basket and the call reveals no product details.
5. After three failed attempts the call says that pairing is not available on this call and returns to the welcome menu.
6. After a correct code the call reads back store and lane; saying no or pressing 2 at that point links nothing and reveals nothing.
7. After the shopper says yes or presses 1, no product audio plays until the cashier accepts the pending caller.
8. A cashier rejection, or a pairing that is never accepted, leaves the caller with no product information.
9. With two lanes and two staffed calls in progress, neither call hears or changes the other lane's basket.
10. A pairing reservation held by one call cannot be used by a second call.
11. After Reset on a paired lane, the previous call cannot reconnect to the new generation and its old cards and actions are refused.
12. Two solo calls placed at the same time each start with an empty bill and are scanned independently. A bill that its caller does not change reaches ₹1,140, and changes on one do not affect the other.
13. Pressing 9 or 8 on a staffed call creates no simulated cashier and no command.
14. A key other than 0, 1 or 2 at the welcome gets the fixed prompt for a key with no action and selects no mode.
15. With no choice at the welcome, the choices are repeated after 8 seconds of silence, the second time with the keys 1 and 2; after two unanswered repeats the call says goodbye and ends.
16. A partial typed code left for 10 seconds without a digit is cleared. Spoken digits are dropped after 10 seconds in which the caller does nothing, at the latest 30 seconds after the last digit. The call then asks for the code again, and no attempt is counted.
17. Digits typed as part of the six-digit code are never read as the connect-or-reject choice.
18. If the cashier does not accept the pending caller within 30 seconds, the code is void, the caller hears that pairing did not complete, and the register offers “Issue new code”.
19. While the lane is linked to a call, no new code can be issued.

**Verified by:** T01, T02.

### F02 Bill queries

**Requirement.** The shopper can ask about the bill in their own words: quantity, size, unit price, line price, running total, repeated quantities, discounts, offers and latest changes, sums and comparisons of these, and what the total would be after a change.

**Behaviour**

- No fixed sentence is needed. The language model says which kind of question was asked and about which items. The application works out the answer and words it from templates.
- These questions can be answered:

| The caller asks about | What the call can tell |
|---|---|
| One item, or several named items | Quantity, size, unit price, line price, discount, the store's offer, whether it is on the bill or was taken off, or all of what the bill shows of it |
| Items taken together | How many different items and how many units there are, what named items cost together, the highest or lowest price, the largest quantity |
| A group of items | All items on the bill, those with a discount, those with an offer that is not on the bill yet, those with more than one unit, those taken off or whose quantity went down, or what else the store sells |
| The whole bill | The total, the total before discounts (with no discount on the bill, also the offers that are not on it yet), all discounts together, the latest changes, how a request stands |
| What the total would be | With another quantity of an item, without an item, or with an offer applied |

- Up to three questions in one sentence are answered, in the order asked, as one line. When there are more, the call answers the first three and adds “I can answer three questions at a time. Please ask the rest again.”
- Every answer reads the current register snapshot. Speaking rules are in [section 6.1](#61-speaking-rules).
- Unit price and line price are separate answers.
- A repeated quantity is stated as a fact, for example “Two packets are on the register”, never as a diagnosis of a duplicate scan.
- A discount question without an item lists all discounts, and the store's offers for items on the bill that are not on it yet. When a question asked alone does not make clear which item is meant, the call asks which one (see [F04](#f04-clarification-and-request-types)). As one of several questions in a sentence it gets “I'm not sure which item you mean. Please ask about it by name.”, and the others are answered. In “How much is the tea, and is there a deal on it?” the second question is about the tea, whatever was asked before. Where the words of such a question fit several items, the call can tell of each instead.
- Items on the bill come first. A question about “coffee” when only instant coffee is on the bill is answered for instant coffee, and filter coffee is not offered.
- A question can also be about an item that the store sells and that is not on the bill. The call says that it is not on the bill, then gives what the store's list holds: size, price or offer. For example: “Filter coffee is not on your bill. The store's price is two hundred sixty rupees for one packet.” An item in neither list gets “I can't find that item on your bill or in the store's list.” A caller who asks whether the store has such an item can hear a request for the cashier's help read back instead. An item that the store sells can be asked for ([F04](#f04-clarification-and-request-types)).
- A discount and an offer are different facts. A discount is on the bill. An offer that is not on the bill yet is always named as one: “Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.” The last sentence is left out while a request of the caller is open, since the call would refuse another one, and once the checkout is closed. The amount of an offer is not taken off any price or total.
- An answer about what the total would be changes nothing, and says so. For example: “Without bread, your total would be one thousand forty rupees. The bill has not changed. Your current total is one thousand one hundred forty rupees.” Two or three such questions in one sentence get a total each, and the end is said once: “Without bread, your total would be one thousand forty rupees. Without tea, your total would be nine hundred eighty rupees. Each of these is worked out on its own. The bill has not changed. Your current total is one thousand one hundred forty rupees.”
- The highest and the lowest price are found by line price. When an item that is not on the bill is among those compared, they are found by unit price. The answer says which of the two it is.
- To “What was taken off?” the call names the items that are gone, and also a quantity that went down: “Instant coffee changed from two packets to one packet.” When all of that is back and the call knows every change, it says “What was taken off your bill is back on it.” With nothing taken off it says “No item was taken off your bill since you connected.” The call knows only the latest three changes since it was connected to the bill. When older ones can be missing, it says so: “No item was taken off your bill completely. I can tell only the latest three changes.”
- A list is said six items at a time. When there is more, the call ends with “Shall I go on?” A clear yes gets the next part, and a clear no gets “All right.” Other words are taken as a new question or request. That yes never sends, withdraws or prepares a request. If the lines of the bill have changed since, the call says “The bill has changed.” and gives the list from its start. When the call may not ask, for example beside a request, it says “There is more on the list. You can ask for it again afterwards.” The answers to a plain “Any discounts?”, to key 5 and to which items the bill has more than one of are said whole, however long they are.
- When neither the bill nor the store's list holds the answer, such as an ingredient or an expiry date, the call says so and offers to ask the cashier, in one message: “I don't have that information. Ask the cashier about the tea? Please say yes to send it, or no to cancel it.” Nothing is sent without a yes or a 1. The offer is described in [section 6.5](#65-confirmation-discipline), “An offer to ask the cashier”. Where the call makes no offer, it says “I don't have that information. I can tell you what is on your bill, the sizes, the prices and the discounts.”, or, when such a question comes alone while a request is open and nothing waits for an answer, “I don't have that information. Your request is still open.”
- “No item discount is listed” is said only when discount data are fresh and complete, the store's offers can be read, and no offer waits. Unknown data and zero are different.
- Latest changes cover the last three changes of the current generation since pairing.
- A difference between two totals is never described as an item saving when more than one change happened in between.
- When register data are stale or incomplete, factual answers are withheld (see [F07](#f07-register-truth-and-reconciliation)).
- Keys 3 (total), 4 (last changes) and 5 (discounts) answer without the language model.
- A question never sends a request. One that the data cannot answer can lead to an offer to ask the cashier, and words such as “can I get a bag?” can be read back as a request for the cashier's help. Either is sent only by a clear yes or a fresh 1.
- The kind of question is the language model's reading of the words, and it can be wrong. The answer then belongs to another question, but its facts are still the register's. In the latest run, on 2 January 2027 and with typed text, the live model read 211 of 225 sentences as expected. The prompt has changed since and has not been tried on a live model. [TRD.md](TRD.md), section 11.4, has the figures.
- Arithmetic follows [section 4](#arithmetic-rules).

**Acceptance criteria**

1. On the sample basket, the unit price of instant coffee is spoken as ₹240 and its line price as ₹480, in words, as two distinct answers.
2. Pressing 3 on the sample basket speaks the total ₹1,140 in words; after coffee is set to one it speaks ₹900 in words.
3. On an empty basket the total is spoken as zero.
4. When the fixture declares incomplete data or a currency other than INR, the total is spoken as unavailable, not as zero.
5. A total of one lakh rupees or more is spoken using Indian numbering.
6. “Why two?” about coffee produces an answer stating the register quantity and creates no draft.
7. A discount question without an item lists every applied discount.
8. “No item discount is listed” is never spoken while discount data are stale or incomplete.
9. Pressing 4 speaks at most three changes, none from before pairing or from an earlier generation.
10. All fixture checkpoints in [section 4](#checkpoint-totals) produce exact integer totals in both orders.
11. Applying the rice offer twice to the same line leaves exactly one 4000-paise discount.
12. A rice line removed and re-added has a new identity, no discount, and can receive the offer once.
13. A negative amount, a non-integer, an unknown SKU, or a quantity above 99 is rejected and leaves the basket unchanged.
14. On the sample basket, a question about “coffee” is answered for instant coffee with no clarifying question, and filter coffee is not offered.
15. Three questions in one sentence get three answers in one line, in the order asked. Of more than three, the first three are answered and the caller is asked to ask the rest again.
16. On the sample basket, the rice offer is told as an offer that is not on the bill yet. Once it is applied, it is told as a discount and no more as an offer.
17. “No item discount is listed” is not said while an offer on the item asked about, or on any item when all are asked about, waits, or while the store's offers cannot be read.
18. On the sample basket, a question about filter coffee is answered from the store's list, says that filter coffee is not on the bill, and creates no draft.
19. On the sample basket, the total without bread is said as what it would be, ₹1,040 in words, with the current total of ₹1,140, and the basket does not change.
20. A bill of more than six items is read six at a time, each item once, with the total only at the end.
21. A yes to “Shall I go on?” gets the next part of the list. It sends nothing, withdraws nothing and drafts nothing.
22. When a line of the bill has changed before that yes, the call says so and gives the list from its start.
23. A question that neither the bill nor the store's list can answer is told that the call does not have that information. Nothing is guessed.

**Verified by:** T03, T04.

### F03 Bill read aloud, watches, alerts, pause and repeat

**Requirement.** The shopper hears the bill by itself, as it is scanned, and decides how much of it is read. The shopper can also follow one item, turn repeat and discount alerts on or off, stop a watch, pause speech interpretation and repeat an answer.

**Behaviour: the bill is read aloud**

- From the link on, and in a solo demo from its start, the call reads the bill without being asked. This is the default.
- It reads the items that are already on the bill, then each scan, each quantity that changes, each item that is taken off, and each discount that is put on or taken off. It reads the total when nothing has changed for a moment: about 2 seconds (`BILL_TOTAL_PAUSE_MS`) after the last change and after the last line. The reading does not repeat a total that was told and has not changed, unless it has an offer to tell with it that was not told before.
- An item scanned for the first time is read with its name, size and price: “Rice, five kilos, four hundred rupees.” With more than one, the quantity and the price of the line are said: “Instant coffee again. Two packets now, four hundred eighty rupees.” A removal is “Bread was taken off your bill.” A discount is “Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.” The size is left out when several items are told in one line, and when the items already on the bill are read at the start.
- An offer of the store that is not on the bill yet is told with a total, once in a call for each item: “Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.” It is not told again when the item is taken off and scanned again. The last sentence is left out while a request is open.
- The words are neutral. A second packet is stated as a fact, never as a mistake. The sentences are templates filled from the register. The language model has no part in the reading.
- It keeps up. What is said is worded from the bill as it stands at that moment. When scans come faster than speech, up to four changes are told in one sentence and more in the next: “Bread, one hundred rupees, and tea, one hundred sixty rupees.” Nothing is left out, also when the cashier completes the checkout before all of it was told: what is left is then said before the closing words, as described below. An item that came and went before anything was said of it is not named. The same event delivered twice changes nothing.
- The items already on the bill are read three to a line. When there are more than six, the call asks “Shall I go on?” after the sixth. With no answer it goes on by itself after 8 seconds. A yes goes on with the items that were not read yet; one that was read and has changed since is told once, as a change. A clear no leaves out the rest of the items; the total follows.
- After the first total the call says, once in a call, “You can ask me anything about it, or say only totals, or stop reading.” It is not said to a shopper who has already set the reading.

**Behaviour: the shopper comes first**

- Speech or a key stops the line that is being said. The answer comes first. What was not told follows after it. The reading waits while the caller is speaking and for 1.5 seconds (configurable) after. The caller's speech holds the reading for 10 seconds at most after the last sign of it, since the platform can fail to report that they have stopped. That sign can be the beginning of their speech. So the reading can begin over a caller who speaks for longer without a new sign.
- A line that was cut off counts as not told, and what it was about is said again, as the bill is then. A line counts as told when it is over and nothing cut it off. When the platform does not report the end of a line, as with the default settings, the call goes by the estimated time of its words. So “told” never proves that the shopper heard it.
- After three lines in a row that were cut off without a word or a key, for example by noise, each further try waits for 5 seconds of quiet and says one sentence. Nothing is given up.
- Nothing of the bill is read between the question of a request, or an offer to withdraw, and its answer ([section 6.5](#65-confirmation-discipline)). The reading has the lowest place in the queue ([section 6.6](#66-announcement-queue)). A notice, an outcome or an answer waits at most for the one line that is being said.
- When the register's feed is lost, that is said first, and nothing is read from an old bill. Once the bill can be read again, the call tells what has changed.
- Each change is told once. When the outcome of a request, an answer or a correction has told it, the reading does not tell it again. An answer that gives only the new count, such as the status of a request after 6, has not told the new price. The reading then says the count once more, with the price. So it does after the correction of a count while speech is paused. After an outcome, an alert, or a correction while speech is not paused, that gave the new count, it says neither again.

**Behaviour: how much is read**

- The shopper says it, at any time outside the keypad menu and a pause, also while a request waits for its yes. The question is then read again, and nothing is sent or cancelled. Common wordings need no language model ([section 6.2](#62-key-map)). No key does it.

| Setting | Said, for example, as | The call answers |
|---|---|---|
| Every item (the default) | “Read every item”, “keep reading” | “From now on I will read every item as it is scanned.” |
| Only the total, when it changes | “Only totals” | “From now on I will read only the total, when it changes. To hear every item again, say read every item.” |
| Nothing by itself | “Stop reading”, “be quiet” | “From now on I will read the bill only when you ask. To hear every item again, say read every item.” |

- When the shopper goes back to every item, what has changed in between is told in one go, not change by change.
- While every item is read anyway, “read every item” or “read the items” reads the whole bill now and sets nothing. “Keep reading”, and words about what is to come, such as “from now on, read every item”, stay the setting. So does any of them on an empty bill.
- “What did I miss?” tells, at every setting, what of the bill the shopper was not told, then the total. It goes by the call's record of what was told, so it includes what was cut off, turned down or left out. With nothing left it says “Nothing is new on your bill.” and the total. A part of the answer that is cut off, also the last one, is said again, until the shopper says “stop” or sets how much is read.
- “Stop” alone ends the line that is being said, and sets nothing. After a line with items, also within 5 seconds after its end, the items that were unread by then are left out of the reading. This is the shopper's own choice. The total and every later scan are still read. “What did I miss?” and the offer when the basket is marked ready still tell what was left out. To a question that waits, “stop” is a no.
- Pausing the listening does not stop the reading ([section 6.7](#67-pause-mode)).

**Behaviour: when the basket is marked ready**

- The call says how many items are on the bill, what was taken off and the review total, and asks “Shall I read every item?” A clear yes reads the whole bill, six items at a time. A clear no gets “All right.” The offer is made only when a yes would be taken and an item is there to read. Otherwise the line ends with how to hear it again ([section 6.8](#68-fixed-lines)).
- When that line is cut off, or the platform refuses it, it comes again by itself, up to three more times, at every setting of the reading. It waits until the shopper is answered and quiet, and like the reading for 10 seconds at most after the last sign of a shopper who speaks. It gives the bill as it is then. It leaves out the count, what was taken off or the total when the call has said it since in the same words and to the end.
  - It does not come again when the basket is no longer ready, or once it was heard to its end.
  - A yes reads the whole bill, also when it comes early, and the line does not come again. When the line follows the answer to a question about a request, only a yes that certainly began after the offer counts ([section 6.5](#65-confirmation-discipline)). “Stop”, “no, stop”, “that's enough” and “no more” end the line, also when they come early. If the line makes the offer, the items that were not read yet are then left out of the reading, also those that the call has not named. “What did I miss?” tells them.
  - Any other no ends it only when the line was cut off after its offer can have been reached. The items that were not read yet are then left out. Before that the no is no answer to the offer: it gets “All right.”, the line comes again, and those items are still read. Criterion 28 is about a no to the offer.
  - When the line was said to its end without the total, because the bill could not be read, it does not come again by itself. 7 or “repeat” brings it with the total once the bill can be read. If that one is cut off, it does not come again by itself either. After an early no to it, the items that were not read yet are still read.
  - The offer can have been reached once the words before it have had a quarter of a second each: 7 seconds for the sample bill. The time counts from the moment the line was sent, or the lines before it were over, whichever is later.
  - Words that surely cut the line off before any of it was heard are no answer to it.
- When some items were not read before the basket was marked ready, the line at Ready comes before them. With no answer, they are read after 8 seconds. After a yes nothing is read twice. After a no to the offer they are left out.
- When an item changes while that line is still being said, the call first says that the earlier review total no longer stands. While every item is read, it then tells the change once: how many there are, the price of the line and any discount, or that the item is no longer on the bill. At the two other settings it corrects the quantity alone.
- While a request or an offer to withdraw waits for its answer, the line at Ready waits too, and so does the line that the earlier review total no longer stands. Once the question is over, also when nobody answered it, each is put together from the bill as it is then. After a yes or a 1 to withdraw a request they also wait until the register has answered, 5 seconds at most. The caller hears first what the call says to the end of the question, then the line on the edit, then the line at Ready, and then alerts and the reading. What is not needed is left out:
  - The line at Ready is said only if the basket is ready by then. It leaves out the count, what was taken off and the total when the call has given them in the same words meanwhile and was not cut off.
  - The line on the edit is said only to a caller who has heard the basket marked ready, or may have. So it is also said when the line at Ready was cut off, however early. It gives the total as it is, also when that is the same as before. It leaves the total out when the call has given it in the same words meanwhile, when the outcome of a request that follows gives it, or when the basket is ready again and the line at Ready follows. When the basket is ready again with the total that the caller heard, the line on the edit is not said at all.
  - A caller who cannot have heard the basket marked ready, because that line was still waiting or the platform refused it, and whose basket is no longer ready by then, hears neither line. The change is told as the setting of the reading has it.
- When the cashier completes the checkout while every item is read, the call first says what it has not told yet of the items: new items, quantities, prices, discounts and removals. It uses the sentences of the reading, up to four changes in each and as many sentences as it takes, and the bill as it was completed. Then comes the final bill, when the next point calls for it, and then the closing words. This is so also while speech is paused.
  - A line that is being said at that moment counts as told. What a line that was cut off was about is told again.
  - What the shopper declined is not told: what was unread at a clear no to “Shall I read every item?” or at a “stop”. A no that came before the offer can have been reached declines nothing.
  - Nothing is added when all was told, at the two other settings of the reading, when the bill cannot be read, or when the checkout is cancelled or the lane is reset.
  - An offer of the store, the total after a pause and “You can ask me anything about it, or say only totals, or stop reading.” are not among these lines.
  - When the outcome of a request still waits to be said at that moment, it is said first and names no item and no amount, for example “The register confirmed your request. Current bill details are unavailable right now.” The change that it brought is then told once, by these lines.
  - The final bill is a summary. When it follows, it names what was taken off as it always does, also when one of these lines has just told that removal.
- When the cashier completes the checkout and the shopper has not heard the line at Ready, the call says the final bill in one line before the closing words: how many items, what was taken off and the total. “Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees.” This is so at every setting of the reading and while speech is paused, when the line was still waiting for the answer to a question, when it was cut off or refused and not heard since, and when it could not give the total because the bill could not be read. The final bill makes no offer. It leaves out each sentence that the call has said since in the same words and to the end. When nothing is left of it, there is no final bill.
  - A line that was said and not cut off counts as heard. So does a line that the platform reports as played to its end, however soon that is.
  - A line said while the bill could not be read does not count as heard, since it gives no total. But it takes nothing back: when the line with the total was heard before, and 7 brings one without it, there is no final bill.
  - When a yes, a no or a “stop” follows a cut, the line counts as heard only if it was cut off after the estimated time of the words before its offer. That is 1 second, plus 0.45 seconds for each word, 13.6 seconds for the sample bill, counted from the same moment as above. After any other cut, as by a cough or a question, it does not count as heard until it is said again.
  - Neither the 7 nor the 13.6 seconds are a measurement of the voice. It is better to say the total once too often than not at all.
  - When a yes cut the line off before the 13.6 seconds, the whole bill is read. If the part of it with the total was heard, and the bill has not changed since, there is no final bill.
  - If the bill cannot be read as the checkout is completed, the closing words come alone. When the checkout is cancelled or the lane is reset, there is no final bill.
  - A known limit: once the checkout is completed, the call sends its last words and, right after them, the message that ends the call. It can say nothing again after that. So when the shopper's voice or a noise cuts off a line that is still being said then, its words are lost, and the total with them if the line was giving it: the line at Ready, an item that was not told before, the final bill, the whole bill after a yes, or an answer. No live call has shown this end of a checkout: on neither call of 31 December 2026 did the server send the message that ends the call. On four earlier calls, with the keypad test, two lines went out right before that message, and the platform reported both as played to their end. On two others the call ended while such lines were still being said, and the log does not say why. Whether more than two lines are played to their end is not known ([TRD.md](TRD.md#20-unverified-items-and-first-live-call-observations), section 20).
- The line that “I'm finished” or 8 brings in a solo demo is an answer, and is not held back the first time. When it was cut off and is said again, it is held while a question waits, like the line that the cashier brings. While a question waits, neither “I'm finished” nor 8 finishes the demo ([F06](#f06-request-outcomes)).

**Behaviour: alerts, watches, pause and repeat**

- Repeat alerts, discount alerts and the watch are for a shopper who has turned the reading down. While every item is read they can be set, but say nothing of their own, because the reading tells each change. The reply to such a setting then ends “For now I read every item and every change anyway.” The points below on what alerts and the watch say hold once only the totals, or nothing, is read.
- Repeat alerts and discount alerts are opt-in and can be turned off.
- On opt-in, the call briefly mentions matching quantities already present.
- The shopper can follow (watch) one item at a time and stop the watch. Following a second item replaces the first.
- If the watched line is removed, that is announced once and the watch ends. A re-added line is not watched.
- Alerts are neutral and are spoken only for genuine changes the shopper opted into. Duplicate events produce no alert.
- Alerts are switched on and off by speech only, so they cannot be changed while speech is paused.
- Fast updates are coalesced: updates within 750 milliseconds (configurable) produce one announcement. One logical change produces one announcement, even when a watch and a request both match it. When the change also makes false a value the call is still saying, and the announcement does not give the new value itself, the call corrects that value in a line of its own. That line leaves out the answers that the announcement has already given; a corrected line price still names the quantity, and any discount, it is for. After a count, a sum or a comparison, a change of any line it was worked out from is corrected.
- A request outcome is announced also when alerts are off and nothing is read.
- Optional alerts are held while the caller is speaking. They wait for a quiet window of 1.5 seconds (configurable) after the caller stops speaking. As with the reading, this wait ends at the latest 10 seconds after the last sign of the caller, since the platform can fail to report that they have stopped. An alert can then begin over a caller who speaks for longer without a new sign. While speech is not paused, the correction of a value that the call has said waits in the same way ([section 6.6](#66-announcement-queue)).
- In pause mode optional alerts are not spoken; the reading, as it is set, and request outcomes still are.
- Once a call is connected to a bill, staffed or solo, `*` pauses or resumes speech interpretation, except in the keypad menu. “Stop listening” pauses it too. Pause rules are in [section 6.7](#67-pause-mode).
- 7 repeats the last answer with amounts refreshed from the latest state. When a request's outcome is the last thing the call said, leaving out the keypad menu's lines, 7 and a spoken repeat say the latest request's status as it stands then, without the offer to withdraw it. They say it too in place of an answer that said “Nothing was sent.” when a request was sent after that answer. They also say it in place of an answer that said a request was not withdrawn, once that request has been withdrawn, approved or closed, or another request has been sent. 7 and a spoken repeat pass over the keypad menu's lines, “You have left the keypad menu.” among them, and say the last answer that is not one of them; a line that closes the menu for another reason, such as that the bill cannot be read, is repeated.
- Help and repeat work without the language model, by key (0 and 7) and by voice. 0 and “which keys” say the keys. “Help” and “What can I say?” give examples of what to say ([section 6.2](#62-key-map)).

**Acceptance criteria**

1. At the default setting, with alerts off, scanning an item is read aloud once, with its name, size and price, and then the new total. With only totals read, a scan produces the new total alone. With nothing read and alerts off, it produces no speech.
2. With repeat alerts on and a basket started empty, scanning bread a second time produces exactly one announcement: the line of the reading while every item is read, the alert once the reading was turned down.
3. Redelivering the same register event produces no second alert and no second reading.
4. Turning on repeat alerts on the sample basket produces a brief mention that two packets of instant coffee are present.
5. While coffee is watched and nothing is read, scanning other goods produces no alert and a change to coffee produces one.
6. When a watched item is also the target of a verified request, exactly one announcement is spoken.
7. After the watch is stopped, a change to that item produces no alert.
8. With alerts off, a verified request outcome is still announced.
9. An optional alert is held while the phone platform reports that the caller is speaking, but for 10 seconds at most after the last sign of the caller.
10. Pressing 7 after the total has changed speaks the new total, not the earlier one.
11. With the language model unavailable, pressing 0 gives help and pressing 7 repeats.
12. After `*`, spoken input is not acted on and keypad keys still work; pressing `*` again restores speech.
13. Following a second item replaces the watch on the first; a change to the first item then produces no alert.
14. Removing the watched line produces one announcement and ends the watch; re-adding that item produces no watch alert.
15. While paused, a matching scan produces no optional alert. What the setting of the reading has read is still read, and a request outcome is still announced.
16. An optional alert or a line of the reading is not spoken until 1.5 seconds after the caller stops speaking. When the platform does not report that they have stopped, it waits 10 seconds at most after the last sign of the caller.
17. Without anything being asked or set, the call tells every item, its quantity when there is more than one, its price, every quantity that changes, every removal, every discount put on or taken off, and the total after a pause. An offer that is not on the bill is told once.
18. When several items are scanned while the call speaks, each is told once in the lines after it, alone or together with others, from the bill as it stands then. None is left out.
19. An item scanned and removed before anything was said of it is not named.
20. Speech or a key stops the line that is being said. The caller is answered first, and what was not told follows.
21. Nothing of the bill is read between the question of a request, or an offer to withdraw, and its answer. A change made in that time is told after it.
22. A lost feed is said before anything else of the bill. No line is read from an old bill, and what has changed is told once the bill can be read again.
23. “Only totals”, “stop reading” and “read every item” change what is read, without the language model. None of them sends, cancels or withdraws a request.
24. After a change from nothing, or only totals, back to every item, the difference is told once.
25. “What did I miss?” tells what was not told and the total. Asked again at once, it says that nothing is new.
26. “Stop” over a line of the reading ends it and sets nothing. The next scan is read.
27. After three lines in a row that were cut off without a word or a key, the next try comes only after 5 seconds of quiet, and nothing is given up.
28. At Ready the call says how many items are on the bill, what was taken off and the total, and offers to read every item. A yes reads each item once, and a no reads none.
29. The reading makes no request to the language model and never calls a repeated quantity a mistake.
30. When the cashier completes the checkout while every item is read and the bill can be read, each item, quantity, price, discount and removal that was not told yet is told once by the lines of the reading before the closing words, from the bill as it was completed. The final bill, when it is due, follows them. What the shopper declined is not told.

**Verified by:** T05, T12.

### F04 Clarification and request types

**Requirement.** The call clarifies ambiguous or missing targets and offers six request types: absolute quantity, removal, price review, discount review, an addition, and help from the cashier. The first four are about one line of the bill.

**Behaviour**

- A request can be made in the caller's own words, such as “get rid of the bread” or “I don't want the bread”. No list of sentences or verbs is a condition for it. Wordings differ more than any check can foresee, so a request can also be refused, and the caller then has to say it in another way.
- The language model proposes one structured intent for the whole sentence. It can hold several questions and requests. The application checks the intent kind, required fields, quantity range, candidate membership and current line state before anything is spoken or drafted.
- The application also checks a proposed request against the caller's own words. The words can refuse the proposal, lead to a question back, or decide which line the caller hears. They never make a request themselves, and never put another item or another number in the place of the one proposed.
- Only items in the current basket or catalog can be candidates. An invented item or ID is never accepted.
- An ambiguous or missing target produces a clarifying question, never an action. When the words fit two items on the bill, the call asks, for example, “Which coffee do you mean: instant coffee or filter coffee?” After “remove coffee” or “remove the coffee” it asks that alone, also when the model proposes to remove each of the two. After “remove both coffees” or “remove the coffees”, with the same proposal, it asks that too and names the other removal as still to be asked. A few ways to say it are taken the wrong way round: after “I do not want the coffee after all” the other removal is named too, and after “remove the coffee and the other coffee” it is not. Nothing is sent in either case.
- A new quantity has to agree with the words. It must follow from a number that the caller said, alone or added to or taken from the quantity on the bill, and any other number said of the item must be the quantity on the bill now. Otherwise the call asks “How many should remain?”
- When the proposal is of another kind than the words ask for, the call gives the recovery prompt below.
- A question, a report or a negation is no request: “did they take the bread off?”, “they took the bread off”, “don't take the bread off”. Where the application recognises such words, they never lead to a draft, whatever the model proposes, and the call says “I did not take that as a request. Nothing was sent.” The tests hold this for the sentences they list. This is so for a change, a check and an addition. A request for the cashier's help can come from a question or a plain sentence, such as “can I get a bag?” or “this box is damaged”. A question to the cashier about an item comes from a question only when the words name somebody who could be asked or ask to have somebody asked, such as “can you ask if the tea is strong?”. The point on words that are only a question, below, has the limits of this. Words that only decline it, such as “I don't want a bag”, or say that it need not be done, such as “there is no need to call the cashier”, still get that line.
- The application recognises such words by rules, and people say things in more ways than the rules know. A question, a report, a negation or the words of someone else, put in a way that it does not recognise, can still be read back as a request, when the model wrongly proposes one. Nothing is sent by that. The caller hears the exact request, and only a clear yes or a fresh 1 after it sends it. The tests therefore show acceptance criterion 11 for the sentences they list, and not for every way of putting a question.
- When the caller answers a question back with a no, such as “no, leave it”, the call says “All right. Nothing was sent.”
- When part of the words is missing, because they were too long or because a long run of digits was taken out, no request is prepared from them, whatever the model proposes. The call says “I could not use all of what you said. Please say it again in fewer words.”
- The shopper cannot name a price for an item. The call either reads back a price review, or says “You can ask the cashier to check a price, but not to set one. Nothing was sent.”
- When the caller uses a name that the application does not know, or an unknown verb right before the item, as in “ditch the bread”, it has nothing to hold against the proposal. It then reads the request back as proposed, and the caller's yes or no decides.
- The application does not check a condition, and no cashier is told of one. “Take it off if it is more than one hundred rupees” is read back as a plain removal. Directly before the readback the call says “I can't pass on a condition, so this is the request without it.” A repeat and every later reading leave that sentence out. Polite words such as “if you can” are no condition. A condition put in a way that the application does not recognise is left out without that sentence, and the readback still says all that would be sent.
- A follow-up such as “the instant one” can resolve an outstanding clarification. A new item reference or an ambiguous pronoun cancels the previous assumption.
- A request to take off, change or check an item that is not on the bill (for example filter coffee when none was scanned) is not drafted. The caller is told the item is not on the bill. With no question of the call waiting, “remove the filter coffee” and “check the price of the filter coffee” get that line also when the model wrongly proposes to add it. “One fewer filter coffee” then gets “Sorry, I didn't catch that. Please say it again.” Some words do not stop such a wrong proposal, and the addition of one is read back: “make the filter coffee one”, “reduce the filter coffee” and “I want less filter coffee”; “remove the tea and the filter coffee”, where removing the tea is named as still to be asked; and “swap the tea for a filter coffee”, where the call does not name the tea. Nothing is sent without a clear yes or a fresh 1 after that readback, and a no ends it.
- A request to add an item is read back only when the model's reply holds a request to add that very item, alone or beside others, and only with the number of that request. The application decides from the bill what it is. An item that the store sells and that has no line on the bill is an addition of 1 to 99 units. An item that is already on the bill gets that many more, read back as a change of its line: “one more tea” with one box of tea on the bill is a change to two. A number above 99 gets “A quantity to add must be from one to ninety-nine. Nothing was sent.” A unit word alone names no item: with no rice on the bill, “add a bag” is not taken for a bag of rice.
- The number of an addition has to follow from a number that the caller said, and is one when none was said. “Some” is one as well. A proposed number that does not follow is never altered to fit: it is not used, and the call gives the recovery prompt below. “A couple of”, “a few”, “several”, “lots of”, “a bunch of”, “a handful of”, “twice”, “thrice” and “double” mean more than one and say no number. No number is read back for them, whatever the model proposes: the call gives the same prompt, and the caller can say the number. That list is closed. The call does not know “many” and “a lot of”, so “add many filter coffees” is read back as one when the model proposes one.
- When the words ask to have one item of the store that is not on the bill, and name it, a reply that does not propose to add it is not enough. Such a reply asks for an item or a count, holds a quantity or a change of that item, or says that the model cannot help. The call then says “Sorry, I didn't catch that. Please say it again.”, and not that the item is not on the bill. Nothing is drafted, and a question of the call that waits stays open.
- A known limit: “get me a filter coffee off the shelf”, “take a filter coffee out of the rack for me” and “check out a filter coffee for me” get “Filter coffee is not on the bill.”, also when the model rightly proposes the addition, because the call takes the words for a removal or a check. The caller can say “Add a filter coffee.” instead.
- When the words of an addition fit several items, the call asks which is meant, whichever the model proposed. “Add a coffee” with no coffee on the bill gets “Which coffee do you mean: instant coffee or filter coffee?” So it does with one of the two on the bill and the other only in the store's list. Words that ask for more of what is on the bill, such as “one more coffee” or “add another coffee”, stay a change of that line.
- An answer to that question, such as “the filter one”, is an addition by the same rule: only when the model's reply holds a request to add that very item. The number has to follow from a number in the answer or in the request before it, and is one when none was said. An answer that names one item offered, and does not refuse it, gets the same “Sorry, I didn't catch that. Please say it again.” when the reply finds no request in it, or holds only a quantity or a change of that item, or a change of another item that the words do not hold. The question stays open, and the call does not ask a second time which item is meant. A second failure in a row names the keypad, as below. An answer that asks or tells something, such as “is there filter coffee?” or “I already took a filter coffee”, adds nothing, also when the model wrongly proposes the addition: it gets the same line, and the question stays open. “It is the filter one”, “it's the filter one”, “that would be the filter one” and “the filter one?” are asked for again as well, also when the model rightly proposes the addition, because the call cannot tell them from a report or a question. The question stays open, and “the filter one” right after one of them is read back when the model proposes the addition. “I think the filter one” and “can I have the filter one?” are read back when the model proposes the addition. The question offers to add an item only when the words before it asked to have one: after “remove coffee”, “the filter one” still gets the line that filter coffee is not on the bill when its line has gone since, also when the model proposes the addition. “I want the filter coffee” asks by itself, and is read back then.
- The check of the number cannot tell what a number was said of. After “add two teas and a coffee”, “the filter one” is read back as two filter coffees when the model wrongly proposes two, and a proposal of one is not used: the caller is asked to say it again. The readback says the number, and only a clear yes or a fresh 1 after it sends the request.
- When the words that led to the question were not all kept, for example a first sentence of more than 200 characters, the question is still asked. An answer that only names the item, such as “the filter one”, needs those words, so it is not read back. When the model proposes the addition, or a quantity or a change of the item, or asks for an item or a count, the call says “I could not use all of what you said. Please say it again in fewer words.” and the question is over. An answer that asks by itself, such as “I want the filter coffee”, is read back when the model proposes the addition.
- The model is told which items the question offered, those of the store among them ([TRD.md](TRD.md), section 11.3). The built-in mock provider then reads “the filter one”, “filter coffee” and “yes, the filter one” as the addition that the caller asked for before the question, so these are read back. “The filter one, I think” and “filter coffee for me” are still asked for again with it. This says nothing about a live model. Of these answers only “the filter one” has been tried on one, in the run of 2 January 2027, and it was read as the addition. The prompt has changed since ([TRD.md](TRD.md), section 11.4).
- An answer that names none of the items offered, such as “that one” or “both”, adds nothing. When none of those items is on the bill and the model only asks for a clarification that names no item, the call says “Nothing was sent.” and the question is over. An answer about an item that is already on the bill can only change its line, and only as the model proposes it.
- An answer that denies the item or puts it off, and names no item on the bill, gives no addition, also when the model proposes one. The call knows these words for it: “not” and its short forms such as “don't”, “never”, “maybe”, “perhaps” and “later”. For “filter coffee later”, with the addition proposed all the same, the call says “All right. Nothing was sent.” and the question is over. “Filter coffee later” and “no filter coffee” get the same line, and not that the item is not on the bill, when the model finds no request in them or takes them for a quantity or a change of the item. “I don't want the filter coffee” gets “Nothing was sent.” when the model only asks for a clarification that names no change, and “I can't help with that.” when the model replies that it cannot help. Nothing is drafted in either case, and the question is over. An answer that also names an item on the bill can be taken as a request of its own, and then these words do not always stop the addition. With tea on the bill and a reply that holds the addition, “maybe add the filter one and one more tea” is read back as one filter coffee, with the tea named as still to be asked. Nothing is sent without a clear yes or a fresh 1 after that. “Filter coffee later and one more tea”, with the same reply, gets “All right. Nothing was sent.” When the model proposes the addition with a number that does not follow from the words, the caller is asked to say it again instead, and the question stays open. “None” and “zero” give no addition either. When the words that led to the question were not all kept, “filter coffee later” gets “All right. Nothing was sent.” when the model finds no request in it, and the line about fewer words when the model takes it for a quantity of the item. Nothing is drafted either way.
- That list is closed, and people refuse in other words too. A refusal that the call does not know, such as “filter coffee, I changed my mind”, can still be read back as an addition when the model wrongly proposes one. A refusal, also one with a word of that list, can be read back as another request, such as one to talk with the cashier, when the model wrongly takes it for that. Nothing is sent by that: only a clear yes or a fresh 1 after the readback sends it, and a no ends it.
- Another request in the same words goes first, a request for the cashier's help included, when the model's reply holds it. After “filter coffee and call the manager” the call names “adding filter coffee” as still to be asked and reads back the other request, also when the reply holds the addition too. When the words go on to nothing else, as in “the filter one”, and the reply holds the addition and another request, the order in the reply decides. When the addition comes first, it is read back. When a bag comes first, the bag is read back. When the removal of the tea comes first, nothing is drafted, the caller is asked to say it again, and the question stays open. When the reply holds only a request for the cashier's help, such as a bag, that one is read back, and the coffee is named as still to be asked. After “I want the filter coffee and one more tea”, with a reply that holds only the tea, the change of the tea is read back and no coffee is added. The call does not name the item when the words hold one of the words of denial above, “none” or “zero”, or a no that the call knows. After a refusal in other words, such as “filter coffee, I changed my mind”, beside another request it can still name the item; nothing is drafted by that. A question in the same words, such as “how much is the filter one?”, is answered.
- The question has no time limit, but it ends when the caller goes on to something else in words: it is over once other words, such as “what's my total?”, have been answered. Words that were not understood, unless they name only other items on the bill, and a wish for a repeat or for help leave it open, and so does a key that only tells something, such as 3 for the total. It is also over once any confirmation has been opened after it, by words or by keys: the readback of a request, an offer to ask the cashier or an offer to withdraw. That holds whatever becomes of the confirmation. “The filter one” is then no answer to it any more, also when the model proposes the addition. The caller can ask for a coffee again and answer the question then.
- A request for the cashier's help is about one of nine topics: a question about an item, a different one of an item, an item that is not in the store's list, a bag, help with packing, paying, the receipt, waiting a moment, or talking with the shopper. Only the first two can name an item, and only one that is on the bill. It is the item that the model's reply gives for that request, and only when the caller's words name it, or name none and point at one, as “ask him about it” does. Words that only point count when that item is the one spoken of before, or when nothing was spoken of that they could mean. In “remove the bread and ask the cashier about it”, a proposed tea does not count, also when the tea was spoken of before: the request goes without an item. When the reply gives no item, or the words name no item and point at none, the request goes without one. When the words name only other items for it than the one proposed, nothing is read back and the caller is asked to say it again. The call cannot tell which of two names a topic is about: for “remove the bread and ask the cashier about the tea”, a request about the bread stays one about the bread when the model wrongly proposes that. Words that only confirm or approve, such as “send it” or “approve my request”, never become a request for help, whatever the model proposes. Nothing else that the caller said goes to the cashier: no reason and no detail. The readback and the card name the topic alone, or the topic and the item.
- Words that are only a question are answered as one, also when the model takes them for a question to the cashier about an item. They must name no person who could be asked, and not ask to have somebody asked, called or sent to look. “Why two?” and “how many coffees?” get the quantity of the item that the model's reply gives, when the words name that item alone, or name none and it is the one spoken of before. Otherwise the call asks which item is meant. Any other such question, such as “is the tea strong?”, gets “I don't have that information.” and the offer to ask the cashier ([section 6.5](#65-confirmation-discipline)). In doubt the request is read back. So a known limit is that “I want to know if the tea is strong”, “tell me how many coffees there are” and “why two? I only took one” are read back as a request when the model takes them for one. Any word that the call knows for a person counts as somebody who could be asked, wherever it stands, so “is the tea good for kids?” is read back too. So is a question that says “ask”, such as “can I ask why there are two coffees?”. Another limit is that some ways to ask for the quantity get “I don't have that information.” and the offer: “am I charged for two coffees?”, “why is the coffee charged twice?” and “how many coffees am I paying for?”. Words that reach the call in one run, with no mark between them, can hide that something was told after the question: “why two I only bought one”, alone in its sentence, gets the offer, but “why two I only bought the one” gets the quantity alone.
- An item that is in neither list, which the caller wants or asks the store for, becomes the request for an item that is not in the store's list. The name that the caller used is not passed on.
- A question or a wish about paying, such as “can I pay by card?”, is read back as “Ask the cashier about paying?”. The call takes no payment, and no line says that a payment was made.
- A relative change (“one fewer”) has its own intent kind, `relativeQuantityDraft`, carrying the item reference and a non-zero whole-number change (for example -1 for “one fewer”). The language model reports only what the caller said. The application computes the absolute target from the current quantity and checks that it is between 0 and 99. When no count was said, the model returns a clarification and the call asks “How many should remain?”. The readback always states the absolute target.
- One sentence can hold several questions and requests. The questions are answered first, up to three. A plain question that the model takes for a question to the cashier about an item is one of them. Beside a request that is so only when the model's reply also holds every request that the call finds in the words, and the words name the item of the question or hold no other question. Otherwise it counts as a request. So it does beside “a bag”, because this check takes that for a bag of rice: after “can I get a bag, and why are there two coffees?” the question is named as still to be asked. Then the first request is taken up exactly as if it had been said alone: it is read back, refused, or gets a question back. The first is the one that comes first in the caller's words, also when the language model lists them in another order. Where the words do not show the order, the model's order stands. Only a request that the model's reply holds can be taken up: when it holds only the second of two, that one is, and the first is named with the others. The other requests are named before that, as still to be asked: “I take one request at a time. Please ask again afterwards about removing tea and the price of rice.” An addition is named as, for example, “adding filter coffee”. One request for help is named as “your request for the cashier”, or, when it is about the tea, “the cashier and the tea”. Two or more are each named by their topic: “a bag”, “the receipt”, “help with packing”, “paying”, “waiting a moment”, “talking with the cashier”, “replacing an item” or “replacing the tea”, “a question about an item” or “a question about the tea”, and “an item that is not in the store's list”. A request that the application finds in the words and that the model's reply left out is named too. “A bag” beside another request, as in “remove the tea and I need a bag”, is taken as a request for the cashier, not as one about rice. Nothing is drafted for them, also when the first request is refused.
- After two consecutive clarifications on the same task, the call offers the keypad menu.
- The language model can also answer that the words make no sense. The call then asks for no item and gives the recovery prompt of the next point, “Sorry, I didn't catch that. Please say it again.”, with the same steps as after invalid output. Words that make sense but leave open which item is meant still get a question back.
- If the language model times out (starting value 3 seconds), returns invalid output or stays ambiguous, the call gives a short recovery prompt. After a timeout or invalid output, the first failure asks the caller to say it again and names no key; from the second failure in a row on, the prompt gives the keypad options ([section 6.1](#61-speaking-rules)). The second clarification in a row on the same task always brings them. The keys work after a first failure too. While a readback or an offer to withdraw waits for its answer, the prompt names no key, and the question is read again right after it, from the second failure in a row on with its keys. Where the call no longer reads the question again by itself, the prompt gives the keys from the second failure in a row on ([section 6.5](#65-confirmation-discipline), “An unclear answer”).
- The caller's voice ends a question that is still being worked out. If it was only a sound, such as a cough, and no words and no key follow for about 5 seconds, the call says “I did not catch that. Please say it again.” once. If this is the second failure in a row, it names the keypad instead of asking to hear it again ([section 6.8](#68-fixed-lines)). It says nothing of this while a request or an offer to withdraw waits for its answer, or while speech is paused.
- Request types:

| Type | Proposal | Readback states |
|---|---|---|
| Quantity | An absolute quantity from 0 to 99 | Exact item and variant, current quantity, proposed quantity |
| Removal | Quantity 0 | Exact item and variant, current quantity, removal |
| Price review | Cashier reviews the price against the demo catalog | Exact item and review type |
| Discount review | Cashier reviews whether an item discount applies | Exact item and review type |
| Addition | 1 to 99 units of an item that the store sells and that has no line on the bill | Exact item and variant, number of units, the store's price for one |
| Help from the cashier | One of the nine topics above. It asks for no change of the bill | The topic, and the item when it is about one on the bill |

- An addition and a request for help are made by speech. The keypad menu offers the first four types, so with speech paused, or without speech, an addition and a request for help cannot be asked for. Once either has been read back, the keys 1, 2 and 7 work as for every request.
- A request to set a quantity it already has (for example two to two) is a no-op: no draft and no card.
- The P0 price review has no custom price editor. It ends with Reviewed, no change, a decline, or a discussion.
- The keypad path (`#`) is described in [section 6.4](#64-guided-request-keypad).

**Acceptance criteria**

1. With instant and filter coffee both in the basket, “remove coffee” produces a clarifying question and no draft.
2. “Remove it” with no item in context produces a clarifying question and no draft.
3. After that clarification, “the instant one” produces a readback for instant coffee.
4. “Ask them to make it one” with coffee at two produces a readback stating current quantity two and proposed quantity one.
5. A relative request without an explicit count produces “How many should remain?” and no draft.
6. A request for coffee's current quantity produces a no-change message and no card.
7. A request for a quantity above 99 produces no draft.
8. A product that is not in the catalog is never offered as a candidate.
9. A second clarification on the same task is followed by an offer of the keypad menu.
10. A model timeout or malformed model output produces a recovery prompt and no draft. At the first failure the prompt asks the caller to say it again and names no key; from the second failure in a row on, it gives the keypad options. While a readback waits for its answer, the prompt names no key, and the question is read again right after it, from the second failure in a row on with its keys. Where the call no longer reads the question again by itself, the prompt gives the keys from the second failure in a row on.
11. A question with no request in it produces an answer and no draft. One case is different: a question that stands alone and that neither the bill nor the store's list can answer gets one short line that says so, and the offer to ask the cashier. Nothing of that offer is sent without a clear yes or a fresh 1, and it lapses by itself.
12. Each of the four request types about an item on the bill can be prepared by voice and by keypad. An addition and a request for help can be prepared by voice. Each produces a readback.
13. With coffee at two, “one fewer” produces a readback stating current quantity two and proposed quantity one.
14. A relative change whose target would fall outside 0 to 99 produces no draft.
15. On the sample basket, a request to remove filter coffee produces a message that the item is not on the bill and no draft.
16. Of several questions in one utterance, up to three are answered. Of several requests in one utterance, the first is read back, the others are named as still to be asked, and nothing is drafted for them.
17. When the first of several requests is refused or gets a question back, none of the others is drafted in its place.
18. For the questions, reports and negations among the test sentences no draft is made, whatever the language model proposes.
19. Words of which a part was cut or taken out produce no draft, and the caller is asked to say it again in fewer words.
20. A request is never read back with another item, another kind of change or another number than the one proposed.
21. A “no” to a question back produces no draft.

**Verified by:** T04, T06, T10.

### F05 Readback, consent and routing

**Requirement.** Every request needs a readback and a fresh consent, a clear spoken yes or a press of 1, and its card goes only to the paired cashier.

**Behaviour**

- The readback states the exact item and variant, the current and proposed absolute quantity or the exact review type, and is a question. For an addition it states the item and variant, how many and the store's price; for a request for help, the topic and any item it is about. It is followed by one sentence that says how to answer: “Please say yes to send it, or no to cancel it.” It names no key unless the caller needs them.
- Consent is a clear spoken yes, or a fresh press of 1. The readback must have finished playing and a guard window (default 300 ms) must have passed, and the words of a yes must come late enough after the question. [Section 6.5](#65-confirmation-discipline) says in full when a yes counts, what the caller hears when it does not, and when the call names the keys.
- After a finished readback: 1 sends, unless the call is still working out what the caller said since the readback began. That 1 sends nothing: the caller is told so, the question is read again, and a fresh 1 after that reading sends. [Section 6.5](#65-confirmation-discipline) says which words count as not worked out. 2 cancels, 7 repeats. While a confirmation is pending, digits other than 1, 2 and 7 do nothing to the request and are not treated as hotkeys. The call may say that the key did not count, or read the request again.
- A partial, mixed or unclear answer never counts as consent, and neither does a stale or early key. A yes that may have begun too early does not count either; how the call judges that, and on what it relies, is in [section 6.5](#65-confirmation-discipline). The application decides this. The language model never does.
- A consent is single-use and bound to this call, this draft and the target version.
- A clear spoken no cancels the request at any time, as 2 does. Other speech that interrupts a readback cancels the pending confirmation and the readback is replayed; the draft stays. If the speech is a new request, it replaces the draft and the new request is read back. Unless the new request only corrects the old one, the call first says that the old one was cancelled ([section 6.5](#65-confirmation-discipline), “An unclear answer”). After three interrupted readbacks of the same draft, the call stops replaying. Words that it answers, refuses, cannot help with or did not catch still have the question read again; a sound without words does not ([section 6.5](#65-confirmation-discipline)).
- A draft ends by consent, by 2 or a clear spoken no, by opening the keypad menu once three interrupted readings have stopped the replays, by pause, by expiry after 45 seconds, by being replaced by a new request, when its target line changes, or when the call ends, the lane is reset or cancelled, or the cashier completes the checkout. No other speech ends it. After expiry the shopper can ask for a fresh readback. The draft of an addition also ends when its item comes on the bill. An offer that the call makes by itself is given up sooner: other speech ends it, and so do 10 seconds of silence ([section 6.5](#65-confirmation-discipline), “An offer to ask the cashier”).
- On consent the request becomes QUEUED and the caller hears “Sending your request.”
- The card goes only to the register of the paired lane and generation. Card delivery uses the authenticated register channel; a browser cannot claim another role, lane or price.
- Only one request can be open per basket. While a request is open, a new change request is not drafted: the caller is told that a request is already open and, in answer to speech, that they can ask for its status, or, in answer to a key or while speech is paused, that 6 gives it. Questions still work.
- No voice input can approve, decline, apply or close a request.

**Acceptance criteria**

1. A clear “yes” that begins after a finished readback and its guard window, and meets the other conditions of [section 6.5](#65-confirmation-discipline), creates exactly one card. An early, partial, mixed or unclear answer sends nothing, and the question is asked again.
2. A press of 1 before the readback finishes sends nothing, and does not count later.
3. A press of 1 inside the guard window after the readback finishes sends nothing.
4. Digits pressed during the readback and delivered after it ends send nothing.
5. Interrupting the readback cancels it; a later 1 sends nothing until the readback has been replayed in full.
6. A fresh 1 after a finished readback creates exactly one card, unless the call is still working out what the caller said since the readback began: that 1 sends nothing, the caller is told so, the question is read again, and a fresh 1 after that reading sends.
7. A second 1 after a valid consent creates no second card.
8. Pressing 2 after the readback, or saying a clear “no” at any time, cancels the draft, and a later 1 or “yes” sends nothing.
9. Pressing 7 after the readback replays it, and consent is accepted only after the replay finishes.
10. Any digit other than 1, 2 or 7 after a finished readback sends nothing.
11. A draft left for 45 seconds without consent expires, and a later 1 sends nothing.
12. On a live call where playback completion cannot be confirmed, no card is sent and the caller is prompted again.
13. A card appears on the paired lane's register only; no other register receives it.
14. A browser message claiming a different role, lane or price is rejected and changes nothing.
15. A webhook or relay connection with an invalid Twilio signature is rejected.
16. While a request is open, no second request for the same basket can be queued.
17. While a request is open, a new change request produces the message that a request is already open and no draft; a question is still answered. The message says how to hear the status: in answer to speech, that the caller can ask for it; in answer to a key, or while speech is paused, with 6.
18. Speech that interrupts a readback and is neither a clear “no” nor a new request leaves the draft in place and the readback is replayed.
19. Speech that interrupts a readback with a new request replaces the draft, and the new request is read back.
20. After three interrupted readbacks of the same draft, the call stops replaying, says that nothing was sent, and offers “repeat” or 7 to hear the request again, “no” or 2 to cancel it, or the keypad menu. While factual replies are withheld, the offer for “repeat” and 7 is to try again. Words that the call answers, refuses, cannot help with or did not catch have the question read again all the same, within the same 45 seconds; a sound without words does not.
21. While a confirmation is pending, a digit other than 1, 2 or 7 (for example 3 for the total) does nothing to the request and triggers no hotkey.

**Verified by:** T06, T07, T15.

### F06 Request outcomes

**Requirement.** A request reports delivery receipt, discussion, decline, withdrawal, approval, verified outcome and unresolved status, each as a distinct, truthful message.

**Behaviour**

- The request states, entry conditions, messages and timers are in [section 7](#7-cashier-screen-and-request-lifecycle).
- DELIVERED requires the register to acknowledge that it rendered that specific card on the active lane. A receipt proves rendering, never human attention.
- If no receipt arrives within 5 seconds, the caller is told the screen acknowledgement is outstanding. On register reconnect the same card ID is sent again.
- Check with shopper keeps the request open.
- The shopper can withdraw a request until it is approved: press 6 for status or ask for it, hear the offer to withdraw, then say yes or press a fresh 1 to withdraw, or say no or press 2 to keep it. A yes counts under the rules of section 6.5. The fresh 1 withdraws unless the call is still working out what the caller said since the offer began. That 1 withdraws nothing: the caller is told so, the offer is read again, and a fresh 1 after that reading withdraws. [Section 6.5](#65-confirmation-discipline) says which words count as not worked out.
- Approval sends one conditional register command. VERIFIED needs a committed, fresh snapshot that meets the request.
- An approved addition puts one new line on the bill, at the store's price and with no discount. It is verified only when the bill shows the item in exactly the number asked for. If the item comes on the bill by a scan first, the request closes: as verified with a manual origin when the number is the same, and as stale when it is not.
- A request for the cashier's help has no register command and is never approved or verified. The cashier ends it with Done, and the caller hears “The cashier marked your request as done.” The call never says that somebody came, that a bag was given, that an item was exchanged or that anything was paid.
- A review closed with no change is reported as reviewed, and the statement is checked against the bill.
- Declined, withdrawn, reviewed and verified outcomes are spoken differently.
- Ready is blocked while any submitted request is unresolved. The reason is announced to the shopper once for a given open request; further blocked attempts for the same request are not announced again.
- A request can still be sent while the basket is READY. The basket stays READY, and End is blocked while that request is open, just as Ready is. The shopper's request never changes the basket state by itself.
- Ready, and an End that names READY on a READY basket ([section 7.3](#73-cashier-action-rules)), are refused at the moment they are pressed while an approved change is being written to the register or is not confirmed. A press refused this way has no effect later: the cashier presses again once the request has closed.
- Editing a ready basket, including applying a requested change, returns it to scanning, withdraws the previous review total and announces the update.
- A request that ends without a cashier decision becomes EXPIRED with the reason recorded (see [section 7.6](#76-state-rules)).
- When the basket is marked Ready, the call says how many items are on the bill, what was taken off and the review total, and offers to read every item ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)).
- Nothing ever says paid or payment verified.

**Solo mode**

- The bill begins empty. The simulated cashier scans five items from a fixed list, one by one, through the same register commands as a person: instant coffee, rice, instant coffee, bread, tea. When the caller changes nothing, the total is then ₹1,140. The call reads each scan as on a staffed call ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)).
- The next item is scanned about 1 second after the last line is over, while the caller is quiet. The scans wait while the caller speaks and until they are answered. They also wait for as long as the keypad menu is open, a readback or an offer to withdraw waits, or a request is open. Sounds, and words that come to nothing, hold a scan for about 20 seconds at most, so that noise near the phone cannot stop the demo. The call cannot tell such noise from a caller who speaks for longer than that without a pause, so the next item is then scanned all the same. It is read once the reading may go on ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)). If words are still being worked out after those 20 seconds, the scan waits for them too, up to about 30 seconds in all. While speech is paused, sounds hold nothing.
- An item that the register refuses is tried three times in all and then left out. The caller hears nothing of it, and the demo goes on with the next item.
- An item that the caller had taken off, and that is still to come on the list, is scanned in its turn.
- For each unit that a request has added, the next scan of that item still to come is left out. So tea that the caller asks for before the tea is scanned is on the bill once and not twice. Units for which the list has no scan left stay on the bill in addition.
- “I'm finished”, or 8, before the last scan and with no request open gets “The simulated cashier scans the rest first. Then you will hear the review total.” The rest is scanned quickly and read together. Then the basket is marked ready by itself, once, and the review total follows. A question in between is answered first. A request for a change ends the wish to finish, and the caller says it again later.
- After a confirmed submission the simulated cashier acknowledges delivery into its own inbox, and the call says “The simulated cashier received your request and is checking it.”
- The simulated cashier then begins its review by itself, about 5 seconds after that line and anything said after it are over. Anything the caller does in that time starts the 5 seconds again. The review does not begin while the call is still working out what the caller said, nor while an offer to withdraw waits. From 30 seconds after the receipt only a waiting offer holds it back. A request is reviewed once.
- While the request is delivered, 6, and asking for the status in speech, say “The simulated cashier received your request and is checking it.” and then offer to withdraw it. When the caller ends that offer with a clear no or 2, the call says “Your request was not withdrawn and is still open.”, and the review can then begin.
- 9 starts the review at once, but only after a confirmed submission, and not while an offer to withdraw waits or in the keypad menu. With nothing waiting, 9 says that nothing is waiting for the simulated cashier.
- It approves valid quantity and removal requests and valid additions.
- It marks a request for help as seen, and does nothing else about it. The caller hears “The simulated cashier has seen your request. In this demo nobody acts on it.”
- In a rice discount review it applies the fixture's ₹40 offer if eligible and not already present. Any other review ends as reviewed with no change, and the caller hears that in a sentence about the item.
- It never declines. In solo mode a decline is the shopper's own cancel or withdrawal.
- After a resolved request the call says “Ask about another item, or say, I'm finished.” While speech is paused it says “Speech is paused. Press star to resume, or 8 for the review total.” instead. Neither is said where finishing would not give the review total at that moment.
- Key 8, or “I'm finished” in speech, marks the synthetic checkout ready only when no request is open and every item of the list is scanned. “I'm finished” and a few phrases like it are read from a closed list, so they work without the language model. They never mean payment. While a readback or an offer to withdraw waits for its answer, these words do not finish, and they send, cancel and withdraw nothing. The call says “I can't help with that.” and reads its question again, with the one exception in [section 6.5](#65-confirmation-discipline).
- After the review total, which ends with the offer to read every item, the call ends after about 10 seconds of quiet. When that line was cut off, the quiet counts from the end of the one that is said again. The call does not end while something of the bill is left to read. Any speech or keypress during that quiet cancels the countdown and returns to the conversation. So does a yes to the offer: the bill is read, and the call then does not end by itself.

**Acceptance criteria**

1. Until the register acknowledges rendering the card, the caller never hears “Your request is on the cashier’s screen.”
2. With the receipt delayed beyond 5 seconds, the caller is told the screen acknowledgement is outstanding.
3. After the register reconnects, the card is shown once with the same ID, and a second render acknowledgement produces no second announcement.
4. Check with shopper produces “The cashier would like to check the item with you.” and the request stays open.
5. Decline produces a message that says the cashier declined, with a quantity only if the data are fresh.
6. Pressing 6 on an unapproved request gives its status and an offer to withdraw; a clear “yes” after the offer that counts under [section 6.5](#65-confirmation-discipline) withdraws it; a fresh 1 after the offer withdraws it too, unless the call is still working out what the caller said since the offer began: that 1 withdraws nothing, the caller is told so, the offer is read again, and a fresh 1 after that reading withdraws; a clear “no” or 2 keeps it.
7. Once a request is approved, no withdraw offer is made.
8. With the register commit delayed beyond 2 seconds after approval, the caller hears “Approved. I’m waiting for the register.”
9. “Your bill now shows one packet.” is spoken only after a fresh committed snapshot shows one packet, and the total spoken with it comes from that snapshot.
10. A rejected register write produces a failure explanation and no claim of success.
11. Removing bread removes the bread line once and lowers the total by 10000 paise.
12. A price review closed as Reviewed, no change leaves the bill unchanged and is reported as reviewed, not as verified.
13. An approved rice discount review lowers the total by exactly 4000 paise once.
14. A discount review for an item with no fixture offer can be closed with no change, and no discount is claimed.
15. Ready pressed while a request is open is refused, and the shopper hears the reason once.
16. A request not approved within 120 seconds of QUEUED expires and its card controls are disabled.
17. An edit after Ready returns the basket to scanning, and the caller hears that the earlier review total no longer stands and hears the update. What is said when a question waited meanwhile: [F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat).
18. No message in any state contains “paid” or “payment verified”.
19. In solo mode, 9 pressed before a confirmed submission starts no review and the call says that nothing is waiting for the simulated cashier; 9 after it starts the review.
20. In solo mode, 8 pressed, or “I'm finished” said, while a request is open does not mark the checkout ready.
21. In solo mode, no request ends as DECLINED by the simulated cashier.
22. Ready pressed a second time for the same open request is refused and produces no second announcement.
23. A request sent while the basket is READY leaves the basket READY, and End is refused while that request is open.
24. If the cashier applies that request, the basket returns to scanning, the review total is withdrawn and the update is announced.
25. In solo mode, speech or a keypress during the closing quiet cancels the countdown and the call continues.
26. In solo mode the bill begins empty, and the simulated cashier scans instant coffee, rice, instant coffee, bread and tea, one by one. When the caller changes nothing, the total after the last scan is ₹1,140.
27. In solo mode nothing is scanned while the caller is being answered, while a readback or an offer to withdraw waits, or while a request is open. The scans go on afterwards.
28. In solo mode, “I'm finished” or 8 before the last scan, with no request open, leads to the review total by itself once every item is scanned and read.
29. In solo mode, an item that the register refuses three times is left out, and the next one is scanned.
30. In solo mode the call does not end by itself while something of the bill is left to read.

**Verified by:** T07, T08, T09, T10, T11.

### F07 Register truth and reconciliation

**Requirement.** Every outcome is compared with the authoritative register state, and manual edits and stale versions are handled safely.

**Behaviour**

- The race and reconciliation rules are in [section 7.7](#77-races-and-reconciliation).
- In staffed mode the cashier's register is the source of truth. It sends a heartbeat every 5 seconds. Source health turns stale after 15 seconds without one. Solo mode is always live.
- Freshness depends on the heartbeat, not on time since the last scan. A quiet lane may still be live.
- While the source is stale, or after a gap in register event sequence numbers, factual replies are withheld until a fresh snapshot arrives. 3, 4 and 5 say why the answer is unavailable; a spoken question about the bill hears only “I cannot check the bill right now.”, which the words for a request that waits for its answer can follow.
- A value already spoken that turns out stale is corrected.
- An older response never overwrites a newer one.
- Register writes are asynchronous: approval and commit are separate steps. Fault injection (delay, rejection, lost confirmation) exists only in tests and development.
- A possibly applied edit is never retried blindly. UNCERTAIN ends only with a verified result or a definitive failure.
- A manual fix to the target before approval closes the request as VERIFIED with a manual origin. While the request is APPROVED_PENDING, if the approved command is rejected because the line changed and the bound line already meets the request, the request closes as VERIFIED with a manual origin; if the line changed to anything else, the request becomes STALE. For a removal request, the cashier removing the line by hand counts as that fix. For an addition, the item standing on the bill in exactly the number asked for counts as that fix; in any other number the request becomes STALE. A request for help is never settled by the bill.

**Acceptance criteria**

1. If the cashier manually sets coffee to one before approving, the request closes as verified (manual), the caller hears “Your bill already shows one.”, and coffee stays at one.
2. After that manual fix, Change to 1 can no longer be applied.
3. If the cashier changes coffee to three before approving, the request becomes STALE, Change to 1 is refused, and the caller is offered a new readback.
4. Scanning tea while a coffee request is open does not invalidate the request.
5. A request bound to a line that was removed and re-added is not applied to the new line.
6. A double click or repeated delivery of Change to 1 results in coffee at one, not zero.
7. When approval and withdrawal race, exactly one succeeds.
8. A late render acknowledgement after a terminal state does not change the state.
9. With a lost commit confirmation, the request becomes UNCERTAIN after 10 seconds, the caller hears “I can’t confirm the change yet. Please check with the cashier.”, and no second command is sent.
10. With no heartbeat for 15 seconds, a total question is answered as unavailable until a fresh snapshot arrives.
11. After a missing event sequence number, no factual reply is given until a fresh snapshot arrives.
12. A replayed or reordered register event does not change any spoken value.
13. A lane with no scans but a healthy heartbeat is reported as live.
14. A manually applied discount is reported with the exact amount observed on the register.
15. If the cashier removes bread by hand before approving a request to remove it, the request closes as verified (manual); bread re-added afterwards is not covered by that request.
16. If the cashier sets coffee to one by hand while the request is APPROVED_PENDING, the conditional command is rejected and changes nothing and the request closes as verified (manual); if the cashier sets it to three instead, the request becomes STALE.

**Verified by:** T08, T09, T13.

### F08 Recovery

**Requirement.** The call recovers from noise, interruptions, service failure, hang-up and reset without stale actions or made-up amounts.

**Behaviour**

- Background speech and the cashier's own speech do not count as consent, with one accepted exception. The call cannot tell who spoke, so a clear yes from someone nearby, said after the question has ended, can count as the caller's ([section 6.5](#65-confirmation-discipline)).
- An interruption stops the current message. An interrupted request outcome is kept for replay. It is replayed at the next pause in the conversation, before any optional alert or line of the reading, and on 6 or 7. A line about an open state is not replayed once the request has left that state; the newer status is said instead.
- Earlier model turns are discarded on interruption, pause, new input or reset.
- On model timeout, invalid output or repeated ambiguity, the call gives a short recovery prompt. [F04](#f04-clarification-and-request-types) says when it gives the keypad options too. The whole correction can be finished by keypad. An answer of the model that arrives after that prompt is dropped.
- On hang-up, reset or cancellation of the lane: the pairing is revoked, drafts are cleared, and a request that is QUEUED, DELIVERED or DISCUSS becomes EXPIRED with the reason recorded and its card disabled. A draft is also cleared when the cashier completes the checkout (End from READY).
- A request that is APPROVED_PENDING or UNCERTAIN at that moment is not expired. If a command may already have been committed, it is reconciled on the same cashier session without new disclosures to the shopper. It is never applied to a new generation.
- Call-end handling is the same whichever call-end signal arrives first, and runs once.
- If the relay socket drops while the phone call is still up, the normal call-end handling runs. When the platform's callback after the relay session reports that the session failed while the call is still in progress, the call hears, in the platform's own voice, “This call lost its connection to the service, so it will end now. To carry on, call again and ask the cashier for a new code.” Then the call ends. This depends on the callback reaching a running server. It is the same for any dropped socket, on unpaired and solo calls too. When a solo call's connection drops, its demo and its bill end with the call.
- A platform error message during a call is recorded without values. Speech that could not be sent is queued again. A line that was queued again after an error is not queued a second time. A question that the call asked back is said again before the answers and readings that were queued after it, so a new reading, or the line about a key, still comes after it. A readback that was the last thing sent, and that the call does not know to have finished or to have been cut off, is also read again after an error: only the new reading can be confirmed, so if both are heard, a yes or a 1 after the first sends nothing. A reading that was itself read again for an error is not read again for another. When the readback has already finished and waits for its answer, nothing is said or read at the error. At the next yes, at the next key other than 2 and `*`, or after about 5 seconds of silence, the call checks again whether the readback finished. With `PLAYBACK_TRACKER=event` an error can put that end in doubt. If it has, nothing is sent, the caller hears “I could not confirm that the message finished playing, so nothing was sent. I will read it again.”, and only an answer after the new reading counts. The same holds for an offer to withdraw, with its own words ([section 6.5](#65-confirmation-discipline)). Three errors in a row produce the feed-loss notice. A key pressed between two errors starts the count again.
- Reset starts a new generation on the same lane and invalidates every request. A cancellation is never reported as a successful checkout.
- A cashier register that disconnects produces the feed-loss notice. Factual replies are withheld once 15 seconds pass without a heartbeat. On reconnect the register shows the same cards once.
- The caller is told to pair again only when the pairing itself is gone: after a service restart, a Reset, a cancellation, the end of the lane's session, or the loss of the call's own connection to the server. The line for a lost connection is the same on unpaired and solo calls. After a Reset, a cancellation or the end of the lane's session, the call says which it was, tells the caller to call again and ask the cashier for a new code, and then ends.
- A service restart ends every session. Callers who are still reachable are told to pair again. Nothing is presented as durable.
- The shopper is told about an unresolved request before the session ends, while the call is still up. A session with an active caller does not expire through idleness, so this applies when the cashier ends, resets or cancels the lane.
- Untrusted input (caller speech, product labels, tool-like text, modified prices from a browser) is rejected or rendered harmless. Text on the register is escaped.

**Acceptance criteria**

1. Interrupting a price answer stops it, and no action results from the interruption.
2. An outcome interrupted mid-sentence can be replayed with 7.
3. With the language model failing, the caller can prepare, confirm and complete a quantity change by keypad and hear the fresh total.
4. No amount is spoken that is not in the current snapshot.
5. After a hang-up in each request state, no unapproved card remains active on the register.
6. After a hang-up while a command may be committed, the cashier's register reconciles it and no other basket changes.
7. After Reset, no card, action or token from the previous generation has any effect.
8. After a restart, a new call starts clean and old sessions cannot reconnect.
9. When the register disconnects, the caller hears a feed-loss notice, factual replies are withheld once 15 seconds pass without a heartbeat, and the caller is not told to pair again.
10. A product label containing markup or instructions is displayed as plain text and causes no action.
11. Application logs contain no transcript, pairing code, caller number or secret.
12. After a hang-up while a request is DELIVERED, the request is EXPIRED with the reason “call ended” recorded and its card is disabled.
13. An interrupted request outcome is replayed at the next pause, before any optional alert.
14. Three platform error messages in a row produce the feed-loss notice, and speech that could not be sent is queued again.
15. After the register reconnects, each open card is shown once.

**Verified by:** T12, T13, T14, T15.

### F09 Accessible register and full solo path

**Requirement.** The cashier register is accessible, and a judge can complete the full solo path with a real phone and the live language model.

**Behaviour**

- Every register action must be reachable by keyboard and work with a screen reader. Automated accessibility checks run in a browser; no check with a screen reader has been made yet ([accessibility-checklist.md](accessibility-checklist.md)).
- New cards are announced through an accessible live announcement, a visual indicator and one optional chime, without moving keyboard focus.
- No meaning depends on colour or the chime alone.
- Cards persist until resolved; they are never disappearing toasts.
- The shopper needs no screen at any point.
- The solo path must run on a hosted number with the live language model, a real register event and the ₹1,140 → ₹900 → ₹860 path. This has not been shown in full. On 31 December 2026 a solo call to the hosted copy, with build `6221566`, sent two requests by a spoken yes, and the register changed after each. The totals heard were not written down ([record](evidence/T17-demo-calls-31-december.md)).

**Acceptance criteria**

1. Every cashier action, including card actions, Ready, End and Reset, can be completed with the keyboard alone.
2. A new card is announced by a screen reader while keyboard focus stays where it was.
3. Each status shown by colour also has a text label.
4. With the chime disabled or failing, the card is still shown and announced.
5. A shopper completes a request with no screen, with background speech playing, and no accidental request is sent.
6. A call to the hosted number in solo mode, using an unscripted paraphrase and one interruption, reaches ₹900 and then ₹860 through valid consent, spoken or by keypad.

**Verified by:** T16, T17.

### F10 Reproducible setup and materials

**Requirement.** The project provides reproducible setup, metrics, deployment and public submission materials.

**Behaviour**

- A clean clone installs, builds and runs local mock mode with no secrets.
- The example settings file holds no secret and no real account value. It lists every setting, with a default where there is one. The file is `.env.example`.
- Production refuses mock providers or missing secrets and exposes no debug routes.
- Another person must be able to run the documented mock mode and test the hosted live mode without a private login or help from the developer. The second is not possible yet: no number and no address is published. The hosted copy ran build `6221566` on 31 December 2026, and what was built after that is not deployed ([TRD.md](TRD.md), section 17).
- The documentation describes actual built behaviour, the keypad map and recovery paths.
- Latency is reported separately from features, with sample size, median and slowest call. Targets are engineering targets, not claims. Measurement is in [TEST_PLAN.md](TEST_PLAN.md). No call has been measured for the latency sheet yet.
- Test evidence is published with sensitive data removed. There are two records so far: [the first live-call checks](evidence/first-live-call.md), and [the two calls of 31 December 2026](evidence/T17-demo-calls-31-december.md), which are not a complete run of T17.

**Acceptance criteria**

1. Following the documented steps on a clean clone starts mock mode without any secret.
2. The documented test and build commands run on a clean clone.
3. Starting in production mode with a mock provider or a missing secret fails.
4. Someone other than the developer can call the hosted number and complete the solo path without a login.
5. Every link in the public documents resolves.

**Verified by:** T18.

## 6. Speech and keypad

### 6.1 Speaking rules

- Normal replies are one or two short sentences. A list, or the answers to several questions, can be longer ([F02](#f02-bill-queries)).
- Rupees and paise are spoken in words, using Indian numbering, including amounts of one lakh and above.
- Unit price and line price are always distinguished.
- Repeats are stated as facts: “Two packets are on the register” or “Instant coffee again. Two packets now, four hundred eighty rupees.”, not a diagnosis of a duplicate mistake.
- “No item discount is listed” is spoken only with fresh and complete discount data, when the store's offers can be read and none waits. The words are “No item discount is listed on your bill.” or, for one item, “No item discount is listed for bread.” Unknown data and zero are different.
- Totals are read from the current snapshot, never hardcoded.
- Every spoken fact comes from a template filled after validation.
- The call asks for speech first. Every step can be done by speech, with three exceptions. Only `*` turns speech back on after a pause. The keypad menu takes only keys. While the language model is not available, questions about the bill and new requests need keys. Alerts and following an item have no key, so they cannot be changed until the model is back. How much of the bill is read has no key either, but the sentences in [section 6.2](#62-key-map) set it without the model. Whether a line names a key depends on what it follows:
  - In answer to speech, and in what the call says by itself, no key is named until the call has failed to understand the caller twice in a row, or the caller asks for the keys.
  - In answer to a key, the line can name the keys of that part of the call. The keypad menu always says its keys aloud, also in answer to speech.
  - While speech is paused, lines name keys, since nothing said is acted on then.
- Once the call is connected to a bill, it counts a failure each time it did not catch what the caller said, could not use all of it, could not help with it, or got no usable answer from the language model. The offer of the keypad menu after two questions back in a row on the same task counts as the second failure. A turn that the call understood sets the count back to none, also when it asks something back, and so does a key that acted. The welcome, the code entry and the store and lane readback each count their own failures, and the welcome also names its keys in its second repeat after silence. A request or an offer to withdraw that waits counts its own too ([section 6.5](#65-confirmation-discipline)). There too the offer of the keypad menu counts as the second failure, and an answer or a question back sets the count back to none.
- One line names keys sooner. After three interrupted readings of a question, the line gives the words to say and the keys beside them ([section 6.8](#68-fixed-lines)). When the last answer was the list of keys, or that a key does nothing, “repeat” says that again, with the keys in it.

### 6.2 Key map

| Context | Key | Action |
|---|---|---|
| Welcome | 1 | Solo demo |
| Welcome | 2 | Staffed checkout |
| Welcome | 0 | Repeat the choices |
| Welcome | any other key | Fixed prompt for a key with no action |
| Pairing code | 0–9 | Exactly six digits; the code is submitted on the sixth digit |
| Pairing code | `*` | Clear the entry |
| Pairing code | `#` | Fixed prompt for a key with no action; the digits typed so far stay |
| Pairing readback | 1 | Connect |
| Pairing readback | 2 | Reject |
| Linked call | 0 | Help |
| Linked call | 3 | Total |
| Linked call | 4 | Last changes |
| Linked call | 5 | Discounts, and the store's offers that are not on the bill yet |
| Linked call | 6 | Request status |
| Linked call | 7 | Repeat; right after a request's outcome, or in place of an answer that said “Nothing was sent.” before a request was sent, the latest request's status |
| Linked call | `*` | Pause or resume speech interpretation |
| Linked call | `#` | Guided request menu |
| Guided request: item list | 1 | Choose this item |
| Guided request: item list | 2 | Next item; at the last item, return to the first and say so |
| Guided request: item list | 0 | Back (from the item list, this leaves the guided menu) |
| Guided request: action | 1 | Quantity |
| Guided request: action | 2 | Remove |
| Guided request: action | 3 | Price review |
| Guided request: action | 4 | Discount review |
| Guided request: quantity | digits then `#` | New quantity |
| Readback complete | 1 | Send, unless the call is still working out what the caller said since the readback began: that 1 sends nothing, the caller is told so, and the question is read again |
| Readback complete | 2 | Cancel |
| Readback complete | 7 | Repeat the readback |
| Confirmation pending | any other digit | Does nothing to the request; not treated as a hotkey. The call may say that it did not count |
| Open request | 6 | Status, then an explicit offer to withdraw while still unapproved |
| Withdraw offer complete | 1 (fresh) | Withdraw, unless the call is still working out what the caller said since the offer began: that 1 withdraws nothing, the caller is told so, and the offer is read again |
| Withdraw offer complete | 2 | Keep the request |
| Solo only | 9 | Start the simulated cashier's review at once if a request is waiting; otherwise say that nothing is waiting for it |
| Solo only | 8 | Request the review total when no request is open |
| Staffed | 8, 9 | On a staffed call 8 and 9 are ignored silently, except where digits are typed. At the welcome they get the fixed prompt, like any other key with no action |

The normal-call 1 never sends or withdraws a request.

Speech can take the place of some keys. “Demo” and “code” do what 1 and 2 do at the welcome. The code can be said. “Yes” and “no” do what 1 and 2 do at the pairing readback. In a solo demo “I'm finished” does what 8 does. At a request read back and at an offer to withdraw, a clear yes does what 1 does and a clear no does what 2 does ([section 6.5](#65-confirmation-discipline)).

Once the call is connected to a bill, it also takes these short sentences, and a few others like them, from closed lists. They work without the language model, also while a request or an offer to withdraw waits for its answer, but not in the keypad menu or while speech is paused.

| The caller says | What the call does | While a request or an offer waits |
|---|---|---|
| “Help”, “What can I say?” | Gives examples of what to say, and says how to hear the keys ([section 6.8](#68-fixed-lines)) | Says what the caller can say, then reads the question again. Once the call has said that it still cannot tell whether the question was heard, no question follows ([section 6.5](#65-confirmation-discipline)). For a request while the bill cannot be checked, the line in place of the readback follows instead ([section 6.8](#68-fixed-lines)) |
| “Which keys” | Says the keys, as 0 does | Reads the question again with its keys |
| “Repeat” | Does what 7 does | Reads the question again, as 7 does |
| “The status”, “What is the status of my request?” | Does what 6 does | Says the status, then reads the question again. While the request can still be withdrawn, an offer to withdraw it is made afresh instead, as after 6 |
| “Stop listening” | Pauses speech, as `*` does | Pauses speech, as `*` does: a request that waits is cancelled, and an offer to withdraw ends with the request kept |
| “Only totals”, “just the total” | Reads only the total from then on, when it changes ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)) | Changes the setting, then reads the question again |
| “Stop reading”, “be quiet” | Reads the bill only when asked from then on | Changes the setting, then reads the question again |
| “Read every item”, “keep reading” | Reads every item from then on. While every item is read anyway, “read every item” reads the whole bill now | Changes the setting, then reads the question again |
| “What did I miss?” | Says what of the bill was not told yet, and the total | Says it, then reads the question again |
| “Stop”, “that's enough” | Ends the line that is being said, and sets nothing. To “Shall I go on?” it is a no | It is a no |

A key with no action in the current context gets one short fixed prompt that points to what 0 does there, where 0 does anything, at most once in 10 seconds. The exceptions are 8 and 9 on a staffed call, which are ignored silently; star while a quantity is typed, which clears the digits without a word; and digits other than 1, 2 and 7 while a request waits, which do not get this prompt.

### 6.3 Input modes

- One input mode is active at a time.
- Code digits and quantity digits are collected before any key is read as a hotkey.

### 6.4 Guided request (keypad)

1. `#` opens the guided request menu.
2. The call pages through active items: 1 chooses, 2 moves to the next, 0 goes back one level, which from the item list leaves the guided menu. 2 at the last item returns to the first item and says so.
3. The call offers 1 quantity, 2 remove, 3 price review, 4 discount review. An item to add and a request for the cashier's help are asked for by speech.
4. For quantity, the shopper enters the new quantity followed by `#`.
5. Any change still goes to readback and needs consent.

Quantity entry rules:

| Entry | Result |
|---|---|
| `0#` | A removal readback |
| The current quantity then `#` | A no-change message and no card |
| A value above 99 then `#` | Prompt again |
| `#` alone | Prompt again |

### 6.5 Confirmation discipline

A request is sent, and an open one is withdrawn, only by a clear spoken yes or a fresh press of 1 after the call has asked for it. The application decides whether an answer counts. The language model never decides it, and it is not given a clear yes or no to the question that waits. A yes to a question of the call's own, such as “Do you mean instant coffee?”, is the one exception below.

**On a phone call today.** With the default setting no phone call can send or withdraw anything, by voice or by key, and the call says so. With `PLAYBACK_TRACKER=event` a spoken yes has sent a request six times, on two calls of 31 December 2026 with build `6221566`. A plain “yes” was taken each time. Worked out from the times in the log, the platform reported the end of the question by itself each time. That was seen on two calls and is not promised ([TRD.md](TRD.md), section 20). No 1 has sent a request on a phone call yet, nothing has been withdrawn on one, and nobody has said “no” to a readback there.

**The readback and the gate**

- The readback states the exact item and variant, the current quantity and proposed absolute quantity, or the exact review type. Then comes one sentence that says how to answer. For example: “Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.” An addition is read back as “Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?”, and a request for help as, for example, “Ask the cashier for a bag?”, each with the same sentence after it. An offer to withdraw has the same form: “Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.” Neither names a key, except as said under “When the keys are named”.
- While factual replies are withheld, because the source is stale or after a gap in register events, a request is not read back: the caller is told so and that nothing was sent, the request stays, and “repeat” or 7 has it read back once a fresh snapshot has arrived. Meanwhile, a line that names 7 for that request says “to try again” instead of offering to hear the request again; the call chooses these words each time it says the line, from the bill at that moment and from what it can tell of the request.
- A key that does nothing to a request that waits unread in this way gets a line, also chosen as it is said. While the bill still cannot be checked, it is the line in place of the readback, in the form that names 7 and 2 ([section 6.8](#68-fixed-lines)). Once the bill can be checked again, it is “That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.” or, while speech is paused, “That key did not count. Nothing was sent. Press 7 to hear the request again, or 2 to cancel it.”
- The consent gate arms only after the readback has finished playing plus a guard window (default 300 ms, configurable). Digits other than 2 that arrive before the gate arms are discarded. A 2 or a clear spoken no cancels the draft at any time, before the gate arms as well as after. Cancelling sends nothing.
- A consent is single-use and bound to this call, this draft and the target version. An addition has no line, so its consent is bound to the item having had no new line on the bill since the readback. When the item has come on the bill meanwhile, the answer sends nothing, also when it is off the bill again.
- Partial transcripts, unclear answers, and stale or pre-entered keys are never consent.
- A fresh 1 after a finished readback sends, also when the call has said something by itself since, such as the connection notice. There is one exception: the call is still working out what the caller said since the readback began. A 1 pressed in that wait is treated like a yes that did not count. It sends and withdraws nothing, the call says “Nothing was sent yet. Let me ask again.” or, for an offer to withdraw, “Your request was not withdrawn yet. Let me ask again.”, and it reads the question again. Only an answer after the new reading counts. Until that reading has begun, every key but 2 and `*` does nothing, and the call says nothing more for it. So a quick double press in that wait sends nothing.
- Words that the call answers with a question back count as not worked out, so the wait goes on after them. The wait ends when the readback is read again for any reason but an interruption, or when the call works out the words that the caller says next. A 1 that came too early, as in the point above on the gate, ends it too, but not once the call has asked a question back. If a silence has had the question read again and the call only then answers the earlier words with a question back, the wait starts again.
- An interruption cancels the readback and the pending confirmation, and the readback is replayed. Words that the platform reports as begun, but not finished, in the guard window after the message count as one too, and a 1 then counts only after the new readback. A yes that comes before the new readback is still judged against the question that was heard, by the conditions below ([TRD.md](TRD.md), section 9.4).
- Playback completion is judged from ConversationRelay playback events and serialised turns. Sending the last text of a message does not prove it finished playing.
- If completion is uncertain, the gate stays closed and the question is read again, at most twice in a row unless a key asks for it. With the default setting, `PLAYBACK_TRACKER=fail-closed`, completion is always treated as uncertain on a phone call, so no request can be sent or withdrawn on it, by voice or by key. Pairing, the reading of the bill, questions and alerts still work. The other value, `event`, judges completion from the platform's playback events and lets a request through. Live calls have shown what those events say, and the observations are recorded in [first-live-call.md](evidence/first-live-call.md), so `event` may be set. A release that is to send requests sets it ([TRD.md](TRD.md), section 17). The keypad test flow (`VOICE_FLOW=probe`) sends no request with either value.
- In a call typed at a terminal for local development, the terminal reports when a line has been shown to its end, so a request can be sent there, by a typed yes or a 1. That proves nothing about a phone call.
- Speech that interrupts a readback, other than a clear no, cancels the pending confirmation, and the readback is replayed. The draft itself stays. If the speech is a new request, it replaces the draft and the new request is read back, as said below under “An unclear answer”.
- After three interrupted readbacks of the same draft, the call stops replaying, says that nothing was sent (for an offer to withdraw, that the request was not withdrawn), and offers “repeat” or 7 to hear the request again, “no” or 2 to cancel it, or the keypad menu. While factual replies are withheld, the offer for “repeat” and 7 is to try again. Words that the call answers, refuses, cannot help with or did not catch have the question read again all the same, as said below under “An unclear answer”, within the same 45 seconds. A sound without words, such as a cough, does not.
- A draft ends by consent, by 2 or a clear spoken no, by opening the keypad menu once three interrupted readings have stopped the replays, by pause, by expiry after 45 seconds, by being replaced by a new request, when its target line changes, or when the call ends, the lane is reset or cancelled, or the cashier completes the checkout. No other speech ends it, except for an offer that the call made by itself, as said below under “An offer to ask the cashier”.
- While a confirmation is pending, digits other than 1, 2 and 7 do nothing to the request and are not treated as hotkeys. The call may say that the key did not count, or read the request again.
- Withdrawal uses the same gate: a yes or a fresh 1 counts only after the withdraw offer has finished plus the guard window, and a yes has to come late enough, as the third condition below says. What follows holds for a request and for an offer to withdraw.

**When a spoken yes counts.** All of these must hold:

1. The platform handed the words over as a final transcript.
2. The whole answer is a yes from a closed list, such as “yes”, “yes please”, “okay yes” or “go ahead”. “Send it” is on the list for a request, and “withdraw it” for an offer to withdraw. “Okay”, “sure” or “right” alone is unclear (what follows is under “An unclear answer”). A yes with other words, apart from a few polite ones such as “please” or “thank you”, does not count. Neither does one that trails off, such as “yes, um”, or a question.
3. The whole message had finished playing without an interruption, the guard window after it had passed, and the words came late enough after the question to have been begun after it. With the defaults the word “yes” has to reach the call 3.42 seconds or more after the end of the question, and each further word, as in “yes please”, adds 0.6 seconds. When the platform reports the end of the question by itself, the time runs from there, so the sentence that follows the question is part of it. Otherwise it runs from the end of the whole message. A first sign of the answer is against the yes when it comes before the guard window after that end has passed, or in the first 0.3 seconds after the window. So is another final transcript less than 2.52 seconds before the answer. These times are provisional, and the rule rests on two assumptions: about how fast the platform hands words over, and about when it reports that the question has been played. It also takes the guard window to be enough for the time that sound needs to reach the caller and to come back, which has not been measured. [TRD.md](TRD.md#91-input-modes-and-turns), section 9.1, gives the rule in full, both assumptions and what was measured.
4. The call has said nothing else since the question, except “Please say yes or no.” An answer, the connection notice, the outcome of a request or help in between is enough for a yes not to count. Alerts, corrections, the reading of the bill, and what the call says by itself when the basket is marked ready or is edited after that, wait until the question is answered ([section 6.6](#66-announcement-queue)).
5. The call is not still working out something that the caller said before.
6. The item on the bill, or the request to be withdrawn, is as it was when the question was read. For an addition, the item has not come on the bill since.
7. The 45 seconds are not up.

For a caller this means: wait until the call has finished speaking, then say “yes”. A yes said over the message, or one that comes so soon that it may have been begun too early, is asked for again. That can also happen to a yes said straight after the message, above all when the platform does not report the end of the question by itself. A plain “yes” is the best answer: a longer one needs more time, so it is asked for again more easily.

A fresh 1 needs neither the third condition's check of how late an answer comes nor the fourth condition: it counts as soon as the guard window after the whole message has passed. It stays the answer to a question that was heard out.

**When a yes does not count.** Nothing is sent or withdrawn. The call says so and, unless the table says otherwise, reads the question again. Only an answer after the new reading counts.

| Why the yes did not count | For a request | For an offer to withdraw |
|---|---|---|
| It may have come too early: it came while the message was certainly still playing or waiting to be played, cut it off, came in the guard window after the message had finished, showed a first sign too early, or came too soon after the question or after other words | “That may have come too early, so nothing was sent. Let me ask again.” | “That may have come too early, so your request was not withdrawn yet. Let me ask again.” |
| Another reason: earlier words were still being worked out; the call had said something else since the question; the call had stopped reading the question after three interruptions; or the request was not read at all, since the bill cannot be checked | “Nothing was sent yet. Let me ask again.” | “Your request was not withdrawn yet. Let me ask again.” |
| The call cannot tell whether the message finished playing. With the default setting that is so for a yes after the message, and for one that came while it still played and did not cut it off | “I could not confirm that the message finished playing, so nothing was sent. I will read it again.” | “I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.” |
| The same, once the call has read the question again twice in a row for it. The question is not read again. | “I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.” | “I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.” |
| The item or the request changed. The question ends. | “Instant coffee changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.” | “The status of your request changed, so it was not withdrawn. You can ask for its status.” After a 1 the last sentence is “Press 6 for its status.” |

When the item of an addition is on the bill by the time of the answer, the last row has other words for it: “Nothing was sent. The bill shows one packet of filter coffee.” When it came on the bill and is off it again, the caller hears the words of that row.

An offer that the call made by itself has one line for this: when its item changes on the bill, it ends with “All right, nothing was sent.” The change itself is told once, by the reading of the bill.

A yes that cut the message off gets the words of the first row, with the default setting too, and so does one that comes right after unfinished words. While the call has not been able to tell anything about the playback of this question, as on every phone call with that setting, such a yes counts towards the same two readings.

With `PLAYBACK_TRACKER=event` the call can tell, when a yes comes, that the message is still playing or waiting to be played. Such a yes gets the words of the first row and the question each time, until the 45 seconds are up. It never sends or withdraws anything, and it is not counted towards those two readings. The readings it asks for are played one after another. When several of them wait, that can take longer than the call waits in silence. The call then says the line of the third row by itself and reads the question again, and that is counted towards the two readings. Readings already handed to the platform can also play on after the 45 seconds, and the line that the time is up is then heard after them. If something puts the playback in doubt, such as a key pressed during the message or a platform error, a yes that did not cut the message off gets the words of the third row instead, and is counted towards the two readings. Once the call has said the line of the fourth row, a yes hears that line again, until a reading of the question is known to have finished.

When the 45 seconds are up, the caller hears it at that moment: “That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.” or “The offer to withdraw timed out. Your request was not withdrawn.” For an offer that the call made by itself, the line is “All right, nothing was sent.” A yes after that finds nothing waiting.

A sound before a yes could count, such as a cough, belongs to the caller's next words. So does the start of words that the platform never reports as finished. The next yes then counts as begun too early. A short word that the platform hands over on its own less than 2.52 seconds before a yes, such as “um”, keeps that yes from counting too. In each case the caller hears the line and the question, and the yes after that can count.

**A clear no** cancels at any time, also while the question is being read. The caller hears “Request cancelled. Nothing was sent.” or, for an offer to withdraw, “Your request was not withdrawn and is still open.” If that request is no longer open, the call says “Your request was not withdrawn. You can ask for its status.” After a 2 the last sentence is “Press 6 for its status.”

**A question that the call asks back.** While a request waits, the call can ask something else, such as “Do you mean instant coffee?” A yes that began after that question was sent, by the same rule, with nothing said since, answers that question. The word “yes” has to reach the call 3.12 seconds or more after that question was sent. It never sends or withdraws anything. If it is not certain that the yes began after that question, it is not taken as the answer to it. It does not count for what waits either: the caller hears the line that the table above gives, usually “Nothing was sent yet. Let me ask again.” or, for an offer to withdraw, “Your request was not withdrawn yet. Let me ask again.” The question that waits follows, except after the line of the fourth row. If a yes to the question back completes a new request, that request gets a readback and needs a yes of its own. If it completes a question about the bill, the call answers that. A no still cancels the request that waits, and the call names what is gone: “Your request for tea was cancelled. Nothing was sent.” The question back is dropped. For an offer to withdraw, the no keeps the request, in the words above.

**An unclear answer** goes on as ordinary speech. What follows is for a request that the caller asked for and for an offer to withdraw; an offer that the call made by itself is described below.

- A new request replaces the request that waits, and is read back. The call first names the request that is gone, once and as a line of its own: “Your request for tea was cancelled. Nothing was sent.” It does not say this when the new request only corrects the old one: it is for the same item, and both change the quantity or remove the item, as with “No, make it three” or “Actually, remove them”. Nor does it when the caller asks again for the same kind of review of the same item, or for another number of the same item to be added. A request for help never corrects another. The new readback then comes alone. The line is not part of the readback: a repeat, 7 and every later reading leave it out, and it is not said again if the caller cuts it off or a platform error comes while it is said. If the call refuses the new request, the old one goes on waiting and the line is not said. When the call cannot check the bill at that moment, it says the line too, and then the words in place of the readback ([section 6.8](#68-fixed-lines)). While an offer to withdraw waits, a new request is refused, because one is still open.
- When the call has understood the words and answered them, it reads the question again right after its answer, once. That holds for one question or several about the bill, also when the fact cannot be given, for the status, help, and a change of a watch or of the alerts. It holds too when the call says why it cannot take up a request: the item is not on the bill, the words were no request, the caller said no to a question that the call asked back, a price can be checked but not set, the quantity is out of range, nothing would change, or a request is already open. After the status, an offer to withdraw is made afresh, as 6 does, while the request can still be withdrawn.
- When a change is refused because the checkout is closed or the call is not connected to one, the caller hears only that, for example “The checkout is closed. Nothing was sent.” The question is not read again after it, since the request that waits could not be sent either.
- When the call cannot help, did not catch the words or could not use all of them, it says so, “I can't help with that.”, “Sorry, I didn't catch that.” or “I could not use all of what you said.”, and reads the question again.
- When the whole answer is “okay”, “ok”, “sure”, “right”, “alright”, “all right” or “fine”, said once or twice, the call says “Please say yes or no.” and reads the question again. The language model is not asked. None of these is ever a yes. A longer answer that is no clear yes or no, or two different ones of these together, is ordinary speech. So are these words when a yes could not count or they were likely meant for something else: once the call has said that it still cannot tell whether the caller heard the whole question; for a request while the bill cannot be checked; and when the last thing the call said is a question of its own, such as “Do you mean instant coffee?” They then go to the language model as other words do.
- When the call asks a question back, the question that waits is not read again at once. A 1 pressed then does not count, as said above under “The readback and the gate”.

After each such new reading, only a yes or a 1 that comes after it counts. There is one exception. Once the call has said that it still cannot tell whether the caller heard the whole question, it no longer reads the question again by itself after the caller's words, whether it answered them or not. The line for words that it could not take up then follows the rule of [section 6.1](#61-speaking-rules). At the first failure in a row for this question it names no key, for example “Sorry, I didn't catch that. Please say it again.” From the second failure in a row on, and always after two questions back in a row on the same task, it ends with what to say and the keys beside it, for example “Sorry, I didn't catch that. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.” Failures from before the call stopped reading the question count too. [Section 6.8](#68-fixed-lines) has the endings. Help asked for in speech then offers no yes ([section 6.8](#68-fixed-lines)), until a reading of the question is known to have finished; nor does it for a request while the bill cannot be checked. “Repeat” or 7 has the question read again.

**An offer to ask the cashier.** When a question alone in its sentence has no answer in the data, the call says so and reads back a request for help in the same message: “I don't have that information. Ask the cashier about the tea? Please say yes to send it, or no to cancel it.” It does the same when the model takes such a question for a request to ask the cashier ([F04](#f04-clarification-and-request-types)). The offer is about an item only when the model's reply gives exactly one item that is on the bill and the caller's words bear it out: they name it and ask about no other item on the bill, or they name no item and point at one, as “this” does, and it is the item spoken of before, or nothing was spoken of that they could mean. In every other case the offer comes without an item: “Ask the cashier a question about an item?” So it is for “When does this expire?” when the reply gives no item.

- It is sent only by a yes or a fresh 1, which count by all the rules above. A clear no or 2 cancels it. The cashier sees the topic and the item, and not the question.
- Silence gives it up. After 10 seconds in which the caller does nothing, counted from the end of the message, the call says “All right, nothing was sent.” They count anew from the end of the next reading when the caller asked for it (“repeat”, “which keys” or 7), when an answer did not count, and when a reading was cut off. “Please say yes or no.” still comes after about 5 seconds and leaves the 10 seconds running. Where the end of the message is not reported, they count from its estimated end. So it is, too, for the question asked again after a key during the message that left the playback in doubt. When a line before the message is reported as played or cut off, the estimate counts from that report. On a call that is never told the end of a message the gate can read the offer again by itself. That starts nothing again, so the offer ends 10 seconds after the estimated end of its first reading.
- A sound without words after the message, such as a cough, starts the 10 seconds again from that sound, and does nothing more: when the question is read again after it, the 10 seconds go on as they run. While the platform reports that the caller is speaking, the offer is kept, but that report counts for only 10 seconds after the caller's last sign. Then the 10 seconds of silence run. So a report that never ends does not keep the offer waiting.
- Keys act as at every readback. 1, 2, 7 and `*` do what they do there. Any other key does nothing to the offer and is not treated as a hotkey, except that `#` opens the keypad menu once three interrupted readings have stopped the replays. Pressed once the call knows that the message has finished, such a key does not start the 10 seconds again either.
- Whenever the offer ends by itself, the call says “All right, nothing was sent.” and nothing else about it. That is so after the silence, when its 45 seconds are up, and when its item changes on the bill.
- Other words give it up too. The call answers them as if there had been no offer and does not mention it. “Okay” and the words like it do the same: they never send it. “Repeat”, “which keys” and a yes that did not count keep the offer, and it is read again. A new request takes its place without the line that the old one was cancelled.
- The call makes no offer when the sentence held anything else, while a request or an offer to withdraw waits for its answer, while a request is open or the call cannot tell whether one is, while the bill cannot be checked, when the checkout is closed, while speech is paused, or when the call is ending. The caller then hears one of the other answers in [F02](#f02-bill-queries).

**When the keys are named.** [Section 6.1](#61-speaking-rules) has the rule for the whole call. In three cases the message names the keys. The words with the keys then stand in place of the sentence “Please say yes to send it, or no to cancel it.” or “Please say yes to withdraw it, or no to keep it.”:

- After two failures in a row for this question. A failure is a yes that did not count, a 1 that did not count because the caller's words were still being worked out, words that the call could not help with, did not catch or could not use in full, or “okay” and the words like it that get “Please say yes or no.” The offer of the keypad after two questions back in a row on the same task counts as the second failure, so the message that follows it names the keys. “Repeat”, “which keys” and 7, which only ask for the question again, leave the count as it is. Other words that the call understood set it back to none, whether the call answers them or asks something back. After two failures in a row the question is followed by “Say yes or no, or press 1 for yes, 2 for no.” This holds with either setting of the playback tracker. With the default setting a 1 counts no more than a yes does: the call says that it could not confirm that the message finished playing and reads the question again. 2 still cancels.
- When the caller asks for them, for example “which keys”. The same words follow. Later readings of the question keep them until the call has answered a question about the bill or the confirmation ends.
- While speech is paused, for a request prepared by key and for an offer to withdraw. Nothing said can be an answer then, so only “Press 1 for yes, 2 for no.” follows the question.

Saying “repeat” reads the question again, as 7 does. None of the short sentences of [section 6.2](#62-key-map) counts as a failure.

**When nobody answers.** About 5 seconds after the whole message has finished, the call says “Please say yes or no.”, once for each reading. If the call has said something else since the question, it reads the question itself again after about 5 seconds of silence, and then says “Please say yes or no.” once more. It reads the question itself again, too, when words that the caller said before were never worked out: a yes would not count then. If the call has dropped those words, for example because a key ended them, it reads the question after about 5 seconds of silence. If it is still working them out, it waits for the answer to them first, and reads the question only when none has come about 15 seconds after the words. It reads the question for such words only once until the caller does something. If the call cannot tell whether the question finished, it says so after about 5 seconds and reads it again. It does that at most twice in a row, counting the readings after a yes, and then says the line of the fourth row of the table once. The 45 seconds can be up before that. The caller then hears that the time is up instead. So, on a phone call with the default setting, a caller who says nothing hears the question read again once or twice, depending on how long it takes to say, and then that the time is up. While speech is paused there is no reminder. An offer to ask the cashier is given up after 10 seconds of silence, as said above.

**Right after the answer.** For 10 seconds after an answer that settled the question, if the caller does nothing else in between:

- A yes repeated after a yes or a 1 that sent or withdrew a request does nothing, and the call says nothing.
- A no after a request was sent hears “Your request was already sent. To withdraw it, ask for its status.” while it can still be withdrawn. After that the caller hears how the request stands.
- A no after a withdrawal hears how the request stands.
- After a yes or a 1 to an offer to withdraw that was refused or failed, a yes or a no hears how the request stands. If that cannot be told, the call says so. Nothing is withdrawn.
- A yes or a no after a request that could not be sent hears “Nothing was sent.”
- A no repeated after a no or a 2 does nothing, and the call says nothing, unless that no surely cut off the line that told of the cancelling before any of it was heard. Then the call says that line again. If the line said that a request was not withdrawn, and that request has been withdrawn, approved or closed since, the call says the status of the latest request in its place.

The line at Ready can follow the answer and ask “Shall I read every item?” A yes that certainly began after that question was sent, by the rule above for a question that the call asks back, answers it: the bill is read, and nothing is sent or withdrawn. A no that certainly began after it gets “All right.”, and nothing is read. But within 10 seconds after a yes or a 1 that settled the question before, a no gets what the list above says. A yes or a no that may have been begun before “Shall I read every item?” does not answer it, and nothing is read for it.

**What the log keeps.** One line for each spoken answer to a waiting question, with two fixed words: `answer` (`yes`, `no` or `unclear`) and `result`, what came of it. It never holds the words or how many there were. Its result can say that the answer began too early or that its beginning could not be told, and the line carries the time it was written, as every log line does ([TRD.md](TRD.md#16-logging-and-metrics)).

**Two accepted risks.** The call cannot tell who spoke. A clear yes from someone nearby, said after the question has ended, can put a request on the cashier's screen. The cashier still decides, and nothing on the bill changes until then. All other background speech must send nothing.

The call also judges only by time when a yes was begun, and the platform promises no limit for handing words over. If it is once slower than the call allows, a yes begun before the question had ended can put a request on the cashier's screen, or withdraw one. The cashier still decides about a request.

**What else the rule relies on.** A yes begun before the caller had heard the question to its end can also count if the platform once reports a question as played before its sound is over, or if sound takes longer to reach the caller and to come back than the guard window allows for. The first has not been seen on a call, and the second has not been measured. [TRD.md](TRD.md#91-input-modes-and-turns), section 9.1, says what this rests on.

### 6.6 Announcement queue

Priority, highest first:

1. Safety or feed-loss notice.
2. Confirmed request outcome.
3. Direct answer.
4. Optional alerts.
5. The reading of the bill.

Rules:

- The call does not talk over the customer, with a limit of 10 seconds and with some lines that do not wait:
  - These lines are held while the platform reports that the caller is speaking, and for a quiet window of 1.5 seconds (configurable) after the caller stops: an optional alert, the correction of a value while speech is not paused, a line of the reading, and an outcome or a line at Ready that is to be said again.
  - They wait 10 seconds at most after the last sign of the caller: their words, an interruption, or a report that they began or stopped. The report that the caller has stopped can be lost, and would otherwise keep the bill silent. So any of these lines can begin over a caller who speaks for longer without a new sign.
  - These lines do not wait for the caller to stop: a safety line, an outcome that is said for the first time, an answer, the correction of a value while speech is paused, what the call says as the cashier accepts the caller, the line at Ready when it comes for the first time, the line that the earlier review total no longer stands, and what is said as the call ends, the final bill among it.
- The reading is said one line at a time. Each line is put together from the bill as it is sent, and only once the line before it is over and nothing else waits. So whatever comes before it in this order waits at most for the one line that is being said.
- While a request, an offer to ask the cashier or an offer to withdraw waits for its answer, also while speech is paused, the call holds back:
  - every line of the reading and every optional alert;
  - each announcement about the item that is followed;
  - the correction of a value that it has already said;
  - what it says by itself when the basket is marked ready, or is edited after that.
- After a yes or a 1 to withdraw a request these lines also wait for the register's answer, 5 seconds at most, so that the caller first hears what became of the request.
- A line that is held back keeps nothing else waiting. Once it may go, it is put together from the bill as it is then, and comes after what the call says to the answer. It is left out when another line has told the value meanwhile, or when the bill is back to what the shopper knows. That following an item has ended is told all the same.
- [F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat) says when the two lines about a basket marked ready are said, and what they leave out. Neither is said once the checkout or the connection to the lane has ended. When the cashier completes the checkout, what the reading has not told yet comes before the closing words, and after it the final bill when the line at Ready was not heard. The closing words are always the last.
- If the call cannot tell whether a question waits, it says a correction and the two lines about a basket marked ready, and holds back the rest ([TRD.md](TRD.md), section 9.2).
- Some lines can still come between the question and the answer: the connection notice, the outcome of a request, and the notices that a request was not received yet or keeps the basket from being marked ready. A spoken yes after one of them does not count, and the question is read again. A fresh 1 still counts ([section 6.5](#65-confirmation-discipline)).
- What a line said counts as told once the line is over and nothing cut it off. The platform can report the end of a line. Where it reports nothing, as with the default settings, the line is over when the estimated time of its words has passed. A key ends a line at once. A line that was cut off, or that the platform refused, has told nothing, and what it was about is said again.
- Fast updates are coalesced: updates within 750 milliseconds (configurable) yield one announcement. One logical change yields one announcement, even when a watch and a request both match. When the change also makes false a value the call is still saying, and the announcement does not give the new value itself, the call corrects that value in a line of its own. That line leaves out the answers that the announcement has already given; a corrected line price still names the quantity, and any discount, it is for.
- While every item is read, a value whose line was heard to its end, by the platform's report, is not corrected in such a line: the reading tells the new one. A value that is still being said is corrected, and then not read as well.
- That correction takes an optional alert's place in this order and waits like one, but no alert setting turns it off. While speech is paused it is said as a direct answer, after every other answer that waits, so it comes before an interrupted outcome that waits to be said again. An optional alert about the same change that the pause holds back is said once speech is on again. A quantity or a discount that the correction has already given is then heard a second time, unless a question that waited for its answer had held that alert back as well.
- Repeat refreshes amounts from the latest state. When a request's outcome is the last thing the call said, leaving out the keypad menu's lines, 7 and a spoken repeat say the latest request's status as it stands then, without the offer to withdraw it. They say it too in place of an answer that said “Nothing was sent.” when a request was sent after that answer. They also say it in place of an answer that said a request was not withdrawn, once that request has been withdrawn, approved or closed, or another request has been sent.
- An interrupted outcome is kept for replay. It is replayed at the next pause in the conversation, before any optional alert or line of the reading, and on 6 or 7. It waits while the caller is still speaking, but at most 10 seconds after the last sign of them. While speech is paused, voices do not hold it. When the call ends, it is said at once, before the closing words. Once the checkout is completed, it names no item and no amount ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)). An outcome that is said for the first time does not wait for a pause.
- After a line of the reading, 7 and a spoken repeat say what that line was about again, from the bill as it is now.
- Help and repeat work without the language model.
- The welcome is ordinary tracked speech, like every other message. When a key or spoken words are handled before a waiting line has been sent, the call can say that line without a sentence that names a key or words to say, or not say it, where they would no longer do what the sentence says. The first time the welcome and the solo start line are said, the welcome's first three sentences, and the sentence that the cashier is simulated, are never left out for this reason.
- The line after a dropped connection ([F08](#f08-recovery)) is not tracked speech: the platform says it in its own voice.

### 6.7 Pause mode

- Once a call is connected to a bill, staffed or solo, `*` pauses or resumes speech interpretation, except in the keypad menu. “Stop listening” pauses it as `*` does. Only `*` turns it back on.
- In pause mode the application discards new speech, and the call asks the platform to let only keys, not speech, interrupt its messages. On the live calls with the keypad test flow the platform did so: words spoken over the paused call did not cut it off, and keys did. Pause has not been tried on a phone call with the conversation.
- Request outcomes and keypad controls keep working. Optional alerts are not spoken.
- Pausing the listening does not stop the reading: the bill is read on as the shopper has set it. It asks no “Shall I go on?” then, since no yes would be taken. To stop the reading, the shopper says “stop reading” before the pause or after it.
- Entering pause cancels any unsent draft.
- The pause message explains that the microphone may still send audio to the speech providers.
- Alerts are switched by speech only, so they cannot be changed while speech is paused. The pause message says so. The same holds for how much of the bill is read, which the message does not mention.

### 6.8 Fixed lines

The words the call says at these moments, as built. Item names, counts and amounts are examples: they come from the catalog and the current register state. A line about a closed request leaves out the item, the count and “You can make a new request.” once the lane or the checkout has ended, and the item and the count while the bill cannot be read. A sentence that names a key or words to say is left out where they would no longer do what it says. With no question waiting and the keypad menu not open, a line for words that the call could not take up names the keys, also at a first failure, if speech has been paused by the time it is said. Help asked for in speech is then the list of keys that 0 gives. The lines for each request state are in [section 7.4](#74-request-states), and what each key says is in [keypad.md](keypad.md).

| Moment | Words |
|---|---|
| Welcome | “Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call. To try the demo, say demo. If you have a code from the cashier, say code.” |
| Second repeat of the choices after silence | “To try the demo, say demo. If you have a code from the cashier, say code. You can also press 1 for the demo, or 2 if you have a code.” |
| Speech at the welcome that was not understood | “Please say demo to try the demo, or code if you have a code from the cashier.” From the second time in a row also: “You can also press 1 for the demo, or 2 if you have a code.” |
| Two unanswered repeats of the welcome | “No choice was made, so this call will end now. Goodbye.” |
| Start of a solo demo | “This is a solo demo, and the cashier is simulated.” |
| The cashier has accepted the caller | “Connected.” |
| After either of these, with nothing on the bill | “Nothing is scanned yet. I will read each item as it is scanned.” |
| What is on the bill already, after either of them | On the sample bill: “Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.”, then “Tea, one box, one hundred sixty rupees.” |
| An item scanned for the first time | “Instant coffee, two hundred grams, two hundred forty rupees.” With more than one: “Instant coffee, two packets of two hundred grams, four hundred eighty rupees.” With a discount: “Rice, five kilos, three hundred sixty rupees, after a discount of forty rupees.” |
| A quantity that changed | “Instant coffee again. Two packets now, four hundred eighty rupees.” By more than one at once: “Instant coffee. Four packets now, nine hundred sixty rupees.” Fewer: “Instant coffee. One packet left on your bill, two hundred forty rupees.” |
| An item taken off | “Bread was taken off your bill.” When it is scanned again after that: “Bread again. One loaf now, one hundred rupees.” |
| A discount put on or taken off | “Rice now has a discount of forty rupees. It costs three hundred sixty rupees now.” “Rice no longer has a discount. It costs four hundred rupees now.” |
| Several changes in one line | “Bread, one hundred rupees, and tea, one hundred sixty rupees.” |
| A price that cannot be given | “Rice, five kilos, price unavailable.” |
| The total, when the bill has changed | “Your current total is one thousand one hundred forty rupees.” The first time with an offer that is not on the bill: “Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.” While a request is open, the last sentence is left out. |
| Once in a call, after the first total | “You can ask me anything about it, or say only totals, or stop reading.” |
| “Read every item” as a setting | “From now on I will read every item as it is scanned.” |
| “Only totals” | “From now on I will read only the total, when it changes. To hear every item again, say read every item.” |
| “Stop reading” | “From now on I will read the bill only when you ask. To hear every item again, say read every item.” |
| “What did I miss?”, nothing left to tell | “Nothing is new on your bill.”, then the total |
| A reply about alerts or a followed item, while every item is read | Ends with “For now I read every item and every change anyway.” |
| The bill was lost while a question was being worked out | “I cannot check your bill right now. Please ask me again in a little while.” When the bill can be read again as the line is sent: “I did not catch that. Please say it again.” Neither is said when the feed-loss notice came after the question, or while a request waits, whose question is then read again. |
| A clear no to “Shall I go on?” or “Shall I read every item?” | “All right.” |
| Code entry | “Please say the six-digit code from the cashier.” From the second failure on: “Please say the six-digit code from the cashier, or type it on the keypad.” |
| Part of a code said, then quiet | “I heard three digits so far.” |
| Spoken digits dropped | “Please say all six digits of the code.” From the second failure on: “Please say all six digits of the code, or type them on the keypad.” After a correction or star, “Let us start again.” comes first. |
| Speech during pairing that was not understood | At the code: “I did not catch that.”, then the prompt for the code; after part of a code was said, words without a number get no line. At the readback: the question again, and from the second time in a row with the keys. |
| “Help” in the code entry | “Say the six-digit code from the cashier, or say, go back. To hear the keys, say, which keys.” |
| “Go back” in the code entry | “Going back.”, then the choices of the welcome |
| “Help” at the store and lane readback | The readback with its question again, then “Please say yes or no.” |
| Any speech while the cashier has not answered | “Waiting for the cashier to accept.” |
| Store and lane readback | “That is Lane 4821 at Hear My Cart Demo Store. Shall I connect you?” With the keys: “That is Lane 4821 at Hear My Cart Demo Store. Shall I connect you? Say yes or no, or press 1 for yes, 2 for no.” Without the question when 1 came first ([F01](#f01-pairing-and-isolated-baskets)). |
| Wrong code, spoken | “That code was not accepted. I heard four, eight, two, one, five, six.”, then the prompt for the code |
| Third wrong code | “That code was not accepted. Pairing is not available on this call.”, then the choices of the welcome. After a spoken code the digits that the call heard come between the two sentences. |
| Words after the link that may have been begun before it, that came too soon after it, or whose beginning the call cannot tell; or a sound of the caller that ended a question still being worked out, with no words and no key for about 5 seconds after it ([F04](#f04-clarification-and-request-types)) | “I did not catch that. Please say it again.” From the second failure in a row on: “I did not catch that. Press the hash key for the keypad menu, or 0 for help.” |
| “Help” or “What can I say?”, no question waiting | On the sample bill, staffed, no request open: “You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.” The examples are two items that are on the bill, or the same one twice when it is the only one. Before the last sentence there is room for one sentence on the reading or on the end of a solo demo. The sentence on the reading is “To hear less, say, only totals, or, stop reading.”, or “To hear every item again, say, read every item.” once the caller has turned the reading down. It is left out when the basket is marked ready. In a solo demo with no request open, it is said while the simulated cashier still has items to scan. Once its list is done, “When you are done, say, I'm finished.” takes its place. The call learns that the list is done from the simulated cashier's next answer, about 1 second after the last line is over. Where the platform does not report the end of a line, that is about 1 second after the estimated end. Until then help has the sentence on the reading. While a request is open, “You can also ask how your request stands.” takes the place of the sentence on a change, and the sentence on the reading follows it, in a solo demo too. While prices or discounts are incomplete, the first example is “is the rice on my bill”. With no items: “No items are on your bill yet. Once one is scanned, you can ask about it or ask for a change.”, then the sentence on the reading, or on the end of a solo demo, as above, and the last sentence. When neither the reading nor the end of a solo demo has a sentence, as on a staffed call whose basket is marked ready, no request is open and the checkout is open, “You can also ask the cashier to add an item, or for help.” comes before the last sentence. While the bill cannot be checked: “I cannot check the bill right now. Please ask again in a little while.” or, with a request open, “I cannot check the bill right now. You can still ask how your request stands.”, then the last sentence. |
| “Help” or “What can I say?” while a request or an offer to withdraw waits for its answer | “You can say yes or no, or ask about your bill. To hear the keys, say, which keys.”, then its question again |
| The same, once the call has said that it still cannot tell whether the caller heard the whole question ([section 6.5](#65-confirmation-discipline)) | For a request: “You can say no to cancel your request, or ask about your bill. To hear the keys, say, which keys.” For an offer to withdraw: “You can say no to keep your request, or ask about your bill. To hear the keys, say, which keys.” No question follows. |
| “Help” or “What can I say?” while a request waits for its answer and the bill cannot be checked | “You can say no to cancel your request. To hear the keys, say, which keys.” The line in place of the readback, below, follows, or nothing once the call has said that it still cannot tell whether the caller heard the whole question. |
| No usable answer from the language model, in time or at all, or words in which it found no sense | “Sorry, I didn't catch that. Please say it again.” From the second failure in a row on, of whatever kind the first was: “Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.” While a request or an offer to withdraw waits for its answer: “Sorry, I didn't catch that.”, then its question again, except in the case of the row after the next. When questions in the same sentence have just been answered, “I didn't catch the rest.” stands in place of “Sorry, I didn't catch that.” |
| After two questions back in a row on the same task | “You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.” While a request or an offer to withdraw waits for its answer: “You can use the keypad instead.”, then its question again with its keys, except in the case of the next row. |
| Words that the call could not take up while a request or an offer to withdraw waits for its answer, once the call has said that it still cannot tell whether the caller heard the whole question ([section 6.5](#65-confirmation-discipline)) | At the first failure in a row for that question: “Sorry, I didn't catch that. Please say it again.”, “I can't help with that. Say help to hear what you can ask.” or “I could not use all of what you said. Please say it again in fewer words.” From the second failure in a row on: “Sorry, I didn't catch that.”, “I can't help with that.” or “I could not use all of what you said.”, then the ending for what waits. After two questions back in a row on the same task, always: “You can use the keypad instead.”, then the same ending. For a request it is “Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.” For an offer to withdraw it is “Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.” For a request while the bill cannot be checked it is “Say repeat or press 7 to try again, or say no or press 2 to cancel it.” While speech is paused, the line names the keys alone. No question follows. |
| Key with no action | “That key does nothing here.”, said alone where 0 does nothing. Elsewhere what 0 does follows: “Press 0 for help.”, “Press 0 to hear the choices again.”, “Press 0 to leave the keypad menu.” or “Press 0 to go back to the item list.” |
| Readback of a request | “Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.” With the keys, the last sentence is “Say yes or no, or press 1 for yes, 2 for no.” While speech is paused, it is “Press 1 for yes, 2 for no.” |
| Readback of an addition | “Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?” With more than one: “Ask the cashier to add three packets of filter coffee, two hundred grams, at two hundred sixty rupees each?” Then the same last sentence as above. The price is left out while the store's list cannot be read. |
| Readback of a request for help | “Ask the cashier a question about an item?”, “Ask the cashier to replace an item?”, “Ask the cashier for an item that is not in the store's list?”, “Ask the cashier for a bag?”, “Ask the cashier for help with packing?”, “Ask the cashier about paying?”, “Ask the cashier about the receipt?”, “Ask the cashier to wait a moment?” or “Ask the cashier to talk with you?” About an item on the bill: “Ask the cashier about the tea?” or “Ask the cashier to replace the tea?” Then the same last sentence as above. |
| An offer to ask the cashier, after a question that the data cannot answer | “I don't have that information. Ask the cashier about the tea? Please say yes to send it, or no to cancel it.” |
| That offer ends by itself: after 10 seconds of silence, when its 45 seconds are up, or when its item changes on the bill | “All right, nothing was sent.” |
| The item of an addition came on the bill before the answer, or was on it already | “Nothing was sent. The bill shows one packet of filter coffee.” |
| Offer to withdraw | “Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.” An addition: “Do you want to withdraw your request to add filter coffee?” A request for help: “Do you want to withdraw your request to the cashier about the tea?” or “Do you want to withdraw your request to the cashier?” With the keys and while speech is paused, the last sentence is as for the readback of a request. |
| In place of the readback of a request, while the bill cannot be checked | “I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.” After two failed answers in a row for this request, after “which keys”, and in answer to a key that did nothing, the last sentence is “Say repeat or press 7 to try again, or say no or press 2 to cancel it.” While speech is paused, it is “Press 7 to try again, or 2 to cancel it.” |
| A key that does nothing to a request that waits unread because the bill could not be checked | While the bill still cannot be checked: the line above, in the form that names 7 and 2. Once it can be checked again: “That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.” While speech is paused: “That key did not count. Nothing was sent. Press 7 to hear the request again, or 2 to cancel it.” |
| “Okay”, “sure”, “right” or the like alone in answer to the question of a request or an offer to withdraw | “Please say yes or no.”, then the question again. They give up an offer to ask the cashier. [Section 6.5](#65-confirmation-discipline) has the whole list and the cases in which these words go to the language model instead. |
| About 5 seconds of silence after either question, or after the question of the store and lane readback | “Please say yes or no.”, once for each reading. [Section 6.5](#65-confirmation-discipline) says when the question of a request or an offer is read again instead. |
| A yes to either question that does not count, or a 1 while the caller's words are still being worked out | The lines in [section 6.5](#65-confirmation-discipline) |
| A key other than 2 and star before either question can be answered, except where the row above on a request that waits unread applies | “That key came too early, so it did not count. Nothing was sent.” Between an interrupted reading and the next one: “The message was interrupted, so that key did not count. Nothing was sent.” For an offer to withdraw, both lines end with “Your request was not withdrawn.” in place of “Nothing was sent.” When the call cannot tell whether the question finished: the line for that in [section 6.5](#65-confirmation-discipline). |
| A clear no or 2 at a readback | “Request cancelled. Nothing was sent.” After a no to a question that the call has asked back: “Your request for tea was cancelled. Nothing was sent.” |
| A new request in place of the one that waits, unless it only corrects it ([section 6.5](#65-confirmation-discipline)) | “Your request for tea was cancelled. Nothing was sent.”, then the readback of the new request |
| A clear no or 2 at a withdraw offer | The request still open: “Your request was not withdrawn and is still open.” No longer open: “Your request was not withdrawn. You can ask for its status.”, or after a 2 “Your request was not withdrawn. Press 6 for its status.” |
| An offer to withdraw that ends without an answer | After 45 seconds: “The offer to withdraw timed out. Your request was not withdrawn.” When the caller pauses speech: “Your request was not withdrawn.” |
| An offer to withdraw that the call could not make | “I could not offer to withdraw your request. Your request was not withdrawn.” |
| Three interrupted readbacks | “The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.” For a request, while factual replies are withheld: “Say repeat or press 7 to try again, say no or press 2 to cancel it, or press the hash key for the keypad menu.” For an offer to withdraw: “The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.” While speech is paused, the second sentence names the keys alone, for example “Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.” |
| Request already open | “A request is already open. You can ask for its status.” In answer to a key, or while speech is paused: “A request is already open. Press 6 for its status.” While an offer to withdraw waits for its answer, its question follows. |
| No answer to a spoken question after 1.5 seconds | “One moment.”, once for that question. What follows is the answer, or the recovery prompt, unless a key, an interruption by the caller's voice, new words or a change in whether the bill can be checked end the question first. If only a sound of the caller ended it, the line above that begins “I did not catch that.” follows. Not said while a request or an offer to withdraw waits for its answer. |
| A request to take off, change or check an item that is not on the bill | “Filter coffee is not on the bill.” |
| A question about an item that is not on the bill | “Filter coffee is not on your bill. The store's price is two hundred sixty rupees for one packet.” An item in neither list: “I can't find that item on your bill or in the store's list.” |
| An offer of the store that is not on the bill yet | “Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.” While a request of the caller is open, the first sentence alone. Once the checkout is closed: “Rice has an offer of forty rupees off, which is not on your bill.” |
| One of several questions in a sentence that does not make clear which item is meant | “I'm not sure which item you mean. Please ask about it by name.” |
| Two or three questions in one sentence about what the total would be | When at least two of them get a total, after the last of these: “Each of these is worked out on its own. The bill has not changed.”, then the current total. With one total, the first of the two sentences is left out. |
| What was taken off the bill | “Bread was taken off your bill.” and, for a quantity that went down, “Instant coffee changed from two packets to one packet.” When all of that is back and the call knows every change: “What was taken off your bill is back on it.” With nothing taken off: “No item was taken off your bill since you connected.” When older changes can be missing: “I can tell only the latest three changes.” at the end, and “No item was taken off your bill completely.” before it when neither of the first two is said. |
| A question that neither the bill nor the store's list can answer, where the call makes no offer to ask the cashier | “I don't have that information. I can tell you what is on your bill, the sizes, the prices and the discounts.” Prices and discounts are left out while they are incomplete. Alone in its sentence, while a request is open and nothing waits for an answer: “I don't have that information. Your request is still open.” |
| More than three questions in one sentence | The first three answers, then “I can answer three questions at a time. Please ask the rest again.” |
| A list with more than six items | After each part but the last: “Shall I go on?” After a clear yes: the next part, or, when the lines of the bill have changed since, “The bill has changed.” and the list from its start. After a clear no: “All right.” Where the call may not ask: “There is more on the list. You can ask for it again afterwards.” |
| Several requests in one sentence | “I take one request at a time. Please ask again afterwards about removing tea and the price of rice.”, after the answers to any questions in that sentence. Then comes what the first request alone would get. |
| A request with a condition | “I can't pass on a condition, so this is the request without it.”, directly before the readback of the request. It is said once, and only when a readback follows. |
| A request of which a part was cut or taken out | “I could not use all of what you said. Please say it again in fewer words.” From the second failure in a row on, “Press the hash key for the keypad menu, or 0 for help.” follows. While a request or an offer to withdraw waits for its answer: “I could not use all of what you said.”, then its question again, except in the case of the row above on words that the call could not take up. |
| A question, a report or a negation that was proposed as a request, or words that only decline the cashier's help | “I did not take that as a request. Nothing was sent.” |
| A no to a question back about a request, with no other request waiting | “All right. Nothing was sent.” |
| A price that the caller wants set | “You can ask the cashier to check a price, but not to set one. Nothing was sent.”, or the readback of a price review |
| Unsupported request | On the sample bill, with no request open: “I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.” The middle sentence follows the bill and the request: with a request open it ends with “and how your request stands” in place of the change. While the bill cannot be checked: “I can't help with that. Say help to hear what you can ask.” From the second failure in a row on: “I can't help with that. Press 0 for help.” While a request or an offer to withdraw waits for its answer: “I can't help with that.”, then its question again, except in the case of the row above on words that the call could not take up. |
| Quantity out of range | For an item on the bill: “A quantity must be from zero to ninety-nine. Nothing was sent.” For an addition: “A quantity to add must be from one to ninety-nine. Nothing was sent.” |
| No change | “Nothing was sent. The bill shows two packets of instant coffee.” |
| No receipt after 5 seconds | “The register has not yet confirmed that your request is on the cashier’s screen.” |
| Declined | “The cashier declined your request for instant coffee. Two packets are on the register.” |
| Withdrawn | “You withdrew your request for instant coffee. Two packets are on the register.” |
| STALE | “Your request for instant coffee was closed, because the item changed on the bill. You can make a new request.” |
| EXPIRED | “Your request for instant coffee expired before the cashier acted on it. You can make a new request.” When the lane ends: “Your request was cancelled, because the checkout was reset.” or “Your request was cancelled, because the checkout was cancelled.” When the call itself ends, nothing is announced. |
| FAILED | “The register could not make the change, because the checkout is closed.”; “The register could not make the change to instant coffee, because the quantity was out of range.”; “The offer could not be applied to rice.”; “The register rejected the change to instant coffee.” While the call is paired and the checkout is open: “You can make a new request.” |
| Outcomes of an addition | Verified: “Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand four hundred rupees.” The cashier scanned it first: “Your bill already shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand four hundred rupees.” Either way, if the number on the bill has changed by the time this is said: “The register confirmed your request.”, then what the bill shows of the item now, and the total. STALE: “Your request for two packets of filter coffee was closed. Your bill shows one packet of filter coffee, two hundred sixty rupees. You can make a new request.” Declined: “The cashier declined your request for filter coffee.” FAILED: “The register could not add filter coffee, because the checkout is closed.” |
| Outcomes of a request for help | Done: “The cashier marked your request as done.” In a solo demo: “The simulated cashier has seen your request. In this demo nobody acts on it.” Check with shopper: “The cashier would like to check with you.” Declined, with no item: “The cashier declined your request.” |
| Ready refused, a request is open | “Your basket cannot be marked ready yet, because your request for rice is still open. You can ask for its status.” While speech is paused, the last sentence is “Press 6 for its status.” |
| End refused, or Ready on a basket already ready | “The checkout cannot be finished yet, because your request for rice is still open. You can ask for its status.” While speech is paused, the last sentence is “Press 6 for its status.” |
| Review total | “Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?” With something taken off: “Two different items are on your bill, one of each. One item was taken off your bill, bread.” While speech is paused, or when a yes would not be taken, the last sentence is “Press 7 to hear it again.” In the keypad menu there is none. When a yes would be taken but the bill is empty or cannot be read, the older form is said, which gives no count and ends “Say repeat to hear it again.” After an edit, 7 says “Your basket is no longer marked ready.”, the total and the same last sentence. |
| Solo, 8 or “I'm finished” before the last scan | “The simulated cashier scans the rest first. Then you will hear the review total.” |
| Solo, 8 or “I'm finished” while a request is open | After “I'm finished”: “A request is still open, so the review total cannot start yet. You can ask for its status.” After 8, or while speech is paused: “A request is still open, so the review total cannot start yet. Press 6 for its status.” |
| Solo, 9 with nothing waiting | “Nothing is waiting for the simulated cashier.” |
| Solo, after a resolved request | “Ask about another item, or say, I'm finished.” While speech is paused: “Speech is paused. Press star to resume, or 8 for the review total.” |
| “I'm finished” on a staffed call | “The cashier finishes the checkout.” It changes nothing. |
| Feed loss | “There is a connection problem. I cannot give current bill details right now.” |
| Watched line removed | “Instant coffee is no longer on the bill. I have stopped following it.” |
| Pause | “Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.” |
| End from READY | “The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.” Before it comes what the reading has not told yet, and then the final bill when the line at Ready was not heard ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)). |
| End of a solo demo | “The solo demo is finished, so this call will end now. Thank you, and goodbye.” |
| End from SCANNING | “The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.” |
| Reset | “The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.” |
| End of the lane's session | “The checkout session has ended, so this call will end now. To carry on, call again and ask the cashier for a new code.” |

## 7. Cashier screen and request lifecycle

### 7.1 Register screen

The register shows:

- the lane label and pairing state;
- the catalog and scan buttons;
- the itemised basket and discount controls;
- the running total;
- a persistent request panel with the current request;
- Ready and End controls, and Reset;
- the chime setting;
- the earlier requests, in words;
- an “Issue new code” button after a code becomes void, while no call is linked to the lane;
- an idle-session warning before expiry, with a control to stay signed in.

Rules:

- The register never shows a caller transcript, and a transcript is never used as a cashier note.
- A new card shows the item and size, unit price, existing and requested quantities, status and actions. A card for help has its topic as the title, and the item and size when it is about one. It shows no price and no quantities.
- The Requests section holds the newest request, open or just closed, as the full card. An older request that is still open stays there too, as a card above it. A closed card stays in its place with its result, its controls off, until the next request arrives.
- Earlier requests is the last section and is always there. Every other request has one entry in it, in words: the item and size, what was asked and how it ended, for example “Bread, 400 g. Remove the item: quantity from 1 to 0. Declined.” The request that arrived last comes first. The entries have no controls and are not folded away. While the page stays connected none is dropped, also after a Reset. After a reconnect or a reload the page gets only the open requests again, so a closed card and the earlier entries are gone. When a request becomes an earlier one, nothing is announced and focus is not moved.
- The order for reading and for Tab is Lane, Pairing, Catalog, Basket, Discounts, Total, Requests, Checkout, the chime setting, Earlier requests. A section with no control that is on has no Tab stop, and Earlier requests never has one.
- In a window of 1280 by 720, 1440 by 800 or 1920 by 1000 pixels, with the page at its top and text at its normal size, all controls of an open card and Ready, End and Reset are in view, however many earlier requests there are. Three things take more height: the refusal of a press on a card, a line for a request that closed while the register was disconnected, and a second open card. With any of these the lower checkout buttons can be out of view at the two smaller sizes.
- Where the page has two or three columns, Checkout stands in the same place with no request, with an open one and with a closed one. So a request that arrives does not put a control of its card where Ready was. A line for a request that closed while the register was disconnected moves Checkout down by its own height, and Checkout then keeps that place in the same way. A refusal, a second open card, or a card whose text takes more lines than there is room for can move Checkout down until it goes. In one column, on a narrow page or with much larger text, Checkout does not keep its place.
- An open card for a quantity or a removal also shows the change as two large numbers, for example 2 → 1, or 1 → 0 to remove a line with one packet. An open card for an addition shows 0 → 1 in the same way.
- The bill line that an open request is about is yellow and says what the shopper asks: “Shopper asks for 1”, “Shopper asks to remove this”, “Shopper asks for a price review”, “Shopper asks for a discount review”, “Shopper has a question about this” or “Shopper asks for a different one”. An addition and a request for help without an item mark no line. When the request is verified and the line is still on the bill, the yellow fades once. After any other end, and with reduced motion, it goes at once. If the computer's reduced-motion setting is switched while the page is open, the fade can play again for lines verified since the page last connected.
- At most one button is filled in: what the cashier most likely does next, such as Accept caller for a waiting caller or Change to 1 on an open card. It is a hint only, and every other button works as before. The fill does not change a button's size or place, so no button moves because it comes or goes. No button is filled in when there is no clear next step, for example while a code waits for its caller, while an approved change is on its way to the register, on a closed basket, or on an open lane just after the page connects, until everything has arrived. The [technical document](TRD.md#12-cashier-register-web) gives the exact order.
- The page keeps room for what a press changes. After a press on a control of an open card, on Accept caller, Reject caller, Issue code or Issue new code, on Start empty or Load sample when a lane is opened for the first time or after the session has ended, or on Load sample for a new basket, no other button that is on moves to where the pressed one was, so a double-click there does not press something else. Another button can still lie there after a press while the idle warning is shown, on Stay signed in or on another button, when opening a lane fails or a lane is opened after that, after a press that closes the newer of two open cards, where the window is so narrow that the page is one column, and where the page is scrolled to its end or near it. After Load sample has opened a lane, the Load sample button of the new basket can lie there until the sample lines arrive; the register loads them only once.
- Yellow stands for a shopper who is waiting: a pending caller, an open card and its bill line. Green stands for a verified request. Both are also said in words.
- A new card triggers one optional chime, a visual indicator and an accessible live announcement. A chime failure does not affect delivery. The box that switches the chime on or off stands after Checkout, outside the sections. Its note says that each new request is shown on the page and announced, with or without the chime.
- The register never steals keyboard focus and never hides a card in a disappearing toast.
- After a reconnect the register receives the current state and every open card again. For a request that closed while the page was disconnected, the page says so in words that stay: “The request for Instant coffee, 200 g closed while the register was disconnected. This page was not told how. Check the basket.” For a request for help the last sentence is left out, and the topic is named: “The request “A bag” closed while the register was disconnected. This page was not told how.” The words stand first in the Requests section, above the unresolved marker and the card, and not among the earlier requests. They stay until a Reset or a reload.
- A refused scan, quantity, removal, discount or card command is shown in words when the register's answer reaches the page; an answer still due when the connection is lost does not come after the reconnect. A refusal that is on the page goes when the next command of its kind is sent. When Reset brings a new basket, the refusals of scans, quantities, removals and discounts that are on the page go with the old basket, and that of a card command stays. A scan or a card command that is refused only after the new basket arrived is still shown. But a late refusal of a quantity, a removal or a discount of the old basket is not shown, because it names a line that is gone.

### 7.2 Request cards

| Card | Primary action | Alternatives |
|---|---|---|
| Instant coffee, 200 g, 2 → 1 | Change to 1 | Check with shopper, Decline |
| Remove bread, one loaf → 0 | Remove Bread | Check with shopper, Decline |
| Review price | Review against demo catalog and select Reviewed, no change | Check with shopper, Decline |
| Check rice discount | After review, Apply ₹40.00 Rice discount if available | Reviewed, no change, Check with shopper, Decline |
| Filter coffee, 200 g, “Add 1 to the bill”, 0 → 1 | Add 1 | Check with shopper, Decline |
| Help, titled “A question about an item”, “A different one of an item”, “An item that is not in the store's list”, “A bag”, “Help with packing or carrying”, “A question about paying”, “A question about the receipt”, “Please wait a moment” or “The shopper would like to talk to you” | Done | Check with shopper, Decline |

### 7.3 Cashier action rules

- A cashier action needs an active lane capability and the current request version. The line and authorisation are checked again inside the write.
- The P0 price review offers no custom price editor.
- A discount review for an item with no fixture offer can be closed with no change.
- Add 1 writes one new line, and only while the item has no line on the bill. That is checked inside the write, so a scan at the same moment never leads to the item being added twice.
- Done closes a request for help and writes nothing to the bill.
- An unresolved request shows a visible marker. Scanning continues.
- Ready is blocked while any submitted request is unresolved. The shopper hears the reason once for a given open request; further blocked attempts for the same request are not announced again.
- A request can still be sent while the basket is READY. The basket stays READY, and End is blocked while that request is open. If the cashier then applies a change, the basket returns to SCANNING, the review total is withdrawn and the update is announced. The line that the review total no longer stands leaves out the new total when the request's outcome is due to follow it and give that total, so that the total is not said twice. That outcome then gives the total, or says why it cannot, even if the bill has changed again, unless the lane or the checkout has ended. In every other case the line itself gives the total, if the bill can, unless the line had to wait for an answer ([F03](#f03-bill-read-aloud-watches-alerts-pause-and-repeat)). The shopper's request never changes the basket state by itself.
- End names the basket state the cashier pressed it in, SCANNING or READY. If the open basket is in the other state when End takes its turn, for example because of an edit just before it, End is refused: nothing changes on the register, the call says nothing about it, and the cashier's page can show the refusal only if the register's answer reaches it. The next End names the state the page shows by then: READY to complete the simulated checkout, SCANNING to cancel the lane.
- Ready, and an End that names READY on a READY basket, are refused at the moment they are pressed while an approved change is being written to the register or is not confirmed. A press refused this way has no effect later: the cashier presses again once the request has closed. The shopper still hears the reason once for a request. This does not apply to any other End or to Reset: these wait their turn, and End is judged by the state it finds then.
- When Ready is pressed while the register's source is stale, the call gives no review total: it says that the basket was marked ready and why the total is unavailable, and how to hear it again. Once the bill can be read again, “repeat” or 7 gives the review total.
- End from READY completes the simulated checkout. In staffed mode it triggers closing words, after what the reading has not told yet and, when the line at Ready was not heard, the final bill. Then the call ends.
- End from SCANNING, and Reset, cancel the whole synthetic lane. They explicitly invalidate requests and are never reported as a successful checkout. Reset starts a new generation on the same lane.

### 7.4 Request states

A status is a claim with evidence.

| State | Entry condition and permitted next action | Shopper message |
|---|---|---|
| DRAFT | Item resolved, parameters validated, unsent. Next: cancel (a clear no, 2 or pause), expire, be replaced by a new request, clarify or confirm. | “Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.” |
| QUEUED | A clear yes or a fresh 1 accepted once. The card is emitted. Next: wait for receipt. | “Sending your request.” |
| DELIVERED | The scoped register acknowledges it rendered this card on the active lane, or the simulated inbox accepts it. | “Your request is on the cashier’s screen.” In solo mode: “The simulated cashier received your request and is checking it.” If the request has moved on when this line is sent: “The simulated cashier received your request.” |
| DISCUSS | The cashier selects Check with shopper. The request stays open. | “The cashier would like to check the item with you.” |
| APPROVED_PENDING | The cashier authorises an exact operation. One conditional register command is sent. | After 2 seconds without a result: “Approved. I’m waiting for the register.” |
| VERIFIED | A committed, fresh snapshot meets the request. The request closes. | “Your bill now shows one packet. Your current total is nine hundred rupees.” (amounts from the snapshot). If the register already matched: “Your bill already shows one.” If the line of a quantity request shows a count other than the one asked for by the time this is said: “The register confirmed your request.”, then the line as it is now, for example “Two packets are on the register.” or “Instant coffee is no longer on the bill.” If the count cannot be said, the first sentence is said alone, with no total, unless the total was left to this message when the basket stopped being READY ([section 7.3](#73-cashier-action-rules)). If the item was removed and added again, the call says that instead: “Instant coffee was removed and added again. Two packets are on the register.” After a changed count, or an item added again, the total follows only if the cashier approved the change. |
| REVIEWED_NO_CHANGE | The cashier resolves a review without adjustment. The statement is checked against the bill. | “The cashier reviewed the rice offer. No discount was added.” For an item the store has no offer on: “The cashier reviewed your discount request for tea. No discount was added.” |
| DECLINED / WITHDRAWN | The cashier declines, or the shopper withdraws before approval. | Says which happened. Reports the quantity only if fresh. |
| STALE / EXPIRED / FAILED | Target conflict, pre-approval timeout, an open request that ends without a cashier decision, or a known rejected write. The obsolete operation closes. | Explains the reason. Offers a fresh request if still paired. |
| UNCERTAIN | Approval may have been applied but no verified result is available. Open and blocking. | “I can’t confirm the change yet. Please check with the cashier.” |

The messages in the table are those for a change or a check of a line. An addition goes through the same states, except that it is approved or declined and never closed as REVIEWED_NO_CHANGE. A request for help is never APPROVED_PENDING, VERIFIED, UNCERTAIN, STALE or FAILED: Done closes it as REVIEWED_NO_CHANGE, and otherwise it is declined, withdrawn or expires. Their messages are in [section 6.8](#68-fixed-lines).

Open states: QUEUED, DELIVERED, DISCUSS, APPROVED_PENDING and UNCERTAIN. Any of these counts as unresolved. Only one open request is allowed per basket. While one is open, a new change request is not drafted: the caller is told that a request is already open and, in answer to speech, that they can ask for its status, or, in answer to a key or while speech is paused, that 6 gives it. Questions still work.

### 7.5 Timers

The request deadlines and the pairing code validity are fixed by this specification and are not configuration. Values marked configurable are defaults.

| Timer | Value | Fixed or configurable | Starts | Effect |
|---|---|---|---|---|
| Draft expiry | 45 s | Fixed | Draft open without consent | Draft expires; the shopper can ask for a fresh readback |
| Offer to ask the cashier | 10 s of silence | Fixed | The message with the offer is over, or a later reading that the caller asked for or that followed an answer that did not count or a reading that was cut off. A sound without words counts from that sound; a report that the caller is speaking holds the 10 s for at most 10 s after the last sign ([section 6.5](#65-confirmation-discipline)) | The offer is given up: “All right, nothing was sent.” |
| Receipt notice | 5 s | Fixed | QUEUED with no render receipt | Caller told the screen acknowledgement is outstanding; same card ID re-sent on reconnect |
| Approved notice | 2 s | Fixed | APPROVED_PENDING with no result | “Approved. I’m waiting for the register.” |
| Uncertain | 10 s | Fixed | APPROVED_PENDING with no verified commit | Moves to UNCERTAIN; reconciled through a fresh snapshot and the command result |
| Pre-approval expiry | 120 s | Fixed | Entry to QUEUED; not reset by Check with shopper | EXPIRED; every stale control on the card is disabled |
| Pairing code validity | 90 s | Fixed | Code issued | Code no longer accepted |
| Welcome repeat | 8 s of silence | Configurable | Welcome menu spoken with no choice made | Choices repeated; after two unanswered repeats the call says goodbye and ends. Both wait while the caller is speaking, at most until 30 s after the last line |
| Code-entry clear | 10 s without a digit | Configurable | Last digit of a partial code. For spoken digits, the last thing the caller did, and at the latest 30 s after the last digit | Entry cleared and the code asked for again; not counted as an attempt |
| Cashier acceptance | 30 s | Configurable | Shopper confirms the store and lane readback | Code void; the caller hears that pairing did not complete |
| Consent guard window | 300 ms | Configurable | Readback or withdraw offer finished | Consent gate arms. Whether a yes, or the first words after the link ([F01](#f01-pairing-and-isolated-baskets)), began late enough is judged by the rules in [TRD.md](TRD.md#91-input-modes-and-turns) |
| Register heartbeat | every 5 s | Configurable | Staffed mode | Keeps source health live |
| Source stale | 15 s without heartbeat | Configurable | Last heartbeat | Factual replies withheld |
| Idle cashier session | 30 min, warning 2 min before | Configurable | Last cashier action; does not run while a call is linked to the lane | Session expires |
| Model timeout | 3 s starting value | Configurable | Request to the language model | Recovery prompt, with keypad options from the second failure in a row on |
| Alert quiet window | 1.5 s | Configurable | Caller stops speaking | A held optional alert or line of the reading may be spoken |
| Total of the reading | 2 s | Configurable | The last change of the bill, or the end of the last line of the reading if that is later | The total is read, if it has changed |
| Question of the reading | 8 s | Fixed | “Shall I go on?” or “Shall I read every item?” is over, with no answer | The call reads on |
| Quiet after three cuts | 5 s | Fixed | Last sign of sound, after three lines in a row were cut off without a word or a key | The next sentence is tried |
| Next solo scan | about 1 s | Fixed | The last line is over and the caller is quiet | The simulated cashier scans the next item |
| Coalescing window | 750 ms | Configurable | A register update | Updates within the window produce one announcement |
| Solo review | about 5 s in which the caller does nothing | Fixed | Receipt line and anything after it spoken | The simulated cashier reviews the request; from 30 s after the receipt only a waiting offer to withdraw holds it back |
| Solo call end | about 10 s of quiet | Configurable | Review total spoken | Call ends, unless something of the bill is left to read; any speech or keypress cancels the countdown |

### 7.6 State rules

- UNCERTAIN ends only with a verified result or a definitive failure.
- A possibly applied edit is never retried blindly.
- Terminal states cannot be overwritten by late delivery acknowledgements.
- After expiry, every control on that card is disabled.
- A request that is QUEUED, DELIVERED or DISCUSS when the call ends or the lane is reset or cancelled becomes EXPIRED with the reason recorded (timeout, call ended, lane reset, lane cancelled), and its card is disabled. A request that is APPROVED_PENDING or UNCERTAIN at that moment is not expired: it is reconciled on the same cashier session.

### 7.7 Races and reconciliation

- All writes to one basket run one at a time, scoped by basket and generation.
- A card is bound to the original line, the expected line version, the request version and the absolute target. A card for an addition is bound to the item and the number of units instead, and one for help to its topic and the line it is about, if any.
- Unrelated scans change the basket revision without invalidating a valid request.
- A click is rejected if any relevant value has changed. A stale target becomes STALE and the shopper is offered a new readback.
- If the matching line reaches the requested quantity by a manual edit before approval, the request closes as VERIFIED with a manual origin, the caller hears “Your bill already shows one.”, and every queued approval action is invalidated.
- If the line is changed by a manual edit while the request is APPROVED_PENDING, the conditional command is rejected. If the bound line already meets the request, the request closes as VERIFIED with a manual origin. If the line changed to anything else, the request becomes STALE.
- For removal, the original line must be gone. If the cashier removes the target line by hand before approving, the request closes as VERIFIED with a manual origin. A line re-added afterwards is a different line; it is not covered by the old request and needs its own. Asked for the status of such a request, the call says that the item was removed and added again, and how many are on the register now.
- For an addition, a scan of the item before the approval closes the request: as VERIFIED with a manual origin when the bill then shows exactly the number asked for, and as STALE when it shows another. So when two were asked for and the first is scanned by hand, the request closes as STALE. The approved command never adds to a line that is there.
- A request for help is not settled by any change of the bill, also when the line it is about changes or is removed.
- For a manual discount, the call reports the exact amount observed.
- A price change alone does not prove the cashier reviewed an arbitrary question.
- A quantity command sets a value; it never subtracts a relative amount. The check and the write happen together.
- Each approved action has one immutable command ID. Duplicate taps, reloads, retries and network redelivery never apply a second change.
- A request to change a quantity to its current value (two to two) is a no-op with no card.
- Register events carry IDs for deduplication and increasing basket revisions. On a gap, factual replies are suspended until a fresh snapshot arrives.
- A difference between totals is never described as an item saving when several changes intervened.
- Withdrawal and approval compete in the same queue. Only one succeeds. There is no implicit rollback.
- On hang-up, reset or cancellation of the lane: the pairing is revoked, drafts are cleared and open requests without a cashier decision expire as set out in [section 7.6](#76-state-rules). A command that may already be committed is reconciled on the same cashier session without new disclosures to the shopper, and is never applied to a new generation. A draft is also cleared when the cashier completes the checkout (End from READY).

## 8. Privacy and safety

### At the start of the call

- The welcome identifies the AI and the store simulation.
- It asks the caller to avoid personal or payment details.
- Solo mode says explicitly that the cashier is simulated.

### Before pairing

- No item is disclosed before pairing.
- Speech before a mode is chosen, or before pairing completes, is never sent to the language model. The application reads it from closed lists of words, for the choice, the code and the answer to the readback, and answers with fixed lines.
- Words that may have been begun before the link, or before a solo demo started, are not used. The call asks for them again ([F01](#f01-pairing-and-isolated-baskets)).
- Refusal, timeout or failed pairing reveals nothing.

### Pairing codes

- A code is six random digits, single-use and valid for 90 seconds.
- It is unique among open codes and shown only on the issuing cashier's register.
- The code can be said or typed. It is submitted on the sixth digit. `*` clears the entry. A partial entry is also cleared after 10 seconds without a digit, for spoken digits 10 seconds in which the caller does nothing; this does not count as an attempt. `#` leaves the digits and the 10 seconds as they are.
- A call has three attempts. A wrong code with attempts left gets “That code was not accepted.” and the prompt for the code again, with no reason given. If the code was spoken, the call says the digits that it heard. After three failures the call says that pairing is not available on this call and returns to the welcome menu.
- Pairing needs two confirmations: the shopper says yes or presses 1 at the store and lane readback, and the cashier accepts the pending caller.
- The cashier has 30 seconds (configurable) to accept the pending caller. After that the code is void, the caller hears “Pairing did not complete. Ask the cashier for a new code to try again.”, and the call goes back to the welcome.
- A pending reservation cannot be reused by another call.
- After any void (expiry, rejection by either side, or an acceptance that never came) the cashier sees an “Issue new code” button. Codes are never reissued automatically. A code cannot be issued while the lane is linked to a call.
- Attempts are rate-limited per source. Calls are keyed by a keyed hash of the caller number, made at the start of the call; callers whose number is withheld share one limit. Browsers are keyed by IP address; behind a host's proxy they share one limit until the number of proxies is set ([TRD.md](TRD.md), section 15). Neither is logged. Defaults (configurable): 5 pairing attempts per caller in 10 minutes, where every code checked counts, a correct one included; 10 new lanes per IP address in 10 minutes. The hashed caller key is held for as long as the call lasts, and for 10 minutes after the caller's last counted attempt.
- A code spoken aloud in a queue is not suitable as the only proof of identity in a real deployment.

### Sessions and lanes

- Each new browser visitor gets only its own sandbox lane.
- Lane labels are random and unique among active lanes. Nothing lists the lanes.
- Relay tokens, pairing reservations, cards and action versions belong to one basket generation. After Reset none of them works, and an old call cannot reach the next shopper.
- Idle cashier sessions expire after 30 minutes, with a warning 2 minutes before (configurable). The idle timer does not run while a call is linked to the lane, so a session never expires under an active caller. With no caller linked, any cashier action resets the timer, and the warning offers a control to stay signed in. Stale tabs, expired sessions and orphaned lane data are cleared promptly.
- All state is temporary. A service restart ends every session and needs fresh calls.

### What the application keeps

- No call recordings, persistent transcripts or payment fields.
- No customer data beyond what telephony requires.
- No phone numbers, codes or session keys are sent to the language model.
- The published demo phone number is the only phone number in the repository and the documents. Personal numbers never appear.
- Application logs contain no transcript, pairing code, caller number or secret. Logs scrub headers, pairing-code digits and query strings.
- Raw language-model payloads are never stored in application logs.
- Speech and model providers may still process and retain audio and text under their own terms. This includes audio sent while speech interpretation is paused.

### Service safeguards

- Platform signature verification is never disabled, including to work around a proxy mismatch.
- Only final speech turns are used, for proposals and for a yes or no. A partial transcript only shows that the caller is speaking. Its words are never used and never logged.
- Arbitrary dialling is disabled, and so are shell tools and language-model tools.
- The service runs as one process with one replica.

### What is never said

- “Paid” or “payment verified”.
- A changed bill without a matching register update.
- That a request is on the cashier's screen before the register acknowledges rendering it.
- “No item discount is listed” without fresh and complete discount data.
- Zero for an unknown amount.
- A diagnosis of a duplicate scan.
- Any amount not read from the current snapshot.

## 9. Optional features (P1)

These are outside the P0 release scope. None of the first three is built.

- A slower speech preference.
- Extended item browsing.
- Basket-level discounts with no item allocation.
- An optional architecture diagram. [TRD.md](TRD.md), section 2, has one.

## 10. Exclusions

Not part of Hear My Cart:

- Real point-of-sale integration.
- Payment of any kind.
- QR-only onboarding.
- Image recognition.
- Loyalty schemes.
- SMS.
- Outbound dialling.
- Stored recordings.
- Multilingual speech.
- Variable-weight goods.
- Returns.
- Fraud claims.
- A custom price editor in the price review.
- Additional tax or fees.
- Durable storage of sessions.
- Generalising the demo price rules to real retail.

## 11. Open points

1. Live playback signals. The platform does not document the shape of its speaker and tokens-played events, any "playback finished" message, whether a keypress interruption emits an interrupt event, or whether digits pressed during playback are buffered. Live calls have shown the order of the events, what they say, that a key pressed over the call's speech cuts it off and brings an interrupt event, and that such keys are not held back ([TRD.md](TRD.md#20-unverified-items-and-first-live-call-observations)). On two calls the platform also reported the end of a question by itself when another sentence followed it, six times out of six, and a plain “yes” was taken each time. All of this was seen and is not promised. Not measured: how long after the platform's report a caller hears the end of a message. Still to be shown on a phone call: a 1 that sends a request, a withdrawal, a “no” to a readback, and a yes that came too early and is refused.
2. Pause, keys and interruptions on live calls. The platform kept speech from interrupting messages while speech was paused on the live calls made with the keypad test flow. Pause, a key and an interruption have not been tried on a live call with the conversation.
3. Platform limits. Whether trial accounts can use ConversationRelay, and the maximum call duration, are unverified.
4. Wording. Every line is built. [Section 6.8](#68-fixed-lines) and [section 7.4](#74-request-states) quote the main fixed ones. Two live calls ran the conversation, with build `6221566`. The lines added or changed since then have not been heard on a phone. That holds for the whole reading of the bill: whether its lines are easy to follow beside a real till, and how often noise cuts them off, is not known.
5. Alerts during pause. Alerts are switched by speech only, so they cannot be changed while speech is paused, and the pause message says so. There is no key for alerts.
6. Reading a request back again. An interrupted readback is read again 1.5 seconds after the caller's words are complete, or 5 seconds after the last sign of speech if their end is not reported. The 5 seconds were chosen without a live call.
