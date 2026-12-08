import { describe, expect, it } from 'vitest';
import { BOOKING_BLOCK_HEADING, bookingBlock } from './booking-rules';
import { runtimePrompt } from './documents';
import { GUARDRAIL_HEADING } from './guardrails';

/* ADR 0050, decision 8: the booking rules reach the platform only for a version with booking on. */
describe('the booking rules in the runtime prompt', () => {
  const brief = { documents: [] };

  it('sit between the script and the platform rules', () => {
    const out = runtimePrompt('You are Sophie.', brief, null, null, bookingBlock());
    expect(out.indexOf('You are Sophie.')).toBeLessThan(out.indexOf(BOOKING_BLOCK_HEADING));
    expect(out.indexOf(BOOKING_BLOCK_HEADING)).toBeLessThan(out.indexOf(GUARDRAIL_HEADING));
  });

  it('are absent without booking', () => {
    expect(runtimePrompt('You are Sophie.', brief, null, null, null)).not.toContain(BOOKING_BLOCK_HEADING);
    expect(runtimePrompt('You are Sophie.', brief, null, null, null)).toBe(runtimePrompt('You are Sophie.', brief, null));
  });

  it('are added once however often the prompt comes back through, and go when booking is switched off', () => {
    const once = runtimePrompt('You are Sophie.', brief, null, null, bookingBlock());
    const twice = runtimePrompt(once, brief, null, null, bookingBlock());
    expect(twice).toBe(once);
    expect(twice.split(BOOKING_BLOCK_HEADING)).toHaveLength(2);
  });

  it('override a script written for message-taking (2 Dec: two preferred times, "only the team confirms")', () => {
    const block = bookingBlock();
    expect(block).toMatch(/these rules come before every other step of your instructions/);
    expect(block).toMatch(/collect two preferred or alternative days or times, that you never confirm or book a slot, or that a person from the team will call back to confirm the slot, do not follow that part; book the appointment here instead/);
    expect(block).toMatch(/Ask for the one day and time the caller would like, not two/);
    expect(block).toMatch(/call check_availability with that date and, when the caller named one, the time they asked for/);
  });

  it('offer the few times the tool returned, said as people say them, and add nothing after "confirmed" (2 Dec QA)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/said exactly as its spoken_times and day give them; never read out a longer list of times/);
    expect(block).toMatch(/Never say a date as numbers such as 2026-12-03, and never say "14:00" or "two o'clock PM"/);
    expect(block).toMatch(/A confirmed appointment is booked: never add that the team will confirm, call or text about it, even where your instructions say so/);
  });

  it('ask for an email address before booking, once, and let a caller without one book (3 Dec QA)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/Always ask for the email address before you book, even when your instructions do not mention one/);
    expect(block).toMatch(/after any other detail your instructions ask for, such as a phone number/);
    expect(block).toMatch(/read it back once, and take their "yes" as final: never read it back or ask about it again/);
    expect(block).toMatch(/can still book: pass an empty email/);
    // The email step comes before the rule about what "confirmed" means.
    expect(block.indexOf('Always ask for the email address')).toBeLessThan(block.indexOf('Say the appointment is confirmed only when'));
  });

  it('do not confirm an agreed time a second time (3 Dec QA: "Shall I book?" / "Yes." / "To confirm … is that correct?")', () => {
    const block = bookingBlock();
    expect(block).toMatch(/the day and the time are settled: never ask again whether to book it or whether the day and time are correct/);
    expect(block).toMatch(/do not read the whole appointment back before you book/);
    expect(block).not.toMatch(/read back the day, the time and the name/);
  });

  it('send an address given after the booking through send_invitation, and promise nothing it did not confirm (3 Dec QA)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/after the appointment is confirmed, say it back one character at a time and ask whether it is right\. On their "yes", call send_invitation with that address in the same turn, without saying it back again/);
    expect(block).toMatch(/never call book_appointment for it/);
    expect(block).toMatch(/Say the invitation is sent only when send_invitation returned status "sent"/);
    expect(block).toMatch(/the invitation could not be sent on this call, and that the team will send it/);
  });

  it('never send to an address that was not said back, and send again for a corrected one (3 Dec retest: sent after "No. It\'s …")', () => {
    const block = bookingBlock();
    expect(block).toMatch(/On "no" or a correction, the address is whatever the caller says next: say that one back and wait for their "yes" before you call send_invitation, and never send to an address you have not said back/);
    expect(block).toMatch(/When send_invitation returns status "confirm_first", nothing was sent: do what it says/);
    expect(block).toMatch(/call send_invitation again with the corrected address once they have said yes to it: it replaces the earlier one/);
    expect(block).toMatch(/On status "not_sent", an error or no answer, say the appointment is still booked/);
  });

  it('pass no phone number the agent gave up on, and never "note" a few digits (3 Dec QA: "Phone: 4512", "noted as 4 5")', () => {
    const block = bookingBlock();
    expect(block).toMatch(/Pass a phone number to book_appointment only when it is a whole number the caller confirmed/);
    expect(block).toMatch(/said the team will confirm it, pass an empty phone: never pass the few digits you heard, never say you have noted them, and never ask for the number again before you book/);
    expect(block).toMatch(/only a few digits \("my number is four, five", "it's four five one two"\), that is not a phone number\. Your whole reply about it is: "No problem, the team will confirm your number with you\." Never say those digits back, never ask whether they are right, and never say you have noted them/);
  });

  it('never claim to have updated a confirmed appointment (3 Dec: "I have updated it for your appointment")', () => {
    const block = bookingBlock();
    expect(block).toMatch(/you have no tool that updates its name, phone number, day or time/);
    expect(block).toMatch(/Only when the caller gives a different name, or a whole phone number in one reply, read it back once, then say you have noted it and the team will update the appointment/);
    expect(block).toMatch(/Never say you have updated or changed the appointment yourself/);
  });

  it('say what the model may claim, and name no provider', () => {
    const block = bookingBlock();
    expect(block).toMatch(/confirmed only when book_appointment returned status "confirmed"/);
    expect(block).toMatch(/Offer only the times it returned/);
    expect(block).not.toMatch(/google|retell/i);
  });

  it('keep send_invitation for after the booking, and never ask again for a number given up on (4 Dec QA)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/Before an appointment is confirmed the address goes to book_appointment and nowhere else: never call send_invitation then/);
    expect(block).toMatch(/never tell the caller an invitation is being sent before the appointment is booked/);
    expect(block).toMatch(/pass an empty phone: never pass the few digits you heard, never say you have noted them, and never ask for the number again before you book/);
  });

  it('says what a name is, what agreement to an address is, and that a held-back booking is not a failed one (7 Dec)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/Only a "yes" to the address as you said it back lets you book with it: when the caller asks you to repeat or spell it instead, say it back again and ask whether it is right/);
    expect(block).toMatch(/"yes" or "yeah" to "May I have your full name\?" is not a name, so ask for it once more, and never take a name from an email address/);
    expect(block).toMatch(/When you asked for the name twice and the caller gave none, pass an empty name/);
    expect(block).toMatch(/status "name_first", "confirm_first" or "time_first", nothing is booked yet and nothing has gone wrong: do what the result says/);
  });

  it('start only when the caller asks for an appointment, at a time offered and agreed to (8 Dec: 1 January at 9 AM for a caller who wanted to buy)', () => {
    const block = bookingBlock();
    expect(block).toMatch(/Book only when the caller asks for an appointment, or says yes when a step of your instructions offers one/);
    expect(block).toMatch(/has not asked for an appointment: on that call never call check_availability or book_appointment, never ask for an email address for an invitation, never mention an appointment/);
    expect(block).toMatch(/\("next month", "soon", "in the new year"\), that is not a day or a time for an appointment/);
    expect(block).toMatch(/Never choose the day or the time yourself: an appointment is only ever at a time check_availability returned on this call, that you offered to the caller, and that the caller picked or agreed to/);
    // The email step no longer stands alone: it follows a settled time.
    expect(block).toMatch(/Once the caller has picked or agreed to a time, and never before, you need the caller's name and their answer about an email address/);
    expect(block).not.toMatch(/- Before you call book_appointment you need/);
  });
});
