import { Injectable, Logger } from '@nestjs/common';
import { adminDb } from '@portal/db';
import type { AgentLanguage, AnalysisField, Brief } from '@portal/schemas';
import { isPhoneFieldName, transferTargets } from '@portal/schemas';
import { AppError } from '../../common/errors/app-error';
import { bookingBlock } from '../prompting/booking-rules';
import { languageBlock } from '../prompting/dialects';
import { runtimePrompt } from '../prompting/documents';
import { greetingWithNotice } from '../prompting/recording-notice';
import { redactTransferNumbers, transferRoutes } from '../prompting/staff-transfer';
import { transferFailVariables } from '../prompting/transfer-fail-message';
import {
  RetellGateway,
  clampDuration,
  denoisingModeFor,
  type AgentSpec,
  type LlmModel,
  type LlmSpec,
  type PostCallAnalysisField,
  type PostCallAnalysisModel,
  type TierStack,
  platformLanguages,
  providerOfVoiceId,
  sttModeFor,
  digitKeywordsFor,
  voiceModelFor,
} from '../retell';

/**
 * Projecting one `agent_versions` row onto Retell (§13.3 step 6, §13.6).
 *
 * Postgres is the source of truth and every Retell object is a projection of it
 * (architecture §8): nothing here reads Retell to decide product behaviour, only to find
 * out which version number to edit. The gateway is still the only thing that imports the
 * SDK — this file speaks in `LlmSpec` and `AgentSpec`.
 *
 * Both entry points are idempotent, because both are reached from a retried job:
 *   `syncDraft`   make the Retell draft match this version, creating objects if needed
 *   `publish`     publish that draft; a version Retell has already published is a no-op
 */
@Injectable()
export class AgentRetellService {
  private readonly log = new Logger(AgentRetellService.name);

  constructor(private readonly retell: RetellGateway) {}

  /**
   * Ensures the agent has Retell objects and that its *draft* version carries this
   * prompt. Returns the ids and the Retell version number the draft now occupies.
   *
   * The dance comes straight from ADR 0003 §7: a published Retell version is immutable
   * (`update-agent` answers 422), so when the latest version is published a new draft has
   * to be branched from it first. Doing it in that order means a publish never needs
   * `update-phone-number` — numbers are bound to `latest_published` once, at provisioning.
   */
  async syncDraft(input: RetellSyncInput): Promise<RetellSyncResult> {
    if (!input.stack) {
      // Belt and braces for a JavaScript caller: the type already forbids it.
      throw new AppError(
        'NOT_CONFIGURED',
        'The agent stack is not configured; nothing was sent to the voice platform.',
      );
    }
    const voice = await this.voiceFacts(input.voiceId ?? input.stack.default_voice_id);
    const llmSpec = this.llmSpec(input, voice.gender);
    const voiceProvider = voice.provider;
    let llmId = input.retellLlmId;
    let created = false;

    if (!llmId) {
      const llm = await this.retell.createLlm(llmSpec);
      llmId = llm.llm_id;
      created = true;
      this.log.log(`agent ${input.agentId}: created Retell LLM ${llmId}`);
    }

    if (!input.retellAgentId) {
      // No agent yet, so no published version can be holding the LLM: it is editable.
      // (Reachable when a previous sync created the LLM and then died.)
      if (!created) await this.retell.updateLlm(llmId, llmSpec);
      // `create-agent` makes version 0, unpublished, already carrying this content
      // (ADR 0003 §7). There is nothing left to update.
      const agent = await this.retell.createAgent(this.agentSpec(input, llmId, voiceProvider));
      this.log.log(
        `agent ${input.agentId}: created Retell agent ${agent.agent_id} (v${agent.version ?? 0})`,
      );
      return { llmId, agentId: agent.agent_id, draftVersion: agent.version ?? 0, created: true };
    }

    const agentId = input.retellAgentId;

    // Which Retell version are we allowed to edit? `get-agent` with no version returns the
    // latest one, which is the only one that can be a draft.
    const latest = await this.retell.getAgent(agentId);
    let draftVersion = latest.version ?? 0;

    if (latest.is_published) {
      const branched = await this.retell.createAgentVersion(agentId, draftVersion);
      draftVersion = branched.version ?? draftVersion + 1;
      this.log.log(
        `agent ${input.agentId}: branched Retell draft v${draftVersion} from the published v${latest.version}`,
      );
    }

    // **Order matters, and it is the order ADR 0003 §7 wrote down**:
    // `create-agent-version` → `update-retell-llm` → `update-agent`.
    //
    // The LLM is versioned *with* the agent (`response_engine.version`), so while the
    // latest agent version is published, so is the LLM version it points at, and
    // `update-retell-llm` answers **400 "Cannot update published LLM"**. Branching first
    // is what bumps `response_engine.version` and hands us an editable LLM again.
    //
    // This used to run first, which meant every republish of an already-published agent
    // failed — the whole edit-and-publish-again flow, not an edge case. `FakeRetellGateway`
    // models the agent's version immutability but not the LLM's, so nothing caught it
    // until the payload was sent to the real API
    // (`scripts/d5-retell-verify.ts`, fixtures `d5-*.json`).
    if (!created) await this.retell.updateLlm(llmId, llmSpec);
    await this.retell.updateAgent(agentId, this.agentSpec(input, llmId, voiceProvider));

    return { llmId, agentId, draftVersion, created };
  }

  /**
   * Publishes one Retell draft version. Idempotent: Retell refuses to publish a version
   * that is already published, and "it is already what we wanted" is a success, not a
   * failure — a retried publish job must not end with a red job and a live agent.
   */
  async publish(retellAgentId: string, version: number, title: string): Promise<void> {
    try {
      await this.retell.publishAgent(retellAgentId, version, title.slice(0, 60));
    } catch (error) {
      if (await this.alreadyPublished(retellAgentId, version)) {
        this.log.log(`agent ${retellAgentId} v${version} was already published; treating as done`);
        return;
      }
      throw error;
    }
  }

  /** Destroys the Retell objects behind a deleted agent. Never throws — see the caller. */
  async destroy(input: {
    retellAgentId: string | null;
    retellLlmId: string | null;
  }): Promise<string[]> {
    const failures: string[] = [];
    if (input.retellAgentId) {
      await this.retell.deleteAgent(input.retellAgentId).catch((error: unknown) => {
        failures.push(`agent ${input.retellAgentId}: ${message(error)}`);
      });
    }
    if (input.retellLlmId) {
      await this.retell.deleteLlm(input.retellLlmId).catch((error: unknown) => {
        failures.push(`llm ${input.retellLlmId}: ${message(error)}`);
      });
    }
    return failures;
  }

  private async alreadyPublished(retellAgentId: string, version: number): Promise<boolean> {
    try {
      const agent = await this.retell.getAgent(retellAgentId, version);
      return Boolean(agent.is_published);
    } catch {
      return false;
    }
  }

  private llmSpec(input: RetellSyncInput, voiceGender: string | null): LlmSpec {
    return {
      // Script, then the W2 documents verbatim, then the §9.4 block — the documents live
      // in the brief and are appended here, never stored in the prompt (ADR 0023). Belt
      // and braces on the guardrails: the stored prompt already carries them, and applying
      // them again is a no-op, so a row written by an older build still reaches Retell
      // with the platform rules attached.
      //
      // Transfer numbers are redacted from what the model reads and says — the script and
      // the greeting — and kept only as the transfer tools' destinations (BUG-005).
      //
      // An Arabic agent also gets its dialect, the live voice's gender and how to say a
      // number, in code like the rest of this tail (ADR 0027, `dialects.ts`).
      //
      // The version's Closing field is the goodbye, whatever line the script still holds
      // (`closing-line.ts`, 4 Dec).
      prompt: runtimePrompt(
        input.promptText,
        input.brief,
        input.guardrails,
        languageBlock(input.primaryLanguage, voiceGender),
        input.booking ? bookingBlock() : null,
        input.closing === null ? null : redactTransferNumbers(input.closing, transferTargets(input.brief)),
      ),
      //
      // A recording agent says so first (QA-081): the notice is put in front of the
      // greeting here, at every sync, and never stored — `recording-notice.ts`.
      beginMessage: greetingWithNotice(
        input.greeting === null ? null : redactTransferNumbers(input.greeting, transferTargets(input.brief)),
        input.recordingNotice,
      ),
      // `agent_stack_configs` is data, so its model id is a string here and a union in the
      // SDK. Retell rejects an id it does not know, which is the check that matters — a
      // typo in SA6 fails at the gateway with a clear message rather than at compile time.
      model: input.stack.model as LlmModel,
      knowledgeBaseIds: input.retellKbId ? [input.retellKbId] : undefined,
      defaultDynamicVariables: this.dynamicVariables(input),
      transfers: transferRoutes(input.brief),
      booking: input.booking,
    };
  }

  /**
   * The chosen voice's provider and gender, from the catalogue (`voices`, a global table);
   * the provider falls back to the id prefix. A catalogue that cannot be read never fails
   * a sync over it — the gender is then unknown and the language block says nothing.
   */
  private async voiceFacts(voiceId: string): Promise<{ provider: string | null; gender: string | null }> {
    try {
      const row = await adminDb.voice.findUnique({
        where: { retellVoiceId: voiceId },
        select: { provider: true, gender: true },
      });
      if (row) return { provider: row.provider || providerOfVoiceId(voiceId), gender: row.gender };
    } catch {
      /* fall through to the prefix */
    }
    return { provider: providerOfVoiceId(voiceId), gender: null };
  }

  private agentSpec(
    input: RetellSyncInput,
    llmId: string,
    voiceProvider: string | null,
  ): AgentSpec {
    // W3: no voice picked means the tier's default voice — a row in SA6, never a constant.
    const voiceId = input.voiceId ?? input.stack.default_voice_id;
    return {
      name: input.agentName,
      llmId,
      voiceId,
      // The tier's TTS model only fits voices of its own provider; any other voice runs
      // on its provider's default model rather than failing the sync with a 400.
      voiceModel: voiceModelFor(voiceProvider, input.stack.voice_model),
      // W3 offers both; they are stored on the version and were never sent, so the
      // customer's choice had no effect on the call. Null means "leave Retell's default".
      voiceSpeed: input.voiceSpeed ?? undefined,
      voiceTemperature: input.voiceTemperature ?? undefined,
      // W3 reads "if ≥ 1 also-speaks → Retell language: multi", and `multi` turns out
      // **not** to mean "the languages this agent speaks". Retell expands it to a fixed
      // ten — en-US, es-ES, fr-FR, de-DE, hi-IN, ru-RU, pt-PT, ja-JP, it-IT, nl-NL — which
      // does not contain fr-CA. A Quebec customer picking fr-CA plus English therefore got
      // an agent that could not speak their *primary* language, and picked up nine they
      // never asked for. Captured in `test/fixtures/retell/api/d5-create-agent.json`.
      //
      // The explicit array is the same call the D2 spike made and Retell stores it
      // verbatim (`create-agent.json`: `["en-US","fr-CA"]`), so this is what the W3 screen
      // actually promises. The scalar stays for the single-language case. ADR 0003 §6 is
      // the decision that overrides §W3's literal `multi` (reviewed again 21 Sep 2026);
      // if the spec owner wants the literal reading, this branch, the "what W3 promises"
      // tests and that ADR note change together.
      //
      // Our locales are mapped to the platform's on the way out (`ar-AE` → `ar-SA`,
      // ADR 0027), which can make two of them one.
      language: platformLanguages(input.primaryLanguage, input.languages),
      maxCallDurationMs: this.maxDurationMs(input),
      postCallAnalysis: toRetellAnalysisFields(input.analysisFields),
      postCallAnalysisModel: input.stack.post_call_analysis_model as
        PostCallAnalysisModel | undefined,
      // The version's add-ons (QA-079), already cleared by the caller for a workspace
      // whose plan no longer includes them (`runtimeAddOns`).
      denoisingMode: denoisingModeFor(input.denoise, input.stack.denoising_mode),
      piiRemoval: input.piiRemoval,
      // Arabic always transcribes `accurate`, whatever the tier says (ADR 0027).
      sttMode: sttModeFor(input.primaryLanguage, input.stack.stt_mode),
      // Phone numbers are dictated digit by digit; bias the transcriber to the digit words.
      boostedKeywords: digitKeywordsFor(input.primaryLanguage, input.languages),
      timezone: input.timezone,
      // The version's recording switch and the workspace's retention (ADR 0035).
      recording: input.recording,
      retentionDays: input.retentionDays,
    };
  }

  /**
   * The agent's own ceiling, never above the plan's. This is the *agent* limit; the §13.9
   * inbound path lowers it again per call from the wallet, which is a different number and
   * a different place (ADR 0011 §1). The plan ceiling is the tier's
   * `max_call_duration_ms` from `agent_stack_configs` — configuration, not a constant.
   */
  private maxDurationMs(input: RetellSyncInput): number {
    return clampDuration(
      Math.min(input.maxCallDurationS * 1_000, input.stack.max_call_duration_ms),
    );
  }

  /**
   * §9.7 defaults. Every channel we mint or answer sends all seven per call (ADR 0038,
   * `callVariables`), so these are only what a call let through by a fail-open (§13.9
   * Redis down, ADR 0011 §2) sees. They exist so no `{{variable}}` is ever read out as
   * literal braces; the hours placeholders are the neutral "open, time unknown".
   */
  private dynamicVariables(input: RetellSyncInput): Record<string, string> {
    const variables: Record<string, string> = {
      business_name: input.businessName,
      agent_name: input.brief.agent_name?.trim() || input.agentName,
      caller_number: '',
      primary_language: input.primaryLanguage,
      business_open: 'true',
      next_open_time: '',
      current_time: '',
      // QA-083: always present, so the transfer rule's `{{transfer_fail_message}}` is never
      // left as literal braces; empty = no message (a browser test, a number without one).
      ...transferFailVariables(null),
    };
    transferTargets(input.brief).forEach((number, index) => {
      variables[`transfer_number_${index + 1}`] = number;
    });
    return variables;
  }
}

export interface RetellSyncInput {
  /** Our agent id, for logs only. */
  agentId: string;
  agentName: string;
  retellAgentId: string | null;
  retellLlmId: string | null;
  retellKbId: string | null;
  promptText: string;
  greeting: string | null;
  /** The version's Closing field: the goodbye line, appended to the prompt at sync. */
  closing: string | null;
  brief: Brief;
  analysisFields: AnalysisField[];
  voiceId: string | null;
  voiceSpeed: number | null;
  voiceTemperature: number | null;
  primaryLanguage: AgentLanguage;
  languages: AgentLanguage[];
  maxCallDurationS: number;
  timezone: string;
  businessName: string;
  /**
   * The tier's stack from `agent_stack_configs` (admin SA6): model, default voice, plan
   * ceiling. **Required.** There is no compiled-in model or voice to fall back to — a
   * publish on an environment whose stack row is missing or malformed must fail loudly
   * (`NOT_CONFIGURED`) rather than quietly run a Premium customer on a guessed model
   * (CLAUDE.md, "never hard-code a price, rate, cap or model id"). Callers get it from
   * `AgentStackService.tierStack()` and refuse when that is null.
   */
  stack: TierStack;
  guardrails: string[];
  /** The version's `denoise` add-on, gate applied (QA-079). */
  denoise: boolean;
  /** The version's `pii_removal`, gate applied (QA-079). Always sent, so off clears it. */
  piiRemoval: boolean;
  /** Said before the greeting when the agent records (QA-081); null = nothing. */
  recordingNotice: string | null;
  /** The version's `recording_enabled` → the platform's data-storage setting (ADR 0035). */
  recording: boolean;
  /** `tenants.retention_days`, mirrored to the platform as its own backstop (ADR 0035). */
  retentionDays: number;
  /** The version's `booking_enabled`: adds the booking tools and their rules (ADR 0050). */
  booking: boolean;
}

export interface RetellSyncResult {
  llmId: string;
  agentId: string;
  /** The Retell version number the draft now occupies — what `publish` is called with. */
  draftVersion: number;
  created: boolean;
}

/**
 * Retell's `post_call_analysis_data`, built from the version's analysis schema (§9.8).
 *
 * It lives here rather than in `prompting/` for two reasons: it is a Retell projection,
 * and the D5 arrow runs `prompting` → `agents` → `retell`, so the SDK-derived type it
 * returns belongs on this side of it.
 *
 * The return type is `PostCallAnalysisField[]` — the SDK's own union — so the compiler
 * checks the shape. It used to be `Array<Record<string, unknown>>` cast through
 * `unknown` at the call site, which switched off the only check that would have caught
 * `choices: []`: Retell documents an enum field's choices as "must be non empty array",
 * and `analysisField` now makes that unrepresentable rather than merely unlikely.
 */
export function toRetellAnalysisFields(fields: AnalysisField[]): PostCallAnalysisField[] {
  return fields.map((field) => {
    if (field.type === 'enum') {
      return {
        type: 'enum',
        name: field.name,
        description: field.description,
        choices: field.enum,
      };
    }
    return {
      type: field.type === 'text' ? 'string' : field.type,
      name: field.name,
      description: field.type === 'text' ? describedTextField(field) : field.type === 'boolean' ? `${field.description} ${CALLER_SAID_RULE}` : field.description,
    };
  });
}

function describedTextField(field: AnalysisField): string {
  if (isPhoneFieldName(field.name)) return `${field.description} ${PHONE_FIELD_RULE} ${SAID_FIELD_RULE}`;
  if (isPersonNameField(field.name)) return `${field.description} ${NAME_FIELD_RULE} ${SAID_FIELD_RULE}`;
  return `${field.description} ${SAID_FIELD_RULE}`;
}

/** `caller_name`, `customer_name`, `full_name`, `name`; not `business_name`, `pet_name` or one part of a name (`first_name`). */
export function isPersonNameField(name: string): boolean {
  const words = name
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (!words.includes('name')) return false;
  return words.length === 1 || ['caller', 'customer', 'client', 'patient', 'guest', 'contact', 'full'].some((w) => words.includes(w));
}

/**
 * Appended to every captured phone field, whoever wrote its description (a template, the
 * generation model, a customer): the analysis must copy the caller's digits, not the
 * agent's read-back — on 26 Oct the read-back was the one with an invented digit.
 * `captured-phones.ts` checks the result against the transcript either way.
 */
export const PHONE_FIELD_RULE =
  "Copy the digits exactly as the caller said them, in their order, from the caller's own words and not from the agent's read-back. Never add, drop or change a digit, even when the number looks incomplete.";

/** 1 Dec, staging: the caller said "Priya Sharma" and the analysis kept "Sharma". */
export const NAME_FIELD_RULE =
  'Give the name in full as the caller said it, the first name and the last name when both were said, even when the agent repeated only part of it.';

/**
 * 1 Dec, staging: Region "Canada" from a 416 area code and Location "dental clinic" from the
 * kind of business, neither said by the caller. Appended to every captured text field.
 */
export const SAID_FIELD_RULE =
  'Fill this only with what the caller said about it in this call. If the caller did not say it, leave it empty: never work it out from a phone number, an area code, the kind of business or another answer, and never put a different kind of detail here.';

/**
 * 4 Dec, staging (call_994b671c40fccd56ce920002369): "Wants demo: Yes" from the agent's own
 * "the sales team will … arrange a demo"; the caller never mentioned one. Appended to every
 * captured yes/no field. Worded as a condition so a field that is not about the caller's
 * wishes ("the lead met the criteria") reads as before.
 */
export const CALLER_SAID_RULE =
  "When this asks what the caller wants, asked for, is interested in or agreed to, answer true only when the caller's own words in this call say so. Something only the agent said, offered or promised does not count, and a caller who did not object to it has not agreed to it.";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
