import { describe, expect, it } from 'vitest';
import { versionWord } from './version-word';

describe('versionWord', () => {
  it('calls the published version of an agent with no number "published"', () => {
    expect(versionWord('draft')).toBe('published');
  });
  it('keeps "live" for an agent callers can reach, paused included', () => {
    expect(versionWord('live')).toBe('live');
    expect(versionWord('paused')).toBe('live');
  });
});
