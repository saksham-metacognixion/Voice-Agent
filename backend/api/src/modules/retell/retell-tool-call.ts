import { z } from 'zod';

/*
 * A `custom` tool request (ADR 0050): `{call, name, args}`, or `chat` in place of `call` for a text chat.
 * The body carries the transcript and a web call's join credential, so it is never kept whole.
 */

const toolCallEntry = z.object({ role: z.string().nullish(), tool_call_id: z.string().nullish(), name: z.string().nullish(), arguments: z.unknown(), content: z.unknown() }).passthrough();

const toolCallContext = z
  .object({
    call_id: z.string().nullish(),
    chat_id: z.string().nullish(),
    agent_id: z.string().nullish(),
    metadata: z.record(z.unknown()).nullish(),
    retell_llm_dynamic_variables: z.record(z.unknown()).nullish(),
    transcript_with_tool_calls: z.array(z.unknown()).nullish(),
    message_with_tool_calls: z.array(z.unknown()).nullish(),
  })
  .passthrough();

const toolCallEnvelope = z.object({ name: z.string().nullish(), args: z.record(z.unknown()).nullish(), call: toolCallContext.nullish(), chat: toolCallContext.nullish() }).passthrough();

/** One thing said on the call before this request, in order. */
export interface ToolCallTurn {
  role: 'agent' | 'user';
  content: string;
}

export interface ToolCallFacts {
  /** The call's id, or the chat's for a text chat. */
  callId: string | null;
  /** The platform's agent id. */
  platformAgentId: string | null;
  /** What we minted the call with; empty for a call a fail-open let through. */
  metadata: Record<string, unknown>;
  variables: Record<string, unknown>;
  args: Record<string, unknown>;
  /** The platform repeats this id on its own retry; a second ask by the model has a new one. */
  toolCallId: string | null;
  /** What the agent and the caller have said so far. Read for a decision and never logged or stored. */
  turns: ToolCallTurn[];
  /** The arguments of this tool's earlier invocations on the call, oldest first: what the model already tried. */
  earlier: Array<Record<string, unknown>>;
  /** Every tool the agent called on the call before this request, oldest first, each with the answer it was given. */
  calls: ToolCallMade[];
}

export interface ToolCallMade {
  name: string;
  args: Record<string, unknown>;
  /** The tool's answer as the transcript holds it; null when it is not there or is not a JSON object. */
  result: Record<string, unknown> | null;
}

const spokenEntry = z.object({ role: z.enum(['agent', 'user']), content: z.string() }).passthrough();

/** An invocation's arguments: a JSON string in the transcript, an object in the request. */
function argsOf(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

function sameArgs(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

/**
 * Null when the body is not a tool envelope. The invocation's id is not a field of it:
 * it is read from the transcript the request carries, as the newest `tool_call_invocation`
 * of this tool made with this request's arguments (two made in one turn are both there),
 * else the newest of this tool.
 */
export function toolCallFacts(body: unknown, tool: string): ToolCallFacts | null {
  const parsed = toolCallEnvelope.safeParse(body);
  if (!parsed.success) return null;
  const context = parsed.data.call ?? parsed.data.chat;
  if (!context) return null;
  const entries = context.transcript_with_tool_calls ?? context.message_with_tool_calls ?? [];
  const args = parsed.data.args ?? {};
  let newest: string | null = null;
  let toolCallId: string | null = null;
  for (let i = entries.length - 1; i >= 0 && !toolCallId; i--) {
    const entry = toolCallEntry.safeParse(entries[i]);
    if (!entry.success || entry.data.role !== 'tool_call_invocation' || entry.data.name !== tool || !entry.data.tool_call_id) continue;
    newest ??= entry.data.tool_call_id;
    const made = argsOf(entry.data.arguments);
    if (made && sameArgs(made, args)) toolCallId = entry.data.tool_call_id;
  }
  toolCallId ??= newest;
  const earlier: Array<Record<string, unknown>> = [];
  for (const raw of entries) {
    const entry = toolCallEntry.safeParse(raw);
    if (!entry.success || entry.data.role !== 'tool_call_invocation' || entry.data.name !== tool || entry.data.tool_call_id === toolCallId) continue;
    const made = argsOf(entry.data.arguments);
    if (made) earlier.push(made);
  }
  const results = new Map<string, Record<string, unknown> | null>();
  const calls: ToolCallMade[] = [];
  for (const raw of entries) {
    const entry = toolCallEntry.safeParse(raw);
    if (!entry.success || !entry.data.tool_call_id) continue;
    if (entry.data.role === 'tool_call_result') results.set(entry.data.tool_call_id, argsOf(entry.data.content));
  }
  for (const raw of entries) {
    const entry = toolCallEntry.safeParse(raw);
    if (!entry.success || entry.data.role !== 'tool_call_invocation' || !entry.data.name || entry.data.tool_call_id === toolCallId) continue;
    calls.push({ name: entry.data.name, args: argsOf(entry.data.arguments) ?? {}, result: (entry.data.tool_call_id && results.get(entry.data.tool_call_id)) || null });
  }
  const turns: ToolCallTurn[] = [];
  for (const raw of entries) {
    const spoken = spokenEntry.safeParse(raw);
    if (spoken.success) turns.push({ role: spoken.data.role, content: spoken.data.content });
  }
  return {
    callId: context.call_id ?? context.chat_id ?? null,
    platformAgentId: context.agent_id ?? null,
    metadata: context.metadata ?? {},
    variables: context.retell_llm_dynamic_variables ?? {},
    args,
    toolCallId,
    turns,
    earlier,
    calls,
  };
}
