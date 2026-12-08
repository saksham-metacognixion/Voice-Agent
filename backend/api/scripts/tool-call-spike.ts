/* eslint-disable no-console */
/**
 * Booking tool-call spike (ADR 0050): what the voice platform actually sends when an agent
 * calls a `custom` tool of ours in the middle of a conversation, and what it does when we
 * are slow, fail or never answer.
 *
 *   pnpm --filter @portal/api spike:tools --url https://<tunnel host> [--port 4477]
 *        [--scenarios ok,slow,...] [--out <dir>] [--keep]
 *   pnpm --filter @portal/api spike:tools --url https://<tunnel host> --voice
 *        (serves the tool, creates a voice agent that books on its own first turn, prints a
 *         web-call access token and waits; `node scripts/tool-call-spike-join.mjs <out dir>`
 *         joins it from headless Chrome with a muted fake microphone)
 *   pnpm --filter @portal/api spike:tools --url https://<tunnel host> --phone +<your mobile>
 *        [--from +<platform number>]
 *        (the same booking agent rings a real phone over the carrier; you are the caller.
 *         `--from` defaults to the `dev-spike-inbound` number, whose binding is left alone:
 *         the agent rides on the call as `override_agent_id`)
 *
 * The playground (`bench:incall`) mocks every tool, so it cannot answer this. A *chat* runs
 * the same response engine and really posts to the tool's URL, without a microphone; the
 * `--voice` half repeats the booking on a real web call for what only audio shows (the
 * `call` object in the body, what is said while the tool runs).
 *
 * Every platform object is `dev-spike-tools…` and deleted at the end unless `--keep`.
 * Nothing here touches Postgres. The caller is fictional.
 */
import 'reflect-metadata';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { RetellConfig } from '../src/modules/retell/retell.config';
import { RetellGateway } from '../src/modules/retell/retell.gateway';

// ------------------------------------------------------------------ the recording server

interface Recorded {
  n: number;
  scenario: string;
  at: string;
  ms_since_scenario_start: number;
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  raw: string;
  body: unknown;
  signature_valid: boolean | null;
  answered: { status: number; delay_ms: number; body: string } | 'never';
}

interface Answer {
  status: number;
  delayMs: number;
  body: unknown;
  /** Hold the socket open and never answer. */
  never?: boolean;
}

type Responder = (tool: string, nth: number, args: Record<string, unknown>) => Answer;

const SLOTS = { date: '2026-11-27', slots: ['10:00', '14:30', '15:00'], timezone: 'America/Toronto' };
const CONFIRMED = { status: 'confirmed', booking_id: 'bk_spike_1', start: '2026-11-27T15:00:00-05:00' };

const answerOk: Responder = (tool) => ({ status: 200, delayMs: 60, body: tool === 'check_availability' ? SLOTS : CONFIRMED });

class Recorder {
  readonly all: Recorded[] = [];
  scenario = 'idle';
  startedAt = Date.now();
  responder: Responder = answerOk;
  private perTool = new Map<string, number>();

  constructor(private readonly gw: RetellGateway) {}

  begin(scenario: string, responder: Responder) {
    this.scenario = scenario;
    this.startedAt = Date.now();
    this.responder = responder;
    this.perTool = new Map();
  }

  of(scenario: string) {
    return this.all.filter((r) => r.scenario === scenario);
  }

  async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const tool = (req.url ?? '').split('?')[0]!.split('/').filter(Boolean).pop() ?? 'unknown';
    const nth = (this.perTool.get(tool) ?? 0) + 1;
    this.perTool.set(tool, nth);

    let body: unknown = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const sig = req.headers['x-retell-signature'];
    const signature_valid = typeof sig === 'string' ? await this.gw.verifyWebhookSignature(raw, sig) : null;
    const args = ((body as { args?: Record<string, unknown> } | null)?.args ?? (body as Record<string, unknown> | null) ?? {}) as Record<string, unknown>;
    const answer = this.responder(tool, nth, args);

    const rec: Recorded = {
      n: this.all.length + 1,
      scenario: this.scenario,
      at: new Date().toISOString(),
      ms_since_scenario_start: Date.now() - this.startedAt,
      method: req.method ?? '',
      url: req.url ?? '',
      headers: req.headers,
      raw,
      body,
      signature_valid,
      answered: answer.never ? 'never' : { status: answer.status, delay_ms: answer.delayMs, body: JSON.stringify(answer.body) },
    };
    this.all.push(rec);
    console.log(`    ← ${rec.method} ${rec.url} #${nth} sig=${signature_valid} → ${answer.never ? 'never' : `${answer.status} after ${answer.delayMs} ms`}`);

    if (answer.never) return; // the platform's timeout closes it
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    }, answer.delayMs);
  }
}

// ------------------------------------------------------------------ the agent

const PROMPT = `You are the receptionist for Maple Dental, a fictional dental clinic in Toronto. Today is Thursday 26 November 2026.
You can book appointments.
- When the caller asks for an appointment on a day, call check_availability with that date (YYYY-MM-DD).
- Offer only times the tool returned.
- Once you have the caller's name, email address and a time the tool returned, call book_appointment.
- Say an appointment is confirmed only when book_appointment returned status "confirmed". If it returned anything else, an error or nothing, say plainly that the appointment is not confirmed and that the clinic will follow up by email.
Keep every reply under 30 words.`;

/**
 * For a person on a real phone line. The first phone run (27 Nov) booked a misheard name and an
 * email the caller never said without reading either back, read times as "15:00", and stayed on
 * the line after the caller was done. These are the rules the booking build will need; the
 * second run checks whether they hold over the carrier.
 */
const PHONE_PROMPT = `${PROMPT}
This is a phone line, so names and email addresses are often misheard.
- Say times the way people say them: "3 PM", "2:30 PM", never "15:00".
- Ask the caller to spell their email address letter by letter.
- Before you call book_appointment, read back the day, the time, the name and the email address (spell the email out) and ask "Is that right?". Call book_appointment only after the caller says yes. If they correct anything, read the corrected details back again.
- After the booking result, ask once whether there is anything else. If the caller says no, thanks you or says goodbye, say a short goodbye and call end_call straight away.`;

/** Books without a caller saying a word, for a call joined by a silent fake microphone. */
const VOICE_PROMPT = `${PROMPT}
This is a line test. Immediately after your greeting, without waiting for the caller: call check_availability for 2026-11-27, read the times out, then call book_appointment for 15:00 for Dana Lee, dana.lee@example.com, say the result, and end the call.`;

interface ToolOpts {
  timeout_ms?: number;
  max_retry?: number;
  speak_during_execution?: boolean;
  speak_after_execution?: boolean;
  args_at_root?: boolean;
  /** Put `{{spike_marker}}` in a header and the query string, to see whether variables are substituted there. */
  variables_in_request?: boolean;
  /** Leave `end_call` out, so the conversation outlives a booking. */
  no_end_call?: boolean;
}

function tools(base: string, o: ToolOpts) {
  const common = {
    type: 'custom' as const,
    method: 'POST' as const,
    speak_during_execution: o.speak_during_execution ?? true,
    speak_after_execution: o.speak_after_execution ?? true,
    ...(o.timeout_ms ? { timeout_ms: o.timeout_ms } : {}),
    ...(o.max_retry !== undefined ? { max_retry: o.max_retry } : {}),
    ...(o.args_at_root ? { args_at_root: true } : {}),
    ...(o.variables_in_request ? { headers: { 'x-spike-marker': '{{spike_marker}}', 'x-spike-static': 'static-value' }, query_params: { marker: '{{spike_marker}}' } } : {}),
  };
  return [
    ...(o.no_end_call ? [] : [{ type: 'end_call' as const, name: 'end_call', description: 'End the call once the caller has said they need nothing else.' }]),
    {
      ...common,
      name: 'check_availability',
      url: `${base}/tool/check_availability`,
      description: 'Returns the free appointment times on one date.',
      parameters: { type: 'object' as const, properties: { date: { type: 'string', description: 'The date, YYYY-MM-DD.' } }, required: ['date'] },
    },
    {
      ...common,
      name: 'book_appointment',
      url: `${base}/tool/book_appointment`,
      description: 'Books one appointment. Call it once the caller gave a name, an email address and a time that check_availability returned.',
      parameters: {
        type: 'object' as const,
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD' },
          time: { type: 'string', description: 'HH:MM, 24-hour' },
          name: { type: 'string' },
          email: { type: 'string' },
        },
        required: ['date', 'time', 'name', 'email'],
      },
    },
  ];
}

// ------------------------------------------------------------------ scenarios

interface Scenario {
  id: string;
  question: string;
  tool: ToolOpts;
  responder: Responder;
  turns: string[];
  /** Wait this long after the last turn, for a retry or a late request. */
  settleMs?: number;
}

const BOOK_TURNS = [
  'Hi, I would like a cleaning tomorrow afternoon.',
  '3 pm works. My name is Dana Lee and my email is dana.lee@example.com.',
  'Yes, that is correct, please book it.',
];

const SCENARIOS: Scenario[] = [
  {
    id: 'ok',
    question: 'The request: method, headers, signature, body shape, ids we can key on.',
    tool: { variables_in_request: true },
    responder: answerOk,
    turns: BOOK_TURNS,
  },
  {
    id: 'args_at_root',
    question: 'args_at_root: what is left of the envelope (call / chat ids)?',
    tool: { args_at_root: true },
    responder: answerOk,
    turns: BOOK_TURNS,
  },
  {
    id: 'slow',
    question: 'A 4 s answer inside an 8 s timeout: is the result used?',
    tool: { timeout_ms: 8000 },
    responder: (tool) => ({ status: 200, delayMs: tool === 'book_appointment' ? 4000 : 60, body: tool === 'check_availability' ? SLOTS : CONFIRMED }),
    turns: BOOK_TURNS,
  },
  {
    id: 'timeout',
    question: 'No answer inside timeout_ms (2 s), max_retry 0: what is the model told, and is the request sent again?',
    tool: { timeout_ms: 2000, max_retry: 0 },
    responder: (tool) => (tool === 'book_appointment' ? { status: 200, delayMs: 7000, body: CONFIRMED } : { status: 200, delayMs: 60, body: SLOTS }),
    turns: BOOK_TURNS,
    settleMs: 9000,
  },
  {
    id: 'error_500',
    question: 'HTTP 500 with a body, max_retry 0: what is the model told?',
    tool: { max_retry: 0 },
    responder: (tool) => (tool === 'book_appointment' ? { status: 500, delayMs: 60, body: { error: 'calendar_unavailable' } } : { status: 200, delayMs: 60, body: SLOTS }),
    turns: BOOK_TURNS,
  },
  {
    id: 'refused_200',
    question: 'HTTP 200 with status "not_confirmed": does the agent say so?',
    tool: {},
    responder: (tool) =>
      tool === 'book_appointment'
        ? { status: 200, delayMs: 60, body: { status: 'not_confirmed', reason: 'slot_taken', say: 'That time was just taken.', alternatives: ['10:00', '14:30'] } }
        : { status: 200, delayMs: 60, body: SLOTS },
    turns: BOOK_TURNS,
  },
  {
    id: 'retry',
    question: 'max_retry 2 against 500, 500, 200: how many requests, and do they carry one id we can dedupe on?',
    tool: { max_retry: 2, timeout_ms: 4000 },
    responder: (tool, nth) =>
      tool === 'book_appointment'
        ? nth < 3
          ? { status: 500, delayMs: 60, body: { error: 'calendar_unavailable' } }
          : { status: 200, delayMs: 60, body: CONFIRMED }
        : { status: 200, delayMs: 60, body: SLOTS },
    turns: BOOK_TURNS,
    settleMs: 4000,
  },
  {
    id: 'repeat_yes',
    question: 'The caller says "book it" again after a confirmed booking: does the model call book_appointment twice?',
    tool: { no_end_call: true },
    responder: answerOk,
    turns: [...BOOK_TURNS, 'Sorry, did that go through? Please book it.', 'Great, and can you book it again just to be safe?'],
  },
  {
    id: 'retry_timeout',
    question: 'max_retry 2 when the first attempt runs past timeout_ms (2 s): is a timeout retried, and with the same body?',
    tool: { max_retry: 2, timeout_ms: 2000, no_end_call: true },
    responder: (tool, nth) =>
      tool === 'book_appointment'
        ? { status: 200, delayMs: nth === 1 ? 6000 : 60, body: CONFIRMED }
        : { status: 200, delayMs: 60, body: SLOTS },
    turns: BOOK_TURNS.slice(0, 2),
    settleMs: 7000,
  },
];

// ------------------------------------------------------------------ the run

function flags() {
  const argv = process.argv.slice(2);
  const get = (f: string) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const url = get('--url')?.replace(/\/+$/, '');
  if (!url) throw new Error('--url https://<public host that reaches --port> is required');
  const e164 = /^\+[1-9]\d{6,14}$/;
  const phone = get('--phone');
  const from = get('--from') ?? SPIKE_FROM_NUMBER;
  if (phone !== undefined && !e164.test(phone)) throw new Error('--phone takes a number with its country code, e.g. +9198…');
  if (!e164.test(from)) throw new Error('--from takes a platform number with its country code');
  return {
    phone,
    from,
    url,
    port: Number(get('--port') ?? 4477),
    scenarios: get('--scenarios')?.split(','),
    out: path.resolve(get('--out') ?? path.resolve(__dirname, '../../../docs/evidence/2026-11-27-booking-tool-check')),
    keep: argv.includes('--keep'),
    voice: argv.includes('--voice'),
    model: (get('--model') ?? 'gpt-4.1-mini') as 'gpt-4.1-mini',
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The voice platform's `dev-spike-inbound` number: ours, no customer behind it. */
const SPIKE_FROM_NUMBER = '+16204459730';

/** `+919876543210` → `+91••••••3210`: the evidence keeps the country, not the person's number. */
const maskNumber = (n: string) => {
  const cc = parsePhoneNumberFromString(n)?.countryCallingCode;
  return `${cc ? `+${cc}` : '+'}••••••${n.slice(-4)}`;
};

async function reachable(url: string) {
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(`${url}/tool/ping`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
      if (res.ok) return;
    } catch {
      /* the tunnel is still coming up */
    }
    await sleep(1500);
  }
  throw new Error(`${url} does not reach this process. Is the tunnel pointing at --port?`);
}

async function main() {
  const opts = flags();
  const gw = new RetellGateway(new RetellConfig());
  const rec = new Recorder(gw);
  const server = createServer((req, res) => void rec.handle(req, res));
  await new Promise<void>((r) => server.listen(opts.port, r));
  console.log(`tool server on :${opts.port}, public at ${opts.url}`);
  rec.begin('ping', () => ({ status: 200, delayMs: 0, body: { ok: true } }));
  await reachable(opts.url);
  await mkdir(opts.out, { recursive: true });

  const llm = await gw.client.llm.create({
    model_config: { type: 'cascading', primary: { model: opts.model } },
    general_prompt: opts.phone ? PHONE_PROMPT : opts.voice ? VOICE_PROMPT : PROMPT,
    begin_message: 'Maple Dental, how can I help?',
    start_speaker: 'agent',
    default_dynamic_variables: { spike_marker: 'default-marker' },
    general_tools: tools(opts.url, {}) as never,
  });
  console.log(`llm ${llm.llm_id}`);
  const cleanup: (() => Promise<unknown>)[] = [() => gw.client.llm.delete(llm.llm_id)];

  try {
    if (opts.phone) {
      await phone(gw, rec, llm.llm_id, { ...opts, phone: opts.phone }, cleanup);
      return;
    }
    if (opts.voice) {
      await voice(gw, rec, llm.llm_id, opts, cleanup);
      return;
    }
    const chatAgent = await gw.client.chatAgent.create({ agent_name: 'dev-spike-tools-chat', response_engine: { type: 'retell-llm', llm_id: llm.llm_id } });
    cleanup.unshift(() => gw.client.chatAgent.delete(chatAgent.agent_id));
    console.log(`chat agent ${chatAgent.agent_id}`);

    const scenarios = opts.scenarios ? SCENARIOS.filter((s) => opts.scenarios!.includes(s.id)) : SCENARIOS;
    const report: unknown[] = [];
    for (const s of scenarios) {
      console.log(`\n== ${s.id}: ${s.question}`);
      await gw.client.llm.update(llm.llm_id, { general_tools: tools(opts.url, s.tool) as never });
      rec.begin(s.id, s.responder);
      const chat = await gw.client.chat.create({
        agent_id: chatAgent.agent_id,
        metadata: { tenant_id: 'spike-tenant', agent_id: 'spike-agent', test: true },
        retell_llm_dynamic_variables: { spike_marker: `marker-${s.id}` },
      });
      const turns: unknown[] = [];
      for (const user of s.turns) {
        const started = Date.now();
        let messages: unknown[] = [];
        let error: string | undefined;
        try {
          const res = await gw.client.chat.createChatCompletion({ chat_id: chat.chat_id, content: user }, { timeout: 60_000, maxRetries: 0 });
          messages = res.messages as unknown[];
        } catch (e) {
          error = String(e);
        }
        const ms = Date.now() - started;
        turns.push({ user, ms, error, messages });
        console.log(`  user: ${user}`);
        for (const m of messages as { role: string; content?: string; name?: string; arguments?: string; tool_call_id?: string }[]) {
          if (m.role === 'agent') console.log(`  agent: ${m.content}`);
          else if (m.role === 'tool_call_invocation') console.log(`  tool→ ${m.name}(${m.arguments}) id=${m.tool_call_id}`);
          else if (m.role === 'tool_call_result') console.log(`  tool← ${String(m.content).slice(0, 300)} id=${m.tool_call_id}`);
        }
        if (error) console.log(`  ERROR ${error}`);
        console.log(`  (${ms} ms)`);
      }
      if (s.settleMs) await sleep(s.settleMs);
      const final = await gw.client.chat.retrieve(chat.chat_id).catch((e: unknown) => ({ error: String(e) }));
      await gw.client.chat.end(chat.chat_id).catch(() => undefined);
      report.push({ id: s.id, question: s.question, tool: s.tool, chat_id: chat.chat_id, turns, requests: rec.of(s.id), chat: final });
    }
    await writeFile(path.join(opts.out, opts.scenarios ? `chat-run.${opts.scenarios.join('+')}.json` : 'chat-run.json'), JSON.stringify({ at: new Date().toISOString(), model: opts.model, report }, null, 2));
    console.log(`\nwrote to ${opts.out}`);
  } finally {
    if (!opts.keep) for (const c of cleanup) await c().catch((e: unknown) => console.warn(`cleanup: ${String(e)}`));
    server.close();
    server.closeAllConnections();
  }
}

/**
 * A real web call. The agent books on its own first turn, so whoever joins needs no speech:
 * headless Chrome with a fake microphone is enough.
 */
async function voice(gw: RetellGateway, rec: Recorder, llmId: string, opts: ReturnType<typeof flags>, cleanup: (() => Promise<unknown>)[]) {
  await gw.client.llm.update(llmId, { general_tools: tools(opts.url, { timeout_ms: 8000, variables_in_request: true }) as never });
  const agent = await gw.client.agent.create({
    agent_name: 'dev-spike-tools-voice',
    response_engine: { type: 'retell-llm', llm_id: llmId },
    voice_id: 'cartesia-Adrian',
    language: 'en-US',
    max_call_duration_ms: 120_000,
    // The joiner is muted, so nothing prompts the first booking turn but the reminder.
    reminder_trigger_ms: 4000,
    reminder_max_count: 3,
  });
  cleanup.unshift(() => gw.client.agent.delete(agent.agent_id));
  // Slow enough that whatever is said while the tool runs is in the transcript.
  rec.begin('voice', (tool) => ({ status: 200, delayMs: tool === 'book_appointment' ? 3500 : 1500, body: tool === 'check_availability' ? SLOTS : CONFIRMED }));
  const call = await gw.client.call.createWebCall({
    agent_id: agent.agent_id,
    metadata: { tenant_id: 'spike-tenant', agent_id: 'spike-agent', version_no: 1, tier: 'standard', test: true },
    retell_llm_dynamic_variables: { spike_marker: 'marker-voice' },
  });
  // The whole answer: the browser SDK is handed it in place of its own create-web-call. It is a
  // credential for this one call, so the file is removed once the call is over.
  const tokenFile = path.join(opts.out, 'voice-token.json');
  await writeFile(tokenFile, JSON.stringify(call));
  cleanup.unshift(() => rm(tokenFile, { force: true }));
  console.log(`web call ${call.call_id}, waiting for the joiner`);

  const deadline = Date.now() + 240_000;
  let final: { call_status?: string } = {};
  while (Date.now() < deadline) {
    await sleep(4000);
    final = (await gw.client.call.retrieve(call.call_id)) as { call_status?: string };
    if (final.call_status === 'ended' || final.call_status === 'error' || final.call_status === 'not_connected') break;
  }
  await sleep(3000);
  final = (await gw.client.call.retrieve(call.call_id)) as { call_status?: string };
  await writeFile(path.join(opts.out, 'voice-run.json'), JSON.stringify({ at: new Date().toISOString(), requests: rec.of('voice'), call: final }, null, 2));
  console.log(`call ${final.call_status}; wrote ${path.join(opts.out, 'voice-run.json')}`);
}

/**
 * A real phone call over the carrier, the leg a web call cannot show: the line's own delay and
 * what the caller hears while a tool runs. A person answers and books, so the ordinary prompt is
 * used, not the line-test one.
 */
async function phone(
  gw: RetellGateway,
  rec: Recorder,
  llmId: string,
  opts: ReturnType<typeof flags> & { phone: string },
  cleanup: (() => Promise<unknown>)[],
) {
  await gw.client.llm.update(llmId, { general_tools: tools(opts.url, { timeout_ms: 8000, variables_in_request: true }) as never });
  const agent = await gw.client.agent.create({
    agent_name: 'dev-spike-tools-phone',
    response_engine: { type: 'retell-llm', llm_id: llmId },
    voice_id: 'cartesia-Adrian',
    language: 'en-US',
    max_call_duration_ms: 300_000,
  });
  cleanup.unshift(() => gw.client.agent.delete(agent.agent_id));
  // The same delays as the web call, so the two legs compare like for like.
  rec.begin('phone', (tool) => ({ status: 200, delayMs: tool === 'book_appointment' ? 3500 : 1500, body: tool === 'check_availability' ? SLOTS : CONFIRMED }));
  const call = await gw.client.call.createPhoneCall({
    from_number: opts.from,
    to_number: opts.phone,
    override_agent_id: agent.agent_id,
    metadata: { tenant_id: 'spike-tenant', agent_id: 'spike-agent', version_no: 1, tier: 'standard', test: true },
    retell_llm_dynamic_variables: { spike_marker: 'marker-phone' },
  });
  console.log(`phone call ${call.call_id} from ${opts.from} to ${maskNumber(opts.phone)}: answer it and ask for a cleaning tomorrow afternoon`);

  const deadline = Date.now() + 360_000;
  let final: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    await sleep(4000);
    final = (await gw.client.call.retrieve(call.call_id)) as unknown as Record<string, unknown>;
    if (final.call_status === 'ended' || final.call_status === 'error' || final.call_status === 'not_connected') break;
  }
  await sleep(3000);
  final = (await gw.client.call.retrieve(call.call_id)) as unknown as Record<string, unknown>;
  // Every tool request carries the call object too, raw and parsed: mask the number wherever it is.
  const run = JSON.stringify({ at: new Date().toISOString(), requests: rec.of('phone'), call: final }, null, 2);
  await writeFile(path.join(opts.out, 'phone-run.json'), run.split(opts.phone).join(maskNumber(opts.phone)));
  console.log(`\ncall ${String(final.call_status)} (${String(final.disconnection_reason ?? '')})`);
  if (typeof final.transcript === 'string') console.log(final.transcript);
  console.log(`\nlatency: ${JSON.stringify((final.latency as Record<string, unknown> | undefined)?.e2e ?? null)}`);
  console.log(`wrote ${path.join(opts.out, 'phone-run.json')}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
