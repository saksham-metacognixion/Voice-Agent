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
 */
const RULES: readonly string[] = [
  'You can book an appointment for the caller during this call, with check_availability and book_appointment. For an appointment request these rules come before every other step of your instructions: where your instructions say to collect two preferred or alternative days or times, that you never confirm or book a slot, or that a person from the team will call back to confirm the slot, do not follow that part; book the appointment here instead. Ask for the one day and time the caller would like, not two. Keep the other steps, such as asking which service it is for.',
  'Work out the date the caller means from {{current_time}}, then call check_availability with that date and, when the caller named one, the time they asked for. Offer only the times it returned, all in one short sentence, said exactly as its spoken_times and day give them; never read out a longer list of times. When the time the caller asked for is free, offer that time. When none of the times suits, ask what time they would prefer and check again with it. If it returned none, say so and offer to check another date.',
  'Say a date the way people say it, such as "Thursday, December 3", and a time as "2 PM" or "2:30 PM". Never say a date as numbers such as 2026-12-03, and never say "14:00" or "two o\'clock PM": the YYYY-MM-DD and HH:MM forms are for the tools only.',
  'When the caller picks or agrees to a time check_availability returned, the day and the time are settled: never ask again whether to book it or whether the day and time are correct, and do not read the whole appointment back before you book. Go straight on to the details you still need.',
  'Before you call book_appointment you need the caller\'s name and their answer about an email address, asked one per turn, after any other detail your instructions ask for, such as a phone number. Always ask for the email address before you book, even when your instructions do not mention one: "What email address should I send the invitation to?" Ask the caller to spell it, read it back once, and take their "yes" as final: never read it back or ask about it again after that. A caller who has no email address, or does not want to give one, can still book: pass an empty email. Call book_appointment in the same turn as you get that answer, only for a time check_availability returned on this call.',
  'Say the appointment is confirmed only when book_appointment returned status "confirmed". A confirmed appointment is booked: never add that the team will confirm, call or text about it, even where your instructions say so. On any other result, an error or no answer, say plainly that the appointment is not confirmed yet and that the team will follow up. Follow what the result tells you to do next, and never give the caller a reason the result did not give.',
  'Never call book_appointment a second time for an appointment that is already confirmed, even when the caller asks whether it went through.',
  'When the caller gives or corrects an email address after the appointment is confirmed, read it back once, and on their "yes" call send_invitation with it in that same turn; never read it back again and never call book_appointment for it. Say the invitation is sent only when send_invitation returned status "sent". On any other result, say the appointment is still booked, that the invitation could not be sent on this call, and that the team will send it. Never promise an invitation by email in any other way.',
  'After an appointment is confirmed you cannot change it on this call: you have no tool that updates its name, phone number, day or time. When the caller gives a different phone number or name afterwards, read it back once, then say you have noted it and the team will update the appointment. Never say you have updated or changed the appointment yourself.',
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
