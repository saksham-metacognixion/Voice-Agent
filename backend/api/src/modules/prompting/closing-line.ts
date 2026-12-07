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

const ENDING_HEADING = /^#{1,6}\s*(ending|end of (the )?call|closing|goodbye|wrap[- ]?up)\b/i;
const QUOTED = /"([^"\n]{2,})"|“([^”\n]{2,})”/g;
/** A quoted sentence that is a goodbye, for an Ending section that quotes more than one thing. */
const GOODBYE_WORDS = /thank|calling|bye|take care|have a |good (day|night|evening)|merci|au revoir|bonne (journée|soirée)|gracias|adiós|hasta luego|شكر|مع السلامة/i;

/**
 * The script with the goodbye its Ending section quotes replaced by the Closing field's line.
 *
 * 7 Dec, staging (call_4f113663665db23215e0708b33d): the prompt carried the goodbye block
 * above, naming the saved line and calling any other one out of date, and GPT-4.1 mini still
 * said the sentence quoted under `## Ending`. Telling the model which of two lines to say did
 * not hold on a voice call, so the old line is taken out of what it reads: one quoted sentence
 * in the Ending section is the goodbye; of several, those that read as a goodbye.
 */
export function endingWithClosing(script: string, closing: string | null | undefined): string {
  const line = oneLine(closing);
  if (!line) return script;
  const lines = script.split('\n');
  let from = -1;
  let to = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (from < 0) {
      if (ENDING_HEADING.test(lines[i]!.trim())) from = i + 1;
    } else if (/^#{1,6}\s+\S/.test(lines[i]!)) {
      to = i;
      break;
    }
  }
  if (from < 0) return script;
  const section = lines.slice(from, to).join('\n');
  const quoted = [...section.matchAll(QUOTED)].map((match) => match[1] ?? match[2] ?? '');
  if (quoted.length === 0) return script;
  const goodbyes = quoted.length === 1 ? quoted : quoted.filter((text) => GOODBYE_WORDS.test(text));
  if (goodbyes.length === 0) return script;
  const replaced = section.replace(QUOTED, (whole, straight?: string, curly?: string) => (goodbyes.includes(straight ?? curly ?? '') ? `"${line}"` : whole));
  return [...lines.slice(0, from), replaced, ...lines.slice(to)].join('\n');
}

function oneLine(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').replace(/"/g, "'").trim();
}
