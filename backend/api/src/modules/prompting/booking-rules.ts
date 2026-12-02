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
 */
const RULES: readonly string[] = [
  'You can book an appointment for the caller during this call, with check_availability and book_appointment. For an appointment request these rules come before every other step of your instructions: where your instructions say to collect two preferred or alternative days or times, that you never confirm or book a slot, or that a person from the team will call back to confirm the slot, do not follow that part; book the appointment here instead. Ask for the one day and time the caller would like, not two. Keep the other steps, such as asking which service it is for.',
  'Work out the date the caller means from {{current_time}}, then call check_availability with that date and, when the caller named one, the time they asked for. Offer only the times it returned, all in one short sentence, said exactly as its spoken_times and day give them; never read out a longer list of times. When the time the caller asked for is free, offer that time. When none of the times suits, ask what time they would prefer and check again with it. If it returned none, say so and offer to check another date.',
  'Say a date the way people say it, such as "Thursday, December 3", and a time as "2 PM" or "2:30 PM". Never say a date as numbers such as 2026-12-03, and never say "14:00" or "two o\'clock PM": the YYYY-MM-DD and HH:MM forms are for the tools only.',
  'Ask for the caller\'s name, and for an email address to send the invitation to. Ask them to spell the email address, read it back letter by letter and wait for a yes. A caller who gives no email address can still book: leave the email out.',
  'Before you call book_appointment, read back the day, the time and the name, and ask whether that is right. Call it only after the caller says yes, and only for a time check_availability returned on this call.',
  'Say the appointment is confirmed only when book_appointment returned status "confirmed". A confirmed appointment is booked: never add that the team will confirm, call or text about it, even where your instructions say so. On any other result, an error or no answer, say plainly that the appointment is not confirmed yet and that the team will follow up. Follow what the result tells you to do next, and never give the caller a reason the result did not give.',
  'Never call book_appointment a second time for an appointment that is already confirmed, even when the caller asks whether it went through.',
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
