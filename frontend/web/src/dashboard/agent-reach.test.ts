import { describe, expect, it } from 'vitest';
import { addNumberPath } from '../routes';
import { agentNeedsNumber } from './agent-reach';

describe('agentNeedsNumber', () => {
  it('is true for a published agent with no number, whether it reads draft or (from before 24 Dec) live', () => {
    expect(agentNeedsNumber({ status: 'draft', published_version: 2, numbers_attached: 0 })).toBe(true);
    expect(agentNeedsNumber({ status: 'live', published_version: 2, numbers_attached: 0 })).toBe(true);
  });

  it('is false once a number is attached, even one still being set up', () => {
    expect(agentNeedsNumber({ status: 'live', published_version: 1, numbers_attached: 1 })).toBe(false);
    expect(agentNeedsNumber({ status: 'draft', published_version: 1, numbers_attached: 1 })).toBe(false);
  });

  it('leaves an unpublished draft and a paused agent to their own status', () => {
    expect(agentNeedsNumber({ status: 'draft', published_version: null, numbers_attached: 0 })).toBe(false);
    expect(agentNeedsNumber({ status: 'paused', published_version: 3, numbers_attached: 0 })).toBe(false);
  });
});

describe('addNumberPath', () => {
  it('opens Add number on the numbers page', () => {
    expect(addNumberPath()).toBe('/app/numbers/?add=1');
  });

  it('names the agent to pre-select', () => {
    expect(addNumberPath('a b')).toBe('/app/numbers/?add=1&agent=a+b');
  });
});
