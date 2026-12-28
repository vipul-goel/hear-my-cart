# Keypad guide

This page says what each key does in each part of a call, in the order a caller meets them. It describes the call as it is built now.

A call is one of two kinds. In a solo demo the bill is a sample and the cashier is simulated. In a staffed call a person is the cashier, at a simulated register. The [judge guide](judge-guide.md) goes through the solo demo step by step.

## What works on a phone call today

The three live phone calls made so far ran a short keypad test (`VOICE_FLOW=probe`), not the call that this page describes. Everything on this page has been run only with simulated calls.

With the default settings a phone call cannot send a request. The server then never takes its own speech as finished, so it never takes a 1 as an answer to a message it read. With the setting `PLAYBACK_TRACKER=event` a phone call can send one, but that relies on assumptions about the phone platform and has not been tried on a call. The keys that follow a sent request, such as 9 to have it reviewed, have therefore done their work only in automated tests and in calls typed at a terminal for local development. Those tests use a stand-in that reports when speech has finished, and the terminal reports when it has shown a line to its end. The sections below say where this matters.

## Keys with no use

Some keys have no use in some parts of a call. Where this page does not list a key, pressing it gives one short line, "That key does nothing here." Where 0 does something, the line also says what: for example, "That key does nothing here. Press 0 for help."

The call says this line at most once in 10 seconds. If you press another such key sooner, you hear nothing.

A few keys get no line at all. The lists below say so for each of them.

## Welcome

<!-- keypad: welcome -->

The call starts here. The choices are: "Press 1 for a solo demo, or 2 for a staffed checkout. Press 0 to hear these choices again."

- **0**: Says the choices again.
- **1**: Starts a solo demo.
- **2**: Starts a staffed call, and asks for the code from the cashier.

After 8 seconds with no choice the call says the choices again. It does this twice, then says goodbye and ends. Speech does not choose here: the call asks you to use the keypad.

## Entering the cashier's code

<!-- keypad: pairingCode -->

Only a staffed call has this part. The call says: "Enter the six-digit code from the cashier. Press star to start again."

- **0 to 9**: A digit of the code. The sixth digit submits the code, with no other key to press.
- **Star (\*)**: Clears the digits typed so far, without a word. Type the code from its first digit.

Here 0 is a digit, so it gives no help. Hash does not submit the code: it has no use, and the digits typed so far stay. If you stop part of the way for 10 seconds, the call clears the digits and asks for the code again. That does not count as a try.

After a wrong code the call says so and asks again. After the third wrong code it goes back to the welcome.

## Checking the lane

<!-- keypad: pairingReadback -->

After a correct code the call says the lane and the store, for example: "The code is for Lane 4821 at Hear My Cart Demo Store. Press 1 to connect, or 2 to cancel."

- **1**: Confirms the lane, and the call waits for the cashier to accept you. You can press it before the message ends.
- **2**: Does not connect. The call goes back to the welcome, and you need a new code to try again.
- **8 and 9**: The call says nothing.

0 has no use here.

## Waiting for the cashier

<!-- keypad: pairingWait -->

The call says "Waiting for the cashier to accept." No key does anything until the cashier accepts you, and 0 gives no help here.

- **8 and 9**: The call says nothing.

When the cashier accepts, you hear: "Connected. Ask about your bill or press 0 for help." If the cashier rejects the call, or does not accept within 30 seconds, the call says that pairing did not complete and goes back to the welcome.

## Asking about the bill

<!-- keypad: linked -->

This is the main part of both kinds of call. You can speak or use these keys.

- **0**: Help. Says the keys of this part of the call.
- **3**: Says the total.
- **4**: Says the latest changes to the bill, up to three.
- **5**: Says the discounts on the bill.
- **6**: Says the status of your last request. If that request is open and not approved, the call then offers to withdraw it. With no request sent, as on every phone call with the default settings, it says: "You have not sent a request on this call." In a solo demo, while the status is that the simulated cashier received your request, it says only "The simulated cashier received your request." before the offer, without naming 9. Asking for the status in speech does the same.
- **7**: Says the last answer again, with amounts and quantities as they are now. If the last thing you heard was news of your request, it says the status of that request, without the offer to withdraw it. It also does that if the last answer said that nothing was sent and you have sent a request since.
- **8** (solo demo): Has the simulated cashier mark the sample checkout ready, and says the review total. While a request is open it only says: "A request is still open, so the review total cannot start yet. Press 6 for its status."
- **9** (solo demo): Has the simulated cashier review the request you sent. With nothing waiting it says: "Nothing is waiting for the simulated cashier." On a phone call with the default settings it always says that.
- **8 and 9** (staffed call): The call says nothing. Only the cashier can do these things.
- **Star (\*)**: Pauses speech, so that what you say is not acted on. The microphone may still send audio to the speech providers. Keys still work. Press it again to turn speech back on.
- **Hash (#)**: Opens the keypad menu, where you can ask for a change without speaking.

1 and 2 have no use here. A 1 in this part of the call never sends a request.

In a solo demo, about 10 seconds of quiet after the review total end the call. Any key keeps it going. 8 says the review total again, and the 10 seconds then start again. So does 7, if the review total was the last answer you heard.

## Keypad menu: the items

<!-- keypad: guidedItems -->

The menu names one item at a time, for example: "Keypad menu. Instant coffee, two packets. Press 1 to choose it, 2 for the next item, or 0 to leave the menu."

- **0**: Leaves the menu.
- **1**: Chooses the item you just heard.
- **2**: Goes to the next item. After the last item it goes back to the first, and says so.
- **8 and 9** (staffed call): The call says nothing.

In a solo demo 8 and 9 have no use in the menu. Star does not pause speech here. The menu does not take speech: if you speak, the call asks you to use the keys and says what they are.

## Keypad menu: what to ask for

<!-- keypad: guidedAction -->

After you choose an item, the call says what you can ask the cashier for.

- **0**: Goes back to the list, at the same item.
- **1**: Asks you for a new quantity.
- **2**: Asks to remove the item.
- **3**: Asks for a price review.
- **4**: Asks for a discount review.
- **8 and 9** (staffed call): The call says nothing.

2, 3 and 4 send nothing themselves. The call closes the menu and reads the request back first. In a solo demo 8 and 9 have no use here.

## Keypad menu: a new quantity

<!-- keypad: guidedQuantity -->

The call says, for example: "Enter the new quantity for instant coffee, then press the hash key."

- **0 to 9**: A digit of the quantity you want on the bill.
- **Hash (#)**: Ends the number. The call then reads the request back.
- **Star (\*)**: The call says nothing. It clears the digits typed so far, and does not pause speech.

Here 0 is a digit, so it does not go back. 0 and then hash asks to remove the item. To leave without a request, finish the number and press 2 at the readback.

If the number is the quantity already on the bill, nothing is read back, and the call says, for example: "Nothing was sent. The bill shows two packets of instant coffee." A number above 99, or one with more than two digits, is not taken: the call says the limit and asks again. Hash with no digits asks again too.

## After a request is read back

<!-- keypad: draftConfirmation -->

The call reads every request back before it can be sent. For example: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? After this message, press 1 to send it, 2 to cancel, or 7 to hear it again."

Wait for the end of the message. These are the keys once the call knows that the message has finished:

- **1**: Sends the request. If you have just spoken and the call is still working out your words, this 1 does not count. The call says so, and the next 1 sends.
- **2**: Cancels the request. It works at any time, also before the message has finished.
- **7**: Reads the request again.
- **0, 3, 4, 5, 6, 8 and 9**: The call says nothing, and the request still waits.
- **Star (\*)**: Cancels the request and pauses speech. It works at any time. If speech was already paused, it turns speech on again and the request still waits.
- **Hash (#)**: Does nothing while the request waits, unless the message has been interrupted three times and the call has stopped reading it. It then cancels the request and opens the keypad menu.

A key other than 2 and star, pressed before the message has finished, does not count. The call says, once for each reading: "That key came before the message finished, so it did not count. Nothing was sent."

On a phone call with the default settings the call never knows that the message has finished. 2 and star work as above. Any other key, during the reading or after it, makes the call say this and then read the request again: "I could not confirm that the message finished playing, so nothing was sent. I will read it again." The one exception is a reading that you spoke over: see the next paragraph. With `PLAYBACK_TRACKER=event`, a key other than 2 and star, pressed while the message is still playing, gets these same words, and the request is read again. So does such a key pressed after the message has ended, when something the platform reported since has put that end in doubt.

Saying "yes" never sends a request. If you speak over the message, the call reads it again. A key other than 2 and star, pressed between the interrupted reading and the next one, does not count, and the call says so. After three interrupted readings it stops and says: "The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu." A request that is not sent within 45 seconds is dropped, and the call says so.

## After the offer to withdraw a request

<!-- keypad: withdrawalConfirmation -->

6 makes this offer while a request is open and not approved. As no phone call has sent a request yet, this part has been reached only in automated tests and in typed calls. For example: "Do you want to withdraw your request for instant coffee? After this message, press 1 to withdraw it, 2 to keep it, or 7 to hear this again."

The same rules hold as after a readback. Once the message has finished:

- **1**: Withdraws the request. A 1 pressed while the call is still working out what you said does not count, as above.
- **2**: Keeps the request. It works at any time, also before the message has finished. In a solo demo the call then says: "Nothing was sent. Your request was not withdrawn and is still open. Press 9 to have them review it." The last sentence is said only while the status is still that the simulated cashier received your request, and only where 9 reaches the simulated cashier, so not in the keypad menu.
- **7**: Says the offer again.
- **0, 3, 4, 5, 6, 8 and 9**: The call says nothing, and the offer still waits.
- **Star (\*)**: Ends the offer, keeps the request and pauses speech. If speech was already paused, it turns speech on again and the offer still waits.
- **Hash (#)**: Does nothing while the offer waits, unless the message has been interrupted three times and the call has stopped reading it. It then ends the offer, keeps the request and opens the keypad menu.

In a solo demo, press 2 to keep the request before you press 9. While the offer waits, 9 does not reach the simulated cashier. An offer with no answer ends after 45 seconds, and the request stays open. An offer that ends in another way than by 2 gets no sentence about 9. The first news that the simulated cashier received your request still names 9, and so does 7 when it says that status without the offer.
