# Judge guide: the solo demo by phone

One caller hears a sample grocery bill read aloud as it is scanned, asks about it, asks for two corrections and hears the bill change. It needs only a phone: no website, sign-in or second person. The store, the bill and the cashier are simulated, and nothing is paid.

## What works on a phone call today

There is no public number to call yet. The seven live calls made so far ran a short keypad test, not this demo. Everything here has been run only with simulated calls.

- **On a phone call**, the software lets a caller start the demo, hear each item as it is scanned, ask about the bill, hear a change read back, and hear the review total.
- **With the default settings a phone call cannot send a request**, by voice or by key, because the server then never takes its own speech as finished. A "yes" or a 1 after a readback sends nothing. The call says "I could not confirm that the message finished playing, so nothing was sent. I will read it again." and reads it again. If your "yes" cut the readback off, it says "That may have come too early, so nothing was sent. Let me ask again." instead. After two such readings in a row a "yes" gets this: "I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill." Another setting, `PLAYBACK_TRACKER=event`, lets a phone call send one. It has run on phone calls only with the keypad test, which sends nothing: neither a spoken "yes" nor a 1 has sent a request on a phone call yet.
- **Only in automated tests and in calls typed at a terminal** have requests been sent and the bill changed so far. The tests use a stand-in that reports when speech has finished, and the terminal reports when it has shown a line to its end. Each step or point below that has run only in these ways begins with "Tests only". You can type the solo demo yourself on your own computer: [section 4 of the demo plan](DEMO_PLAN.md#4-local-demo-without-a-phone) gives the steps. That is not a phone call.

So on a phone call with the default settings, do steps 1 to 4 of the first list below. Then say "no", or press 2, to cancel, and hear "Request cancelled. Nothing was sent." Then say "I'm finished", or press 8. The review total is still ₹1,140.

## What you hear without doing anything

Say "demo", or press 1, after the welcome, and then only listen. The bill begins empty. The simulated cashier scans five items, one after the other, and the call reads each one. The times are an estimate, counted from the start of the first line. They are worked out from the number of words (1 second for a line and 0.45 seconds for a word) and the pauses between the lines. They have not been measured on a phone.

| From about | You hear |
|---|---|
| 0 seconds | "This is a solo demo, and the cashier is simulated." |
| 6 seconds | "Nothing is scanned yet. I will read each item as it is scanned." |
| 14 seconds | "Instant coffee, two hundred grams, two hundred forty rupees." |
| 20 seconds | "Rice, five kilos, four hundred rupees." |
| 25 seconds | "Instant coffee again. Two packets now, four hundred eighty rupees." |
| 31 seconds | "Bread, four hundred grams, one hundred rupees." |
| 36 seconds | "Tea, two hundred fifty grams, one hundred sixty rupees." |
| 43 seconds | "Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it." |
| 59 seconds | "You can ask me anything about it, or say only totals, or stop reading." |

After about 66 seconds the call is quiet and waits for you. You do not have to wait that long. Speak at any time: the call stops, answers you, and then goes on with the scans. An item whose line was cut off is read again. The totals in the lists below are the totals after the last scan.

To hear less, say "only totals" or "stop reading". To hear every item again, say "read every item". If you say "I'm finished", or press 8, before the last scan, you hear "The simulated cashier scans the rest first. Then you will hear the review total." The rest is then scanned quickly and read, and the review total follows by itself.

## Coffee first: ₹1,140, ₹900, ₹860

The quoted answers are what the call says when it takes your words as meant.

1. Call, and listen to the welcome.
2. Say "demo", or press 1, and listen to the items until you have heard the total: "Your current total is one thousand one hundred forty rupees."
3. Say "How many coffees?" The answer: "Instant coffee. Two packets are on the register."
4. Say "Ask them to make it one." The readback: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." Nothing has been sent.
5. Tests only: wait until the call has finished speaking, then say "yes", or press 1. You hear "Sending your request." and then "The simulated cashier received your request and is checking it." The total is still ₹1,140.
6. Tests only: wait. About 5 seconds later the simulated cashier makes the change by itself. You hear: "Your bill now shows one packet. Your current total is nine hundred rupees." Then: "Ask about another item, or say, I'm finished." The total is ₹900.
7. Tests only, as it follows step 6: say "Ask them to check the discount on the rice." The readback: "Rice, 5 kg bag. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it."
8. Tests only: wait until the call has finished speaking, then say "yes", or press 1. Then wait for the same two lines as in step 5.
9. Tests only: wait again. You hear: "Your bill now shows a discount of forty rupees on rice. Your current total is eight hundred sixty rupees." Then: "Ask about another item, or say, I'm finished." The total is ₹860.
10. Tests only with this total: say "I'm finished", or press 8. You hear: "Your basket is marked ready for checkout. Four different items are on your bill, one of each. Your current total is eight hundred sixty rupees. Shall I read every item?" Stay quiet, and the call says goodbye and ends. Or say "yes" to hear the whole bill. The call then does not end by itself: say "I'm finished" again, or hang up.

## Rice first: ₹1,140, ₹1,100, ₹860

1. Call, and say "demo" or press 1 after the welcome. Listen until you have heard the total, ₹1,140.
2. Say "Ask them to check the discount on the rice." You hear the rice readback.
3. Tests only: wait until the call has finished speaking, then say "yes", or press 1. Then wait for the simulated cashier's review. The total is ₹1,100.
4. Tests only, as it follows step 3: say "Ask them to make the instant coffee one." You hear the coffee readback.
5. Tests only: wait until the call has finished speaking, then say "yes", or press 1. Then wait as before. The total is ₹860.
6. Tests only with this total: say "I'm finished", or press 8, for the review total, ₹860.

The keypad leads to the same readbacks, without speaking. For one coffee, press hash, 1, 1, 1, hash. For the rice, press hash, then 2 until you hear rice, then 1, then 4. Sending is then as in the steps above.

## What to watch for

- Wait until the call has finished speaking before you answer. A "yes" said over a readback, or one that comes so soon that it may have been begun too early, sends nothing, and the call asks again. That can also happen to one said straight after it. If the call asks you again, wait about three seconds after it has finished before you say "yes", or press 1. In a call typed at a terminal, count to four after the readback before you begin to type "yes". A 1 pressed during a readback sends nothing; after it, a 1 needs no such wait.
- A request that is not sent within 45 seconds is dropped, and the call says so. Ask again.
- Say only "yes" or "no" to a readback. A longer answer needs more time, so it is asked for again more easily. A "yes" with other words, apart from a few polite ones such as "please" or "thank you", does not count. Neither does a "yes" after the call has said something else. A clear "no" cancels at any time.
- The call cannot tell who spoke. A clear "yes" from someone near you, after the question has ended, can count as yours. The cashier still decides.
- If you may have begun to speak before the demo started, the call says "I did not catch that. Please say it again." This can also happen to a sentence that was new: one that comes sooner than 2.52 seconds, plus 0.6 seconds for each word (a digit counts as two), after the demo started, or one begun within 2.52 seconds after "demo". Say it again. Hearing the first line out before you speak is mostly enough.
- Tests only: the simulated cashier begins its review about 5 seconds after the call has said that the request was received. A key or speech in that time starts the 5 seconds again. 9 starts the review at once.
- Tests only: while a request is open, "I'm finished" and 8 do nothing to the checkout. After "I'm finished" the call says: "A request is still open, so the review total cannot start yet. You can ask for its status." After 8 the last sentence is "Press 6 for its status."
- After the review total, about 10 seconds of quiet end the call, but not while something of the bill is left to read. A key or speech keeps it going.
- While a readback waits for your answer, or a request is open, nothing more is scanned. While a readback waits, nothing of the bill is read aloud. If you asked before the last scan, the other scans follow afterwards, and the totals differ from the lists above until then.
- Tests only: 6 gives the status of an open request, then offers to withdraw it. While the simulated cashier has received the request and not reviewed it, the status is "The simulated cashier received your request and is checking it." While the offer waits, the review does not begin, and 9 does not start it. Once the call has finished speaking, say "yes" or press 1 to withdraw the request. Say "no", or press 2, to keep it: the call then says "Your request was not withdrawn and is still open.", and the review begins by itself.

## Questions to try

These change nothing. The answers are for the bill after the last scan, with no request open and nothing changed yet. A phrase may not be understood, so the first three also have a key.

- "What is the total?", or press 3: "Your current total is one thousand one hundred forty rupees."
- "Are there any discounts?", or press 5: "Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it."
- "What changed?", or press 4: "Here are the latest changes, oldest first. Instant coffee changed from one packet to two packets. One loaf of bread was added. One box of tea was added."
- "What did I miss?": "Nothing is new on your bill. Your current total is one thousand one hundred forty rupees." If a line was cut off or left out, you hear what it was about instead.
- "What is the unit price of the bread?": "The unit price of bread is one hundred rupees, for one loaf."
- "What size is the rice?": "Rice comes in a 5 kg bag."

Every key, in every part of a call, is in the [keypad guide](keypad.md).
