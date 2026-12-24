import { Injectable, Logger } from '@nestjs/common';
import { BOOKING_TOOL_TIMEOUT_MS, type BookingToolName } from '@portal/schemas';
import Retell, { toFile } from 'retell-sdk';
import WebSocket from 'ws';
import { resolvePublicAddress } from '../../common/http/public-address';
import { NumberPurchaseNotApproved, type NumberPurchaseApproval, numberPurchaseApproval } from './number-purchase-policy';
import { RetellConfig } from './retell.config';
import { type RetellCallFacts, retellCallFacts } from './retell-webhook';
import type { AgentSpec, AllowOptions, InboundAllow, InboundDecline, KnowledgeSourcesInput, LlmSpec, TransferTarget } from './retell.types';
import { piiConfigFor } from './retell.types';

/**
 * The version tag every phone number is bound to (§9.9, ADR 0003 §7). Retell resolves it
 * to the most recently *published* agent version, so a draft never answers a real call.
 */
const LATEST_PUBLISHED = 'latest_published';

/**
 * The only file that imports the Retell SDK (CLAUDE.md, "Retell isolation"; §13.1).
 *
 * It owns three things the rest of the backend must not know:
 *   - webhook URL construction (via RetellConfig),
 *   - the shape of Retell's request/response objects, including the inbound-webhook
 *     answer that D2 established (ADR 0003),
 *   - retry/backoff and timeouts, delegated to the SDK: `maxRetries` with exponential
 *     backoff on 408/409/429/5xx and connection errors, `timeout` per attempt.
 *
 * It does not own the tier → stack mapping's *values*. Those come from
 * `agent_stack_configs` (SA6) through `stackFor()` in retell.types.ts; this class only
 * applies them. Postgres is the source of truth and every Retell object is a projection
 * of it (architecture §8), so nothing here is read back to decide product behaviour.
 *
 * Nothing here runs on the inbound hot path (§13.9): that path is Redis-only and only
 * *shapes* its answer with the two pure builders at the bottom.
 */
@Injectable()
export class RetellGateway {
  private readonly log = new Logger(RetellGateway.name);
  private sdk?: Retell;

  constructor(readonly config: RetellConfig) {}

  /**
   * Built on first use, not in the constructor: the gateway is instantiated at boot in
   * every process (api and worker), and an unconfigured Retell must not stop either from
   * starting. The instance is memoised, so spying on `gw.client.x` in a test and calling
   * a gateway method afterwards hit the same object.
   */
  get client(): Retell {
    this.config.assertConfigured();
    return (this.sdk ??= new Retell({
      apiKey: this.config.apiKey,
      timeout: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
    }));
  }

  // ---------------------------------------------------------------- voices (W3)

  /** Global catalogue; cached in `voices` by the voice-cache job (§13.11). */
  listVoices() {
    return this.client.voice.list();
  }

  /**
   * Adds a voice from a provider's public library to this workspace's catalogue, where
   * `list-voices` then lists it under a `custom_voice_…` id of the workspace's own. Used
   * only by `scripts/voices-import.ts` for the curated voices (ADR 0027); the daily
   * voice-cache job picks the result up like any other voice.
   */
  addCommunityVoice(input: { providerVoiceId: string; publicUserId?: string; name: string; provider: 'elevenlabs' }) {
    return this.client.voice.addResource({
      provider_voice_id: input.providerVoiceId,
      public_user_id: input.publicUserId,
      voice_name: input.name,
      voice_provider: input.provider,
    });
  }

  // ---------------------------------------------------------------- LLM (§13.3)

  createLlm(spec: LlmSpec) {
    return this.client.llm.create(this.llmBody(spec));
  }

  /** Edits the LLM's latest draft in place. Publishing the *agent* snapshots it. */
  updateLlm(llmId: string, spec: LlmSpec) {
    return this.client.llm.update(llmId, this.llmBody(spec));
  }

  deleteLlm(llmId: string) {
    return this.client.llm.delete(llmId);
  }

  private llmBody(spec: LlmSpec): Retell.LlmCreateParams {
    return {
      // The model lives in `model_config` since the platform retired the top-level `model`
      // field (support ends 31 Jan 2027). Temperature and a backup model are left unset.
      model_config: { type: 'cascading', primary: { model: spec.model } },
      general_prompt: spec.prompt,
      begin_message: spec.beginMessage ?? undefined,
      start_speaker: 'agent',
      knowledge_base_ids: spec.knowledgeBaseIds,
      default_dynamic_variables: spec.defaultDynamicVariables,
      general_tools: [
        {
          type: 'end_call',
          name: 'end_call',
          // Not "when the conversation is over": a model read the end of a task as the end
          // of the call and said goodbye after a read-back (26 Oct, ADR 0012).
          description: 'End the call once the caller has said they need nothing else: say goodbye and end the call in the same turn. Never end it after an ordinary answer or a read-back.',
        },
        ...transferCallTools(spec.transfers ?? []),
        ...(spec.booking ? bookingTools((tool) => this.config.bookingToolUrl(tool)) : []),
      ],
    };
  }

  // ---------------------------------------------------------------- agent (§9.9, §13.6)

  /** Creates version 0 as a draft. Nothing answers on it until `publish()`. */
  createAgent(spec: AgentSpec) {
    return this.client.agent.create({ ...this.agentBody(spec), response_engine: this.engine(spec) });
  }

  /**
   * Updates the agent's latest *draft*. A published version is immutable — Retell answers
   * 422 "Cannot update published agent other than version title" — so when the latest
   * version is published, call `createAgentVersion()` first (found on D2, ADR 0003 §7).
   */
  updateAgent(agentId: string, spec: AgentSpec) {
    return this.client.agent.update(agentId, { ...this.agentBody(spec), response_engine: this.engine(spec) });
  }

  /** Opens draft N+1 from `baseVersion`. The only way to edit once N is published. */
  createAgentVersion(agentId: string, baseVersion: number) {
    return this.client.agent.createVersion(agentId, { base_version: baseVersion });
  }

  getAgent(agentId: string, version?: number) {
    return this.client.agent.retrieve(agentId, version === undefined ? undefined : { version });
  }

  listAgentVersions(agentId: string) {
    return this.client.agent.listVersions(agentId, { sort_order: 'descending', limit: 100 });
  }

  /**
   * Publishes one draft version in place. A version, once published, is immutable —
   * which is exactly `agent_versions`' contract, so `agents.published_version` and
   * Retell's published version move together (§13.6).
   */
  async publishAgent(agentId: string, version: number, title?: string): Promise<void> {
    // Not `client.agent.publish()`: Retell answers 200 with `content-type: application/json`
    // and an empty body, and the SDK's JSON parse throws on it (found on D2). Ask for the
    // raw response and judge it by status. Retries and backoff still apply.
    const response = (await this.client.post(`/publish-agent-version/${encodeURIComponent(agentId)}`, {
      body: { version, version_title: title },
      __binaryResponse: true,
    })) as Response;
    if (!response.ok) throw new Error(`publish-agent-version ${agentId} v${version}: HTTP ${response.status}`);
  }

  deleteAgent(agentId: string) {
    return this.client.agent.delete(agentId);
  }

  private engine(spec: AgentSpec): Retell.AgentCreateParams.ResponseEngineRetellLm {
    return { type: 'retell-llm', llm_id: spec.llmId };
  }

  private agentBody(spec: AgentSpec): Omit<Retell.AgentCreateParams, 'response_engine'> {
    return {
      agent_name: this.config.objectName(spec.name),
      voice_id: spec.voiceId,
      voice_model: spec.voiceModel,
      voice_speed: spec.voiceSpeed,
      voice_temperature: spec.voiceTemperature,
      language: spec.language,
      max_call_duration_ms: spec.maxCallDurationMs,
      post_call_analysis_data: spec.postCallAnalysis,
      post_call_analysis_model: spec.postCallAnalysisModel,  // typed by AgentSpec; see retell.types.ts
      denoising_mode: spec.denoisingMode,
      pii_config: piiConfigFor(spec.piiRemoval),
      stt_mode: spec.sttMode,
      ...(spec.boostedKeywords === undefined ? {} : { boosted_keywords: spec.boostedKeywords }),
      timezone: spec.timezone,
      // Ours, always. The account-level webhook is ignored once this is set.
      webhook_url: this.config.agentWebhookUrl,
      webhook_events: ['call_started', 'call_ended', 'call_analyzed', 'transfer_started', 'transfer_bridged', 'transfer_cancelled', 'transfer_ended'],
      webhook_timeout_ms: 10_000,
      // D3 "Recording on/off" is the platform's storage setting (ADR 0035): off = no
      // transcript, recording or log kept on the platform for this agent's calls. The
      // webhook still carries the call's facts, so metering is unaffected. §17 retention
      // is enforced by our `data-retention` job (delete-call) and mirrored here as the
      // platform's own backstop.
      data_storage_setting: dataStorageSettingFor(spec.recording),
      ...(spec.retentionDays === undefined ? {} : { data_storage_retention_days: spec.retentionDays }),
      opt_in_signed_url: true,
    };
  }

  // ---------------------------------------------------------------- calls (§13.4)

  /**
   * Browser test call (W5). `agentVersion` is mandatory here on purpose: a draft is
   * only ever reachable through this parameter, and passing it explicitly is what keeps
   * "numbers always run latest_published" true (§9.9).
   */
  createWebCall(input: {
    agentId: string;
    agentVersion: number;
    dynamicVariables?: Record<string, string>;
    metadata: Record<string, unknown>;
    maxCallDurationMs?: number;
  }) {
    return this.client.call.createWebCall({
      agent_id: input.agentId,
      agent_version: input.agentVersion,
      retell_llm_dynamic_variables: input.dynamicVariables,
      metadata: input.metadata,
      agent_override:
        input.maxCallDurationMs === undefined
          ? undefined
          : { agent: { max_call_duration_ms: input.maxCallDurationMs } },
    });
  }

  /**
   * The live transcript of one call (W5, ADR 0003 D9 addendum): the platform's monitor
   * socket, `/v2/monitor-call/{call_id}`, authorised by our key as the `bearer`
   * subprotocol. v3 web calls run on the `gateway` transport, whose data channel carries
   * status frames only, so this socket is the one place the transcript streams from
   * while a call is live. It is opened here, server-side, for `LiveTranscriptRelay` — the
   * key never goes to a browser.
   */
  openCallMonitor(callId: string): WebSocket {
    const base = this.client.baseURL.replace(/\/+$/, '').replace(/^http/, 'ws');
    return new WebSocket(`${base}/v2/monitor-call/${encodeURIComponent(callId)}`, ['bearer', this.config.apiKey], {
      handshakeTimeout: 10_000,
      maxPayload: 1024 * 1024,
    });
  }

  /**
   * Outbound (Phase 2, §14.2). Same balance/cap checks as inbound happen before this.
   *
   * `voicemail` (D18) is the platform's per-call `voicemail_option`: `undefined` leaves the
   * agent's own setting alone (the test calls), `null` turns detection off for this call,
   * and an action detects a voicemail box in the first minutes and hangs up or leaves the
   * text. It rides on `agent_override`, so the agent and its published version are
   * untouched (ADR 0031 §5).
   */
  createPhoneCall(input: {
    fromNumber: string;
    toNumber: string;
    /** Required when `fromNumber` has no outbound agent bound. */
    agentId?: string;
    agentVersion?: number;
    metadata?: Record<string, unknown>;
    maxCallDurationMs?: number;
    voicemail?: VoicemailAction | null;
    /** Per-call LLM variables over the agent's defaults (QA-083: `transfer_fail_message`). */
    dynamicVariables?: Record<string, string>;
  }) {
    const agent = {
      ...(input.maxCallDurationMs === undefined ? {} : { max_call_duration_ms: input.maxCallDurationMs }),
      ...(input.voicemail === undefined ? {} : { voicemail_option: voicemailOption(input.voicemail) }),
    };
    return this.client.call.createPhoneCall({
      from_number: input.fromNumber,
      to_number: input.toNumber,
      override_agent_id: input.agentId,
      override_agent_version: input.agentVersion,
      metadata: input.metadata,
      retell_llm_dynamic_variables: input.dynamicVariables,
      agent_override: Object.keys(agent).length ? { agent } : undefined,
    });
  }

  getCall(callId: string) {
    return this.client.call.retrieve(callId);
  }

  /**
   * `get-call`, read as the same `call` object the lifecycle webhooks carry, so the
   * `call-recovery` schedule can store it as the event the platform never delivered and
   * the ordinary handler bills it. `null` when the platform has no such call; any other
   * failure throws. The parsed object passes unknown fields through, like a webhook body.
   */
  async retrieveCallFacts(callId: string): Promise<RetellCallFacts | null> {
    try {
      const parsed = retellCallFacts.safeParse(await this.client.call.retrieve(callId));
      if (!parsed.success) throw new Error(`get-call ${callId} answered an unreadable call: ${parsed.error.issues[0]?.message ?? 'invalid'}`);
      return parsed.data;
    } catch (error) {
      if (isRetellNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * D16: the platform's file of what each knowledge look-up returned during a call
   * (`knowledge_base_retrieved_contents_url`, a signed CDN link). Read here because it is
   * the platform's object; the URL came in a signed webhook, and is still only followed
   * over https, to a public address, within `timeoutMs` and `maxBytes`.
   */
  async fetchKnowledgeRetrievals(url: string, { timeoutMs = 5_000, maxBytes = 2 * 1024 * 1024 } = {}): Promise<unknown> {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') throw new Error('knowledge retrievals: not an https URL');
    await resolvePublicAddress(parsed.hostname);
    const response = await fetch(parsed, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!response.ok) throw new Error(`knowledge retrievals: HTTP ${response.status}`);
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (declared > maxBytes) throw new Error(`knowledge retrievals: ${declared} bytes is over the ${maxBytes} cap`);
    const body = await response.arrayBuffer();
    if (body.byteLength > maxBytes) throw new Error(`knowledge retrievals: ${body.byteLength} bytes is over the ${maxBytes} cap`);
    return JSON.parse(Buffer.from(body).toString('utf8')) as unknown;
  }

  /** Nightly reconciliation (§14.2): everything Retell saw in a window, vs `calls`. One page. */
  listCalls(sinceMs: number, untilMs = Date.now(), paginationKey?: string) {
    return this.client.call.list({
      filter_criteria: { start_timestamp: { op: 'bt', type: 'range', value: [sinceMs, untilMs] } },
      sort_order: 'descending',
      limit: LIST_CALLS_PAGE,
      pagination_key: paginationKey,
    });
  }

  /**
   * D7 `reconcile-calls`: every call the platform started in `[sinceMs, untilMs)`, paged
   * until the platform runs out, reduced to the facts the reconciliation compares. `partial`
   * is true when the page cap was hit — the caller records the run as partial rather than
   * reporting drift against an incomplete list.
   */
  async listCallsInWindow(sinceMs: number, untilMs: number, maxPages = LIST_CALLS_MAX_PAGES): Promise<{ calls: ProviderCallFacts[]; partial: boolean }> {
    const calls: ProviderCallFacts[] = [];
    const seen = new Set<string>();
    const { items, partial } = await pageThrough('list-calls', (key) => this.listCalls(sinceMs, untilMs, key), maxPages);
    for (const raw of items) {
      const facts = providerCallFacts(raw);
      if (facts && !seen.has(facts.call_id)) {
        seen.add(facts.call_id);
        calls.push(facts);
      }
    }
    return { calls, partial };
  }

  deleteCall(callId: string) {
    return this.client.call.delete(callId);
  }

  // ---------------------------------------------------------------- numbers (§11, §13.8)

  /**
   * Whether `createPhoneNumber` would be let through right now. For a caller that can
   * refuse before it creates a row or publishes anything; `createPhoneNumber` asks again.
   */
  numberPurchaseApproval(): NumberPurchaseApproval {
    return numberPurchaseApproval({ env: this.config.env, approvedUntil: this.config.numberPurchaseApprovedUntil });
  }

  /**
   * Option A/B: a number Retell buys from Twilio/Telnyx. US/CA only today (ADR 0003 §4).
   * A monthly rental from the moment it answers, so outside prod it needs an approval in
   * force (`number-purchase-policy.ts`), checked before the platform is asked.
   */
  async createPhoneNumber(input: {
    numberToken: string;
    agentId: string;
    country: 'US' | 'CA';
    areaCode?: number;
    tollFree?: boolean;
    provider?: 'twilio' | 'telnyx';
    nickname: string;
    allowedInboundCountries?: string[];
  }) {
    const approval = this.numberPurchaseApproval();
    if (!approval.allowed) throw new NumberPurchaseNotApproved(approval.reason);
    return this.client.phoneNumber.create({
      country_code: input.country,
      area_code: input.areaCode,
      toll_free: input.tollFree,
      number_provider: input.provider,
      nickname: this.config.objectName(input.nickname),
      inbound_agents: this.binding(input.agentId),
      inbound_webhook_url: this.config.inboundWebhookUrl(input.numberToken),
      allowed_inbound_country_list: input.allowedInboundCountries,
    });
  }

  /** Option C: the customer's own SIP trunk. Costs us 0/min (§5.3). */
  importPhoneNumber(input: {
    numberToken: string;
    agentId: string;
    e164: string;
    terminationUri: string;
    sipUsername?: string;
    sipPassword?: string;
    /** "TCP" (the platform's default), "UDP" or "TLS" — the trunk's outbound transport. */
    transport?: 'TCP' | 'UDP' | 'TLS';
    nickname: string;
  }) {
    return this.client.phoneNumber.import({
      phone_number: input.e164,
      termination_uri: input.terminationUri,
      sip_trunk_auth_username: input.sipUsername,
      sip_trunk_auth_password: input.sipPassword,
      transport: input.transport,
      nickname: this.config.objectName(input.nickname),
      inbound_agents: this.binding(input.agentId),
      inbound_webhook_url: this.config.inboundWebhookUrl(input.numberToken),
    });
  }

  /** Re-point a number (agent change, token rotation). Every field given replaces. */
  updatePhoneNumber(e164: string, input: { agentId?: string; numberToken?: string; nickname?: string }) {
    return this.client.phoneNumber.update(e164, {
      inbound_agents: input.agentId ? this.binding(input.agentId) : undefined,
      inbound_webhook_url: input.numberToken ? this.config.inboundWebhookUrl(input.numberToken) : undefined,
      nickname: input.nickname ? this.config.objectName(input.nickname) : undefined,
    });
  }

  /**
   * D16 SIP re-verify: puts the trunk's termination URI and credentials on an imported
   * number. Only what is given is sent; the password travels in this one request and is
   * not kept by anything on our side (the caller opened it on its stack).
   */
  updateSipTrunk(e164: string, input: { terminationUri: string; username?: string | null; password?: string | null }) {
    return this.client.phoneNumber.update(e164, {
      termination_uri: input.terminationUri,
      ...(input.username !== undefined && input.username !== null ? { auth_username: input.username } : {}),
      ...(input.password !== undefined && input.password !== null ? { auth_password: input.password } : {}),
    });
  }

  getPhoneNumber(e164: string) {
    return this.client.phoneNumber.retrieve(e164);
  }

  /** What the platform holds for an imported number's trunk: URI and username — never a password (the platform does not return one). */
  sipTrunkOf(number: { sip_outbound_trunk_config?: { termination_uri?: string | null; auth_username?: string | null; transport?: string | null } | null }): {
    terminationUri: string | null;
    username: string | null;
    transport: string | null;
  } {
    const trunk = number.sip_outbound_trunk_config ?? null;
    return { terminationUri: trunk?.termination_uri ?? null, username: trunk?.auth_username ?? null, transport: trunk?.transport ?? null };
  }

  /**
   * Every number in the platform workspace. `GET /v2/list-phone-numbers` (the 15 Jun 2026
   * replacement for the legacy array endpoint) answers one `{has_more, items,
   * pagination_key}` page; reading only the first one made "look before you buy" miss a
   * number on page two and buy it again (ADR 0013 §2). An incomplete walk throws rather
   * than answering "not there" from part of the list.
   */
  async listPhoneNumbers(maxPages = LIST_PHONE_NUMBERS_MAX_PAGES): Promise<Retell.PhoneNumberResponse[]> {
    const { items, partial } = await pageThrough('list-phone-numbers', (key) => this.client.phoneNumber.list(key ? { pagination_key: key } : {}), maxPages);
    if (partial) throw new Error(`list-phone-numbers: still more after ${maxPages} pages; refusing to answer from an incomplete list`);
    const byNumber = new Map<string, Retell.PhoneNumberResponse>();
    for (const raw of items as Retell.PhoneNumberResponse[]) {
      if (raw && typeof raw.phone_number === 'string' && !byNumber.has(raw.phone_number)) byNumber.set(raw.phone_number, raw);
    }
    return [...byNumber.values()];
  }

  deletePhoneNumber(e164: string) {
    return this.client.phoneNumber.delete(e164);
  }

  /**
   * One agent, weight 1, pinned to the `latest_published` tag — the §9.9 rule, without a
   * Retell call on every publish. The tag is **not** the default: a binding with no
   * `agent_version` runs `latest`, unpublished drafts included, so an edit after publish
   * would answer live calls (ADR 0003 §7, verified on D2).
   */
  private binding(agentId: string): Retell.PhoneNumberCreateParams.InboundAgent[] {
    return [{ agent_id: agentId, agent_version: LATEST_PUBLISHED, weight: 1 }];
  }

  // ---------------------------------------------------------------- knowledge (W4)

  /**
   * One knowledge base per agent (ADR 0003 §8). `name` is the caller's deterministic
   * name; the environment prefix is added here, so `findKnowledgeBaseByName` must be
   * given the same bare name.
   */
  async createKnowledgeBase(input: KnowledgeSourcesInput & { name: string; autoRefresh?: boolean }) {
    return this.client.knowledgeBase.create({
      knowledge_base_name: this.config.objectName(input.name),
      enable_auto_refresh: input.autoRefresh,
      ...(await this.knowledgeSourceParams(input)),
    });
  }

  async addKnowledgeSources(kbId: string, input: KnowledgeSourcesInput) {
    return this.client.knowledgeBase.addSources(kbId, await this.knowledgeSourceParams(input));
  }

  listKnowledgeBases() {
    return this.client.knowledgeBase.list();
  }

  /** The idempotency lookup: a KB created by a run that died before persisting its id. */
  async findKnowledgeBaseByName(name: string) {
    const wanted = this.config.objectName(name);
    const all = await this.listKnowledgeBases();
    return all.find((kb) => kb.knowledge_base_name === wanted) ?? null;
  }

  private async knowledgeSourceParams(input: KnowledgeSourcesInput): Promise<Retell.KnowledgeBaseAddSourcesParams> {
    const files = input.files?.length
      ? await Promise.all(input.files.map((f) => toFile(f.bytes, f.filename, { type: f.contentType })))
      : undefined;
    return {
      knowledge_base_texts: input.texts?.length ? input.texts : undefined,
      knowledge_base_urls: input.urls?.length ? input.urls : undefined,
      knowledge_base_files: files,
    };
  }

  deleteKnowledgeSource(kbId: string, sourceId: string) {
    return this.client.knowledgeBase.deleteSource(sourceId, { knowledge_base_id: kbId });
  }

  /** Poll `status` until `complete` or `error`; ingestion is asynchronous. */
  getKnowledgeBase(kbId: string) {
    return this.client.knowledgeBase.retrieve(kbId);
  }

  deleteKnowledgeBase(kbId: string) {
    return this.client.knowledgeBase.delete(kbId);
  }

  // ---------------------------------------------------------------- account

  /** Our Retell-side ceiling. The per-workspace cap (§14.3) must sum below this. */
  getConcurrency() {
    return this.client.concurrency.retrieve();
  }

  // ---------------------------------------------------------------- webhooks (§13.10, §14.2)

  /**
   * `x-retell-signature` = `v=<ms>,d=<hmac-sha256-hex(rawBody + ms, apiKey)>`, accepted
   * within ±5 minutes. It must be computed over the bytes on the wire — that is why
   * modules/webhooks keeps `request.rawBody` — and it is keyed with the API key, not a
   * separate secret (ADR 0003 §A).
   */
  async verifyWebhookSignature(rawBody: Buffer | string | undefined, signature: string | undefined): Promise<boolean> {
    if (!rawBody || !signature) return false;
    if (!this.config.configured) {
      // An empty key would just never match. Say why, rather than logging a flood of
      // "bad signature" on an environment that is only missing RETELL_API_KEY.
      this.log.error(`cannot verify a Retell webhook: ${this.config.missing.join(', ')} unset`);
      return false;
    }
    const body = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
    try {
      return await Retell.verify(body, this.config.apiKey, signature);
    } catch (error) {
      this.log.warn(`signature check threw: ${String(error)}`);
      return false;
    }
  }

  /** Test helper and fixture generator: produce a signature Retell would accept. */
  signWebhookBody(rawBody: string): Promise<string> {
    this.config.assertConfigured();
    return Retell.sign(rawBody, this.config.apiKey);
  }

  // ---------------------------------------------------------------- inbound answers (§13.9)

  /** Pure. Used on the hot path, so it does no I/O and throws on nothing. */
  static inboundAllow(options: AllowOptions): InboundAllow {
    const call_inbound: InboundAllow['call_inbound'] = {
      override_agent_id: options.agentId,
      dynamic_variables: options.dynamicVariables,
      metadata: options.metadata,
    };
    if (options.agentVersion !== undefined) call_inbound.override_agent_version = options.agentVersion;
    if (options.maxCallDurationMs !== undefined) {
      call_inbound.agent_override = { agent: { max_call_duration_ms: clampDuration(options.maxCallDurationMs) } };
    }
    return { call_inbound };
  }

  /**
   * The decline mechanism (§21, ADR 0003 §1): HTTP 200 with `reject: true`. Anything
   * else — 4xx, 5xx, a timeout — is *not* a decline: Retell falls back to the number's
   * bound agent and answers the call. A decline creates no call on Retell's side and
   * costs nothing; our own `calls` row (status missed, decline_reason) is written by an
   * enqueued job, never here.
   */
  static inboundDecline(): InboundDecline {
    return { call_inbound: { reject: true } };
  }
}

/**
 * The HTTP status behind a failed gateway call, or undefined for a network/timeout error.
 * The only place the SDK's error class is named; every other module classifies on the
 * number (4xx is the request's fault and permanent, the rest is worth a retry).
 */
/** Retell's list-calls page size; a window with more than 1000 × 10 calls is recorded as partial. */
export const LIST_CALLS_PAGE = 1000;
export const LIST_CALLS_MAX_PAGES = 10;
/** One platform workspace per environment; 50 default-sized pages is far past any real count. */
export const LIST_PHONE_NUMBERS_MAX_PAGES = 50;

/** What reconciliation compares, reduced from a `CallResponse`. `cost_cents` is `combined_cost` rounded (ADR 0003 §3). */
export interface ProviderCallFacts {
  call_id: string;
  call_type: 'phone_call' | 'web_call' | 'unknown';
  call_status: string | null;
  start_timestamp: number | null;
  end_timestamp: number | null;
  duration_s: number | null;
  disconnection_reason: string | null;
  cost_cents: number | null;
  /** `metadata.tenant_id` when the call carried our metadata (ADR 0011 §2). */
  workspace_id: string | null;
}

/**
 * One page of `list-calls` as retell-sdk 6 returns it: `{has_more, items, pagination_key}`
 * (`CallListResponse`). Anything else is a provider error, never "zero calls" — the
 * reconciliation would otherwise report every call in `calls` as extra and page ops with
 * false drift every night. Pinned by `retell.list-calls.test.ts` against the SDK type.
 */
export function callListPage(response: unknown): ListPage {
  return listPage('list-calls', response);
}

export interface ListPage {
  items: unknown[];
  hasMore: boolean;
  paginationKey?: string;
}

/**
 * One page of any versioned list endpoint (`/v2/list-*`, `/v3/list-*`): since the
 * 15 Jun 2026 deprecation they all answer `{items, has_more, pagination_key}`. A bare
 * array or a body without `items` is a provider error, never an empty list.
 */
export function listPage(what: string, response: unknown): ListPage {
  if (!response || typeof response !== 'object') throw new Error(`${what} answered ${response === null ? 'null' : typeof response}, not a page`);
  const r = response as Record<string, unknown>;
  if (!Array.isArray(r.items)) throw new Error(`${what} answered without an items array`);
  return {
    items: r.items,
    hasMore: r.has_more === true,
    paginationKey: typeof r.pagination_key === 'string' && r.pagination_key ? r.pagination_key : undefined,
  };
}

/**
 * Walks a versioned list endpoint by `pagination_key` until the platform says it is done
 * (`has_more` false, an empty page, no key, or a key that did not move — a loop guard),
 * or `maxPages` is reached, which is `partial: true` for the caller to decide on. Errors
 * propagate: the SDK has already retried 408/409/429/5xx with backoff.
 */
export async function pageThrough(what: string, fetchPage: (paginationKey?: string) => Promise<unknown>, maxPages: number): Promise<{ items: unknown[]; partial: boolean }> {
  const items: unknown[] = [];
  let paginationKey: string | undefined;
  for (let page = 0; page < maxPages; page += 1) {
    const { items: pageItems, hasMore, paginationKey: next } = listPage(what, await fetchPage(paginationKey));
    items.push(...pageItems);
    if (!hasMore || pageItems.length === 0 || !next || next === paginationKey) return { items, partial: false };
    paginationKey = next;
  }
  return { items, partial: true };
}

export function providerCallFacts(raw: unknown): ProviderCallFacts | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.call_id !== 'string' || !r.call_id) return null;
  const start = typeof r.start_timestamp === 'number' && Number.isFinite(r.start_timestamp) ? r.start_timestamp : null;
  const end = typeof r.end_timestamp === 'number' && Number.isFinite(r.end_timestamp) ? r.end_timestamp : null;
  const cost = (r.call_cost as { combined_cost?: unknown } | undefined)?.combined_cost;
  const metadata = r.metadata && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>) : {};
  return {
    call_id: r.call_id,
    call_type: r.call_type === 'phone_call' || r.call_type === 'web_call' ? r.call_type : 'unknown',
    call_status: typeof r.call_status === 'string' ? r.call_status : null,
    start_timestamp: start,
    end_timestamp: end,
    duration_s: start !== null && end !== null && end >= start ? Math.round(((end - start) / 1000) * 1000) / 1000 : null,
    disconnection_reason: typeof r.disconnection_reason === 'string' ? r.disconnection_reason : null,
    cost_cents: typeof cost === 'number' && Number.isFinite(cost) ? Math.round(cost) : null,
    workspace_id: typeof metadata.tenant_id === 'string' ? metadata.tenant_id : null,
  };
}

export function retellErrorStatus(error: unknown): number | undefined {
  if (error instanceof Retell.APIError) return typeof error.status === 'number' ? error.status : undefined;
  return undefined;
}

/**
 * The platform's `data_storage_setting` for an agent (ADR 0035): `everything` records;
 * `basic_attributes_only` keeps no transcript, recording or log on the platform — the
 * only value of the three that stops a recording being made (`everything_except_pii`
 * still records). Pure, so the mapping is unit-tested.
 */
export function dataStorageSettingFor(recording: boolean): 'everything' | 'basic_attributes_only' {
  return recording ? 'everything' : 'basic_attributes_only';
}

/** True for a Retell answer that means "no such object" — a delete that already happened. */
export function isRetellNotFound(error: unknown): boolean {
  return retellErrorStatus(error) === 404;
}

/** Retell rejects values outside [60 s, 2 h]; clamping keeps a tiny balance callable. */
export function clampDuration(ms: number): number {
  return Math.min(7_200_000, Math.max(60_000, Math.round(ms)));
}

/**
 * One `transfer_call` tool per staff number. The number is the destination the platform
 * dials and nothing else: the description is what the model reads, so it names the
 * conditions and says how to offer the transfer, never the digits — a description of
 * "Transfer the caller to +1…" was read aloud on the call (BUG-005, 26 Oct).
 */
export function transferCallTools(transfers: readonly TransferTarget[]): Retell.LlmCreateParams.TransferCallTool[] {
  return transfers.map((target, i) => {
    const when = target.conditions.length ? target.conditions.join('; ') : 'the caller asks for a person';
    return {
      type: 'transfer_call',
      name: `transfer_${i + 1}`,
      description: clip(
        `Transfer the caller to a member of staff. Use when: ${when}. Ask "Would you like me to transfer you to our staff?" once, unless the caller asked for a person themself, and call this tool as soon as the caller agrees: "yes", "okay" or "sure" is agreement. Never ask a second time. Never say the number you transfer to. If the transfer does not go through, tell the caller the team cannot take the call right now and offer to take a message.`,
        1_000,
      ),
      transfer_destination: { type: 'predefined', number: target.number },
      transfer_option: { type: 'cold_transfer' },
    };
  });
}

/**
 * The booking tools (ADR 0050). Never set `args_at_root`: without the envelope there is no call to attribute a booking to.
 * The booking is not retried: the route dedupes a retry, which would only delay the "not confirmed" sentence.
 */
export function bookingTools(urlOf: (tool: BookingToolName) => string): Retell.LlmCreateParams.CustomTool[] {
  const common = { type: 'custom' as const, method: 'POST' as const, speak_during_execution: true, speak_after_execution: true };
  return [
    {
      ...common,
      name: 'check_availability',
      url: urlOf('check_availability'),
      description:
        'Returns two or three free appointment times on one date, near the time the caller asked for, and whether that time is free. Call it only when the caller has asked for an appointment, before you offer any time, and again for each new date or time the caller asks about. Never call it for a caller who has not asked for an appointment.',
      execution_message_description: 'One short sentence telling the caller you are checking the calendar. Say the day the way people say it, such as "Thursday", never the date as numbers.',
      timeout_ms: BOOKING_TOOL_TIMEOUT_MS.check_availability,
      max_retry: 1,
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'The date the caller wants, as YYYY-MM-DD. This form is for the tool only: never say it aloud.' },
          time: { type: 'string', description: 'The time the caller asked for, as HH:MM, 24-hour. Leave it out when they named none.' },
        },
        required: ['date'],
      },
    },
    {
      ...common,
      name: 'book_appointment',
      url: urlOf('book_appointment'),
      description:
        'Books one appointment, only for a caller who asked for one. Call it once, only after the caller has agreed to a time that check_availability returned on this call and that you offered, has given their name and has been asked for an email address. Never call it with a date or a time you chose yourself. Never call it again for an appointment that is already confirmed.',
      execution_message_description:
        'One short sentence telling the caller you are booking the appointment, such as "One moment while I book that." Never say it is booked or confirmed here, never say a date or a time as numbers, and do not repeat the name, the phone number or the email address.',
      timeout_ms: BOOKING_TOOL_TIMEOUT_MS.book_appointment,
      max_retry: 0,
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'The date of the appointment, as YYYY-MM-DD.' },
          time: { type: 'string', description: 'The start time exactly as check_availability returned it: HH:MM, 24-hour.' },
          name: {
            type: 'string',
            description:
              "The caller's full name, exactly as the caller said it when you asked for it. Never a name taken from an email address or from anything else. An empty string only when you asked for the name and the caller gave none.",
          },
          email: {
            type: 'string',
            description:
              "The email address the invitation goes to, as the caller spelled it and confirmed it. Ask for it before you call this tool. An empty string only when you asked and the caller has no email address or does not want to give one; never an address the caller did not say.",
          },
          phone: { type: 'string', description: 'A phone number for the appointment, only when the caller gave a whole number, confirmed it, and it is not the number they are calling from. An empty string when the number stayed unclear or you stopped asking for it: never a few digits.' },
          notes: { type: 'string', description: 'What the appointment is for, in a few words. Leave it out when the caller did not say.' },
        },
        required: ['date', 'time', 'name', 'email'],
      },
    },
    {
      ...common,
      name: 'send_invitation',
      url: urlOf('send_invitation'),
      description:
        'Sends the invitation for the appointment already confirmed on this call to an email address the caller gave or corrected after it was booked. Call it only once you have said the address back and the caller has said yes to it, and again for a corrected address after the caller has said yes to that one. Never use it before an appointment is confirmed, and never in the same turn as book_appointment: an address you have before booking goes to book_appointment, which sends the invitation itself.',
      // 4 Dec: "Sending the invitation to the email address you provided" was spoken as the tool was called, twice,
      // on calls the route then answered "nothing sent". What is said before the answer promises nothing.
      execution_message_description:
        'A few words asking the caller to hold on, such as "One moment, please." Never mention an invitation or an email here, and never say that anything is being sent or has been sent: you do not know yet whether it will be.',
      timeout_ms: BOOKING_TOOL_TIMEOUT_MS.send_invitation,
      max_retry: 1,
      parameters: {
        type: 'object',
        properties: { email: { type: 'string', description: 'The email address as the caller spelled it and confirmed it, written as an address: name@example.com.' } },
        required: ['email'],
      },
    },
  ];
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** D18: what an outbound call does on reaching a voicemail box (`createPhoneCall`). */
export type VoicemailAction = { action: 'hang_up' } | { action: 'leave_message'; text: string };

/** Our voicemail action as the platform's `voicemail_option`; `null` = no detection. */
export function voicemailOption(action: VoicemailAction | null): Retell.CallCreatePhoneCallParams.AgentOverride.Agent['voicemail_option'] {
  if (!action) return null;
  return action.action === 'hang_up' ? { action: { type: 'hangup' } } : { action: { type: 'static_text', text: action.text } };
}
