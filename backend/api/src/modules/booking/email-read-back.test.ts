import { describe, expect, it } from 'vitest';
import type { ToolCallTurn } from '../retell';
import { readBackVerdict, spokenEmail } from './email-read-back';

const agent = (content: string): ToolCallTurn => ({ role: 'agent', content });
const user = (content: string): ToolCallTurn => ({ role: 'user', content });

/* 3 Dec retest, call_2f71086a2d9ac3d2134b70ff14c: an invitation went to skys411@gmail.com, heard in the caller's "No. It's …" and never said back. */
describe('whether an email address was said back and agreed to', () => {
  it('is confirmed when the agent spelled it and the caller said yes', () => {
    const turns = [agent('Your email address is s k y t e s t 4 1 1 at gmail dot com, is that right?'), user('Yes.')];
    expect(readBackVerdict(turns, 'skytest411@gmail.com')).toBe('confirmed');
  });

  it('reads the address however it was said: words, digit words, capitals, a written address', () => {
    for (const said of ['sky test four one one at g mail dot com', 'S k y T e s t 4 1 1 at G mail dot com', 'skytest411@gmail.com', 's-k-y-t-e-s-t-4-1-1 at gmail.com']) {
      expect(readBackVerdict([agent(`Your email address is ${said}, is that right?`), user('Yes, that is right.')], 'skytest411@gmail.com'), said).toBe('confirmed');
    }
    expect(readBackVerdict([agent('p r i y a dot s h a r m a underscore 2 at mail dot example dot com, is that right?'), user('Yeah.')], 'priya.sharma_2@mail.example.com')).toBe('confirmed');
    expect(readBackVerdict([agent('Votre adresse est l u c deux at exemple point c a, c’est bien ça ?'), user('Oui.')], 'luc2@exemple.ca')).toBe('confirmed');
  });

  it('is not said back when the agent said another address: the staging call', () => {
    const turns = [agent('Your email address is S k y T e s t at g m a i l dot com, is that right?'), user("No. No. It's sky s four one one at g mail dot com."), agent('Sending the invitation to the email address provided.')];
    expect(readBackVerdict(turns, 'skys411@gmail.com')).toBe('not_said_back');
    // The address that was said back was turned down.
    expect(readBackVerdict(turns, 'skytest@gmail.com')).toBe('refused');
  });

  it('is not said back when the digits or the domain differ', () => {
    const turns = [agent('s k y t e s t at gmail dot com, is that right?'), user('Yes.')];
    expect(readBackVerdict(turns, 'skytest411@gmail.com')).toBe('not_said_back');
    expect(readBackVerdict(turns, 'skytest@gmail.co')).toBe('not_said_back');
    expect(readBackVerdict(turns, 'skytest@hotmail.com')).toBe('not_said_back');
  });

  it('is not said back before the caller has answered, or with nothing said at all', () => {
    expect(readBackVerdict([agent('s k y at gmail dot com, is that right?')], 'sky@gmail.com')).toBe('not_said_back');
    expect(readBackVerdict([], 'sky@gmail.com')).toBe('not_said_back');
  });

  it('takes the newest read-back: turned down, said again, agreed', () => {
    const turns = [agent('s k y at gmail dot com, is that right?'), user('No.'), agent('Sorry. s k y at gmail dot com, is that right?'), user('Yes.')];
    expect(readBackVerdict(turns, 'sky@gmail.com')).toBe('confirmed');
  });

  it('survives the agent speaking again after the yes, and forgets a read-back from long ago', () => {
    const recent = [agent('s k y at gmail dot com, is that right?'), user('Yes.'), agent('One moment while I send that.'), user('Okay.')];
    expect(readBackVerdict(recent, 'sky@gmail.com')).toBe('confirmed');
    const old = [agent('s k y at gmail dot com, is that right?'), user('Yes.'), agent('a'), user('b'), agent('c'), user('d'), agent('e'), user('f'), agent('g'), user('h')];
    expect(readBackVerdict(old, 'sky@gmail.com')).toBe('not_said_back');
  });

  it('reads a "no" in French and Arabic as a no', () => {
    expect(readBackVerdict([agent('s k y at gmail dot com ?'), user('Non, ce n’est pas ça.')], 'sky@gmail.com')).toBe('refused');
    expect(readBackVerdict([agent('s k y at gmail dot com'), user('لا')], 'sky@gmail.com')).toBe('refused');
  });
});

describe('an email address as it is said back', () => {
  it('spells the part before the "at" one character at a time and names the signs', () => {
    expect(spokenEmail('skys411@gmail.com')).toBe('s k y s 4 1 1 at gmail dot com');
    expect(spokenEmail('priya.sharma_2@mail.example.com')).toBe('p r i y a dot s h a r m a underscore 2 at mail dot example dot com');
  });

  it('is itself a read-back the check accepts', () => {
    for (const email of ['skys411@gmail.com', 'priya.sharma_2@mail.example.com', 'a-b+c@x.io']) {
      expect(readBackVerdict([agent(`Your email address is ${spokenEmail(email)}, is that right?`), user('Yes.')], email), email).toBe('confirmed');
    }
  });

  it('takes only a yes as agreement: 7 Dec, "Can you spell it again?" was booked', () => {
    const said = agent('S K Y dot T E S T 4 1 1 at G M A I L dot com, is that right?');
    expect(readBackVerdict([said, user('Can you spell it again?')], 'sky.test411@gmail.com')).toBe('unanswered');
    expect(readBackVerdict([said, user("It's s k y t e s t four one one at Gmail dot com.")], 'sky.test411@gmail.com')).toBe('unanswered');
    expect(readBackVerdict([said, user('(unintelligible audio)')], 'sky.test411@gmail.com')).toBe('unanswered');
    expect(readBackVerdict([said, user("That's not right.")], 'sky.test411@gmail.com')).toBe('refused');
    for (const yes of ['Yes.', 'Yeah, that is it.', 'Correct.', "That's right.", 'Mm-hmm.', 'Uh-huh.', 'Okay.', 'Oui, exactement.', 'نعم']) {
      expect(readBackVerdict([said, user(yes)], 'sky.test411@gmail.com'), yes).toBe('confirmed');
    }
  });

  it('looks further back when asked to: an address agreed to before other details', () => {
    const turns = [agent('d a n a at example dot test, is that right?'), user('Yes.'), agent('A phone number?'), user('No.'), agent('Okay.'), agent('What is it for?'), agent('Thanks.')];
    expect(readBackVerdict(turns, 'dana@example.test')).toBe('not_said_back');
    expect(readBackVerdict(turns, 'dana@example.test', Number.POSITIVE_INFINITY)).toBe('confirmed');
  });
});
