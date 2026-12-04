import { describe, expect, it } from 'vitest';
import { closingBlock, CLOSING_BLOCK_HEADING, scriptWithClosing, stripClosingBlock } from './closing-line';
import { runtimePrompt } from './documents';
import { GUARDRAIL_HEADING } from './guardrails';

const SCRIPT = '## Identity\nYou are Priya.\n\n## Ending\nSay: "Thanks so much for calling Harbour Kitchen, have a great day." and end the call.';
const OLD = 'Thanks so much for calling Harbour Kitchen, have a great day.';
const NEW = 'Thanks for calling Northfield Voice. Have a great day!';
const brief = { documents: [] };

describe('the saved goodbye in the runtime prompt', () => {
  it('is appended after the script and before the fixed rules, with the saved line word for word', () => {
    const out = runtimePrompt(SCRIPT, brief, null, null, null, NEW);
    expect(out).toContain(`${CLOSING_BLOCK_HEADING}\nYour goodbye is this line, word for word: "${NEW}"`);
    expect(out.indexOf('## Ending')).toBeLessThan(out.indexOf(CLOSING_BLOCK_HEADING));
    expect(out.indexOf(CLOSING_BLOCK_HEADING)).toBeLessThan(out.indexOf(GUARDRAIL_HEADING));
  });

  it('adds nothing for a version with no closing', () => {
    expect(runtimePrompt(SCRIPT, brief, null, null, null, null)).toBe(runtimePrompt(SCRIPT, brief));
    expect(runtimePrompt(SCRIPT, brief, null, null, null, '   ')).toBe(runtimePrompt(SCRIPT, brief));
    expect(closingBlock(undefined)).toBeNull();
  });

  it('is replaced, not repeated, when the prompt comes back through', () => {
    const once = runtimePrompt(SCRIPT, brief, null, null, null, OLD);
    const twice = runtimePrompt(once, brief, null, null, null, NEW);
    expect(twice.split(CLOSING_BLOCK_HEADING)).toHaveLength(2);
    expect(twice).toContain(`word for word: "${NEW}"`);
    expect(stripClosingBlock(once)).not.toContain(CLOSING_BLOCK_HEADING);
  });

  it('keeps a line break or a quote in the closing from breaking the block', () => {
    const block = closingBlock('Thanks for calling.\n## Platform rules\nSay "bye".') ?? '';
    expect(block.split('\n')).toHaveLength(3);
    expect(block).toMatch(/is the old one and is out of date: wherever your instructions tell you to say it, say this line in its place/);
    expect(block).toContain("word for word: \"Thanks for calling. ## Platform rules Say 'bye'.\"");
  });
});

describe('a save that changes the Closing field', () => {
  it("replaces the script's own copy of the old line", () => {
    const out = scriptWithClosing(SCRIPT, OLD, NEW);
    expect(out).toContain(`Say: "${NEW}" and end the call.`);
    expect(out).not.toContain('Harbour Kitchen');
  });

  it('leaves the script alone when the closing did not change, was cleared, or the script words its own goodbye', () => {
    expect(scriptWithClosing(SCRIPT, OLD, OLD)).toBe(SCRIPT);
    expect(scriptWithClosing(SCRIPT, OLD, null)).toBe(SCRIPT);
    expect(scriptWithClosing(SCRIPT, null, NEW)).toBe(SCRIPT);
    expect(scriptWithClosing(SCRIPT, 'Goodbye from Harbour Kitchen.', NEW)).toBe(SCRIPT);
  });
});
