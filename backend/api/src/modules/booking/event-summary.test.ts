import { describe, expect, it } from 'vitest';
import { eventSummary } from './booking.service';

/* 3 Dec QA: the caller is a guest on the business's event, and "Appointment with Ria" was sent to Ria. */
describe('the calendar event title', () => {
  it('names the business for the caller and the caller for the business', () => {
    expect(eventSummary('Ria', 'Luna salon')).toBe('Appointment at Luna salon: Ria');
  });

  it('still names the caller when the workspace has no name', () => {
    expect(eventSummary('Ria', '  ')).toBe('Appointment: Ria');
  });
});
