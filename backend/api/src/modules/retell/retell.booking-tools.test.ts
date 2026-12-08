import { BOOKING_TOOL_TIMEOUT_MS } from '@portal/schemas';
import { describe, expect, it } from 'vitest';
import { toolCallFacts } from './retell-tool-call';
import { bookingTools } from './retell.gateway';

/* ADR 0050: the shape of the booking tools, and what is read from a request to them. */
describe('bookingTools', () => {
  const tools = bookingTools((tool) => `https://api.test/webhooks/retell/tools/${tool}`);

  it('posts each tool to its own route with the envelope kept', () => {
    expect(tools.map((t) => [t.name, t.url])).toEqual([
      ['check_availability', 'https://api.test/webhooks/retell/tools/check_availability'],
      ['book_appointment', 'https://api.test/webhooks/retell/tools/book_appointment'],
      ['send_invitation', 'https://api.test/webhooks/retell/tools/send_invitation'],
    ]);
    for (const tool of tools) {
      expect(tool).toMatchObject({ type: 'custom', method: 'POST' });
      expect(tool.args_at_root).toBeUndefined();
    }
  });

  it('sets a timeout on each, retries the read and the invitation once and never the booking', () => {
    expect(tools.map((t) => [t.timeout_ms, t.max_retry])).toEqual([
      [BOOKING_TOOL_TIMEOUT_MS.check_availability, 1],
      [BOOKING_TOOL_TIMEOUT_MS.book_appointment, 0],
      [BOOKING_TOOL_TIMEOUT_MS.send_invitation, 1],
    ]);
  });

  it('makes the model answer for the email on every booking: an address, or empty for a caller with none (3 Dec QA)', () => {
    expect((tools[0]!.parameters as { required: string[] }).required).toEqual(['date']);
    const book = tools[1]!.parameters as { required: string[]; properties: Record<string, { description: string }> };
    expect(book.required).toEqual(['date', 'time', 'name', 'email']);
    expect(book.properties.email!.description).toMatch(/Ask for it before you call this tool/);
    expect(book.properties.email!.description).toMatch(/An empty string only when you asked and the caller has no email address/);
    expect(tools[1]!.description).toMatch(/has been asked for an email address/);
    // 8 Dec: booked with no check before it, for a caller who had not asked.
    expect(tools[0]!.description).toMatch(/Never call it for a caller who has not asked for an appointment/);
    expect(tools[1]!.description).toMatch(/only for a caller who asked for one/);
    expect(tools[1]!.description).toMatch(/Never call it with a date or a time you chose yourself/);
  });

  it('keeps the caller\'s details out of the sentence said while booking (3 Dec: name, number and email read out again)', () => {
    expect(tools[1]!.execution_message_description).toMatch(/do not repeat the name, the phone number or the email address/);
  });

  it('gives an address taken after the booking a tool of its own', () => {
    const invite = tools[2]!;
    expect((invite.parameters as { required: string[] }).required).toEqual(['email']);
    expect(invite.description).toMatch(/appointment already confirmed on this call/);
    expect(invite.description).toMatch(/Never use it before an appointment is confirmed/);
    // 3 Dec: both tools called in one turn.
    expect(invite.description).toMatch(/never in the same turn as book_appointment/);
  });

  it('says nothing about an invitation while send_invitation runs (4 Dec QA: "Sending the invitation…" twice with nothing sent)', () => {
    const spoken = tools[2]!.execution_message_description!;
    expect(spoken).toMatch(/such as "One moment, please\."/);
    expect(spoken).toMatch(/Never mention an invitation or an email here, and never say that anything is being sent or has been sent/);
    expect(spoken).not.toMatch(/you are sending/i);
  });

  it('names no provider in anything the model reads', () => {
    expect(JSON.stringify(tools.map((t) => [t.description, t.execution_message_description, t.parameters]))).not.toMatch(/google|retell/i);
  });
});

describe('toolCallFacts', () => {
  const invocation = (name: string, id: string) => ({ role: 'tool_call_invocation', tool_call_id: id, name, arguments: '{}', type: 'custom' });

  it('reads the call, our metadata, the arguments and the newest invocation of this tool', () => {
    const facts = toolCallFacts(
      {
        name: 'book_appointment',
        args: { date: '2026-12-07', time: '09:00', name: 'Dana Lee' },
        call: {
          call_id: 'call_1',
          agent_id: 'agent_1',
          metadata: { tenant_id: 't-1' },
          retell_llm_dynamic_variables: { caller_number: '+14165550188' },
          transcript_with_tool_calls: [invocation('book_appointment', 'old'), invocation('check_availability', 'other'), { role: 'agent', content: 'Booking.' }, invocation('book_appointment', 'newest'), invocation('check_availability', 'later')],
        },
      },
      'book_appointment',
    );
    expect(facts).toEqual({
      callId: 'call_1',
      platformAgentId: 'agent_1',
      metadata: { tenant_id: 't-1' },
      variables: { caller_number: '+14165550188' },
      args: { date: '2026-12-07', time: '09:00', name: 'Dana Lee' },
      toolCallId: 'newest',
      // What was said, in order, without the tool entries: send_invitation reads it for the read-back.
      turns: [{ role: 'agent', content: 'Booking.' }],
      // What this tool was asked before on the call: the request's own invocation is not among them.
      earlier: [{}],
      // Every earlier call of any tool, with its answer where the transcript has one.
      calls: expect.any(Array),
    });
  });

  it('lists every earlier tool call with the answer the transcript holds for it (8 Dec: a booking with no availability check before it)', () => {
    const body = {
      name: 'book_appointment',
      args: { date: '2026-12-07', time: '09:00' },
      call: {
        call_id: 'call_1',
        transcript_with_tool_calls: [
          { ...invocation('check_availability', 'c1'), arguments: JSON.stringify({ date: '2026-12-07' }) },
          { role: 'tool_call_result', tool_call_id: 'c1', content: JSON.stringify({ status: 'ok', date: '2026-12-07', times: ['09:00', '09:30'] }) },
          { ...invocation('check_availability', 'c2'), arguments: JSON.stringify({ date: '2026-12-08' }) },
          { role: 'tool_call_result', tool_call_id: 'c2', content: 'not json' },
          { ...invocation('book_appointment', 'b1'), arguments: JSON.stringify({ date: '2026-12-07', time: '09:00' }) },
        ],
      },
    };
    expect(toolCallFacts(body, 'book_appointment')?.calls).toEqual([
      { name: 'check_availability', args: { date: '2026-12-07' }, result: { status: 'ok', date: '2026-12-07', times: ['09:00', '09:30'] } },
      { name: 'check_availability', args: { date: '2026-12-08' }, result: null },
    ]);
  });

  it('takes the invocation made with this request\'s arguments when one turn made two', () => {
    const made = (id: string, time: string) => ({ ...invocation('book_appointment', id), arguments: JSON.stringify({ date: '2026-12-07', time, name: 'Dana Lee' }) });
    const body = (time: string) => ({ name: 'book_appointment', args: { date: '2026-12-07', time, name: 'Dana Lee' }, call: { call_id: 'call_1', transcript_with_tool_calls: [made('ten', '10:00'), made('two', '14:00')] } });
    expect(toolCallFacts(body('10:00'), 'book_appointment')?.toolCallId).toBe('ten');
    expect(toolCallFacts(body('14:00'), 'book_appointment')?.toolCallId).toBe('two');
    expect(toolCallFacts(body('16:00'), 'book_appointment')?.toolCallId).toBe('two');
  });

  it('reads a text chat the same way', () => {
    const facts = toolCallFacts({ name: 'check_availability', args: { date: '2026-12-07' }, chat: { chat_id: 'chat_1', agent_id: 'agent_1', message_with_tool_calls: [invocation('check_availability', 'c1')] } }, 'check_availability');
    expect(facts).toMatchObject({ callId: 'chat_1', toolCallId: 'c1', metadata: {}, variables: {} });
  });

  it('has no tool call id when the transcript carries none for this tool', () => {
    expect(toolCallFacts({ name: 'book_appointment', args: {}, call: { call_id: 'call_1', transcript_with_tool_calls: [invocation('check_availability', 'c1')] } }, 'book_appointment')?.toolCallId).toBeNull();
  });

  it('is null for a body that is not a tool request', () => {
    expect(toolCallFacts({ date: '2026-12-07' }, 'check_availability')).toBeNull();
    expect(toolCallFacts(null, 'check_availability')).toBeNull();
  });
});
