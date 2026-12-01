import { describe, expect, it } from 'vitest';
import { type AttemptRow, agentUtterances, callerFollowUpEmail, claimsBooking, followUpEmail, followUpOf, lateBookings } from './booking-follow-up';

/* ADR 0050, after the call: what the business hears about, and when the agent's words are flagged. */

const T0 = Date.UTC(2026, 11, 7, 14, 0);
let n = 0;
const row = (status: AttemptRow['status'], over: Partial<AttemptRow> = {}): AttemptRow => ({
  id: `b${++n}`,
  status,
  startsAt: new Date(T0),
  createdAt: new Date(T0 - 86_400_000 + n * 1_000),
  settledAt: null,
  callerName: 'Dana Lee',
  callerPhone: '+14165550188',
  callerEmail: null,
  failureReason: status === 'failed' ? 'slot_taken' : null,
  ...over,
});

describe('followUpOf', () => {
  it('reports an attempt that failed and was never made good on the call', () => {
    const failed = row('failed');
    expect(followUpOf([failed], [])).toEqual({ notBooked: [failed], bookedLate: [], unknown: [] });
  });

  it('drops a failed attempt once the same call got a booking confirmed after it', () => {
    expect(followUpOf([row('failed'), row('confirmed', { startsAt: new Date(T0 + 1_800_000) })], [])).toEqual({ notBooked: [], bookedLate: [], unknown: [] });
  });

  it('keeps a failure that came after the confirmed booking', () => {
    const later = [row('confirmed'), row('failed', { startsAt: new Date(T0 + 3_600_000) })];
    expect(followUpOf(later, []).notBooked).toEqual([later[1]]);
  });

  it('names one attempt per time when the agent asked twice', () => {
    expect(followUpOf([row('failed'), row('failed')], []).notBooked).toHaveLength(1);
  });

  it('reports a booking found in the calendar after the call as booked late, not as failed', () => {
    const late = row('confirmed');
    expect(followUpOf([row('failed'), late], [late.id])).toEqual({ notBooked: [], bookedLate: [late], unknown: [] });
  });

  it('reports an attempt the calendar could not answer for as unknown', () => {
    const open = row('pending');
    expect(followUpOf([open], [])).toEqual({ notBooked: [], bookedLate: [], unknown: [open] });
  });
});

describe('lateBookings', () => {
  const ended = new Date(T0 - 80_000_000);
  const before = new Date(ended.getTime() - 30_000);
  const after = new Date(ended.getTime() + 150_000);

  it('is the bookings this run found in the calendar', () => {
    const found = row('confirmed', { settledAt: after });
    expect(lateBookings([row('failed'), found], ended, [found.id])).toEqual([found.id]);
  });

  it('is the same on a second run, which settles nothing itself', () => {
    const found = row('confirmed', { settledAt: after });
    expect(lateBookings([row('failed', { settledAt: before }), found], ended, [])).toEqual([found.id]);
  });

  it('is not a booking the caller heard confirmed on the call', () => {
    expect(lateBookings([row('confirmed', { settledAt: before })], ended, [])).toEqual([]);
  });

  it('reads only what this run settled when the call has no end time', () => {
    const found = row('confirmed', { settledAt: after });
    expect(lateBookings([found, row('confirmed', { settledAt: after })], null, [found.id])).toEqual([found.id]);
  });
});

describe('claimsBooking', () => {
  it.each([
    'Your appointment is confirmed for Monday at 9.',
    "You're booked for 2:30 PM.",
    'Great. It is booked, and I will send the invitation.',
    'Your appointment to see Dr. Lee is confirmed.',
    "I've confirmed your appointment for Monday.",
    'Your appointment for that time is booked.',
    'Votre rendez-vous est confirmé.',
    'تم الحجز يوم الاثنين.',
  ])('reads "%s" as a claim', (turn) => {
    expect(claimsBooking([turn])).toBe(true);
  });

  it.each([
    'The appointment is not confirmed yet, and the team will follow up.',
    "It isn't booked yet.",
    'I will let you know once it is confirmed.',
    'The team will follow up to confirm it.',
    'Would you like that time to be booked?',
    'That time cannot be booked.',
    "Le rendez-vous n'est pas confirmé.",
    'Sorry, that time is already booked.',
    "We're fully booked on Friday.",
    'That slot is booked, but I have 3 PM.',
    "I've confirmed your email address.",
    'I have confirmed the phone number you gave me.',
    'Je confirme votre numéro.',
    "J'ai confirmé votre adresse courriel.",
    'Let me check the calendar.',
  ])('does not read "%s" as a claim', (turn) => {
    expect(claimsBooking([turn])).toBe(false);
  });

  it('finds a claim in any sentence of any turn', () => {
    expect(claimsBooking(['One moment.', 'It is not confirmed. Sorry, I misspoke: it is confirmed.'])).toBe(true);
  });
});

describe('agentUtterances', () => {
  it('takes the agent turns of the stored transcript object, else the text', () => {
    expect(agentUtterances([{ role: 'agent', content: ' Hello. ' }, { role: 'user', content: 'It is booked?' }], 'Agent: other')).toEqual(['Hello.']);
    expect(agentUtterances(null, 'Agent: You are booked.\nUser: Thanks, booked.\nAgent: Goodbye.')).toEqual(['You are booked.', 'Goodbye.']);
    expect(agentUtterances(null, null)).toEqual([]);
  });
});

describe('followUpEmail', () => {
  const base = { businessName: 'Maple Dental', recipientName: 'Sam', timeZone: 'America/Toronto', callUrl: 'https://app.test/app/calls/?call=call_1' };
  const none = { notBooked: [], bookedLate: [], unknown: [] };

  it('is nothing when the call left nothing to follow up', () => {
    expect(followUpEmail({ ...base, followUp: none, falseClaim: false })).toBeNull();
  });

  it('names the caller, the time in the business’s own zone and the reason in plain words', () => {
    const email = followUpEmail({ ...base, followUp: { ...none, notBooked: [row('failed')] }, falseClaim: false })!;
    expect(email.subject).toBe('Maple Dental: an appointment needs your follow-up');
    expect(email.text).toContain('Dana Lee, +14165550188: 2026-12-07 at 09:00 (the time was no longer free)');
    expect(email.text).toContain('https://app.test/app/calls/?call=call_1');
    expect(email.text).not.toMatch(/google|slot_taken/i);
  });

  it('says a late booking is in the calendar, under its own subject', () => {
    const email = followUpEmail({ ...base, followUp: { ...none, bookedLate: [row('confirmed')] }, falseClaim: false })!;
    expect(email.subject).toBe('Maple Dental: an appointment was booked after the call');
    expect(email.text).toMatch(/is in your calendar, but the caller was told it was not confirmed/);
  });

  it('says so when the agent claimed a booking that was never made', () => {
    const email = followUpEmail({ ...base, followUp: none, falseClaim: true })!;
    expect(email.text).toMatch(/said an appointment was booked, and no appointment was made/);
  });
});

describe('callerFollowUpEmail', () => {
  const base = { businessName: 'Maple Dental', timeZone: 'America/Toronto' };
  const none = { notBooked: [], bookedLate: [], unknown: [] };
  const withEmail = row('failed', { callerEmail: 'dana@example.test' });

  it('writes to the address the caller gave about the time that was not booked', () => {
    const email = callerFollowUpEmail({ ...base, language: 'en-US', followUp: { ...none, notBooked: [withEmail] } })!;
    expect(email.to).toBe('dana@example.test');
    expect(email.subject).toBe('Your appointment with Maple Dental is not confirmed yet');
    expect(email.text).toContain('Hello Dana Lee,');
    expect(email.text).toMatch(/Monday, December 7, 2026 at 9:00/);
    expect(email.text).toContain('Maple Dental will contact you to confirm a time.');
    expect(email.text).not.toMatch(/slot_taken|google|no longer free/i);
  });

  it('is written in the language of the call', () => {
    const followUp = { ...none, notBooked: [withEmail] };
    expect(callerFollowUpEmail({ ...base, language: 'fr-CA', followUp })!.subject).toBe('Votre rendez-vous avec Maple Dental n’est pas encore confirmé');
    expect(callerFollowUpEmail({ ...base, language: 'fr-CA', followUp })!.text).toMatch(/Bonjour Dana Lee,[\s\S]*7 décembre 2026/);
    const arabic = callerFollowUpEmail({ ...base, language: 'ar-AE', followUp })!;
    expect(arabic.subject).toContain('لم يُؤكَّد بعد');
    expect(arabic.text).toMatch(/2026/);
    expect(callerFollowUpEmail({ ...base, language: 'es-ES', followUp })!.subject).toMatch(/^Your appointment/);
  });

  it('also writes when the calendar could not say how the booking ended', () => {
    expect(callerFollowUpEmail({ ...base, language: 'en-US', followUp: { ...none, unknown: [row('pending', { callerEmail: 'dana@example.test' })] } })?.to).toBe('dana@example.test');
  });

  it('writes to nobody without an address, and not about a booking that reached the calendar late', () => {
    expect(callerFollowUpEmail({ ...base, language: 'en-US', followUp: { ...none, notBooked: [row('failed')] } })).toBeNull();
    expect(callerFollowUpEmail({ ...base, language: 'en-US', followUp: { ...none, bookedLate: [row('confirmed', { callerEmail: 'dana@example.test' })] } })).toBeNull();
    expect(callerFollowUpEmail({ ...base, language: 'en-US', followUp: none })).toBeNull();
  });
});
