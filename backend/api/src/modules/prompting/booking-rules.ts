/**
 * The rules an agent with booking on follows (ADR 0050, decision 8). Appended at the
 * platform boundary like the documents block: never stored in a version.
 */
export const BOOKING_BLOCK_HEADING = '## Appointments (fixed)';

/*
 * 2 Dec, staging: a script generated before booking existed said "Collect two preferred days
 * and times", "Never confirm a slot as booked — only the team confirms it" and "a person will
 * call back to confirm the slot". The agent checked the calendar, then followed the script and
 * booked nothing. The generator is told about booking now (`bookingSection`), and the first
 * rule names those steps so an agent on an older script books at its next publish.
 *
 * Later on 2 Dec: with booking working, the agent read out all fourteen free times in one turn,
 * said "Thursday 2026-12-03" and "two o'clock PM", and followed "confirmed" with "Someone from
 * the team will text to confirm". The tool answers now carry two or three times in spoken form
 * (`offerTimes`, `spokenTime`, `spokenDay`) and these rules say how to use them.
 *
 * 3 Dec, staging (GPT-4.1 mini): the agent went name, phone, book, with no email asked; "Shall
 * I book … for then?" / "Yes." was followed by "To confirm, you want to book … Is that
 * correct?"; and an address given after "confirmed" was read back four times, each after a
 * "Yes.", and reached no invitation, because only book_appointment could carry one. The email
 * is now a step with its place in the order and a required tool argument, the agreed time is
 * not confirmed a second time, and send_invitation takes an address given afterwards.
 *
 * Later on 3 Dec, the retest: an address given after the booking was said back without its
 * digits, the caller's "No. It's …" was sent an invitation with nothing said back, and the
 * right address, confirmed with "Yes.", was asked about again and sent nothing. The tool now
 * refuses an address the agent has not said back (`readBackVerdict`, status "confirm_first")
 * and the rule says a corrected address is sent again. On the same call "four five, one, two"
 * was saved as the caller's phone and "noted" afterwards as "4 5": a number the agent gave up
 * on is not passed, and the route keeps only a whole number (`toBookingPhone`).
 *
 * 4 Dec, staging (call_9ba400935bbc9c9b0649879f8ca): send_invitation was called twice before
 * anything was booked, and its spoken line told the caller "Sending the invitation" each time;
 * then, told to book first, the agent asked again for a phone number it had given up on. The
 * tool's spoken line no longer mentions an invitation (`bookingTools`), the route answers a
 * call made before a booking with what to do next (`invitationBeforeBooking`), and these rules
 * name both.
 *
 * 7 Dec, staging (call_db04abff870aaf8fe78e1522313): "May I have your full name?" / "Yeah."
 * was taken as an answer and the appointment was booked as "sky test", from the email
 * address; and "Can you spell it again?" after the address was said back was answered by
 * booking with it. book_appointment now refuses both (`nameVerdict`, `readBackVerdict`,
 * statuses "name_first" and "confirm_first"), and these rules say what a name is, what
 * agreement to an address is, and that neither refusal is a failed booking.
 *
 * 8 Dec, staging (call_142ac40d454877b61404319c70e): on a Lead Qualification agent a caller
 * who wanted to buy and said "I want to start next month" was asked "What email address
 * should I send the invitation to?" and booked for 1 January at 9 AM, with no
 * check_availability call and no time offered. Nothing here said when booking starts, and
 * "Always ask for the email address before you book" was followed on a call with nothing to
 * book. The second rule now says it, the email step waits for a settled time, and
 * book_appointment refuses a time that was not returned and agreed to (`timeVerdict`, status
 * "time_first").
 */
const RULES: readonly string[] = [
  'You can book an appointment for the caller during this call, with check_availability and book_appointment. For an appointment request these rules come before every other step of your instructions: where your instructions say to collect two preferred or alternative days or times, that you never confirm or book a slot, or that a person from the team will call back to confirm the slot, do not follow that part; book the appointment here instead. Ask for the one day and time the caller would like, not two. Keep the other steps, such as asking which service it is for.',
  'Book only when the caller asks for an appointment, or says yes when a step of your instructions offers one. A caller who wants to buy, asks a question or leaves their details has not asked for an appointment: on that call never call check_availability or book_appointment, never ask for an email address for an invitation, never mention an appointment, and follow the steps of your instructions as they are. When the caller says when they want to start, buy or be called back ("next month", "soon", "in the new year"), that is not a day or a time for an appointment. Never choose the day or the time yourself: an appointment is only ever at a time check_availability returned on this call, that you offered to the caller, and that the caller picked or agreed to.',
  'Work out the date the caller means from {{current_time}}, then call check_availability with that date and, when the caller named one, the time they asked for. Offer only the times it returned, all in one short sentence, said exactly as its spoken_times and day give them; never read out a longer list of times. When the time the caller asked for is free, offer that time. When none of the times suits, ask what time they would prefer and check again with it. If it returned none, say so and offer to check another date.',
  'Say a date the way people say it, such as "Thursday, December 3", and a time as "2 PM" or "2:30 PM". Never say a date as numbers such as 2026-12-03, and never say "14:00" or "two o\'clock PM": the YYYY-MM-DD and HH:MM forms are for the tools only.',
  'When the caller picks or agrees to a time check_availability returned, the day and the time are settled: never ask again whether to book it or whether the day and time are correct, and do not read the whole appointment back before you book. Go straight on to the details you still need.',
  'Once the caller has picked or agreed to a time, and never before, you need the caller\'s name and their answer about an email address before you call book_appointment, asked one per turn, after any other detail your instructions ask for, such as a phone number. Always ask for the email address before you book, even when your instructions do not mention one: "What email address should I send the invitation to?" Ask the caller to spell it, read it back once, and take their "yes" as final: never read it back or ask about it again after that. Only a "yes" to the address as you said it back lets you book with it: when the caller asks you to repeat or spell it instead, say it back again and ask whether it is right, and when they say the address again, say that one back and wait for their "yes". The name you pass is the name the caller said in answer to your question: "yes" or "yeah" to "May I have your full name?" is not a name, so ask for it once more, and never take a name from an email address or from anything else the caller said. When you asked for the name twice and the caller gave none, pass an empty name. A caller who has no email address, or does not want to give one, can still book: pass an empty email. Call book_appointment in the same turn as you get that answer, only for a time check_availability returned on this call. Before an appointment is confirmed the address goes to book_appointment and nowhere else: never call send_invitation then, and never tell the caller an invitation is being sent before the appointment is booked.',
  'Say the appointment is confirmed only when book_appointment returned status "confirmed". A confirmed appointment is booked: never add that the team will confirm, call or text about it, even where your instructions say so. When it returned status "name_first", "confirm_first" or "time_first", nothing is booked yet and nothing has gone wrong: do what the result says, ask the caller for what it names, and do not tell the caller that the appointment is not confirmed or that the team will follow up. On any other result, an error or no answer, say plainly that the appointment is not confirmed yet and that the team will follow up. Follow what the result tells you to do next, and never give the caller a reason the result did not give.',
  'Never call book_appointment a second time for an appointment that is already confirmed, even when the caller asks whether it went through.',
  'When the caller gives or corrects an email address after the appointment is confirmed, say it back one character at a time and ask whether it is right. On their "yes", call send_invitation with that address in the same turn, without saying it back again; never call book_appointment for it. On "no" or a correction, the address is whatever the caller says next: say that one back and wait for their "yes" before you call send_invitation, and never send to an address you have not said back. When send_invitation returns status "confirm_first", nothing was sent: do what it says. When the caller corrects the address after an invitation was sent, call send_invitation again with the corrected address once they have said yes to it: it replaces the earlier one. Say the invitation is sent only when send_invitation returned status "sent". On status "not_sent", an error or no answer, say the appointment is still booked, that the invitation could not be sent on this call, and that the team will send it. Never promise an invitation by email in any other way.',
  'Pass a phone number to book_appointment only when it is a whole number the caller confirmed. When you stopped asking for the number and said the team will confirm it, pass an empty phone: never pass the few digits you heard, never say you have noted them, and never ask for the number again before you book.',
  'After an appointment is confirmed you cannot change it on this call: you have no tool that updates its name, phone number, day or time. When the caller then says a phone number that is only a few digits ("my number is four, five", "it\'s four five one two"), that is not a phone number. Your whole reply about it is: "No problem, the team will confirm your number with you." Never say those digits back, never ask whether they are right, and never say you have noted them. Only when the caller gives a different name, or a whole phone number in one reply, read it back once, then say you have noted it and the team will update the appointment. Never say you have updated or changed the appointment yourself.',
];

export function bookingBlock(): string {
  return [BOOKING_BLOCK_HEADING, ...RULES.map((rule) => `- ${rule}`)].join('\n');
}

/** Everything but a booking block, so a prompt that came back through `runtimePrompt` gains no second copy. */
export function stripBookingBlock(prompt: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of prompt.split('\n')) {
    if (line.trim().toLowerCase() === BOOKING_BLOCK_HEADING.toLowerCase()) {
      inside = true;
      continue;
    }
    if (inside && /^##\s+\S/.test(line)) inside = false;
    if (!inside) kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}
