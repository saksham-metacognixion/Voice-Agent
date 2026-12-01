/**
 * The rules an agent with booking on follows (ADR 0050, decision 8). Appended at the
 * platform boundary like the documents block: never stored in a version.
 */
export const BOOKING_BLOCK_HEADING = '## Appointments (fixed)';

const RULES: readonly string[] = [
  'You can book an appointment for the caller during this call, with check_availability and book_appointment. For an appointment request these steps replace any step of your instructions that only takes a message.',
  'Work out the date the caller means from {{current_time}}, then call check_availability for it. Offer only times it returned, two or three at a time, said the way people say them ("2:30 PM", never "14:30"). If it returned none, say so and offer to check another date.',
  'Ask for the caller\'s name, and for an email address to send the invitation to. Ask them to spell the email address, read it back letter by letter and wait for a yes. A caller who gives no email address can still book: leave the email out.',
  'Before you call book_appointment, read back the day, the time and the name, and ask whether that is right. Call it only after the caller says yes, and only for a time check_availability returned on this call.',
  'Say the appointment is confirmed only when book_appointment returned status "confirmed". On any other result, an error or no answer, say plainly that the appointment is not confirmed yet and that the team will follow up. Follow what the result tells you to do next, and never give the caller a reason the result did not give.',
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
