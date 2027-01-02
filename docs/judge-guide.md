# Judge guide: the solo demo by phone

You are a shopper who cannot see the screen at a checkout. The call reads your grocery bill aloud as it is scanned: each item, its price and the total, without being asked. Then you can ask about it, and ask the cashier for a change.

You need only a phone and a quiet place. No website, sign-in or second person. The store, the bill and the cashier are simulated, and nothing is paid. Your carrier may charge for the call. The demo takes about three minutes, worked out from the words and not timed.

**There is no number to call yet.** It will stand here once one is published. Until then you can type the same demo on a computer: [section 4 of the demo plan](DEMO_PLAN.md#4-local-demo-without-a-phone).

## The demo, step by step

1. **Call, and listen to the welcome.** It ends: "To try the demo, say demo. If you have a code from the cashier, say code."
2. **Say "demo". Then only listen.** The bill begins empty, and a simulated cashier scans five items. You hear:
   - "This is a solo demo, and the cashier is simulated."
   - "Nothing is scanned yet. I will read each item as it is scanned."
   - "Instant coffee, two hundred grams, two hundred forty rupees."
   - "Rice, five kilos, four hundred rupees."
   - "Instant coffee again. Two packets now, four hundred eighty rupees."
   - "Bread, four hundred grams, one hundred rupees."
   - "Tea, two hundred fifty grams, one hundred sixty rupees."
   - "Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it." **After this total it is your turn.**
   - "You can ask me anything about it, or say only totals, or stop reading." This is said once in a call.
3. **Ask: "How many coffees?"** You hear: "Instant coffee. Two packets are on the register."
4. **Straight after that, say: "Ask them to make it one."** If you said something else in between, say: "Ask them to make the instant coffee one." You hear: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." Nothing has been sent yet.
5. **Wait until the voice has stopped, count to three, and say "yes".** You hear: "Sending your request." and "The simulated cashier received your request and is checking it."
6. **Say nothing.** After about 5 seconds you hear: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." If nothing comes, press 9: the cashier then checks it at once.
7. **Say: "Add a filter coffee."** You hear: "Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? Please say yes to send it, or no to cancel it." If it asks which coffee you mean, say "The filter one."
8. **Wait until the voice has stopped, count to three, and say "yes". Then say nothing.** You hear the two lines of step 5, and after about 5 seconds: "Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand one hundred sixty rupees."
9. **Say: "I'm finished".** You hear: "Your basket is marked ready for checkout. Five different items are on your bill, one of each. Your current total is one thousand one hundred sixty rupees. Shall I read every item?" You need not answer. After about 10 seconds of quiet the call says goodbye and ends.

Only "yes" has to wait. "No" cancels a request at once, also while it is read to you. To hear less, say "only totals" or "stop reading".

## If something goes differently

- **Nothing was sent after your "yes".** When the voice has stopped, count to three and say only "yes", or press 1.
- **The call says each time "I could not confirm that the message finished playing, so nothing was sent. I will read it again."** Then requests are switched off on this number. Say "no", then "I'm finished". The total stays ₹1,140.
- **It did not catch your words.** Say them again. You may also speak while the bill is read: the call stops, answers, and reads what you missed.
- **You hear a total and "You can ask me anything about it, or say only totals, or stop reading." before the tea.** A sound or a key held up the next item. Wait for the tea and the total of one thousand one hundred forty rupees. That sentence does not come again.
- **You are lost.** Say "What did I miss?" or "help", or press 0.
- **The call drops.** Call again. The demo starts from the beginning.
- **Somebody near you says "yes" after the question.** It can count as yours.

## What is known about phone calls so far

Two phone calls ran an earlier build (`6221566`) of this conversation on 31 December 2026, one of them a solo demo. On both, a spoken "yes" sent requests, and the call told what came of each ([the record](evidence/T17-demo-calls-31-december.md)). **Not yet heard on a phone:**

- the items read as they are scanned, the offer on the rice, the last line of step 2, "only totals", "stop reading" and "What did I miss?";
- the item added in steps 7 and 8, the number of items in step 9, and a request for a bag;
- questions about the whole bill and about offers, and the present words of "help";
- an interruption, a "no" to a request, or any key during the conversation: 9, 0, or a 1 that sends a request.

Requests work only if the host has switched them on ([`PLAYBACK_TRACKER`](TRD.md#17-deployment)).

## More to try

- "What is on my bill?", "Are there any discounts?" or "What changed?"
- "Ask them to check the rice discount." After a "yes" and the check, the total is 40 rupees lower.
- "I need a bag." The simulated cashier sees the request, and nobody acts on it.

More questions are in [section 2 of the demo plan](DEMO_PLAN.md#unscripted-questions-worth-trying), and every key is in the [keypad guide](keypad.md).
