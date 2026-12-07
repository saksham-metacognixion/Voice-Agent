import { describe, expect, it } from 'vitest';
import type { ToolCallTurn } from '../retell';
import { nameVerdict, sameName } from './caller-name';

const agent = (content: string): ToolCallTurn => ({ role: 'agent', content });
const user = (content: string): ToolCallTurn => ({ role: 'user', content });

/* 7 Dec, call_db04abff870aaf8fe78e1522313: booked as "sky test", from the email address. */
const STAGING = [
  agent('Tuesday, 8 December at 2 PM is free. May I have your full name, please?'),
  user('Yeah.'),
  agent('Great, may I have your phone number to reach you if needed?'),
  user("Yeah. It's four one six five five five zero one two three."),
  agent('What email address should I send the invitation to? Please spell it for me.'),
  user("It's s k y. T e s t four one one at Gmail dot com."),
];

describe('whether the caller said the name a booking carries', () => {
  it('is not said when the name was made from the email address: the staging call', () => {
    expect(nameVerdict(STAGING, 'sky test')).toBe('not_said');
    expect(nameVerdict(STAGING, 'Sky Test')).toBe('not_said');
    // The same address heard as words is still an address.
    expect(nameVerdict([...STAGING.slice(0, 5), user('sky test four one one at gmail dot com')], 'Sky Test')).toBe('not_said');
  });

  it('is said when the caller gave it, in full, in part, spelled or with an accent', () => {
    expect(nameVerdict([agent('May I have your full name?'), user("It's Nina Carter.")], 'Nina Carter')).toBe('said');
    expect(nameVerdict([user('Nina Cotton.'), agent('Nina Cotton, is that right?'), user("It's Nina Carter.")], 'Nina Carter')).toBe('said');
    expect(nameVerdict([user('This is Maya.')], 'Maya Thomas')).toBe('said');
    expect(nameVerdict([user('M a y a, Thomas.')], 'Maya Thomas')).toBe('said');
    expect(nameVerdict([user('Je suis José Tremblay.')], 'Jose Tremblay')).toBe('said');
  });

  it('is not said when it is the caller\'s "Yeah", a word like "client", or a placeholder', () => {
    expect(nameVerdict(STAGING, 'Yeah')).toBe('not_said');
    expect(nameVerdict(STAGING, 'Unknown')).toBe('not_said');
    expect(nameVerdict([user("I'm an existing client."), ...STAGING], 'Existing Client')).toBe('not_said');
  });

  it('is not said when only the agent said it', () => {
    expect(nameVerdict([agent('Thank you, Dana Lee.'), user('Yes.')], 'Dana Lee')).toBe('not_said');
  });

  it('cannot tell with no caller words, an empty name, or a name in another script than the call', () => {
    expect(nameVerdict([agent('Let me check.')], 'Dana Lee')).toBe('cannot_tell');
    expect(nameVerdict(STAGING, ' ')).toBe('cannot_tell');
    expect(nameVerdict([user('اسمي نورة العتيبي')], 'Noura Alotaibi')).toBe('cannot_tell');
    expect(nameVerdict([user('اسمي نورة العتيبي')], 'نورة العتيبي')).toBe('said');
  });

  it('compares two requests by the words of the name', () => {
    expect(sameName('Sky  test', 'sky Test')).toBe(true);
    expect(sameName('Sky', 'sky test')).toBe(false);
    expect(sameName(undefined, 'sky test')).toBe(false);
  });
});
