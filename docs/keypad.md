# Keypad guide

This page says what each key does in each part of a call, in the order a caller meets them. It describes the call as it is built now. You can speak instead at the welcome, when you give the code, when the call checks the lane, while you ask about the bill, and when the call asks whether to send or withdraw a request.

A call is one of two kinds. In a solo demo the bill begins empty and a simulated cashier scans a few sample items. In a staffed call a person is the cashier, at a simulated register. The [judge guide](judge-guide.md) goes through the solo demo step by step.

## What works on a phone call today

You need no key to hear your bill. The call reads each item as it is scanned, each change and the total. You can also ask about the bill and send a request by voice. The keys are for when speech fails, or when you prefer them.

Sending or withdrawing a request depends on a setting of the server. With the default, `PLAYBACK_TRACKER=fail-closed`, a phone call can do neither: the server never takes a message it read as finished, so no yes and no 1 sends or withdraws a request. With `PLAYBACK_TRACKER=event` it can do both. The sections below say where this matters.

Two phone calls on 31 December 2026 ran the conversation with build `6221566` and `event`. A spoken yes sent a request six times. No key was needed, and the saved logs show none. So the keys on this page are tested only in automated tests and in calls typed at a terminal. The only phone calls whose logs show keys ran a separate keypad test (`VOICE_FLOW=probe`), which sends nothing. On a phone no 1 has sent a request, and none was withdrawn. Nothing built after `6221566` has been heard on a phone, the bill read aloud included.

## Keys with no use

Some keys have no use in some parts of a call. Where this page does not list a key, pressing it gives one short line, "That key does nothing here." Where 0 does something, the line also says what: for example, "That key does nothing here. Press 0 for help."

The call says this line at most once in 10 seconds. If you press another such key sooner, you hear nothing.

A few keys get no line at all. The lists below say so for each of them.

## Welcome

<!-- keypad: welcome -->

The call starts here. The choices are: "To try the demo, say demo. If you have a code from the cashier, say code." The keys do the same:

- **0**: Says the choices again.
- **1**: Starts a solo demo.
- **2**: Starts a staffed call, and asks for the code from the cashier.

Saying "demo" does what 1 does, and "code" does what 2 does. You can also say the six digits of the code at once. When it does not understand your words, the call says: "Please say demo to try the demo, or code if you have a code from the cashier." If that happens twice in a row, it adds: "You can also press 1 for the demo, or 2 if you have a code."

After 8 seconds with no choice the call says the choices again. It does this twice, the second time with the keys 1 and 2, then says goodbye and ends.

## Entering the cashier's code

<!-- keypad: pairingCode -->

Only a staffed call has this part. The call says: "Please say the six-digit code from the cashier." You can say the code or type it. After a second failure here, such as a wrong code or words the call did not catch, it says: "Please say the six-digit code from the cashier, or type it on the keypad."

- **0 to 9**: A digit of the code. The sixth digit submits the code, with no other key to press.
- **Star (\*)**: Clears the digits typed so far, without a word. Type the code from its first digit. If the call holds digits that you said, it drops them and says: "Let us start again. Please say all six digits of the code."

Here 0 is a digit, so it gives no help. Saying "help" does: "Say the six-digit code from the cashier, or say, go back. To hear the keys, say, which keys." If you have no code, say "go back" or "I have no code": the call says "Going back." and the welcome's choices, and no try is used. No key goes back. Hash does not submit the code: it has no use, and the digits typed so far stay. If you stop part of the way for 10 seconds, the call clears the digits and asks for the code again. That does not count as a try.

You can say the six digits together or in groups. If you stop after a group, the call says how many digits it has, for example "I heard three digits so far." If you say nothing more for 10 seconds, it drops them and asks for all six again. If a group of two to five digits begins with all the digits you have said so far, the call takes it as a new start and asks for all six. Digits that you say and digits that you type never make one code together.

After a wrong code the call says so and asks again. If you said the code, it also says the digits that it heard. After the third wrong code it goes back to the welcome.

## Checking the lane

<!-- keypad: pairingReadback -->

After a correct code the call says the lane and the store, for example: "That is Lane 4821 at Hear My Cart Demo Store. Shall I connect you?" Say yes or no, or use a key:

- **1**: Confirms the lane, and the call waits for the cashier to accept you. You can press it before the message ends.
- **2**: Does not connect. The call goes back to the welcome, and you need a new code to try again.
- **8 and 9**: The call says nothing.

0 has no use here. "Yes" does what 1 does, and "no" does what 2 does. A yes said before the question has gone out does not count, and the call asks again. If you say nothing for about 5 seconds after the question, the call says "Please say yes or no.", once each time it has asked. This yes only asks for the connection: it sends no request, and the cashier must still accept you.

## Waiting for the cashier

<!-- keypad: pairingWait -->

The call says "Waiting for the cashier to accept." No key does anything until the cashier accepts you, and 0 gives no help here. If you speak, the call says the same line again.

- **8 and 9**: The call says nothing.

When the cashier accepts, you hear "Connected.", and then what is on your bill. If the cashier rejects the call, or does not accept within 30 seconds, the call says that pairing did not complete and goes back to the welcome.

## Asking about the bill

<!-- keypad: linked -->

This is the main part of both kinds of call. You do not have to do anything to hear your bill: the call reads each item as it is scanned, each change, and the total. Any key stops the line that is being said. The key is answered first, and what you missed comes after it. No key changes how much is read. Say "only totals", "stop reading" or "read every item" for that.

You can speak or use these keys. If you may have begun to speak before the call was connected or the demo started, the call does not use those words and says: "I did not catch that. Please say it again." This can also happen to a sentence that was new: one that comes soon after the call was connected or the demo started, or one that you began within 2.52 seconds after other words. Hearing the first line out before you speak is mostly enough. If the call then fails to understand you a second time in a row, it names the keypad: "Press the hash key for the keypad menu, or 0 for help."

- **0**: Help. Says the keys of this part of the call. Saying "which keys" does the same.
- **3**: Says the total.
- **4**: Says the latest changes to the bill, up to three.
- **5**: Says the discounts on the bill, and the store's offers for items on the bill that are not on it yet.
- **6**: Says the status of your last request. If that request is open and not approved, the call then offers to withdraw it. With no request sent, as on every phone call with the default settings, it says: "You have not sent a request on this call." In a solo demo, while the simulated cashier has your request and has not reviewed it, the status is "The simulated cashier received your request and is checking it." Asking for the status in speech does the same.
- **7**: Says the last answer, or the last line that read your bill, again, with amounts and quantities as they are now. If the last thing you heard was news of your request, it says the status of that request, without the offer to withdraw it. It also does that if the last answer said that nothing was sent and you have sent a request since. And it does that if the last answer said that your request was not withdrawn, and that request has since been withdrawn, approved or closed, or you have sent another.
- **8** (solo demo): Has the simulated cashier mark the sample checkout ready, and says the review total. Before the last item is scanned it says "The simulated cashier scans the rest first. Then you will hear the review total.", and the review total follows by itself. While a request is open it only says: "A request is still open, so the review total cannot start yet. Press 6 for its status." Saying "I'm finished" does the same as 8, but while a request is open the last sentence is then "You can ask for its status."
- **9** (solo demo): Has the simulated cashier review the request you sent at once. You do not need it: the review begins by itself about 5 seconds after the call has said that the request was received, if you do nothing in that time. With nothing waiting it says: "Nothing is waiting for the simulated cashier." On a phone call with the default settings it always says that.
- **8 and 9** (staffed call): The call says nothing. Only the cashier can do these things.
- **Star (\*)**: Pauses speech, so that what you say is not acted on. The microphone may still send audio to the speech providers. Keys still work, and the call goes on reading your bill. Press it again to turn speech back on.
- **Hash (#)**: Opens the keypad menu, where you can ask for a change without speaking.

You can say "repeat" for 7, "the status" for 6 and "stop listening" to pause speech. "Help" or "What can I say?" gives examples of what to say. All of these work without the language model. [Section 6.2 of the features](FEATURES.md#62-key-map) has the list.

1 and 2 have no use here. A 1 in this part of the call never sends a request. In a staffed call, "I'm finished" changes nothing, and the call says: "The cashier finishes the checkout."

The review total ends with "Shall I read every item?" Say yes to hear the whole bill. No key does that. While speech is paused, the last sentence is "Press 7 to hear it again." instead.

In a solo demo, about 10 seconds of quiet after the review total end the call. Any key keeps it going. 8 says the review total again, and the 10 seconds then start again. So does 7, if the review total was the last answer you heard.

## Keypad menu: the items

<!-- keypad: guidedItems -->

The menu names one item at a time, for example: "Keypad menu. Instant coffee, two packets. Press 1 to choose it, 2 for the next item, or 0 to leave the menu."

- **0**: Leaves the menu.
- **1**: Chooses the item you just heard.
- **2**: Goes to the next item. After the last item it goes back to the first, and says so.
- **8 and 9** (staffed call): The call says nothing.

In a solo demo 8 and 9 have no use in the menu. Star does not pause speech here. While the menu is open the call does not read your bill, and in a solo demo nothing is scanned. What you missed is read after you leave it. The menu does not take speech: if you speak, the call asks you to use the keys and says what they are.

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

Here 0 is a digit, so it does not go back. 0 and then hash asks to remove the item. To leave without a request, finish the number, then say no or press 2 at the readback.

If the number is the quantity already on the bill, nothing is read back, and the call says, for example: "Nothing was sent. The bill shows two packets of instant coffee." A number above 99, or one with more than two digits, is not taken: the call says the limit and asks again. Hash with no digits asks again too.

## After a request is read back

<!-- keypad: draftConfirmation -->

The call reads every request back before it can be sent. For example: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it."

Say yes to send it or no to cancel it, or use a key. The message does not name the keys at first. Say "which keys", and the call reads the question again and ends with this in place of the last sentence: "Say yes or no, or press 1 for yes, 2 for no." After two failed answers in a row it does the same by itself. While speech is paused, only keys can answer, and the message ends with: "Press 1 for yes, 2 for no."

While a request waits for your answer, nothing of your bill is read. What is scanned in that time is read afterwards.

Wait for the end of the message. These are the keys once the call knows that the message has finished:

- **1**: Sends the request. If the call is still working out something you said, or has just asked you something back, this 1 does not count. The call says "Nothing was sent yet. Let me ask again." and reads the question again. Until that reading begins, only 2 and star do anything, and other keys get no line. Press 1 once more when the question has ended.
- **2**: Cancels the request. It works at any time, also before the message has finished.
- **7**: Reads the request again.
- **0, 3, 4, 5, 6, 8 and 9**: The call says nothing, and the request still waits.
- **Star (\*)**: Cancels the request and pauses speech. It works at any time. If speech was already paused, it turns speech on again and the request still waits.
- **Hash (#)**: Does nothing while the request waits, unless the message has been interrupted three times and the call has stopped reading it. It then cancels the request and opens the keypad menu.

A key other than 2 and star, pressed before the message has finished, does not count. The call says, once for each reading: "That key came too early, so it did not count. Nothing was sent."

If the call could not check the bill, it has not read the request to you yet, and a key other than 2, 7 and star does not count. Once the call can check the bill again, it answers such a key with: "That key did not count. Nothing was sent. Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it." While speech is paused, it names only the keys.

On a phone call with the default settings the call never knows that the message has finished. 2 and star work as above. Any other key, during the reading or after it, makes the call say this and then read the request again: "I could not confirm that the message finished playing, so nothing was sent. I will read it again." There are two exceptions: a request that has not been read to you yet, as said just above, and a reading that you spoke over, as said below. With `PLAYBACK_TRACKER=event`, a key other than 2 and star, pressed while the message is still playing, gets these same words, and the request is read again. So does such a key pressed after the message has ended, when something the platform reported since has put that end in doubt.

To answer by voice, wait until the call has finished speaking, then say a plain "yes" or "no". If the call asks you again, wait about three seconds after it has finished before you say "yes", or press 1. A clear "yes" does what 1 does. A clear "no" does what 2 does, at any time.

A yes said over the message, or one that comes so soon that it may have been begun too early, is asked for again. That can also happen to one said straight after the message. A longer answer than "yes" needs more time, so it is asked for again more easily. The 1 key has no such limit once the message has finished. If a yes may have come too early, the call says "That may have come too early, so nothing was sent. Let me ask again." and asks again. If it does not count for another reason, the line is "Nothing was sent yet. Let me ask again."

A yes with other words, apart from a few polite ones such as "please" or "thank you", does not count. A yes does not count either if the call has said something else since the message than "Please say yes or no."

"Okay", "sure" or "right" alone is not a yes: the call then says "Please say yes or no." and reads the question again. It treats these words as any others in three cases: once it has said that it still cannot tell whether you heard the whole question, while it cannot check the bill for a request, and right after it has asked you something else.

When the call cannot tell whether the message finished, as on every phone call with the default settings, no yes counts, however long you wait. The call says "I could not confirm that the message finished playing, so nothing was sent. I will read it again." There too, a yes that cut the message off gets the line that it may have come too early. On such a call it reads the message again at most twice in a row, unless you press a key. After that it says: "I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill." From then on it does not read the request again by itself. If it fails to understand you, it asks you to say it again, and from the second failed answer in a row on it names the keys instead: "Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it."

[Section 6.5 of the features](FEATURES.md#65-confirmation-discipline) has the whole rule.

If you say nothing for about 5 seconds after the message has finished, the call says: "Please say yes or no." If it has not worked out something you said before, it reads the message again instead. While it is still working on those words, it waits longer, until about 15 seconds after you said them. When it cannot tell whether the message finished, it says so instead and reads the message again. If you speak over the message, other than with a clear no, the call reads it again. A key other than 2 and star, pressed between the interrupted reading and the next one, does not count, and the call says so. After three interrupted readings it stops and says: "The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu." While speech is paused, it names only the keys. If you ask something about the bill instead of answering, the call answers and then reads the request again. It also reads it again when it says why it cannot do what you asked, that it cannot help, or that it did not catch your words. All of this holds after three interrupted readings too, but a sound without words, such as a cough, then brings no new reading. If you ask for another change instead, that request takes the place of the one that waits. The call first says, for example, "Your request for tea was cancelled. Nothing was sent.", and then reads the new one. If you only correct the request, for example with "No, make it three", it just reads the new one. A request that is not sent within 45 seconds is dropped, and the call says so.

One request is not read again like this: the one that the call offers by itself after a question it has no answer to, for example "I don't have that information. Ask the cashier about the tea?" The same keys work for it, and a key with no use there does not keep it waiting once the message has finished. If you say nothing for 10 seconds, the call says "All right, nothing was sent." It says the same, and no more, when 45 seconds are up or when the item changes on the bill. If you say something else, "okay" included, the offer is dropped without a word and the call answers you.

## After the offer to withdraw a request

<!-- keypad: withdrawalConfirmation -->

6 makes this offer while a request is open and not approved. For example: "Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it."

Say yes or no, or use a key. The same rules hold as after a readback, also for when the call names the keys. When a key does not count, when the offer has been interrupted three times, or when the call cannot confirm that the message finished, it says that your request was not withdrawn, not that nothing was sent. For example: "That key came too early, so it did not count. Your request was not withdrawn." Once the message has finished:

- **1**: Withdraws the request. A 1 pressed while the call is still working out what you said does not count, as above: the call says "Your request was not withdrawn yet. Let me ask again." and reads the offer again.
- **2**: Keeps the request. It works at any time, also before the message has finished. If the request is still open, the call then says: "Your request was not withdrawn and is still open."
- **7**: Says the offer again.
- **0, 3, 4, 5, 6, 8 and 9**: The call says nothing, and the offer still waits.
- **Star (\*)**: Ends the offer, keeps the request and pauses speech. If speech was already paused, it turns speech on again and the offer still waits.
- **Hash (#)**: Does nothing while the offer waits, unless the message has been interrupted three times and the call has stopped reading it. It then ends the offer, keeps the request and opens the keypad menu.

A clear "no" does what 2 does, at any time. A clear "yes" does what 1 does. Here too, wait until the call has finished speaking before you say it. For a yes that may have come too early the call says "That may have come too early, so your request was not withdrawn yet. Let me ask again." and asks again. For one that does not count for another reason it says "Your request was not withdrawn yet. Let me ask again." An offer with no answer ends after 45 seconds, and the request stays open. The call then says: "The offer to withdraw timed out. Your request was not withdrawn." In a solo demo the simulated cashier does not begin its review while the offer waits, and 9 does not start it. Say no or press 2 to keep the request: the review then begins by itself, about 5 seconds after the call has said so if you do nothing, or sooner if the request has already waited 30 seconds.
