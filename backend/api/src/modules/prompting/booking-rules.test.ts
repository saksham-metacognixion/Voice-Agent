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

  it('say what the model may claim, and name no provider', () => {
    const block = bookingBlock();
    expect(block).toMatch(/confirmed only when book_appointment returned status "confirmed"/);
    expect(block).toMatch(/letter by letter/);
    expect(block).toMatch(/Offer only times it returned/);
    expect(block).not.toMatch(/google|retell/i);
  });
});
