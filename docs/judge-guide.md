# Judge guide: the solo demo by phone

One caller hears a sample grocery bill, asks for two corrections and hears the bill change. It needs only a phone: no website, sign-in or second person. The store, the bill and the cashier are simulated, and nothing is paid.

## What works on a phone call today

There is no public number to call yet. The three live calls made so far ran a short keypad test, not this demo. Everything here has been run only with simulated calls.

- **On a phone call**, the software lets a caller start the demo, ask about the bill, hear a change read back, and hear the review total.
- **With the default settings a phone call cannot send a request**, because the server then never takes its own speech as finished. A 1 after a readback sends nothing. The call says "I could not confirm that the message finished playing, so nothing was sent. I will read it again." and reads it again. Another setting, `PLAYBACK_TRACKER=event`, lets a phone call send one, but it relies on assumptions about the phone platform and has not been tried on a call.
- **Only in automated tests and in calls typed at a terminal** have requests been sent and the bill changed so far. The tests use a stand-in that reports when speech has finished, and the terminal reports when it has shown a line to its end. Each step or point below that has run only in these ways begins with "Tests only". You can type the solo demo yourself on your own computer: [section 4 of the demo plan](DEMO_PLAN.md#4-local-demo-without-a-phone) gives the steps. That is not a phone call.

So on a phone call with the default settings, do steps 1 to 4 of the first list below. Then press 2 to cancel, and hear "Request cancelled. Nothing was sent." Then say "I'm finished", or press 8. The review total is still ₹1,140.

## Coffee first: ₹1,140, ₹900, ₹860

The quoted answers are what the call says when it takes your words as meant.

1. Call, and listen to the welcome.
2. Say "demo", or press 1. You hear: "This is a solo demo, and the cashier is simulated. Ask about your bill, for example, how many coffees, or press 0 for help." The total is ₹1,140.
3. Say "How many coffees?" The answer: "Instant coffee. Two packets are on the register."
4. Say "Ask them to make it one." The readback: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? After this message, press 1 to send it, 2 to cancel, or 7 to hear it again." Nothing has been sent.
5. Tests only: when the readback has ended, press 1. You hear "Sending your request." and then "The simulated cashier received your request and is checking it." The total is still ₹1,140.
6. Tests only: wait. About 5 seconds later the simulated cashier makes the change by itself. You hear: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." The total is ₹900.
7. Tests only, as it follows step 6: say "Ask them to check the discount on the rice." The readback begins: "Rice, 5 kg bag. Ask the cashier for a discount review of this item?"
8. Tests only: when the readback has ended, press 1, and wait for the same two lines as in step 5.
9. Tests only: wait again. You hear: "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Then: "Ask about another item, or say, I'm finished." The total is ₹860.
10. Tests only with this total: say "I'm finished", or press 8. You hear: "Your basket is marked ready for checkout. Your current total is eight hundred sixty rupees. Press 7 to hear it again." Then stay quiet, and the call says goodbye and ends.

## Rice first: ₹1,140, ₹1,100, ₹860

1. Call, and say "demo" or press 1 after the welcome. The total is ₹1,140.
2. Say "Ask them to check the discount on the rice." You hear the rice readback.
3. Tests only: when the readback has ended, press 1. Then wait for the simulated cashier's review. The total is ₹1,100.
4. Tests only, as it follows step 3: say "Ask them to make the instant coffee one." You hear the coffee readback.
5. Tests only: when the readback has ended, press 1, then wait as before. The total is ₹860.
6. Tests only with this total: say "I'm finished", or press 8, for the review total, ₹860.

The keypad leads to the same readbacks, without speaking. For one coffee, press hash, 1, 1, 1, hash. For the rice, press hash, then 2 until you hear rice, then 1, then 4. Sending is then as in the steps above.

## What to watch for

- Wait for each prompt to end before you press a key. A 1 pressed during a readback sends nothing.
- A request that is not sent within 45 seconds is dropped, and the call says so. Ask again.
- A spoken "yes" never sends a request. Only the key does.
- If you may have begun to speak before the demo started, the call says "I did not catch that. Please say it again." This can also happen to a sentence that was new. Say it again.
- Tests only: the simulated cashier begins its review about 5 seconds after the call has said that the request was received. A key or speech in that time starts the 5 seconds again. 9 starts the review at once.
- Tests only: while a request is open, "I'm finished" and 8 do nothing to the checkout. The call says: "A request is still open, so the review total cannot start yet. Press 6 for its status."
- After the review total, about 10 seconds of quiet end the call. A key or speech keeps it going.
- Tests only: 6 gives the status of an open request, then offers to withdraw it. While the simulated cashier has received the request and not reviewed it, the status is "The simulated cashier received your request and is checking it." While the offer waits, the review does not begin, and 9 does not start it. Press 2 to keep the request. The call says "Nothing was sent. Your request was not withdrawn and is still open." The review then begins by itself.

## Questions to try

These change nothing. The answers are for the bill as it starts. A phrase may not be understood, so the first three also have a key.

- "What is the total?", or press 3: "Your current total is one thousand one hundred forty rupees."
- "Are there any discounts?", or press 5: "No item discount is listed."
- "What changed?", or press 4: "No item on the bill has changed since you connected."
- "What is the unit price of the bread?": "The unit price of bread is one hundred rupees, for one loaf."
- "What size is the rice?": "Rice comes in a 5 kg bag."

Every key, in every part of a call, is in the [keypad guide](keypad.md).
