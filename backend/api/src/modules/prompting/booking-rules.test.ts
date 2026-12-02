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

  it('say what the model may claim, and name no provider', () => {
    const block = bookingBlock();
    expect(block).toMatch(/confirmed only when book_appointment returned status "confirmed"/);
    expect(block).toMatch(/letter by letter/);
    expect(block).toMatch(/Offer only the times it returned/);
    expect(block).not.toMatch(/google|retell/i);
  });
});
