import { describe, expect, it } from 'vitest';
import { onNewScriptBase, sameScriptBase, scriptBaseOf, scriptDirty } from './script-base';

const v2 = scriptBaseOf({ version_no: 2, editable_prompt: 'Pricing basics: not specified.', greeting: 'Hello, Sunrise Dental.', closing: null });
const v3 = scriptBaseOf({ version_no: 3, editable_prompt: 'Check-up and cleaning from $150.', greeting: 'Hello, Sunrise Dental.', closing: null });
const textOf = (b: typeof v2) => ({ prompt: b.prompt, greeting: b.greeting, closing: b.closing });

describe('scriptBaseOf', () => {
  it('reads a version, and an agent with none, into the same shape', () => {
    expect(v2).toEqual({ version_no: 2, prompt: 'Pricing basics: not specified.', greeting: 'Hello, Sunrise Dental.', closing: '' });
    expect(scriptBaseOf(null)).toEqual({ version_no: null, prompt: '', greeting: '', closing: '' });
  });
});

describe('onNewScriptBase', () => {
  it('loads a regenerated version into an editor nobody typed in', () => {
    // The 30 Nov report: the text on screen is v2's, v3 arrives, and v2's text is not "unsaved typing".
    expect(scriptDirty(textOf(v2), v2)).toBe(false);
    expect(onNewScriptBase({ text: textOf(v2), loaded: v2, next: v3, ownSave: false })).toBe('load');
  });

  it('asks before replacing unsaved typing with a version written elsewhere', () => {
    const typed = { ...textOf(v2), prompt: `${v2.prompt} Never quote prices.` };
    expect(onNewScriptBase({ text: typed, loaded: v2, next: v3, ownSave: false })).toBe('ask');
    // A greeting or a closing edit is typing too.
    expect(onNewScriptBase({ text: { ...textOf(v2), closing: 'Goodbye.' }, loaded: v2, next: v3, ownSave: false })).toBe('ask');
  });

  it('loads the version this editor has just saved, even when the server stored it trimmed', () => {
    const typed = { ...textOf(v2), prompt: 'Check-up and cleaning from $150.  ' };
    expect(onNewScriptBase({ text: typed, loaded: v2, next: v3, ownSave: true })).toBe('load');
  });

  it('keeps everything on a refetch of the version already loaded', () => {
    const typed = { ...textOf(v2), prompt: 'half a sentence' };
    expect(sameScriptBase(v2, scriptBaseOf({ version_no: 2, editable_prompt: v2.prompt, greeting: v2.greeting, closing: null }))).toBe(true);
    expect(onNewScriptBase({ text: typed, loaded: v2, next: { ...v2 }, ownSave: false })).toBe('keep');
  });
});
