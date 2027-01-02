# Accessibility checks: keyboard, screen reader and a call without a screen

> Status: a procedure. **No step below has been performed yet**, by anyone, and no result is recorded here. This document makes no statement that the register or the call meets any accessibility standard.

It is the human part of T16 in the [test plan](TEST_PLAN.md) (sections 6, 10 and 12) and of F09 in the [feature specification](FEATURES.md). It has four parts:

1. what the automated checks cover, and what they cannot show;
2. the cashier's register with the keyboard only;
3. the cashier's register with a screen reader;
4. the shopper's call without looking at any screen.

To record a run, copy the tables into a new file `docs/evidence/T16-<short-name>.md`, fill the copy, and leave this file empty. The [test plan](TEST_PLAN.md) section 10 says what a record holds and what must be left out of it: pairing codes, phone numbers, secrets and anything a caller said.

## 1. What the automated checks cover

The browser tests in [`tests/e2e/register/a11y.spec.ts`](../tests/e2e/register/a11y.spec.ts) and [`tests/e2e/a11y/`](../tests/e2e/a11y/) drive the built register page in Chromium against the real server, with a test standing in for the caller. They check:

- the axe rules tagged for WCAG levels A and AA, up to version 2.2, on the lane states and on each type of request card in the states it can reach;
- that the register's actions work from the keyboard, and where focus is when a control is switched off or removed;
- what the page puts in its status regions when a card arrives or changes, when a caller is waiting, when a command is refused, when a request closed during a disconnection, and when the lane's connection or session changes;
- layout from 1440 to 320 CSS pixels wide, and with text at twice its size: nothing scrolls sideways, is cut off or overlaps; the page with wider text spacing, with forced colours and with reduced motion; the largest bill, 99 of each item, in windows just wide enough for its table; target size; headings and named regions; the list style of the scan buttons, the discount offers, the applied discounts and the request cards;
- where a request stands: the newest one as a card, the closed ones before it as entries in words, the newest first; that the document, Tab and the places on the screen have one order; that focus is not moved and nothing is announced when a card becomes an entry; that the controls of an open card and the checkout buttons are in the window without scrolling at 1280 by 720, 1440 by 800 and 1920 by 1000 pixels, with up to twenty earlier requests;
- which button is filled in; which bill line is marked and where the page is yellow or green, each of these with the words that say the same;
- a contrast of 3:1 for the focus ring, for the edges of fields, scan buttons and outlined buttons, and for the large numbers.

They cannot show:

- what a screen reader says, in which order, or whether it says anything at all. The tests read the text of the status regions, the tree of roles and names that the test tool (Playwright) works out from the page, and what axe finds. They read Chromium's own accessibility tree for two things only: the narrow bill, and the wording that only keeps room in the marker and in a card's status, which must not be in that tree. They run no screen reader and no Safari, so they do not show what Safari and VoiceOver make of the basket table on a narrow bill or of the page's lists;
- whether a person can do the checkout, how long it takes or what confuses them;
- how forced colours, zoom or a chime look and sound on a real computer. The tests switch forced colours on inside Chromium;
- anything about a phone call: the audio, the keys, the speech recognition or background noise.

Passing them is not a statement of conformance.

### Behaviour to know before you start

This list describes how the page is built; the browser tests do not check all of it. Note in your record how each one affects the run.

- When a code is issued, the page does not announce it, and the code is in no status region. Move to the Pairing section to read it.
- Changes in the Pairing section's own status line, such as "A call is linked to this lane." or a code becoming void, are not in a status region. A waiting caller is announced.
- A button that disappears when pressed (**Issue code**, **Issue new code**, **Accept caller**, **Reject caller**, **Start empty**, **Load sample**, **Stay signed in**) leaves focus on the page, not on a control. In the automated browser the next Tab goes on from the same place.
- The page announces a caller who waits to be accepted, but not that a caller has entered the code. Listen for whether the pairing steps can be followed, and note any that you missed.
- The bill line that an open request is about is yellow and says what is asked, for example "Shopper asks for 1". The words stand under the item's name for the eye. A screen reader finds the same words in the next cell, in brackets after the size. The page does not announce the mark; it announces the request card.
- A closed card stays in the Requests section, with its result and its buttons off, until the next request arrives. Then it becomes an entry under Earlier requests, the last section of the page: one entry in words, with nothing to press. The page does not announce this and moves no focus. If focus was on a button of that card, the button is gone, and focus is on the page, not on a control.
- After a reload or a reconnect, closed cards and earlier entries are gone. Open cards come back.
- The chime box stands after the Checkout buttons, in no section.
- At most one button is filled in, as a hint at the next step. A screen reader is not told which one: the button's words, name and role do not change. The [technical document](TRD.md#12-cashier-register-web) gives the order.
- The two large numbers on an open card, such as 2 and 1 with an arrow, are hidden from a screen reader. The card's Request line says the same in words.
- On a narrow bill, as in a window as narrow as a phone and in some windows of middle width, each line of the basket table is a block of labelled values and the column headings are not shown. A published [article on tables and display styles](https://adrianroselli.com/2018/02/tables-css-display-properties-and-aria.html) says that Safari's faults with such tables were repaired in version 17. That is its author's statement, not a test of this page.
- The scan buttons, the discount offers, the applied discounts, the request cards and the earlier requests are lists with an empty marker (`list-style-type: ''`). The more usual `list-style: none` is not used, because Safari does not present a list styled that way as a list, as [MDN's page on list markers](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/list-style-type) says. The author of an [article on the empty marker](https://www.matuzo.at/blog/2023/removing-list-styles-without-affecting-semantics) published a test in which VoiceOver still presented such a list as a list, with Safari 16.5 on macOS and with Safari on iOS 15.7, and says himself that it needs more testing. It has not been tried in Safari with this page; steps S10, S16 and S21 ask for it.

## 2. Setup for the register checks

1. On a Mac, in a copy of the repository with its dependencies installed, run `npm run build`, then `npm start`. With no settings this is local mode with a mock language model. Open http://127.0.0.1:3000.
2. To see the idle warning without waiting half an hour, start the server with `SESSION_IDLE_MS=180000 npm start`: the warning then comes after one minute without an action, and the session ends two minutes later.
3. A caller can be typed at a second terminal: `npm run dev:caller`. The [demo plan](DEMO_PLAN.md#4-local-demo-without-a-phone) gives each line to type. A typed call is not a phone call.
4. While the terminal is the front window, a screen reader does not read the browser. Where a step needs the caller to act while the browser stays in front, give the typed caller its lines with pauses, then go back to the browser. Put the code from the page in place of 123456 (a code is valid for 90 seconds), and press **Accept caller** within 20 seconds of hearing that a caller is waiting:

   ```
   (sleep 10; echo /2; echo /123456; echo /1; sleep 45; echo 'How many coffees?'; echo 'Ask them to make it one.'; echo /1; sleep 90; echo /6; echo /1; sleep 600) | npm run dev:caller
   ```

   This pairs, sends a request for one instant coffee about a minute after you start the command, and withdraws it about a minute and a half after its card arrives. A pause starts when the line before it is written, not when the call takes that line, and the call takes a line only once it has finished speaking. If you lengthen the pauses, keep in mind that a request expires two minutes after it is sent.
5. A card can also be put on a lane without a caller, by the development route described in the demo plan under "Other ways to run it". For one instant coffee, put the number of the lane that the Lane section shows in place of 1234 (a label is like Lane 1234, and `%20` stands for its space):

   ```
   sleep 20; curl -X POST -H 'Content-Type: application/json' -d '{"sku":"COF-I","proposal":{"kind":"setQuantity","quantity":1}}' 'http://127.0.0.1:3000/api/dev/lanes/Lane%201234/requests'
   ```

6. In Safari, Tab moves to buttons only when "Press Tab to highlight each item on a webpage" is switched on, under Safari > Settings > Advanced. Also switch on keyboard navigation in the Mac's keyboard settings. The names of these settings may differ between versions.

Record for each run: date, build (commit), computer, browser and version, screen reader, and the observer's role or initials.

| Field | Value |
|---|---|
| Date | |
| Build | |
| Computer | |
| Browser and version | |
| Screen reader | |
| Observer | |

## 3. The register with the keyboard only

Do not touch the mouse or trackpad from step K1 on. **Tab** moves forward, **Shift+Tab** back, **Enter** or **Space** presses a button, and the arrow keys change a number field.

| Step | Do | Should be seen | Status | Result |
|---|---|---|---|---|
| K1 | Load the page. Press Tab once. | A "Skip to main content" link appears with a visible outline. Enter moves to the main part. | Not performed yet | |
| K2 | Tab to **Load sample** and press Enter. | The Lane section says "Connected. The screen shows the current basket." Four sample lines; total ₹1,140.00. | Not performed yet | |
| K3 | Tab through the whole page. | Every control that is on is reached once, each with a visible outline. The order is Lane, Pairing, Catalog, Basket, Discounts, Total, Requests, Checkout, then the chime box, which is the next stop after Reset. A section with no control that is on is passed over. Earlier requests comes last and never has a stop. | Not performed yet | |
| K4 | Press **Scan Tea, 250 g**. | Tea is 2. Focus stays on the button. | Not performed yet | |
| K5 | Replace the number in the tea line's quantity field with 4, Tab to **Set quantity** and press Enter. | Tea is 4. | Not performed yet | |
| K6 | Replace the number in the same field with 100 and press Enter. | Nothing changes. The browser shows its own message at the field. | Not performed yet | |
| K7 | Press **Remove** on the bread line. | The bread line is gone. Note where focus is and whether you can go on from there. | Not performed yet | |
| K8 | Press **Issue code**, read the six digits, and have the caller use them. | A code and the time it is valid until. Then a waiting caller with **Accept caller** and **Reject caller**. | Not performed yet | |
| K9 | Press **Reject caller**. Press **Issue new code**, pair again and press **Accept caller**. | The Pairing section says "A call is linked to this lane." | Not performed yet | |
| K10 | Have the caller send a request to make the instant coffee one. | A card appears without moving focus, marked "New request". A marker says "Unresolved request". The card shows 2, an arrow and 1, and its **Change to 1** is the one filled-in button. The instant coffee line is yellow and says "Shopper asks for 1". | Not performed yet | |
| K11 | On the card press **Check with shopper**, then **Change to 1**. | "Checking with the shopper. The request stays open.", then "Verified: the register shows the approved change." Coffee is 1. The coffee line stays yellow until then; the yellow then fades, and the words under the name are gone. | Not performed yet | |
| K12 | Have the caller ask for the rice discount three times, one after another. Press **Decline** on the first card, **Reviewed, no change** on the second and **Apply ₹40.00 Rice discount** on the third. | Each card ends as declined, reviewed and verified, with its buttons off. It stays until the next request arrives, and is then an entry under Earlier requests, below the chime box. At the end the verified card is still under Requests, and the first two entries are the reviewed request, then the declined one. | Not performed yet | |
| K13 | Tab to the chime box, the next stop after Reset. Press Space to switch it off, and have a request arrive. Switch it on, and have another arrive. | No chime, then one chime. | Not performed yet | |
| K14 | With no open request, press **Ready for review**, then **End: complete the simulated checkout**. | "Basket state: Ready for review", then "Basket state: Closed". | Not performed yet | |
| K15 | Press **Reset: start a new basket**. | An empty basket, "Basket state: Scanning". | Not performed yet | |
| K16 | Press **Load sample**, then **Apply ₹40.00 discount to Rice, 5 kg**. | The rice line shows the discount. | Not performed yet | |
| K17 | Leave the page alone until the idle warning comes, then press **Stay signed in**. | The warning names a time, and goes away after the press. | Not performed yet | |
| K18 | On a computer where forced colours are on (on Windows, a contrast theme turns them on), do K8 to K11 again. The setup in section 2 is written for a Mac, so note how you opened the page. | The page is in the computer's own colours. The marked line stands between two heavy rules. The filled-in button has a heavier edge than the buttons beside it. The open card has a thick solid edge, and a closed one a thin dashed edge. The focused control has a visible outline. | Not performed yet | |

## 4. The register with a screen reader

Do the whole of this part twice on macOS: once with VoiceOver and Safari, once with VoiceOver and Chrome. The VoiceOver keys (VO) are Control and Option pressed together, or Caps Lock. VO+A reads from where you are to the end of the page, and VO+Q turns single-key navigation on or off. For turning VoiceOver on, moving item by item, listing headings and reading a table, use the commands in VoiceOver's own help on that Mac, and note in the record which ones you used.

For every step that expects an announcement, record the words heard, whether VoiceOver said it at once or only when you moved to it, and where focus was before and after.

| Step | Do | Should be heard | Status | Safari result | Chrome result |
|---|---|---|---|---|---|
| S1 | Load the page and list the headings. | "Hear My Cart register", then one heading for each of the nine sections, the last one "Earlier requests". | Not performed yet | | |
| S2 | Press **Load sample**. | That the lane is connected. Note what is said of the lane label and the total. | Not performed yet | | |
| S3 | Read the basket table cell by cell, in a wide window and in one so narrow that each line is a block of labelled values. | Each value with the item and what it is, such as the unit price or quantity. Note whether the narrow one is still presented as a table with rows. | Not performed yet | | |
| S4 | Listen to the names of the scan buttons, a line's buttons and the discount button. | Each name says which item it acts on. Note how amounts in rupees are read. | Not performed yet | | |
| S5 | Press **Scan Tea, 250 g**. | The new running total, without focus moving. | Not performed yet | | |
| S6 | Press **Issue code**, then find the code. | Nothing by itself. In the Pairing section, six single digits and the time it is valid until. | Not performed yet | | |
| S7 | Start the caller with pauses (setup step 4) and keep focus on a scan button. | "A caller is waiting to pair with this lane. Accept or reject the caller in the Pairing section by" a time. Focus stays. | Not performed yet | | |
| S8 | Accept the caller within 20 seconds of hearing that one is waiting. | Note what is said, if anything, and where the next Tab goes. | Not performed yet | | |
| S9 | With focus on a scan button, wait for the caller's request. | "New request: Instant coffee, 200 g. Change the quantity from 2 to 1." and its status, then perhaps "Request updated" with "Waiting for your decision." Focus stays. One chime if it is on. | Not performed yet | | |
| S10 | Move to the card and read it, and the marker above it. Then read the instant coffee line in the basket table. | The item and size, unit price, request, status and the names of its buttons; the marker says "Unresolved request". In the coffee line, "Shopper asks for 1" after the size, once. Note whether the line can be found without being told of it, and whether the card is presented as a list with one item. | Not performed yet | | |
| S11 | Scan tea while the request is open. | The new total. Note whether the open request is mentioned. The marker is still there. | Not performed yet | | |
| S12 | Put focus on one of the card's buttons and wait for the caller to withdraw the request. | "Withdrawn by the shopper." and that its controls are now disabled. Focus does not jump to another control. | Not performed yet | | |
| S13 | Switch the chime off, with the box after the Checkout buttons, and have another card arrive (setup step 5). | The arrival is announced as before, with no chime. Nothing is said of the withdrawn request, which is now an entry under Earlier requests. | Not performed yet | | |
| S14 | Press **Ready for review** while that request is open. | "Ready was refused: a request is still open, so the basket cannot be marked ready or ended." Focus stays. | Not performed yet | | |
| S15 | Press **Check with shopper**, then **Change to 1**, on the new card. | "Request updated" each time, with the new status in words. | Not performed yet | | |
| S16 | Have a request for the rice discount arrive (setup step 5, with `{"sku":"RIC","proposal":{"kind":"discountReview"}}`), keep focus on a scan button and leave the request for two minutes. Then read the Earlier requests section. | "Expired: not approved within 2 minutes." and that its controls are now disabled. Focus stays. Under Earlier requests, the coffee request that was verified, then the one that was withdrawn, each with the item, what was asked and how it ended. The expired request is not there yet: it is still the card. Note whether the entries are presented as a list. | Not performed yet | | |
| S17 | Press Ready, then End, then Reset. | Each new basket state. After End, note where focus is. | Not performed yet | | |
| S18 | Wait for the idle warning, then press **Stay signed in**. | "Idle warning:" with the time, without focus moving. | Not performed yet | | |
| S19 | Stop the server with Ctrl+C. | "Connection lost. Reconnecting; what is shown may be out of date." The controls are off. | Not performed yet | | |
| S20 | Start the server again. | "The session ended. Open a new lane to continue." A restart ends every lane, so the return of the same lane is not checked here. | Not performed yet | | |
| S21 | Press **Load sample**, then **Apply ₹40.00 discount to Rice, 5 kg**. Read the Discounts section, then the scan buttons. | "Discounts applied:" and "Rice, 5 kg: ₹40.00 off". Note whether the discount is presented as a list with one item, and whether the scan buttons are presented as a list. | Not performed yet | | |

## 5. The shopper's call without a screen

This needs a phone, the number of a server running on a public host ([Twilio setup](twilio-setup.md)), a cashier at the register, and a second person near the shopper. No live call so far was made as this check. Two calls on 31 December 2026 ran the conversation with build `6221566` ([record](evidence/T17-demo-calls-31-december.md)). Nothing built after it, such as the bill read aloud in N3, has been heard on a phone.

**What can be checked depends on the server's `PLAYBACK_TRACKER`.** Write the value in the record.

- **`event`:** every step, and so also whether the shopper can send a request on purpose. On the two calls a spoken "yes" did. A 1 has not sent one on a phone call yet.
- **`fail-closed`, the default:** pairing, the bill read aloud, questions, the pause, and that no request is sent by accident. Not whether the shopper can send one on purpose: a "yes" or a 1 after a readback sends nothing. The readback is repeated, or the call says that it cannot send the request.

Before the call, the cashier opens the register and presses **Load sample**: the answers below are those of the sample basket. When the shopper is asked for the code (N2), the cashier presses **Issue code** and reads the six digits aloud. A code is valid for 90 seconds. The keypad test flow (`VOICE_FLOW=probe`) is not used here.

The shopper does not look at any screen, the phone's included, once the call is ringing. The second person talks nearby, and says words such as "yes", "one" and "send it", or plays a television, in every step but N9. A "yes" from the second person right after the lane question can be taken as the shopper's answer. It asks for the connection only: it sends no request, and the cashier must still accept. Note it if it happens. A clear "yes" from the second person after a readback has ended can also be taken as the shopper's, because the call cannot tell who spoke. With `fail-closed` it still sends nothing. With `event` it can put a request on the cashier's screen, and the cashier still decides. Record that apart from any other background speech, and have the cashier decline that request before N9.

| Step | The shopper does | Should happen | Status | Result |
|---|---|---|---|---|
| N1 | Calls and listens to the welcome. | The welcome, which says it is an automated AI assistant and that the store is a simulation, and asks the caller to say "demo" or "code". | Not performed yet | |
| N2 | Says "code", then says the six digits. If the call does not understand, presses 2 or types the digits. | The store and lane are read back, then "Shall I connect you?" | Not performed yet | |
| N3 | Says "yes", or presses 1. The cashier accepts. | "Waiting for the cashier to accept.", then "Connected." Then, without a question, the call reads the four items of the sample basket, the total with the offer on the rice, and "You can ask me anything about it, or say only totals, or stop reading." Lines that the talking cuts off are read again after a pause in it. Note which lines were cut off, whether each came again, and what the shopper knew of the bill at the end. | Not performed yet | |
| N4 | Asks how many coffees there are, over the talking. | "Instant coffee. Two packets are on the register." | Not performed yet | |
| N5 | Asks to have the instant coffee made one. | The readback: "Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it." It names no key. | Not performed yet | |
| N6 | Says and presses nothing for a minute while the second person goes on talking. | No request card appears at the register. Note what the call says. If, with `event`, a card appears after a clear "yes" from the second person, record it as described above. | Not performed yet | |
| N7 | If the readback is still open, says "no" or presses 2. Presses `*`, then asks about the bill aloud. | "Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume." The question is not answered. | Not performed yet | |
| N8 | Presses 3, then `*`. | The current total, then "Speech is on again." | Not performed yet | |
| N9 | With the second person quiet from before the question until the call has answered, asks for the change again, waits until the call has finished speaking, and says "yes" or presses 1. | With `event`: "Sending your request.", then "Your request is on the cashier's screen.", and one card. With `fail-closed`: "I could not confirm that the message finished playing, so nothing was sent. I will read it again." No card. If the readback was interrupted all the same, the call may say instead, after a yes, "That may have come too early, so nothing was sent. Let me ask again." or, after a 1, "The message was interrupted, so that key did not count. Nothing was sent." Note the words heard. | Not performed yet | |
| N10 | Hangs up and says what was hard to follow. | The observer records whether any request was sent without the shopper's own "yes" or keypress, and whether the shopper needed a screen at any point. | Not performed yet | |

If no blind or low-vision person took part, say so in the record and list only the checks that were performed.
