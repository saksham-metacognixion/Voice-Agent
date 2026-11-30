/**
 * Which version the script editor's text belongs to (`PromptTab`, D3 Advanced and W2).
 *
 * "Unsaved" is measured against the version the text was loaded from, never against the
 * newest one: measured against a version that has just arrived, a regenerated script
 * always looked like unsaved typing, and the editor kept the old text (30 Nov).
 */
export interface ScriptBase {
  version_no: number | null;
  prompt: string;
  greeting: string;
  closing: string;
}

export interface ScriptText {
  prompt: string;
  greeting: string;
  closing: string;
}

interface VersionLike {
  version_no: number;
  editable_prompt: string | null;
  greeting: string | null;
  closing: string | null;
}

export function scriptBaseOf(version: VersionLike | null | undefined): ScriptBase {
  return {
    version_no: version?.version_no ?? null,
    prompt: version?.editable_prompt ?? '',
    greeting: version?.greeting ?? '',
    closing: version?.closing ?? '',
  };
}

export function sameScriptBase(a: ScriptBase, b: ScriptBase): boolean {
  return a.version_no === b.version_no && a.prompt === b.prompt && a.greeting === b.greeting && a.closing === b.closing;
}

export function scriptDirty(text: ScriptText, loaded: ScriptBase): boolean {
  return text.prompt !== loaded.prompt || text.greeting !== loaded.greeting || text.closing !== loaded.closing;
}

/**
 * What the editor does when the agent's newest version is no longer the one it loaded:
 * `load` it when nothing would be lost (or the newcomer is this editor's own save),
 * otherwise `ask` — the person chooses between their typing and the new script.
 */
export function onNewScriptBase(input: { text: ScriptText; loaded: ScriptBase; next: ScriptBase; ownSave: boolean }): 'keep' | 'load' | 'ask' {
  if (sameScriptBase(input.loaded, input.next)) return 'keep';
  if (input.ownSave || !scriptDirty(input.text, input.loaded)) return 'load';
  return 'ask';
}
