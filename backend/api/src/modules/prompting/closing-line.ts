/**
 * The version's Closing field in the prompt the platform runs.
 *
 * The goodbye a caller hears used to come from the script alone: the generator writes the
 * closing line into `## Ending`, and the `closing` column was kept beside it and sent
 * nowhere. 4 Dec, staging (call_75eb6d6ddb17007b89bc50e30b5): the owner changed Greeting
 * and Closing on the Advanced tab, the greeting reached the call and the goodbye did not,
 * so one call named two businesses. The saved line is now appended at the platform
 * boundary like the documents block, never stored in a version, and it outranks a goodbye
 * sentence the script still carries.
 */
export const CLOSING_BLOCK_HEADING = '## Goodbye line (fixed)';

export function closingBlock(closing: string | null | undefined): string | null {
  const line = oneLine(closing);
  if (!line) return null;
  return [
    CLOSING_BLOCK_HEADING,
    `Your goodbye is this line, word for word: "${line}"`,
    'The business changed its goodbye to this line. Any other goodbye or thank-you-for-calling sentence in your instructions, such as a quoted one in an Ending section, is the old one and is out of date: wherever your instructions tell you to say it, say this line in its place, in what you say and in any closing message you pass to a tool. Never say the old sentence, and never say both. These are the words only: when the goodbye is said is decided by the rules that follow.',
  ].join('\n');
}

/** Everything but a goodbye block, so a prompt that came back through `runtimePrompt` gains no second copy. */
export function stripClosingBlock(prompt: string): string {
  const kept: string[] = [];
  let inside = false;
  for (const line of prompt.split('\n')) {
    if (line.trim().toLowerCase() === CLOSING_BLOCK_HEADING.toLowerCase()) {
      inside = true;
      continue;
    }
    if (inside && /^##\s+\S/.test(line)) inside = false;
    if (!inside) kept.push(line);
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

/**
 * The script with its old closing line swapped for the new one, for a save that changes
 * the Closing field and leaves the script's own copy of the old line in place. Only an
 * exact copy is replaced: a goodbye the owner reworded in the script is theirs.
 */
export function scriptWithClosing(script: string, previous: string | null | undefined, next: string | null | undefined): string {
  const from = previous?.trim();
  const to = next?.trim();
  if (!from || !to || from === to || !script.includes(from)) return script;
  return script.split(from).join(to);
}

function oneLine(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
}
