import { describe, expect, it } from 'vitest';
import { eventDescription, eventSummary } from './booking.service';

/* 3 Dec QA: the caller is a guest on the business's event, and "Appointment with Ria" was sent to Ria. */
describe('the calendar event title', () => {
  it('names the business for the caller and the caller for the business', () => {
    expect(eventSummary('Ria', 'Luna salon')).toBe('Appointment at Luna salon: Ria');
  });

  it('still names the caller when the workspace has no name', () => {
    expect(eventSummary('Ria', '  ')).toBe('Appointment: Ria');
    // 7 Dec: a caller who gave no name.
    expect(eventSummary(' ', 'Luna salon')).toBe('Appointment at Luna salon');
    expect(eventSummary('', '')).toBe('Appointment');
  });
});

/* 3 Dec QA: the invited caller read "Email: …" and "Booked by phone through Oraly." in the business's notes. */
describe('the calendar event notes', () => {
  it('read for the business and the invited caller alike: what it is for and the number to call', () => {
    expect(eventDescription({ callerPhone: '+14165550123', notes: "women's haircut" })).toBe("women's haircut\nPhone: +14165550123\nBooked by phone.");
  });

  it('carry no email address and no phone line when there is no number', () => {
    const notes = eventDescription({ callerPhone: null, notes: null, ...{ callerEmail: 'ria@example.test' } });
    expect(notes).toBe('Booked by phone.');
    expect(notes).not.toMatch(/@|Oraly/);
  });
});
