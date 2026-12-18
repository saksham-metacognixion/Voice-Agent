/* eslint-disable */
// GENERATED FILE — do not edit.
// Source: backend/api/src/openapi/manifest.ts joined with the controllers’ route metadata.
// Regenerate: pnpm --filter @portal/api openapi:generate   Verify: pnpm --filter @portal/api openapi:check
import { useMutation, useQuery } from '@tanstack/react-query';
import type { z } from 'zod';
import { acceptInviteResponse, acceptedJob, accountResponse, accountSessionsResponse, activateRequest, activationView, activeAlertsResponse, activeAnnouncementsResponse, adminAgentResponse, adminAgentsQuery, adminAuditEntry, adminAuditQuery, adminAutoTopupStatusResponse, adminBillingPurchase, adminBillingSummaryResponse, adminBreakageReport, adminCallFlagRequest, adminCallRefundRequest, adminCallResponse, adminCallerIdRequest, adminCallsQuery, adminCannedResponseRequest, adminCogsReport, adminConcurrencyAllowanceRequest, adminConcurrencyResponse, adminCreateTicketRequest, adminCreditAdjustRequest, adminCreditAdjustResponse, adminCustomerAuditEntry, adminCustomerAuditQuery, adminCustomerCurrencyRequest, adminCustomerDetail, adminCustomerIntegrationsResponse, adminCustomerSummary, adminCustomerUpdateRequest, adminCustomerWallet, adminCustomersQuery, adminDeferredReport, adminFailedTopup, adminFailedTopupsQuery, adminFeatureFlag, adminFlagsResponse, adminFunnelResponse, adminFxRefreshResponse, adminFxResponse, adminImpersonateRequest, adminIntegrationDeliveriesQuery, adminIntegrationDelivery, adminInviteStaffRequest, adminJobResponse, adminJobsQuery, adminKbResponse, adminKbsQuery, adminKillSwitch, adminKpisQuery, adminKpisResponse, adminKycDecisionRequest, adminKycResponse, adminMemberResponse, adminMemberUpdateRequest, adminNumberResponse, adminNumberResyncResponse, adminNumbersQuery, adminOverridesRequest, adminPricingDraftRequest, adminPricingDraftResponse, adminPricingPreviewResponse, adminPricingPublishRequest, adminPricingRollbackRequest, adminPricingVersion, adminPricingVersionDetail, adminProvisioningJob, adminProvisioningQuery, adminPurchaseDetail, adminPurchaseResponse, adminPurchaseReview, adminPurchaseReviewsQuery, adminPurchasesQuery, adminReconciliationRun, adminReconciliationRunRequest, adminReconciliationsQuery, adminRefundRequest, adminRetellCostsResponse, adminSearchQuery, adminSearchResponse, adminSetKillSwitchRequest, adminSettingsResponse, adminSettingsUpdateRequest, adminStaffLimitsRequest, adminStaffLimitsResponse, adminSystemHealthResponse, adminTenantStatusResponse, adminTestAlertResponse, adminTicketDetail, adminTicketMacroRequest, adminTicketMacroResponse, adminTicketMessageRequest, adminTicketSummary, adminTicketsQuery, adminTopupRetryResponse, adminUpdateStaffRequest, adminUpdateTicketRequest, adminUpsertFlagRequest, adminUserActionResponse, adminUserResponse, adminUsersQuery, adminWebhookEventDetail, adminWebhookEventResponse, adminWebhookEventsQuery, adminWebhookReplayResponse, advanceOnboardingRequest, agentDetail, agentDraftPatch, agentSummary, agentVersionDetail, agentVersionSummary, agentWidget, agentWidgetUpdate, agentsQuery, appointmentItem, appointmentsQuery, auditEntryResponse, auditLogQuery, autoTopup, autoTopupRequest, automationFailuresResponse, automationItem, automationsResponse, availabilityQuery, availabilityResponse, bookingSettingsInput, bookingSettingsResponse, briefFromAnswersRequest, briefFromAnswersResponse, buyNumberRequest, calendarDisconnectResponse, calendarListResponse, calendarOverview, callDetail, callPatch, callSummary, callbackCheck, callbackRequest, callbackResponse, callsBulkPatch, callsBulkResponse, callsQuery, cannedResponse, checkoutConfirmRequest, checkoutConfirmResponse, checkoutRequest, checkoutResponse, createAgentRequest, createFunnelRequest, createKnowledgeRequest, createKnowledgeSourceRequest, createLeadRequest, createStageRequest, createSupportTicketRequest, createWorkspaceRequest, creditLotResponse, deleteStageQuery, deleteWorkspaceRequest, deletedResponse, dismissAlertResponse, dismissOnboardingRequest, dncAddRequest, dncEntryResponse, dncQuery, duplicateAgentRequest, endSessionResponse, endedResponse, extractDocumentRequest, extractDocumentResponse, feedbackRequest, flagsResponse, forgetDevicesResponse, forwardingGuide, forwardingGuideQuery, funnelPlaybookResponse, funnelResponse, funnelTemplatesResponse, funnelsResponse, generateRequest, healthResponse, hubspotImportStatus, hubspotListsQuery, hubspotListsResponse, impersonationContext, impersonationResponse, importNumberRequest, integrationBackfillResponse, integrationBackfillStatus, integrationDisconnectResponse, integrationsOverview, inviteHintResponse, invitePreviewResponse, inviteRequest, inviteResponse, invoiceLinksResponse, invoiceResponse, invoicesQuery, jobResponse, knowledgeDeletedResponse, knowledgeQuery, knowledgeSourceResponse, knowledgeStatsQuery, knowledgeStatsResponse, kycDetails, leadDetail, leadDncRequest, leadHandoffRequest, leadMergeRequest, leadNoteRequest, leadTimelineItem, leadsBoardQuery, leadsBoardResponse, leadsBulkRequest, leadsBulkResponse, leadsPage, leadsQuery, ledgerEntryResponse, ledgerQuery, lintRequest, lintResult, memberResponse, mfaDisableResponse, moveLeadStageRequest, notificationSettingsResponse, notificationsResponse, notificationsSeenResponse, numberAccepted, outboundOverview, outboundSettings, paginated, paginationQuery, phoneNumberResponse, phonePlanRequest, phonePlanResponse, portalSessionRequest, portalSessionResponse, pricingQuery, pricingResponse, promptUpdate, publishRequest, publishResponse, readinessResponse, recordLeadConsentRequest, recordingResponse, rejectConsentSuggestionRequest, releasedResponse, removedResponse, reorderStagesRequest, retellCostInputs, revokedResponse, saveVersionResponse, selectCalendarRequest, selectVersionRequest, setAutomationRequest, signInMethodsResponse, sipVerifyRequest, staffActionRequest, staffMeResponse, staffMemberResponse, startHubSpotImportRequest, startZohoImportRequest, statsQuery, statsResponse, supportTicketMessageRequest, supportTicketResponse, supportTicketsQuery, templateSummary, termsAcceptRequest, termsStatus, testDecisionRequest, testDecisionResponse, testPhoneCallRequest, testPhoneCallResponse, testWebCallRequest, testWebCallResponse, transferOwnershipRequest, updateFunnelRequest, updateLeadRequest, updateMemberRequest, updateNotificationSettingsRequest, updateNumberRequest, updateStageRequest, updateWorkspaceRequest, verificationEmailResponse, voicePreviewRequest, voicePreviewResponse, voicesQuery, voicesResponse, walletResponse, widgetCallRequest, widgetCallResponse, widgetConfig, withdrawLeadConsentRequest, workspaceChecklist, workspaceDeletionRequest, workspaceMembershipSummary, workspaceResponse, zohoViewsResponse } from '@portal/schemas';
import type { ApiClient } from '../client';

const enc = encodeURIComponent;

/** Query string from a query object; undefined and null fields are left out. */
export function qs(query: Record<string, unknown> | undefined): string {
  if (!query) return '';
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    parts.push(`${enc(k)}=${enc(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

export interface QueryHookOptions {
  enabled?: boolean;
  staleTime?: number;
  /** How long an unobserved result is kept; `0` drops it when the last reader goes (a logged read, QA-055). */
  gcTime?: number;
  /** A function decides per result, e.g. stop polling a record that answered 404 (QA-071). */
  refetchInterval?: number | false | ((query: { state: { status: string } }) => number | false);
  /** Overrides the client’s default retry rule; `false` for a probe whose error is the answer. */
  retry?: boolean | number;
}

/** GET /activations/:id — One activation job. */
export function getActivation(api: ApiClient, params: { id: string }) {
  return api.get(`/activations/${enc(params.id)}`, activationView);
}

export function useGetActivation(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getActivation', params], queryFn: () => getActivation(api, params), ...options });
}

/** GET /admin/agents — Agents across workspaces. */
export function adminListAgents(api: ApiClient, query?: z.input<typeof adminAgentsQuery>) {
  return api.get(`/admin/agents${qs(query)}`, paginated(adminAgentResponse));
}

export function useAdminListAgents(api: ApiClient, query?: z.input<typeof adminAgentsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListAgents', query ?? null], queryFn: () => adminListAgents(api, query), ...options });
}

/** GET /admin/agents/:id — One agent with its customer and numbers. */
export function adminGetAgent(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/agents/${enc(params.id)}`, adminAgentResponse);
}

export function useAdminGetAgent(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetAgent', params], queryFn: () => adminGetAgent(api, params), ...options });
}

/** POST /admin/agents/:id/pause — Take the agent off every number (local state; the platform is not called) (staff: super_admin, ops, support). */
export function adminPauseAgent(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/agents/${enc(params.id)}/pause`, body, adminAgentResponse);
}

export function useAdminPauseAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminPauseAgent(api, vars.params, vars.body) });
}

/** POST /admin/agents/:id/resume — Put a paused, published agent back on the phone (staff: super_admin, ops, support). */
export function adminResumeAgent(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/agents/${enc(params.id)}/resume`, body, adminAgentResponse);
}

export function useAdminResumeAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminResumeAgent(api, vars.params, vars.body) });
}

/** GET /admin/audit — SA14 — the staff audit log, newest first — admin §10. */
export function adminAudit(api: ApiClient, query?: z.input<typeof adminAuditQuery>) {
  return api.get(`/admin/audit${qs(query)}`, paginated(adminAuditEntry));
}

export function useAdminAudit(api: ApiClient, query?: z.input<typeof adminAuditQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminAudit', query ?? null], queryFn: () => adminAudit(api, query), ...options });
}

/** GET /admin/billing/summary — SA9 — sales, refunds, failed top-ups and packs sold for a range, with a per-day series — admin §4 SA9. */
export function adminBillingSummary(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/billing/summary${qs(query)}`, adminBillingSummaryResponse);
}

export function useAdminBillingSummary(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminBillingSummary', query ?? null], queryFn: () => adminBillingSummary(api, query), ...options });
}

/** GET /admin/calls — SA8 — calls across workspaces — admin §4 SA8. */
export function adminListCalls(api: ApiClient, query?: z.input<typeof adminCallsQuery>) {
  return api.get(`/admin/calls${qs(query)}`, paginated(adminCallResponse));
}

export function useAdminListCalls(api: ApiClient, query?: z.input<typeof adminCallsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListCalls', query ?? null], queryFn: () => adminListCalls(api, query), ...options });
}

/** GET /admin/calls/:id — One call with its customer and platform cost. */
export function adminGetCall(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/calls/${enc(params.id)}`, adminCallResponse);
}

export function useAdminGetCall(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetCall', params], queryFn: () => adminGetCall(api, params), ...options });
}

/** POST /admin/calls/:id/flag — Flag a call for a second look, with a note, or clear the flag (staff: super_admin, ops, support) — admin §9. */
export function adminFlagCall(api: ApiClient, params: { id: string }, body: z.input<typeof adminCallFlagRequest>) {
  return api.post(`/admin/calls/${enc(params.id)}/flag`, body, adminCallResponse);
}

export function useAdminFlagCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCallFlagRequest> }) => adminFlagCall(api, vars.params, vars.body) });
}

/** POST /admin/calls/:id/refund — Give back what the call cost (both legs of a transfer), once per call — the SA4 refund_call macro’s path and key (staff: super_admin, ops, finance, support) — admin §9. */
export function adminRefundCall(api: ApiClient, params: { id: string }, body: z.input<typeof adminCallRefundRequest>) {
  return api.post(`/admin/calls/${enc(params.id)}/refund`, body, adminCreditAdjustResponse);
}

export function useAdminRefundCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCallRefundRequest> }) => adminRefundCall(api, vars.params, vars.body) });
}

/** GET /admin/canned-responses — SA4 — the canned responses, by title — admin §4 SA4. */
export function adminListCannedResponses(api: ApiClient) {
  return api.get(`/admin/canned-responses`, cannedResponse.array());
}

export function useAdminListCannedResponses(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListCannedResponses'], queryFn: () => adminListCannedResponses(api), ...options });
}

/** POST /admin/canned-responses — SA4 — add a canned response (staff: super_admin, ops, support) — admin §4 SA4. */
export function adminCreateCannedResponse(api: ApiClient, body: z.input<typeof adminCannedResponseRequest>) {
  return api.post(`/admin/canned-responses`, body, cannedResponse);
}

export function useAdminCreateCannedResponse(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminCannedResponseRequest> }) => adminCreateCannedResponse(api, vars.body) });
}

/** DELETE /admin/canned-responses/:id — SA4 — remove a canned response (staff: super_admin, ops, support) — admin §4 SA4. */
export function adminDeleteCannedResponse(api: ApiClient, params: { id: string }) {
  return api.del(`/admin/canned-responses/${enc(params.id)}`, deletedResponse);
}

export function useAdminDeleteCannedResponse(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => adminDeleteCannedResponse(api, vars.params) });
}

/** GET /admin/concurrency — SA7 — live calls per workspace against plan caps and the platform allowance — admin §4 SA7, §14.3. */
export function adminConcurrency(api: ApiClient) {
  return api.get(`/admin/concurrency`, adminConcurrencyResponse);
}

export function useAdminConcurrency(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminConcurrency'], queryFn: () => adminConcurrency(api), ...options });
}

/** PUT /admin/concurrency/allowance — Set the voice platform’s concurrent-call allowance (null = not monitored); answers the concurrency view (staff: super_admin, ops) — admin §9. */
export function adminSetConcurrencyAllowance(api: ApiClient, body: z.input<typeof adminConcurrencyAllowanceRequest>) {
  return api.put(`/admin/concurrency/allowance`, body, adminConcurrencyResponse);
}

export function useAdminSetConcurrencyAllowance(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminConcurrencyAllowanceRequest> }) => adminSetConcurrencyAllowance(api, vars.body) });
}

/** GET /admin/customers — SA2 — customers with status, balance, usage and owner — admin §4 SA2. */
export function adminListCustomers(api: ApiClient, query?: z.input<typeof adminCustomersQuery>) {
  return api.get(`/admin/customers${qs(query)}`, paginated(adminCustomerSummary));
}

export function useAdminListCustomers(api: ApiClient, query?: z.input<typeof adminCustomersQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListCustomers', query ?? null], queryFn: () => adminListCustomers(api, query), ...options });
}

/** GET /admin/customers/:id — SA2 — the customer 360 header and overview. */
export function adminGetCustomer(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/customers/${enc(params.id)}`, adminCustomerDetail);
}

export function useAdminGetCustomer(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetCustomer', params], queryFn: () => adminGetCustomer(api, params), ...options });
}

/** PATCH /admin/customers/:id — Edit the workspace profile — name, country, timezone, website — with a reason (staff: super_admin, ops, support) — admin §9. */
export function adminUpdateCustomer(api: ApiClient, params: { id: string }, body: z.input<typeof adminCustomerUpdateRequest>) {
  return api.patch(`/admin/customers/${enc(params.id)}`, body, adminCustomerDetail);
}

export function useAdminUpdateCustomer(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCustomerUpdateRequest> }) => adminUpdateCustomer(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/agents — SA2 Agents tab. */
export function adminCustomerAgents(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/agents${qs(query)}`, paginated(adminAgentResponse));
}

export function useAdminCustomerAgents(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerAgents', params, query ?? null], queryFn: () => adminCustomerAgents(api, params, query), ...options });
}

/** GET /admin/customers/:id/audit — SA2 Audit tab: the workspace’s own audit_log. */
export function adminCustomerAudit(api: ApiClient, params: { id: string }, query?: z.input<typeof adminCustomerAuditQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/audit${qs(query)}`, paginated(adminCustomerAuditEntry));
}

export function useAdminCustomerAudit(api: ApiClient, params: { id: string }, query?: z.input<typeof adminCustomerAuditQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerAudit', params, query ?? null], queryFn: () => adminCustomerAudit(api, params, query), ...options });
}

/** POST /admin/customers/:id/auto-topup/disable — Switch the workspace’s auto top-up off (the customer can turn it back on) (staff: super_admin, ops, finance, support) — admin §4 SA9, §5.4. */
export function adminDisableAutoTopup(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/auto-topup/disable`, body, adminAutoTopupStatusResponse);
}

export function useAdminDisableAutoTopup(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminDisableAutoTopup(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/calls — SA2 Calls tab. */
export function adminCustomerCalls(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/calls${qs(query)}`, paginated(adminCallResponse));
}

export function useAdminCustomerCalls(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerCalls', params, query ?? null], queryFn: () => adminCustomerCalls(api, params, query), ...options });
}

/** POST /admin/customers/:id/credits/adjust — Add or remove credits: a ledger row plus a credit_adjustments record, under the role’s limits (staff: super_admin, ops, finance, support) — admin §4 SA2, §7.3. */
export function adminAdjustCredits(api: ApiClient, params: { id: string }, body: z.input<typeof adminCreditAdjustRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/credits/adjust`, body, adminCreditAdjustResponse);
}

export function useAdminAdjustCredits(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCreditAdjustRequest> }) => adminAdjustCredits(api, vars.params, vars.body) });
}

/** PUT /admin/customers/:id/currency — Change the workspace currency (USD or CAD); the only change possible after the first purchase. Switches auto top-up off (staff: super_admin, ops, finance) — §5.5; ADR 0049. */
export function adminSetCustomerCurrency(api: ApiClient, params: { id: string }, body: z.input<typeof adminCustomerCurrencyRequest>) {
  return api.put(`/admin/customers/${enc(params.id)}/currency`, body, adminCustomerDetail);
}

export function useAdminSetCustomerCurrency(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCustomerCurrencyRequest> }) => adminSetCustomerCurrency(api, vars.params, vars.body) });
}

/** POST /admin/customers/:id/impersonate — Start a read-only view-as session; answers the portal link (staff: super_admin, ops, finance, support) — admin §7.4. */
export function adminImpersonate(api: ApiClient, params: { id: string }, body: z.input<typeof adminImpersonateRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/impersonate`, body, impersonationResponse);
}

export function useAdminImpersonate(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminImpersonateRequest> }) => adminImpersonate(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/integration-deliveries — SA2 Integrations tab: each send to another product, newest first, with what a failed try met. */
export function adminCustomerIntegrationDeliveries(api: ApiClient, params: { id: string }, query?: z.input<typeof adminIntegrationDeliveriesQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/integration-deliveries${qs(query)}`, paginated(adminIntegrationDelivery));
}

export function useAdminCustomerIntegrationDeliveries(api: ApiClient, params: { id: string }, query?: z.input<typeof adminIntegrationDeliveriesQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerIntegrationDeliveries', params, query ?? null], queryFn: () => adminCustomerIntegrationDeliveries(api, params, query), ...options });
}

/** GET /admin/customers/:id/integrations — SA2 Integrations tab: the workspace’s connections to other products and its switched automations. */
export function adminCustomerIntegrations(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/customers/${enc(params.id)}/integrations`, adminCustomerIntegrationsResponse);
}

export function useAdminCustomerIntegrations(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerIntegrations', params], queryFn: () => adminCustomerIntegrations(api, params), ...options });
}

/** GET /admin/customers/:id/jobs — SA2 — this workspace’s jobs. */
export function adminCustomerJobs(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/jobs${qs(query)}`, paginated(adminJobResponse));
}

export function useAdminCustomerJobs(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerJobs', params, query ?? null], queryFn: () => adminCustomerJobs(api, params, query), ...options });
}

/** GET /admin/customers/:id/kyc — D18 — the business verification the customer submitted for outbound calling — ADR 0031 §1. */
export function adminGetKyc(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/customers/${enc(params.id)}/kyc`, adminKycResponse);
}

export function useAdminGetKyc(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetKyc', params], queryFn: () => adminGetKyc(api, params), ...options });
}

/** POST /admin/customers/:id/kyc — D18 — approve, reject or withdraw the business verification (compliance) (staff: super_admin, ops) — ADR 0031 §1. */
export function adminDecideKyc(api: ApiClient, params: { id: string }, body: z.input<typeof adminKycDecisionRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/kyc`, body, adminKycResponse);
}

export function useAdminDecideKyc(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminKycDecisionRequest> }) => adminDecideKyc(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/members — SA2 Members tab. */
export function adminCustomerMembers(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/customers/${enc(params.id)}/members`, adminMemberResponse.array());
}

export function useAdminCustomerMembers(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerMembers', params], queryFn: () => adminCustomerMembers(api, params), ...options });
}

/** DELETE /admin/customers/:id/members/:mid — Remove a member from the workspace, with a reason; never the owner (staff: super_admin, ops, support) — admin §9. */
export function adminRemoveMember(api: ApiClient, params: { id: string; mid: string }, body: z.input<typeof staffActionRequest>) {
  return api.del(`/admin/customers/${enc(params.id)}/members/${enc(params.mid)}`, removedResponse, { body });
}

export function useAdminRemoveMember(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; mid: string }; body: z.input<typeof staffActionRequest> }) => adminRemoveMember(api, vars.params, vars.body) });
}

/** PATCH /admin/customers/:id/members/:mid — Change a member’s role (admin, editor, viewer); never the owner’s (staff: super_admin, ops, support) — admin §9. */
export function adminUpdateMember(api: ApiClient, params: { id: string; mid: string }, body: z.input<typeof adminMemberUpdateRequest>) {
  return api.patch(`/admin/customers/${enc(params.id)}/members/${enc(params.mid)}`, body, adminMemberResponse);
}

export function useAdminUpdateMember(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; mid: string }; body: z.input<typeof adminMemberUpdateRequest> }) => adminUpdateMember(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/numbers — SA2 Numbers tab. */
export function adminCustomerNumbers(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/numbers${qs(query)}`, paginated(adminNumberResponse));
}

export function useAdminCustomerNumbers(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerNumbers', params, query ?? null], queryFn: () => adminCustomerNumbers(api, params, query), ...options });
}

/** PUT /admin/customers/:id/overrides — Set the per-customer caps (concurrency, KB allowance, agents, numbers); null falls back to the plan (staff: super_admin, ops, finance) — admin §4 SA2, §5.3, §9. */
export function adminSetOverrides(api: ApiClient, params: { id: string }, body: z.input<typeof adminOverridesRequest>) {
  return api.put(`/admin/customers/${enc(params.id)}/overrides`, body, adminCustomerDetail);
}

export function useAdminSetOverrides(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminOverridesRequest> }) => adminSetOverrides(api, vars.params, vars.body) });
}

/** POST /admin/customers/:id/pause — Pause the workspace (every number declines, generation and publish refuse) (staff: super_admin, ops, support) — admin §4 SA2. */
export function adminPauseCustomer(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/pause`, body, adminTenantStatusResponse);
}

export function useAdminPauseCustomer(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminPauseCustomer(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/purchases — SA2 Purchases tab. */
export function adminCustomerPurchases(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/purchases${qs(query)}`, paginated(adminPurchaseResponse));
}

export function useAdminCustomerPurchases(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerPurchases', params, query ?? null], queryFn: () => adminCustomerPurchases(api, params, query), ...options });
}

/** POST /admin/customers/:id/resume — Resume a paused workspace (staff: super_admin, ops, support). */
export function adminResumeCustomer(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/customers/${enc(params.id)}/resume`, body, adminTenantStatusResponse);
}

export function useAdminResumeCustomer(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminResumeCustomer(api, vars.params, vars.body) });
}

/** GET /admin/customers/:id/wallet — SA2 Wallet tab: balance, lots, ledger page, staff adjustments. */
export function adminGetCustomerWallet(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/wallet${qs(query)}`, adminCustomerWallet);
}

export function useAdminGetCustomerWallet(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetCustomerWallet', params, query ?? null], queryFn: () => adminGetCustomerWallet(api, params, query), ...options });
}

/** GET /admin/customers/:id/webhook-events — SA2 — webhook events that name this workspace. */
export function adminCustomerWebhookEvents(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>) {
  return api.get(`/admin/customers/${enc(params.id)}/webhook-events${qs(query)}`, paginated(adminWebhookEventResponse));
}

export function useAdminCustomerWebhookEvents(api: ApiClient, params: { id: string }, query?: z.input<typeof paginationQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminCustomerWebhookEvents', params, query ?? null], queryFn: () => adminCustomerWebhookEvents(api, params, query), ...options });
}

/** GET /admin/flags — SA12 — feature flags and kill switches with who set them — admin §5.3. */
export function adminListFlags(api: ApiClient) {
  return api.get(`/admin/flags`, adminFlagsResponse);
}

export function useAdminListFlags(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListFlags'], queryFn: () => adminListFlags(api), ...options });
}

/** DELETE /admin/flags/:key — Remove a feature flag (with a reason code) (staff: super_admin, ops). */
export function adminDeleteFlag(api: ApiClient, params: { key: string }, body: z.input<typeof staffActionRequest>) {
  return api.del(`/admin/flags/${enc(params.key)}`, deletedResponse, { body });
}

export function useAdminDeleteFlag(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { key: string }; body: z.input<typeof staffActionRequest> }) => adminDeleteFlag(api, vars.params, vars.body) });
}

/** PUT /admin/flags/:key — Create or change a feature flag (staff: super_admin, ops). */
export function adminUpsertFlag(api: ApiClient, params: { key: string }, body: z.input<typeof adminUpsertFlagRequest>) {
  return api.put(`/admin/flags/${enc(params.key)}`, body, adminFeatureFlag);
}

export function useAdminUpsertFlag(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { key: string }; body: z.input<typeof adminUpsertFlagRequest> }) => adminUpsertFlag(api, vars.params, vars.body) });
}

/** GET /admin/impersonations — Open view-as sessions, every staff member. */
export function adminListImpersonations(api: ApiClient) {
  return api.get(`/admin/impersonations`, impersonationResponse.array());
}

export function useAdminListImpersonations(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListImpersonations'], queryFn: () => adminListImpersonations(api), ...options });
}

/** DELETE /admin/impersonations/:id — End a view-as session from the console (staff: super_admin, ops, finance, support). */
export function adminEndImpersonation(api: ApiClient, params: { id: string }) {
  return api.del(`/admin/impersonations/${enc(params.id)}`, endedResponse);
}

export function useAdminEndImpersonation(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => adminEndImpersonation(api, vars.params) });
}

/** POST /admin/impersonations/:id/open — A fresh portal link for one’s own open view-as session (the banner’s "Open portal") (staff: super_admin, ops, finance, support) — admin §7.4. */
export function adminOpenImpersonation(api: ApiClient, params: { id: string }) {
  return api.post(`/admin/impersonations/${enc(params.id)}/open`, {}, impersonationResponse);
}

export function useAdminOpenImpersonation(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => adminOpenImpersonation(api, vars.params) });
}

/** GET /admin/jobs — SA12 — jobs with their queue state — admin §4 SA12. */
export function adminListJobs(api: ApiClient, query?: z.input<typeof adminJobsQuery>) {
  return api.get(`/admin/jobs${qs(query)}`, paginated(adminJobResponse));
}

export function useAdminListJobs(api: ApiClient, query?: z.input<typeof adminJobsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListJobs', query ?? null], queryFn: () => adminListJobs(api, query), ...options });
}

/** GET /admin/jobs/:id — One job with its full step ledger. */
export function adminGetJob(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/jobs/${enc(params.id)}`, adminJobResponse);
}

export function useAdminGetJob(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetJob', params], queryFn: () => adminGetJob(api, params), ...options });
}

/** POST /admin/jobs/:id/discard — Write a job off and drop it from the queue (staff: super_admin, ops). */
export function adminDiscardJob(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/jobs/${enc(params.id)}/discard`, body, adminJobResponse);
}

export function useAdminDiscardJob(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminDiscardJob(api, vars.params, vars.body) });
}

/** POST /admin/jobs/:id/retry — Re-enqueue a failed job with the payload it was created with (staff: super_admin, ops). */
export function adminRetryJob(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/jobs/${enc(params.id)}/retry`, body, adminJobResponse);
}

export function useAdminRetryJob(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminRetryJob(api, vars.params, vars.body) });
}

/** GET /admin/kbs — Every agent with knowledge, across workspaces, with its sources by state — admin §9. */
export function adminListKbs(api: ApiClient, query?: z.input<typeof adminKbsQuery>) {
  return api.get(`/admin/kbs${qs(query)}`, paginated(adminKbResponse));
}

export function useAdminListKbs(api: ApiClient, query?: z.input<typeof adminKbsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListKbs', query ?? null], queryFn: () => adminListKbs(api, query), ...options });
}

/** PUT /admin/kill-switches/:key — Flip one of the four kill switches (reject_inbound is republished to the hot path at once) (staff: super_admin, ops) — §13.9. */
export function adminSetKillSwitch(api: ApiClient, params: { key: string }, body: z.input<typeof adminSetKillSwitchRequest>) {
  return api.put(`/admin/kill-switches/${enc(params.key)}`, body, adminKillSwitch);
}

export function useAdminSetKillSwitch(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { key: string }; body: z.input<typeof adminSetKillSwitchRequest> }) => adminSetKillSwitch(api, vars.params, vars.body) });
}

/** GET /admin/kpis — SA1 — platform KPIs for a range — admin §4 SA1, Appendix A. */
export function adminKpis(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/kpis${qs(query)}`, adminKpisResponse);
}

export function useAdminKpis(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminKpis', query ?? null], queryFn: () => adminKpis(api, query), ...options });
}

/** GET /admin/kpis/funnel — SA1 — sign-up → live funnel for the cohort created in range — admin §4 SA1. */
export function adminFunnel(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/kpis/funnel${qs(query)}`, adminFunnelResponse);
}

export function useAdminFunnel(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminFunnel', query ?? null], queryFn: () => adminFunnel(api, query), ...options });
}

/** GET /admin/me — The signed-in staff member, role, limits and open view-as sessions — admin §2. */
export function adminMe(api: ApiClient) {
  return api.get(`/admin/me`, staffMeResponse);
}

export function useAdminMe(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminMe'], queryFn: () => adminMe(api), ...options });
}

/** GET /admin/numbers — SA7 — phone numbers across workspaces — admin §4 SA7. */
export function adminListNumbers(api: ApiClient, query?: z.input<typeof adminNumbersQuery>) {
  return api.get(`/admin/numbers${qs(query)}`, paginated(adminNumberResponse));
}

export function useAdminListNumbers(api: ApiClient, query?: z.input<typeof adminNumbersQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListNumbers', query ?? null], queryFn: () => adminListNumbers(api, query), ...options });
}

/** GET /admin/numbers/:id — One number with its customer and agent. */
export function adminGetNumber(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/numbers/${enc(params.id)}`, adminNumberResponse);
}

export function useAdminGetNumber(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetNumber', params], queryFn: () => adminGetNumber(api, params), ...options });
}

/** POST /admin/numbers/:id/caller-id — D18 — verify a number as an outbound caller ID, or revoke it (compliance) (staff: super_admin, ops) — ADR 0031 §1. */
export function adminSetCallerId(api: ApiClient, params: { id: string }, body: z.input<typeof adminCallerIdRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/caller-id`, body, adminNumberResponse);
}

export function useAdminSetCallerId(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminCallerIdRequest> }) => adminSetCallerId(api, vars.params, vars.body) });
}

/** POST /admin/numbers/:id/pause — Pause a number (inbound declines) (staff: super_admin, ops, support). */
export function adminPauseNumber(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/pause`, body, adminNumberResponse);
}

export function useAdminPauseNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminPauseNumber(api, vars.params, vars.body) });
}

/** POST /admin/numbers/:id/release — Release the number for the customer: the platform first, the row kept as released (staff: super_admin, ops) — admin §9. */
export function adminReleaseNumber(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/release`, body, adminNumberResponse);
}

export function useAdminReleaseNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminReleaseNumber(api, vars.params, vars.body) });
}

/** POST /admin/numbers/:id/reprovision — Start a failed number’s provisioning again; a number the failed run bought is adopted, not bought twice (staff: super_admin, ops, support) — admin §9. */
export function adminReprovisionNumber(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/reprovision`, body, adminNumberResponse);
}

export function useAdminReprovisionNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminReprovisionNumber(api, vars.params, vars.body) });
}

/** POST /admin/numbers/:id/resume — Resume a paused number (staff: super_admin, ops, support). */
export function adminResumeNumber(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/resume`, body, adminNumberResponse);
}

export function useAdminResumeNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminResumeNumber(api, vars.params, vars.body) });
}

/** POST /admin/numbers/:id/resync — Re-point a drifted platform number at the agent and our inbound webhook; reports whether it had drifted (staff: super_admin, ops, support) — admin §9. */
export function adminResyncNumber(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/numbers/${enc(params.id)}/resync`, body, adminNumberResyncResponse);
}

export function useAdminResyncNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminResyncNumber(api, vars.params, vars.body) });
}

/** DELETE /admin/pricing/draft — Discard the pricing draft (with a reason code) (staff: super_admin, finance). */
export function adminDiscardPricingDraft(api: ApiClient, body: z.input<typeof staffActionRequest>) {
  return api.del(`/admin/pricing/draft`, deletedResponse, { body });
}

export function useAdminDiscardPricingDraft(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof staffActionRequest> }) => adminDiscardPricingDraft(api, vars.body) });
}

/** GET /admin/pricing/draft — SA5 — the pricing draft (the current config when there is none) — admin §5. */
export function adminPricingDraft(api: ApiClient) {
  return api.get(`/admin/pricing/draft`, adminPricingDraftResponse);
}

export function useAdminPricingDraft(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminPricingDraft'], queryFn: () => adminPricingDraft(api), ...options });
}

/** PUT /admin/pricing/draft — Save the pricing draft (staff: super_admin, finance). */
export function adminSavePricingDraft(api: ApiClient, body: z.input<typeof adminPricingDraftRequest>) {
  return api.put(`/admin/pricing/draft`, body, adminPricingDraftResponse);
}

export function useAdminSavePricingDraft(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminPricingDraftRequest> }) => adminSavePricingDraft(api, vars.body) });
}

/** GET /admin/pricing/fx — USD base and derived CAD price per pack, the exchange rate in force, the last successful refresh and the conversion settings — §5.5; ADR 0049. */
export function adminPricingFx(api: ApiClient) {
  return api.get(`/admin/pricing/fx`, adminFxResponse);
}

export function useAdminPricingFx(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminPricingFx'], queryFn: () => adminPricingFx(api), ...options });
}

/** POST /admin/pricing/fx/refresh — Ask the exchange-rate source now; a failure keeps the rate in force and is reported in the answer (staff: super_admin, finance) — §5.5; ADR 0049. */
export function adminRefreshFx(api: ApiClient, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/pricing/fx/refresh`, body, adminFxRefreshResponse);
}

export function useAdminRefreshFx(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof staffActionRequest> }) => adminRefreshFx(api, vars.body) });
}

/** GET /admin/pricing/preview — Diff, margins, planned Stripe actions and blockers for the draft — admin §5.2, §5.4. */
export function adminPricingPreview(api: ApiClient) {
  return api.get(`/admin/pricing/preview`, adminPricingPreviewResponse);
}

export function useAdminPricingPreview(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminPricingPreview'], queryFn: () => adminPricingPreview(api), ...options });
}

/** POST /admin/pricing/publish — Publish the draft: new version, Stripe price sync, then effective + cache drop (staff: super_admin) — admin §5.2. */
export function adminPublishPricing(api: ApiClient, body: z.input<typeof adminPricingPublishRequest>) {
  return api.post(`/admin/pricing/publish`, body, adminPricingVersion);
}

export function useAdminPublishPricing(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminPricingPublishRequest> }) => adminPublishPricing(api, vars.body) });
}

/** POST /admin/pricing/rollback/:version — Publish an older version’s config as a new version (staff: super_admin) — admin §5. */
export function adminRollbackPricing(api: ApiClient, params: { version: string }, body: z.input<typeof adminPricingRollbackRequest>) {
  return api.post(`/admin/pricing/rollback/${enc(params.version)}`, body, adminPricingVersion);
}

export function useAdminRollbackPricing(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { version: string }; body: z.input<typeof adminPricingRollbackRequest> }) => adminRollbackPricing(api, vars.params, vars.body) });
}

/** GET /admin/pricing/versions — Every pricing version, newest first, with its Stripe sync state. */
export function adminPricingVersions(api: ApiClient) {
  return api.get(`/admin/pricing/versions`, adminPricingVersion.array());
}

export function useAdminPricingVersions(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminPricingVersions'], queryFn: () => adminPricingVersions(api), ...options });
}

/** GET /admin/pricing/versions/:version — One version with its full config. */
export function adminGetPricingVersion(api: ApiClient, params: { version: string }) {
  return api.get(`/admin/pricing/versions/${enc(params.version)}`, adminPricingVersionDetail);
}

export function useAdminGetPricingVersion(api: ApiClient, params: { version: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetPricingVersion', params], queryFn: () => adminGetPricingVersion(api, params), ...options });
}

/** POST /admin/pricing/versions/:version/cancel — Cancel a version published with a date still ahead, before it takes effect (staff: super_admin) — admin §5. */
export function adminCancelScheduledPricing(api: ApiClient, params: { version: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/pricing/versions/${enc(params.version)}/cancel`, body, adminPricingVersion);
}

export function useAdminCancelScheduledPricing(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { version: string }; body: z.input<typeof staffActionRequest> }) => adminCancelScheduledPricing(api, vars.params, vars.body) });
}

/** GET /admin/provisioning — SA7 — the provisioning queue: activation, number and knowledge jobs with their step view — admin §4 SA7, §13.8. */
export function adminProvisioning(api: ApiClient, query?: z.input<typeof adminProvisioningQuery>) {
  return api.get(`/admin/provisioning${qs(query)}`, paginated(adminProvisioningJob));
}

export function useAdminProvisioning(api: ApiClient, query?: z.input<typeof adminProvisioningQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminProvisioning', query ?? null], queryFn: () => adminProvisioning(api, query), ...options });
}

/** POST /admin/provisioning/:jobId/retry — Retry a failed job of the provisioning queue (the jobs retry, narrowed to its job types) (staff: super_admin, ops) — admin §9 SA7. */
export function adminRetryProvisioning(api: ApiClient, params: { jobId: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/provisioning/${enc(params.jobId)}/retry`, body, adminJobResponse);
}

export function useAdminRetryProvisioning(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { jobId: string }; body: z.input<typeof staffActionRequest> }) => adminRetryProvisioning(api, vars.params, vars.body) });
}

/** GET /admin/purchase-reviews — §17 first purchases over the review limit, open and decided — §17, ADR 0036. */
export function adminListPurchaseReviews(api: ApiClient, query?: z.input<typeof adminPurchaseReviewsQuery>) {
  return api.get(`/admin/purchase-reviews${qs(query)}`, paginated(adminPurchaseReview));
}

export function useAdminListPurchaseReviews(api: ApiClient, query?: z.input<typeof adminPurchaseReviewsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListPurchaseReviews', query ?? null], queryFn: () => adminListPurchaseReviews(api, query), ...options });
}

/** POST /admin/purchase-reviews/:id/approve — Approve a first purchase over the limit: the customer may now pay for it (staff: super_admin, ops, finance) — §17, ADR 0036. */
export function adminApprovePurchaseReview(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/purchase-reviews/${enc(params.id)}/approve`, body, adminPurchaseReview);
}

export function useAdminApprovePurchaseReview(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminApprovePurchaseReview(api, vars.params, vars.body) });
}

/** POST /admin/purchase-reviews/:id/reject — Reject a first purchase over the limit: nothing was charged, the customer is told (staff: super_admin, ops, finance) — §17, ADR 0036. */
export function adminRejectPurchaseReview(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/purchase-reviews/${enc(params.id)}/reject`, body, adminPurchaseReview);
}

export function useAdminRejectPurchaseReview(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminRejectPurchaseReview(api, vars.params, vars.body) });
}

/** GET /admin/purchases — SA9 — purchases across workspaces, newest first, with what is still refundable — admin §4 SA9. */
export function adminListPurchases(api: ApiClient, query?: z.input<typeof adminPurchasesQuery>) {
  return api.get(`/admin/purchases${qs(query)}`, paginated(adminBillingPurchase));
}

export function useAdminListPurchases(api: ApiClient, query?: z.input<typeof adminPurchasesQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListPurchases', query ?? null], queryFn: () => adminListPurchases(api, query), ...options });
}

/** GET /admin/purchases/:id — One purchase with its refunds, ledger rows, lots and invoice — admin §4 SA9. */
export function adminGetPurchase(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/purchases/${enc(params.id)}`, adminPurchaseDetail);
}

export function useAdminGetPurchase(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetPurchase', params], queryFn: () => adminGetPurchase(api, params), ...options });
}

/** POST /admin/purchases/:id/refund — Refund part or all of a paid purchase through Stripe and draw the credits back (idempotent on idempotency_key) (staff: super_admin, ops, finance, support) — admin §4 SA9. */
export function adminRefundPurchase(api: ApiClient, params: { id: string }, body: z.input<typeof adminRefundRequest>) {
  return api.post(`/admin/purchases/${enc(params.id)}/refund`, body, adminPurchaseDetail);
}

export function useAdminRefundPurchase(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminRefundRequest> }) => adminRefundPurchase(api, vars.params, vars.body) });
}

/** GET /admin/reconciliations — SA12 — the nightly runs of our calls against the platform’s, newest day first — admin §9, §14.2. */
export function adminListReconciliations(api: ApiClient, query?: z.input<typeof adminReconciliationsQuery>) {
  return api.get(`/admin/reconciliations${qs(query)}`, paginated(adminReconciliationRun));
}

export function useAdminListReconciliations(api: ApiClient, query?: z.input<typeof adminReconciliationsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListReconciliations', query ?? null], queryFn: () => adminListReconciliations(api, query), ...options });
}

/** POST /admin/reconciliations/run — Reconcile one ended UTC day now (default yesterday); a rerun refreshes that day’s row (staff: super_admin, ops) — admin §9, §14.2. */
export function adminRunReconciliation(api: ApiClient, body: z.input<typeof adminReconciliationRunRequest>) {
  return api.post(`/admin/reconciliations/run`, body, adminReconciliationRun);
}

export function useAdminRunReconciliation(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminReconciliationRunRequest> }) => adminRunReconciliation(api, vars.body) });
}

/** GET /admin/reports/breakage — Breakage: credits that expired unused in range, valued per lot — admin §9. */
export function adminGetBreakageReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/reports/breakage${qs(query)}`, adminBreakageReport);
}

export function useAdminGetBreakageReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetBreakageReport', query ?? null], queryFn: () => adminGetBreakageReport(api, query), ...options });
}

/** GET /admin/reports/cogs — COGS: what the range’s calls cost on the voice platform against what they billed — admin §9. */
export function adminGetCogsReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/reports/cogs${qs(query)}`, adminCogsReport);
}

export function useAdminGetCogsReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetCogsReport', query ?? null], queryFn: () => adminGetCogsReport(api, query), ...options });
}

/** GET /admin/reports/deferred — Deferred revenue as of now: paid credits not yet used or expired, valued per lot — admin §9. */
export function adminGetDeferredReport(api: ApiClient) {
  return api.get(`/admin/reports/deferred`, adminDeferredReport);
}

export function useAdminGetDeferredReport(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetDeferredReport'], queryFn: () => adminGetDeferredReport(api), ...options });
}

/** GET /admin/reports/revenue — Revenue: paid sales, refunds and failed top-ups in range (the SA9 summary) — admin §9. */
export function adminGetRevenueReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>) {
  return api.get(`/admin/reports/revenue${qs(query)}`, adminBillingSummaryResponse);
}

export function useAdminGetRevenueReport(api: ApiClient, query?: z.input<typeof adminKpisQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetRevenueReport', query ?? null], queryFn: () => adminGetRevenueReport(api, query), ...options });
}

/** GET /admin/retell-costs — The platform cost inputs behind the margin check — admin §5.4. */
export function adminRetellCosts(api: ApiClient) {
  return api.get(`/admin/retell-costs`, adminRetellCostsResponse);
}

export function useAdminRetellCosts(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminRetellCosts'], queryFn: () => adminRetellCosts(api), ...options });
}

/** PUT /admin/retell-costs — Set the platform cost inputs (a new version each time) (staff: super_admin, finance). */
export function adminSaveRetellCosts(api: ApiClient, body: z.input<typeof retellCostInputs>) {
  return api.put(`/admin/retell-costs`, body, adminRetellCostsResponse);
}

export function useAdminSaveRetellCosts(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof retellCostInputs> }) => adminSaveRetellCosts(api, vars.body) });
}

/** GET /admin/search — Global search: customers, users, agents, numbers, calls, purchases, jobs, webhook events — admin §3. */
export function adminSearch(api: ApiClient, query?: z.input<typeof adminSearchQuery>) {
  return api.get(`/admin/search${qs(query)}`, adminSearchResponse);
}

export function useAdminSearch(api: ApiClient, query?: z.input<typeof adminSearchQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminSearch', query ?? null], queryFn: () => adminSearch(api, query), ...options });
}

/** GET /admin/settings — The platform settings, and where each comes from (console, environment variable, default) — admin §9. */
export function adminGetSettings(api: ApiClient) {
  return api.get(`/admin/settings`, adminSettingsResponse);
}

export function useAdminGetSettings(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetSettings'], queryFn: () => adminGetSettings(api), ...options });
}

/** PUT /admin/settings — Set platform settings, or reset them to their environment variable / default (staff: super_admin, ops) — admin §9. */
export function adminUpdateSettings(api: ApiClient, body: z.input<typeof adminSettingsUpdateRequest>) {
  return api.put(`/admin/settings`, body, adminSettingsResponse);
}

export function useAdminUpdateSettings(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminSettingsUpdateRequest> }) => adminUpdateSettings(api, vars.body) });
}

/** GET /admin/staff — SA13 — every staff member, newest first, with whether the invite has been signed in on — admin §4 SA13. */
export function adminListStaff(api: ApiClient) {
  return api.get(`/admin/staff`, staffMemberResponse.array());
}

export function useAdminListStaff(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListStaff'], queryFn: () => adminListStaff(api), ...options });
}

/** POST /admin/staff — SA13 — invite a colleague (company domain only); bound to their identity on first sign-in (staff: super_admin) — admin §4 SA13, §2.1. */
export function adminInviteStaff(api: ApiClient, body: z.input<typeof adminInviteStaffRequest>) {
  return api.post(`/admin/staff`, body, staffMemberResponse);
}

export function useAdminInviteStaff(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminInviteStaffRequest> }) => adminInviteStaff(api, vars.body) });
}

/** PATCH /admin/staff/:id — SA13 — change role, name, MFA flag, or deactivate / reactivate (never yourself, never the last super admin) (staff: super_admin) — admin §4 SA13, §2.2. */
export function adminUpdateStaff(api: ApiClient, params: { id: string }, body: z.input<typeof adminUpdateStaffRequest>) {
  return api.patch(`/admin/staff/${enc(params.id)}`, body, staffMemberResponse);
}

export function useAdminUpdateStaff(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminUpdateStaffRequest> }) => adminUpdateStaff(api, vars.params, vars.body) });
}

/** GET /admin/staff/limits — SA13 — the admin §2.2 role-limits matrix, one object per role — admin §2.2. */
export function adminStaffLimits(api: ApiClient) {
  return api.get(`/admin/staff/limits`, adminStaffLimitsResponse);
}

export function useAdminStaffLimits(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminStaffLimits'], queryFn: () => adminStaffLimits(api), ...options });
}

/** PUT /admin/staff/limits — SA13 — replace the role-limits matrix (super admin keeps manage-staff) (staff: super_admin) — admin §2.2, §10. */
export function adminUpdateStaffLimits(api: ApiClient, body: z.input<typeof adminStaffLimitsRequest>) {
  return api.put(`/admin/staff/limits`, body, adminStaffLimitsResponse);
}

export function useAdminUpdateStaffLimits(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminStaffLimitsRequest> }) => adminUpdateStaffLimits(api, vars.body) });
}

/** GET /admin/system/health — Health strip: Postgres, Redis, worker, Retell, Stripe, webhooks, jobs, concurrency, kill switches — admin §3. */
export function adminSystemHealth(api: ApiClient) {
  return api.get(`/admin/system/health`, adminSystemHealthResponse);
}

export function useAdminSystemHealth(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminSystemHealth'], queryFn: () => adminSystemHealth(api), ...options });
}

/** POST /admin/system/test-alert — D14: send a test ops alert to every configured sink (Slack) and report what each answered (staff: super_admin, ops) — admin §3. */
export function adminTestAlert(api: ApiClient) {
  return api.post(`/admin/system/test-alert`, {}, adminTestAlertResponse);
}

export function useAdminTestAlert(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => adminTestAlert(api) });
}

/** GET /admin/tickets — SA4 — the ticket queue across workspaces, newest first — admin §4 SA4. */
export function adminListTickets(api: ApiClient, query?: z.input<typeof adminTicketsQuery>) {
  return api.get(`/admin/tickets${qs(query)}`, paginated(adminTicketSummary));
}

export function useAdminListTickets(api: ApiClient, query?: z.input<typeof adminTicketsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListTickets', query ?? null], queryFn: () => adminListTickets(api, query), ...options });
}

/** POST /admin/tickets — SA4 — open a ticket for a customer (optionally with a first staff message) (staff: super_admin, ops, support, finance) — admin §4 SA4. */
export function adminCreateTicket(api: ApiClient, body: z.input<typeof adminCreateTicketRequest>) {
  return api.post(`/admin/tickets`, body, adminTicketDetail);
}

export function useAdminCreateTicket(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof adminCreateTicketRequest> }) => adminCreateTicket(api, vars.body) });
}

/** GET /admin/tickets/:id — SA4 — one ticket: the full thread (internal notes included), the customer summary and the linked credit adjustments — admin §4 SA4. */
export function adminGetTicket(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/tickets/${enc(params.id)}`, adminTicketDetail);
}

export function useAdminGetTicket(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetTicket', params], queryFn: () => adminGetTicket(api, params), ...options });
}

/** PATCH /admin/tickets/:id — SA4 — status, assignee, priority, category, tags (audited with before/after) (staff: super_admin, ops, support, finance) — admin §4 SA4. */
export function adminUpdateTicket(api: ApiClient, params: { id: string }, body: z.input<typeof adminUpdateTicketRequest>) {
  return api.patch(`/admin/tickets/${enc(params.id)}`, body, adminTicketDetail);
}

export function useAdminUpdateTicket(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminUpdateTicketRequest> }) => adminUpdateTicket(api, vars.params, vars.body) });
}

/** POST /admin/tickets/:id/macros/:macro — SA4 macros — comp_credits, refund_call (once per call) or rerun_activation; each appends a system line and is audited (staff: super_admin, ops, support, finance) — admin §4 SA4, §7.3. */
export function adminTicketMacro(api: ApiClient, params: { id: string; macro: string }, body: z.input<typeof adminTicketMacroRequest>) {
  return api.post(`/admin/tickets/${enc(params.id)}/macros/${enc(params.macro)}`, body, adminTicketMacroResponse);
}

export function useAdminTicketMacro(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; macro: string }; body: z.input<typeof adminTicketMacroRequest> }) => adminTicketMacro(api, vars.params, vars.body) });
}

/** POST /admin/tickets/:id/messages — SA4 — a public reply (first-response SLA, open → pending) or an internal note (staff: super_admin, ops, support, finance) — admin §4 SA4. */
export function adminTicketMessage(api: ApiClient, params: { id: string }, body: z.input<typeof adminTicketMessageRequest>) {
  return api.post(`/admin/tickets/${enc(params.id)}/messages`, body, adminTicketDetail);
}

export function useAdminTicketMessage(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof adminTicketMessageRequest> }) => adminTicketMessage(api, vars.params, vars.body) });
}

/** POST /admin/topups/:id/retry — Run the auto top-up evaluation for that workspace now, past the decline cooldown (credits still follow Stripe’s confirmation) (staff: super_admin, ops, finance, support) — admin §4 SA9, §5.4. */
export function adminRetryTopup(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/topups/${enc(params.id)}/retry`, body, adminTopupRetryResponse);
}

export function useAdminRetryTopup(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminRetryTopup(api, vars.params, vars.body) });
}

/** GET /admin/topups/failed — SA9 — auto top-ups that were declined or never confirmed — admin §4 SA9, §5.4. */
export function adminListFailedTopups(api: ApiClient, query?: z.input<typeof adminFailedTopupsQuery>) {
  return api.get(`/admin/topups/failed${qs(query)}`, paginated(adminFailedTopup));
}

export function useAdminListFailedTopups(api: ApiClient, query?: z.input<typeof adminFailedTopupsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListFailedTopups', query ?? null], queryFn: () => adminListFailedTopups(api, query), ...options });
}

/** GET /admin/users — SA3 — people across workspaces — admin §4 SA3. */
export function adminListUsers(api: ApiClient, query?: z.input<typeof adminUsersQuery>) {
  return api.get(`/admin/users${qs(query)}`, paginated(adminUserResponse));
}

export function useAdminListUsers(api: ApiClient, query?: z.input<typeof adminUsersQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListUsers', query ?? null], queryFn: () => adminListUsers(api, query), ...options });
}

/** GET /admin/users/:id — SA3 — one person, with the identity provider’s verification state. */
export function adminGetUser(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/users/${enc(params.id)}`, adminUserResponse);
}

export function useAdminGetUser(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetUser', params], queryFn: () => adminGetUser(api, params), ...options });
}

/** POST /admin/users/:id/force-logout — Revoke every session and refresh token (staff: super_admin, ops, support). */
export function adminForceLogoutUser(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/users/${enc(params.id)}/force-logout`, body, adminUserActionResponse);
}

export function useAdminForceLogoutUser(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminForceLogoutUser(api, vars.params, vars.body) });
}

/** POST /admin/users/:id/lock — Lock the sign-in: blocked at the provider, refused by the API (staff: super_admin, ops, support). */
export function adminLockUser(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/users/${enc(params.id)}/lock`, body, adminUserActionResponse);
}

export function useAdminLockUser(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminLockUser(api, vars.params, vars.body) });
}

/** POST /admin/users/:id/reset-mfa — Remove every enrolled second factor (staff: super_admin, ops, support). */
export function adminResetUserMfa(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/users/${enc(params.id)}/reset-mfa`, body, adminUserActionResponse);
}

export function useAdminResetUserMfa(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminResetUserMfa(api, vars.params, vars.body) });
}

/** POST /admin/users/:id/unlock — Unlock the sign-in (staff: super_admin, ops, support). */
export function adminUnlockUser(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/users/${enc(params.id)}/unlock`, body, adminUserActionResponse);
}

export function useAdminUnlockUser(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminUnlockUser(api, vars.params, vars.body) });
}

/** POST /admin/users/:id/verify-email — Mark the email verified at the identity provider (staff: super_admin, ops, support). */
export function adminVerifyUserEmail(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/users/${enc(params.id)}/verify-email`, body, adminUserActionResponse);
}

export function useAdminVerifyUserEmail(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminVerifyUserEmail(api, vars.params, vars.body) });
}

/** GET /admin/webhook-events — SA12 — stored provider events and their processing state. */
export function adminListWebhookEvents(api: ApiClient, query?: z.input<typeof adminWebhookEventsQuery>) {
  return api.get(`/admin/webhook-events${qs(query)}`, paginated(adminWebhookEventResponse));
}

export function useAdminListWebhookEvents(api: ApiClient, query?: z.input<typeof adminWebhookEventsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminListWebhookEvents', query ?? null], queryFn: () => adminListWebhookEvents(api, query), ...options });
}

/** GET /admin/webhook-events/:id — One event with its stored payload; recordings and transcripts need can_listen_recordings (audited) (staff: super_admin, ops, finance, support). */
export function adminGetWebhookEvent(api: ApiClient, params: { id: string }) {
  return api.get(`/admin/webhook-events/${enc(params.id)}`, adminWebhookEventDetail);
}

export function useAdminGetWebhookEvent(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['adminGetWebhookEvent', params], queryFn: () => adminGetWebhookEvent(api, params), ...options });
}

/** POST /admin/webhook-events/:id/replay — Run the stored event through its handler again (idempotent) (staff: super_admin, ops) — §13.10. */
export function adminReplayWebhookEvent(api: ApiClient, params: { id: string }, body: z.input<typeof staffActionRequest>) {
  return api.post(`/admin/webhook-events/${enc(params.id)}/replay`, body, adminWebhookReplayResponse);
}

export function useAdminReplayWebhookEvent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof staffActionRequest> }) => adminReplayWebhookEvent(api, vars.params, vars.body) });
}

/** GET /agents — D3 — agents in the workspace. */
export function listAgents(api: ApiClient, query?: z.input<typeof agentsQuery>) {
  return api.get(`/agents${qs(query)}`, paginated(agentSummary));
}

export function useListAgents(api: ApiClient, query?: z.input<typeof agentsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAgents', query ?? null], queryFn: () => listAgents(api, query), ...options });
}

/** POST /agents — W1 — new agent from a template, with its v1 draft (roles: owner, admin, editor) — §9.2. */
export function createAgent(api: ApiClient, body: z.input<typeof createAgentRequest>) {
  return api.post(`/agents`, body, agentDetail);
}

export function useCreateAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createAgentRequest> }) => createAgent(api, vars.body) });
}

/** DELETE /agents/:id — Soft-delete; refused while a number points at the agent (roles: owner, admin). */
export function deleteAgent(api: ApiClient, params: { id: string }) {
  return api.del(`/agents/${enc(params.id)}`, deletedResponse);
}

export function useDeleteAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => deleteAgent(api, vars.params) });
}

/** GET /agents/:id — One agent with its draft and published version. */
export function getAgent(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}`, agentDetail);
}

export function useGetAgent(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAgent', params], queryFn: () => getAgent(api, params), ...options });
}

/** POST /agents/:id/activate — W7 — publish → provision → bind → live, as a job (202) (roles: owner, admin) — §13.8. */
export function activateAgent(api: ApiClient, params: { id: string }, body: z.input<typeof activateRequest>) {
  return api.post(`/agents/${enc(params.id)}/activate`, body, acceptedJob);
}

export function useActivateAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof activateRequest> }) => activateAgent(api, vars.params, vars.body) });
}

/** GET /agents/:id/activation — The latest activation of an agent. */
export function getAgentActivation(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}/activation`, activationView);
}

export function useGetAgentActivation(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAgentActivation', params], queryFn: () => getAgentActivation(api, params), ...options });
}

/** POST /agents/:id/brief/from-answers — W2 — the guided answers (spoken or typed) turned into a validated brief patch by the generation model; nothing is stored, the portal applies it to the form (roles: owner, admin, editor) — ADR 0047. */
export function briefFromAnswers(api: ApiClient, params: { id: string }, body: z.input<typeof briefFromAnswersRequest>) {
  return api.post(`/agents/${enc(params.id)}/brief/from-answers`, body, briefFromAnswersResponse);
}

export function useBriefFromAnswers(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof briefFromAnswersRequest> }) => briefFromAnswers(api, vars.params, vars.body) });
}

/** POST /agents/:id/documents/extract — W2 — read a PDF, Word, text, CSV file or a photo (transcribed by the generation model) into the plain text the brief keeps as a document; nothing is stored (roles: owner, admin, editor) — ADR 0023. */
export function extractAgentDocument(api: ApiClient, params: { id: string }, body: z.input<typeof extractDocumentRequest>) {
  return api.post(`/agents/${enc(params.id)}/documents/extract`, body, extractDocumentResponse);
}

export function useExtractAgentDocument(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof extractDocumentRequest> }) => extractAgentDocument(api, vars.params, vars.body) });
}

/** PATCH /agents/:id/draft — W2/W3 autosave — brief, settings and name onto the newest unpublished version (roles: owner, admin, editor) — §9.9. */
export function updateAgentDraft(api: ApiClient, params: { id: string }, body: z.input<typeof agentDraftPatch>) {
  return api.patch(`/agents/${enc(params.id)}/draft`, body, agentDetail);
}

export function useUpdateAgentDraft(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof agentDraftPatch> }) => updateAgentDraft(api, vars.params, vars.body) });
}

/** POST /agents/:id/draft/discard — D3 — discard the draft: point it back at the published version (roles: owner, admin, editor). */
export function discardAgentDraft(api: ApiClient, params: { id: string }) {
  return api.post(`/agents/${enc(params.id)}/draft/discard`, {}, agentDetail);
}

export function useDiscardAgentDraft(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => discardAgentDraft(api, vars.params) });
}

/** POST /agents/:id/draft/select — §13.5 Undo / restore a version as the draft (roles: owner, admin, editor). */
export function selectAgentDraft(api: ApiClient, params: { id: string }, body: z.input<typeof selectVersionRequest>) {
  return api.post(`/agents/${enc(params.id)}/draft/select`, body, agentDetail);
}

export function useSelectAgentDraft(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof selectVersionRequest> }) => selectAgentDraft(api, vars.params, vars.body) });
}

/** POST /agents/:id/duplicate — D3 — a new agent whose v1 is this agent’s draft (brief, settings, script) (roles: owner, admin, editor). */
export function duplicateAgent(api: ApiClient, params: { id: string }, body: z.input<typeof duplicateAgentRequest>) {
  return api.post(`/agents/${enc(params.id)}/duplicate`, body, agentDetail);
}

export function useDuplicateAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof duplicateAgentRequest> }) => duplicateAgent(api, vars.params, vars.body) });
}

/** POST /agents/:id/feedback — §9.6 feedback patch, as a job (202) (roles: owner, admin, editor). */
export function sendAgentFeedback(api: ApiClient, params: { id: string }, body: z.input<typeof feedbackRequest>) {
  return api.post(`/agents/${enc(params.id)}/feedback`, body, acceptedJob);
}

export function useSendAgentFeedback(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof feedbackRequest> }) => sendAgentFeedback(api, vars.params, vars.body) });
}

/** POST /agents/:id/generate — §13.3 brief → prompt, as a job (202) (roles: owner, admin, editor). */
export function generateAgent(api: ApiClient, params: { id: string }, body: z.input<typeof generateRequest>) {
  return api.post(`/agents/${enc(params.id)}/generate`, body, acceptedJob);
}

export function useGenerateAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof generateRequest> }) => generateAgent(api, vars.params, vars.body) });
}

/** GET /agents/:id/knowledge — What the agent knows. */
export function listAgentKnowledge(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}/knowledge`, knowledgeSourceResponse.array());
}

export function useListAgentKnowledge(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAgentKnowledge', params], queryFn: () => listAgentKnowledge(api, params), ...options });
}

/** POST /agents/:id/knowledge — W4 — add a URL, file or text (role `menu` for a restaurant’s menu, one per agent); synced by a job (202) (roles: owner, admin, editor). */
export function addAgentKnowledge(api: ApiClient, params: { id: string }, body: z.input<typeof createKnowledgeSourceRequest>) {
  return api.post(`/agents/${enc(params.id)}/knowledge`, body, knowledgeSourceResponse);
}

export function useAddAgentKnowledge(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof createKnowledgeSourceRequest> }) => addAgentKnowledge(api, vars.params, vars.body) });
}

/** DELETE /agents/:id/knowledge/:sourceId — Remove a source (platform copy first) (roles: owner, admin, editor). */
export function deleteAgentKnowledge(api: ApiClient, params: { id: string; sourceId: string }) {
  return api.del(`/agents/${enc(params.id)}/knowledge/${enc(params.sourceId)}`, knowledgeDeletedResponse);
}

export function useDeleteAgentKnowledge(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; sourceId: string } }) => deleteAgentKnowledge(api, vars.params) });
}

/** GET /agents/:id/knowledge/stats — D16 — look-ups and hits over 7/30/90 days, per source (real callers only). */
export function getAgentKnowledgeStats(api: ApiClient, params: { id: string }, query?: z.input<typeof knowledgeStatsQuery>) {
  return api.get(`/agents/${enc(params.id)}/knowledge/stats${qs(query)}`, knowledgeStatsResponse);
}

export function useGetAgentKnowledgeStats(api: ApiClient, params: { id: string }, query?: z.input<typeof knowledgeStatsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAgentKnowledgeStats', params, query ?? null], queryFn: () => getAgentKnowledgeStats(api, params, query), ...options });
}

/** POST /agents/:id/pause — Stop answering on every number (roles: owner, admin). */
export function pauseAgent(api: ApiClient, params: { id: string }) {
  return api.post(`/agents/${enc(params.id)}/pause`, {}, agentDetail);
}

export function usePauseAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => pauseAgent(api, vars.params) });
}

/** GET /agents/:id/phone-plan — The agent’s pending plan, or null. */
export function getPhonePlan(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}/phone-plan`, phonePlanResponse.nullable());
}

export function useGetPhonePlan(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getPhonePlan', params], queryFn: () => getPhonePlan(api, params), ...options });
}

/** PUT /agents/:id/phone-plan — W6 — the pending plan: buy, forward or BYO SIP (roles: owner, admin, editor) — §11. */
export function putPhonePlan(api: ApiClient, params: { id: string }, body: z.input<typeof phonePlanRequest>) {
  return api.put(`/agents/${enc(params.id)}/phone-plan`, body, phonePlanResponse);
}

export function usePutPhonePlan(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof phonePlanRequest> }) => putPhonePlan(api, vars.params, vars.body) });
}

/** POST /agents/:id/publish — §13.6 publish — lint, push to the voice platform, go live (roles: owner, admin, editor). */
export function publishAgent(api: ApiClient, params: { id: string }, body: z.input<typeof publishRequest>) {
  return api.post(`/agents/${enc(params.id)}/publish`, body, publishResponse);
}

export function usePublishAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof publishRequest> }) => publishAgent(api, vars.params, vars.body) });
}

/** POST /agents/:id/resume — Answer again (roles: owner, admin). */
export function resumeAgent(api: ApiClient, params: { id: string }) {
  return api.post(`/agents/${enc(params.id)}/resume`, {}, agentDetail);
}

export function useResumeAgent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => resumeAgent(api, vars.params) });
}

/** POST /agents/:id/test/phone — D17 W5 "Call my phone" — the agent rings the customer's own phone from a workspace number (paid packs only) (roles: owner, admin, editor) — §13.4. */
export function startTestPhoneCall(api: ApiClient, params: { id: string }, body: z.input<typeof testPhoneCallRequest>) {
  return api.post(`/agents/${enc(params.id)}/test/phone`, body, testPhoneCallResponse);
}

export function useStartTestPhoneCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof testPhoneCallRequest> }) => startTestPhoneCall(api, vars.params, vars.body) });
}

/** POST /agents/:id/test/web — W5 — mint a browser test call for a version (default the draft) (roles: owner, admin, editor) — §13.4. */
export function startTestWebCall(api: ApiClient, params: { id: string }, body: z.input<typeof testWebCallRequest>) {
  return api.post(`/agents/${enc(params.id)}/test/web`, body, testWebCallResponse);
}

export function useStartTestWebCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof testWebCallRequest> }) => startTestWebCall(api, vars.params, vars.body) });
}

/** GET /agents/:id/versions — Version history — §9.9. */
export function listAgentVersions(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}/versions`, agentVersionSummary.array());
}

export function useListAgentVersions(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAgentVersions', params], queryFn: () => listAgentVersions(api, params), ...options });
}

/** POST /agents/:id/versions — D3 Brief — save the draft as a new version and keep editing a copy (roles: owner, admin, editor) — §9.9. */
export function saveAgentVersion(api: ApiClient, params: { id: string }) {
  return api.post(`/agents/${enc(params.id)}/versions`, {}, saveVersionResponse);
}

export function useSaveAgentVersion(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => saveAgentVersion(api, vars.params) });
}

/** GET /agents/:id/versions/:v — One version with its prompt. */
export function getAgentVersion(api: ApiClient, params: { id: string; v: string }) {
  return api.get(`/agents/${enc(params.id)}/versions/${enc(params.v)}`, agentVersionDetail);
}

export function useGetAgentVersion(api: ApiClient, params: { id: string; v: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAgentVersion', params], queryFn: () => getAgentVersion(api, params), ...options });
}

/** POST /agents/:id/versions/:v/lint — Advanced — lint a prompt against a version without saving it — §9.5. */
export function lintVersionPrompt(api: ApiClient, params: { id: string; v: string }, body: z.input<typeof lintRequest>) {
  return api.post(`/agents/${enc(params.id)}/versions/${enc(params.v)}/lint`, body, lintResult);
}

export function useLintVersionPrompt(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; v: string }; body: z.input<typeof lintRequest> }) => lintVersionPrompt(api, vars.params, vars.body) });
}

/** PUT /agents/:id/versions/:v/prompt — Advanced — manual prompt edit creates a new version (roles: owner, admin, editor) — §9.4. */
export function updateVersionPrompt(api: ApiClient, params: { id: string; v: string }, body: z.input<typeof promptUpdate>) {
  return api.put(`/agents/${enc(params.id)}/versions/${enc(params.v)}/prompt`, body, agentVersionDetail);
}

export function useUpdateVersionPrompt(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; v: string }; body: z.input<typeof promptUpdate> }) => updateVersionPrompt(api, vars.params, vars.body) });
}

/** GET /agents/:id/widget — D17 — the website widget's settings: on/off, public key, allowed sites — §11.5. */
export function getAgentWidget(api: ApiClient, params: { id: string }) {
  return api.get(`/agents/${enc(params.id)}/widget`, agentWidget);
}

export function useGetAgentWidget(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAgentWidget', params], queryFn: () => getAgentWidget(api, params), ...options });
}

/** PUT /agents/:id/widget — D17 — turn the website widget on or off, set the allowed sites, rotate the key (roles: owner, admin) — §11.5. */
export function updateAgentWidget(api: ApiClient, params: { id: string }, body: z.input<typeof agentWidgetUpdate>) {
  return api.put(`/agents/${enc(params.id)}/widget`, body, agentWidget);
}

export function useUpdateAgentWidget(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof agentWidgetUpdate> }) => updateAgentWidget(api, vars.params, vars.body) });
}

/** POST /alerts/:id/dismiss — Hide one alert for the workspace. */
export function dismissAlert(api: ApiClient, params: { id: string }) {
  return api.post(`/alerts/${enc(params.id)}/dismiss`, {}, dismissAlertResponse);
}

export function useDismissAlert(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => dismissAlert(api, vars.params) });
}

/** GET /alerts/active — D1 banner — open, undismissed alerts (low balance, rental, concurrency) — §5.4, §5.3, §14.3. */
export function listActiveAlerts(api: ApiClient) {
  return api.get(`/alerts/active`, activeAlertsResponse);
}

export function useListActiveAlerts(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listActiveAlerts'], queryFn: () => listActiveAlerts(api), ...options });
}

/** GET /announcements/active — D1 — the staff banners (SA10) this workspace should see now — §16, admin §5.3. */
export function listActiveAnnouncements(api: ApiClient) {
  return api.get(`/announcements/active`, activeAnnouncementsResponse);
}

export function useListActiveAnnouncements(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listActiveAnnouncements'], queryFn: () => listActiveAnnouncements(api), ...options });
}

/** GET /audit-log — D6 — workspace activity, newest first, narrowed by area (roles: owner, admin) — §6.2, §16. */
export function listAuditLog(api: ApiClient, query?: z.input<typeof auditLogQuery>) {
  return api.get(`/audit-log${qs(query)}`, paginated(auditEntryResponse));
}

export function useListAuditLog(api: ApiClient, query?: z.input<typeof auditLogQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAuditLog', query ?? null], queryFn: () => listAuditLog(api, query), ...options });
}

/** GET /automations — The integrations catalogue with this workspace's switches; nothing runs until the other app can be connected (roles: owner, admin) — Settings → Integrations. */
export function listAutomations(api: ApiClient) {
  return api.get(`/automations`, automationsResponse);
}

export function useListAutomations(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAutomations'], queryFn: () => listAutomations(api), ...options });
}

/** PUT /automations/:id — Switch a catalogue automation on or off for the workspace. Off is never refused; the same state again changes nothing (roles: owner, admin) — Settings → Integrations. */
export function setAutomation(api: ApiClient, params: { id: string }, body: z.input<typeof setAutomationRequest>) {
  return api.put(`/automations/${enc(params.id)}`, body, automationItem);
}

export function useSetAutomation(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof setAutomationRequest> }) => setAutomation(api, vars.params, vars.body) });
}

/** GET /automations/failures — The sends of the last 7 days that did not reach the other app, newest first, 20 at most: the lead, the automation and a kind of cause (roles: owner, admin) — Settings → Integrations. */
export function listAutomationFailures(api: ApiClient) {
  return api.get(`/automations/failures`, automationFailuresResponse);
}

export function useListAutomationFailures(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAutomationFailures'], queryFn: () => listAutomationFailures(api), ...options });
}

/** GET /booking/appointments — The workspace's booking attempts from our own records: upcoming appointments soonest first, or every attempt newest first — ADR 0050. */
export function listAppointments(api: ApiClient, query?: z.input<typeof appointmentsQuery>) {
  return api.get(`/booking/appointments${qs(query)}`, paginated(appointmentItem));
}

export function useListAppointments(api: ApiClient, query?: z.input<typeof appointmentsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listAppointments', query ?? null], queryFn: () => listAppointments(api, query), ...options });
}

/** GET /booking/availability — Free appointment times for up to 14 dates: booking hours minus what the connected calendar reports busy, read from Google now — ADR 0052. */
export function getBookingAvailability(api: ApiClient, query?: z.input<typeof availabilityQuery>) {
  return api.get(`/booking/availability${qs(query)}`, availabilityResponse);
}

export function useGetBookingAvailability(api: ApiClient, query?: z.input<typeof availabilityQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getBookingAvailability', query ?? null], queryFn: () => getBookingAvailability(api, query), ...options });
}

/** GET /booking/settings — Appointment length, buffers and booking hours; a proposal marked saved: false until the workspace saves its own — ADR 0052. */
export function getBookingSettings(api: ApiClient) {
  return api.get(`/booking/settings`, bookingSettingsResponse);
}

export function useGetBookingSettings(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getBookingSettings'], queryFn: () => getBookingSettings(api), ...options });
}

/** PUT /booking/settings — Save the booking settings, the whole set replaced; hours are read in the workspace time zone (roles: owner, admin) — ADR 0052. */
export function saveBookingSettings(api: ApiClient, body: z.input<typeof bookingSettingsInput>) {
  return api.put(`/booking/settings`, body, bookingSettingsResponse);
}

export function useSaveBookingSettings(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof bookingSettingsInput> }) => saveBookingSettings(api, vars.body) });
}

/** GET /calendar — The workspace's calendar connection: the account, its state and the calendar bookings go into — ADR 0051. */
export function getCalendar(api: ApiClient) {
  return api.get(`/calendar`, calendarOverview);
}

export function useGetCalendar(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getCalendar'], queryFn: () => getCalendar(api), ...options });
}

/** DELETE /calendar/google — Disconnect the account: our copy of the grant is deleted and Google is asked to revoke it (roles: owner, admin) — ADR 0051. */
export function disconnectGoogleCalendar(api: ApiClient) {
  return api.del(`/calendar/google`, calendarDisconnectResponse);
}

export function useDisconnectGoogleCalendar(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => disconnectGoogleCalendar(api) });
}

/** PUT /calendar/google/calendar — Choose the calendar bookings go into; it must be one the account owns (roles: owner, admin) — ADR 0051. */
export function selectGoogleCalendar(api: ApiClient, body: z.input<typeof selectCalendarRequest>) {
  return api.put(`/calendar/google/calendar`, body, calendarOverview);
}

export function useSelectGoogleCalendar(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof selectCalendarRequest> }) => selectGoogleCalendar(api, vars.body) });
}

/** GET /calendar/google/calendars — The calendars the connected account owns, read from Google now (roles: owner, admin) — ADR 0051. */
export function listGoogleCalendars(api: ApiClient) {
  return api.get(`/calendar/google/calendars`, calendarListResponse);
}

export function useListGoogleCalendars(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listGoogleCalendars'], queryFn: () => listGoogleCalendars(api), ...options });
}

/** GET /calls — D2 — calls, filtered and sorted, with the total for the pager. */
export function listCalls(api: ApiClient, query?: z.input<typeof callsQuery>) {
  return api.get(`/calls${qs(query)}`, paginated(callSummary));
}

export function useListCalls(api: ApiClient, query?: z.input<typeof callsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listCalls', query ?? null], queryFn: () => listCalls(api, query), ...options });
}

/** PATCH /calls — D2 — mark several calls handled (or not) in one statement (roles: owner, admin, editor). */
export function bulkUpdateCalls(api: ApiClient, body: z.input<typeof callsBulkPatch>) {
  return api.patch(`/calls`, body, callsBulkResponse);
}

export function useBulkUpdateCalls(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof callsBulkPatch> }) => bulkUpdateCalls(api, vars.body) });
}

/** GET /calls/:id — D2 detail: transcript, analysis, charge. */
export function getCall(api: ApiClient, params: { id: string }) {
  return api.get(`/calls/${enc(params.id)}`, callDetail);
}

export function useGetCall(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getCall', params], queryFn: () => getCall(api, params), ...options });
}

/** PATCH /calls/:id — Mark handled, add a note (roles: owner, admin, editor). */
export function updateCall(api: ApiClient, params: { id: string }, body: z.input<typeof callPatch>) {
  return api.patch(`/calls/${enc(params.id)}`, body, callDetail);
}

export function useUpdateCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof callPatch> }) => updateCall(api, vars.params, vars.body) });
}

/** GET /calls/:id/callback — D18 — whether the other party of this call may be called back now, and if not why (the POST's checks, placing nothing) — ADR 0031. */
export function getCallbackCheck(api: ApiClient, params: { id: string }) {
  return api.get(`/calls/${enc(params.id)}/callback`, callbackCheck);
}

export function useGetCallbackCheck(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getCallbackCheck', params], queryFn: () => getCallbackCheck(api, params), ...options });
}

/** POST /calls/:id/callback — D18 — click-to-call: the agent on this call rings its other party from a verified number, behind every compliance gate (roles: owner, admin, editor) — ADR 0031. */
export function startCallback(api: ApiClient, params: { id: string }, body: z.input<typeof callbackRequest>) {
  return api.post(`/calls/${enc(params.id)}/callback`, body, callbackResponse);
}

export function useStartCallback(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof callbackRequest> }) => startCallback(api, vars.params, vars.body) });
}

/** GET /calls/:id/recording — A signed one-hour link to the recording stream (roles: owner, admin, editor) — ADR 0011 §5. */
export function getCallRecording(api: ApiClient, params: { id: string }) {
  return api.get(`/calls/${enc(params.id)}/recording`, recordingResponse);
}

export function useGetCallRecording(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getCallRecording', params], queryFn: () => getCallRecording(api, params), ...options });
}

/** GET /dnc — D18 — the workspace's do-not-call list, newest first — ADR 0031 §3. */
export function listDnc(api: ApiClient, query?: z.input<typeof dncQuery>) {
  return api.get(`/dnc${qs(query)}`, paginated(dncEntryResponse));
}

export function useListDnc(api: ApiClient, query?: z.input<typeof dncQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listDnc', query ?? null], queryFn: () => listDnc(api, query), ...options });
}

/** POST /dnc — D18 — add a number, or the other party of a call, to the do-not-call list (roles: owner, admin, editor) — ADR 0031 §3. */
export function addDnc(api: ApiClient, body: z.input<typeof dncAddRequest>) {
  return api.post(`/dnc`, body, dncEntryResponse);
}

export function useAddDnc(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof dncAddRequest> }) => addDnc(api, vars.body) });
}

/** DELETE /dnc/:id — D18 — take a number off the do-not-call list (roles: owner, admin) — ADR 0031 §3. */
export function removeDnc(api: ApiClient, params: { id: string }) {
  return api.del(`/dnc/${enc(params.id)}`, deletedResponse);
}

export function useRemoveDnc(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => removeDnc(api, vars.params) });
}

/** GET /flags — Feature gates, flags, kill switches and caps for the workspace — admin §5.3. */
export function getFlags(api: ApiClient) {
  return api.get(`/flags`, flagsResponse);
}

export function useGetFlags(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getFlags'], queryFn: () => getFlags(api), ...options });
}

/** GET /funnels — The workspace's funnels with their stages; the first read creates the default funnel — CRM §13, ADR 0053. */
export function listFunnels(api: ApiClient) {
  return api.get(`/funnels`, funnelsResponse);
}

export function useListFunnels(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listFunnels'], queryFn: () => listFunnels(api), ...options });
}

/** POST /funnels — Create a funnel from a template (roles: owner, admin) — CRM §13, ADR 0053. */
export function createFunnel(api: ApiClient, body: z.input<typeof createFunnelRequest>) {
  return api.post(`/funnels`, body, funnelResponse);
}

export function useCreateFunnel(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createFunnelRequest> }) => createFunnel(api, vars.body) });
}

/** GET /funnels/:id — One funnel with its stages and the leads each stage holds — CRM §13, ADR 0053. */
export function getFunnel(api: ApiClient, params: { id: string }) {
  return api.get(`/funnels/${enc(params.id)}`, funnelResponse);
}

export function useGetFunnel(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getFunnel', params], queryFn: () => getFunnel(api, params), ...options });
}

/** PATCH /funnels/:id — Change a funnel: name, default, entry stage, thresholds, hand-off rules (roles: owner, admin) — CRM §13, ADR 0053. */
export function updateFunnel(api: ApiClient, params: { id: string }, body: z.input<typeof updateFunnelRequest>) {
  return api.patch(`/funnels/${enc(params.id)}`, body, funnelResponse);
}

export function useUpdateFunnel(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof updateFunnelRequest> }) => updateFunnel(api, vars.params, vars.body) });
}

/** POST /funnels/:id/archive — Archive a funnel that holds no open leads and is not the default (roles: owner, admin) — CRM §13, ADR 0053. */
export function archiveFunnel(api: ApiClient, params: { id: string }) {
  return api.post(`/funnels/${enc(params.id)}/archive`, {}, funnelResponse);
}

export function useArchiveFunnel(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => archiveFunnel(api, vars.params) });
}

/** GET /funnels/:id/playbook — C6 "Preview agent playbook": the stage playbook an outbound agent of this funnel is given, written from the stages as they are now — CRM §10 C6, §8, ADR 0053. */
export function getFunnelPlaybook(api: ApiClient, params: { id: string }) {
  return api.get(`/funnels/${enc(params.id)}/playbook`, funnelPlaybookResponse);
}

export function useGetFunnelPlaybook(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getFunnelPlaybook', params], queryFn: () => getFunnelPlaybook(api, params), ...options });
}

/** POST /funnels/:id/stages — Add an open stage after another open stage (roles: owner, admin) — CRM §13, ADR 0053. */
export function addFunnelStage(api: ApiClient, params: { id: string }, body: z.input<typeof createStageRequest>) {
  return api.post(`/funnels/${enc(params.id)}/stages`, body, funnelResponse);
}

export function useAddFunnelStage(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof createStageRequest> }) => addFunnelStage(api, vars.params, vars.body) });
}

/** DELETE /funnels/:id/stages/:stageId — Remove an open stage; with move_to, its open and parked leads go to that open stage first (roles: owner, admin) — CRM §13, ADR 0053. */
export function deleteFunnelStage(api: ApiClient, params: { id: string; stageId: string }, query?: z.input<typeof deleteStageQuery>) {
  return api.del(`/funnels/${enc(params.id)}/stages/${enc(params.stageId)}${qs(query)}`, funnelResponse);
}

export function useDeleteFunnelStage(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; stageId: string } }) => deleteFunnelStage(api, vars.params) });
}

/** PATCH /funnels/:id/stages/:stageId — Change a stage: name, goal, exit criterion, fields, call behaviour; `type` makes an open stage the funnel’s Won or Lost stage while neither has lead history (roles: owner, admin) — CRM §13, ADR 0053. */
export function updateFunnelStage(api: ApiClient, params: { id: string; stageId: string }, body: z.input<typeof updateStageRequest>) {
  return api.patch(`/funnels/${enc(params.id)}/stages/${enc(params.stageId)}`, body, funnelResponse);
}

export function useUpdateFunnelStage(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; stageId: string }; body: z.input<typeof updateStageRequest> }) => updateFunnelStage(api, vars.params, vars.body) });
}

/** PUT /funnels/:id/stages/order — Put the open stages in a new order; Won and Lost stay last (roles: owner, admin) — CRM §13, ADR 0053. */
export function reorderFunnelStages(api: ApiClient, params: { id: string }, body: z.input<typeof reorderStagesRequest>) {
  return api.put(`/funnels/${enc(params.id)}/stages/order`, body, funnelResponse);
}

export function useReorderFunnelStages(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof reorderStagesRequest> }) => reorderFunnelStages(api, vars.params, vars.body) });
}

/** POST /funnels/:id/test-decision — C6 "Test with a transcript": a pasted transcript read against the funnel by the generation model, and the stage decision the guard rails make of it; no lead is touched and nothing is stored (roles: owner, admin, editor) — CRM §5.6, §10 C6, ADR 0053 §13. */
export function testFunnelDecision(api: ApiClient, params: { id: string }, body: z.input<typeof testDecisionRequest>) {
  return api.post(`/funnels/${enc(params.id)}/test-decision`, body, testDecisionResponse);
}

export function useTestFunnelDecision(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof testDecisionRequest> }) => testFunnelDecision(api, vars.params, vars.body) });
}

/** GET /funnels/templates — The funnel templates a workspace can start a funnel from — CRM §13, ADR 0053. */
export function listFunnelTemplates(api: ApiClient) {
  return api.get(`/funnels/templates`, funnelTemplatesResponse);
}

export function useListFunnelTemplates(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listFunnelTemplates'], queryFn: () => listFunnelTemplates(api), ...options });
}

/** GET /health — Liveness probe. */
export function getHealth(api: ApiClient) {
  return api.get(`/health`, healthResponse);
}

export function useGetHealth(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getHealth'], queryFn: () => getHealth(api), ...options });
}

/** GET /health/ready — Readiness: Postgres, Redis and the worker heartbeat (503 when degraded). */
export function getReadiness(api: ApiClient) {
  return api.get(`/health/ready`, readinessResponse);
}

export function useGetReadiness(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getReadiness'], queryFn: () => getReadiness(api), ...options });
}

/** GET /impersonation — The active view-as session behind this credential, for the portal banner — admin §7.4. */
export function getImpersonation(api: ApiClient) {
  return api.get(`/impersonation`, impersonationContext);
}

export function useGetImpersonation(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getImpersonation'], queryFn: () => getImpersonation(api), ...options });
}

/** POST /impersonation/end — End the view-as session from the portal banner (the one write a session may make) — admin §7.4. */
export function endImpersonation(api: ApiClient) {
  return api.post(`/impersonation/end`, {}, endedResponse);
}

export function useEndImpersonation(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => endImpersonation(api) });
}

/** GET /integrations — The workspace's connections to other products: per product, whether it can be connected here and the connected account (roles: owner, admin) — ADR 0055. */
export function getIntegrations(api: ApiClient) {
  return api.get(`/integrations`, integrationsOverview);
}

export function useGetIntegrations(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getIntegrations'], queryFn: () => getIntegrations(api), ...options });
}

/** DELETE /integrations/hubspot — Disconnect the account: our copy of the grant is deleted and HubSpot is asked to delete its token (roles: owner, admin) — ADR 0055. */
export function disconnectHubSpot(api: ApiClient) {
  return api.del(`/integrations/hubspot`, integrationDisconnectResponse);
}

export function useDisconnectHubSpot(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => disconnectHubSpot(api) });
}

/** GET /integrations/hubspot/backfill — How many leads from before the connection could be sent to HubSpot, how many sends are waiting, and what stops a request (roles: owner, admin) — ADR 0055. */
export function getHubSpotBackfill(api: ApiClient) {
  return api.get(`/integrations/hubspot/backfill`, integrationBackfillStatus);
}

export function useGetHubSpotBackfill(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getHubSpotBackfill'], queryFn: () => getHubSpotBackfill(api), ...options });
}

/** POST /integrations/hubspot/backfill — Queue the leads from before the connection for HubSpot: open and parked leads with no contact linked, 5,000 a request at most, sent at about 100 a minute; a repeat queues only what is left (roles: owner, admin) — ADR 0055. */
export function startHubSpotBackfill(api: ApiClient) {
  return api.post(`/integrations/hubspot/backfill`, {}, integrationBackfillResponse);
}

export function useStartHubSpotBackfill(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => startHubSpotBackfill(api) });
}

/** GET /integrations/hubspot/import — The newest run that brought HubSpot contacts in as leads (running or finished, with its counts), what stops a new one, and the leads the plan still has room for (roles: owner, admin) — ADR 0055. */
export function getHubSpotImport(api: ApiClient) {
  return api.get(`/integrations/hubspot/import`, hubspotImportStatus);
}

export function useGetHubSpotImport(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getHubSpotImport'], queryFn: () => getHubSpotImport(api), ...options });
}

/** POST /integrations/hubspot/import — Bring the contacts of one HubSpot list into a funnel as leads, by a job that the `run` in the answer follows: a contact with a real phone number and no lead in the funnel becomes a lead with no consent to be called; 5,000 new leads a run, one run at a time (roles: owner, admin) — ADR 0055. */
export function startHubSpotImport(api: ApiClient, body: z.input<typeof startHubSpotImportRequest>) {
  return api.post(`/integrations/hubspot/import`, body, hubspotImportStatus);
}

export function useStartHubSpotImport(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof startHubSpotImportRequest> }) => startHubSpotImport(api, vars.body) });
}

/** GET /integrations/hubspot/lists — The contact lists of the connected HubSpot account, read from HubSpot now, by name when `query` is given; one page of 100 (roles: owner, admin) — ADR 0055. */
export function getHubSpotLists(api: ApiClient, query?: z.input<typeof hubspotListsQuery>) {
  return api.get(`/integrations/hubspot/lists${qs(query)}`, hubspotListsResponse);
}

export function useGetHubSpotLists(api: ApiClient, query?: z.input<typeof hubspotListsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getHubSpotLists', query ?? null], queryFn: () => getHubSpotLists(api, query), ...options });
}

/** DELETE /integrations/zoho — Disconnect the Zoho CRM account: our copy of the grant is deleted and Zoho is asked to delete its token (roles: owner, admin) — ADR 0055. */
export function disconnectZoho(api: ApiClient) {
  return api.del(`/integrations/zoho`, integrationDisconnectResponse);
}

export function useDisconnectZoho(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => disconnectZoho(api) });
}

/** GET /integrations/zoho/backfill — How many leads from before the connection could be sent to Zoho CRM, how many sends are waiting, and what stops a request (roles: owner, admin) — ADR 0056. */
export function getZohoBackfill(api: ApiClient) {
  return api.get(`/integrations/zoho/backfill`, integrationBackfillStatus);
}

export function useGetZohoBackfill(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getZohoBackfill'], queryFn: () => getZohoBackfill(api), ...options });
}

/** POST /integrations/zoho/backfill — Queue the leads from before the connection for Zoho CRM: open and parked leads with no Zoho lead linked, 5,000 a request at most, sent at about 100 a minute; a repeat queues only what is left (roles: owner, admin) — ADR 0056. */
export function startZohoBackfill(api: ApiClient) {
  return api.post(`/integrations/zoho/backfill`, {}, integrationBackfillResponse);
}

export function useStartZohoBackfill(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => startZohoBackfill(api) });
}

/** GET /integrations/zoho/import — The newest run that brought Zoho CRM leads in as leads (running or finished, with its counts), what stops a new one, and the leads the plan still has room for (roles: owner, admin) — ADR 0056. */
export function getZohoImport(api: ApiClient) {
  return api.get(`/integrations/zoho/import`, hubspotImportStatus);
}

export function useGetZohoImport(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getZohoImport'], queryFn: () => getZohoImport(api), ...options });
}

/** POST /integrations/zoho/import — Bring the leads of one view of the Leads module of Zoho CRM into a funnel as leads, by a job that the `run` in the answer follows: a Zoho lead with a real phone number and no lead in the funnel becomes a lead with no consent to be called; 5,000 new leads a run, one run at a time (roles: owner, admin) — ADR 0056. */
export function startZohoImport(api: ApiClient, body: z.input<typeof startZohoImportRequest>) {
  return api.post(`/integrations/zoho/import`, body, hubspotImportStatus);
}

export function useStartZohoImport(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof startZohoImportRequest> }) => startZohoImport(api, vars.body) });
}

/** GET /integrations/zoho/views — The views of the Leads module of the connected Zoho CRM account, read from Zoho now (roles: owner, admin) — ADR 0056. */
export function getZohoViews(api: ApiClient) {
  return api.get(`/integrations/zoho/views`, zohoViewsResponse);
}

export function useGetZohoViews(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getZohoViews'], queryFn: () => getZohoViews(api), ...options });
}

/** GET /invites — Unaccepted invitations, each with its server-derived status (pending or expired) (roles: owner, admin). */
export function listInvites(api: ApiClient) {
  return api.get(`/invites`, inviteResponse.array());
}

export function useListInvites(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listInvites'], queryFn: () => listInvites(api), ...options });
}

/** POST /invites — Invite by email (the invitation is emailed), or resend: replaces any unaccepted invite for that address; the token is returned once (roles: owner, admin) — §6.1. */
export function createInvite(api: ApiClient, body: z.input<typeof inviteRequest>) {
  return api.post(`/invites`, body, inviteResponse);
}

export function useCreateInvite(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof inviteRequest> }) => createInvite(api, vars.body) });
}

/** DELETE /invites/:id — Revoke an invitation (roles: owner, admin). */
export function revokeInvite(api: ApiClient, params: { id: string }) {
  return api.del(`/invites/${enc(params.id)}`, revokedResponse);
}

export function useRevokeInvite(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => revokeInvite(api, vars.params) });
}

/** POST /invites/:token/accept — A8 — accept an invitation as the signed-in user. */
export function acceptInvite(api: ApiClient, params: { token: string }) {
  return api.post(`/invites/${enc(params.token)}/accept`, {}, acceptInviteResponse);
}

export function useAcceptInvite(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { token: string } }) => acceptInvite(api, vars.params) });
}

/** GET /invites/:token/hint — A8 public — the invited address, so sign-in and sign-up open with it filled in — §6.3 A8. */
export function inviteHint(api: ApiClient, params: { token: string }) {
  return api.get(`/invites/${enc(params.token)}/hint`, inviteHintResponse);
}

export function useInviteHint(api: ApiClient, params: { token: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['inviteHint', params], queryFn: () => inviteHint(api, params), ...options });
}

/** GET /invites/:token/preview — A8 — the workspace, inviter and role behind an invitation, for the invited address only. */
export function previewInvite(api: ApiClient, params: { token: string }) {
  return api.get(`/invites/${enc(params.token)}/preview`, invitePreviewResponse);
}

export function usePreviewInvite(api: ApiClient, params: { token: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['previewInvite', params], queryFn: () => previewInvite(api, params), ...options });
}

/** GET /jobs/:id — Poll a 202 job (fallback for SSE). */
export function getJob(api: ApiClient, params: { id: string }) {
  return api.get(`/jobs/${enc(params.id)}`, jobResponse);
}

export function useGetJob(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getJob', params], queryFn: () => getJob(api, params), ...options });
}

/** GET /knowledge — Sources across agents, filterable. */
export function listKnowledge(api: ApiClient, query?: z.input<typeof knowledgeQuery>) {
  return api.get(`/knowledge${qs(query)}`, knowledgeSourceResponse.array());
}

export function useListKnowledge(api: ApiClient, query?: z.input<typeof knowledgeQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listKnowledge', query ?? null], queryFn: () => listKnowledge(api, query), ...options });
}

/** POST /knowledge — Same as the agent-scoped route, with `agent_id` in the body (202) (roles: owner, admin, editor). */
export function addKnowledge(api: ApiClient, body: z.input<typeof createKnowledgeRequest>) {
  return api.post(`/knowledge`, body, knowledgeSourceResponse);
}

export function useAddKnowledge(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createKnowledgeRequest> }) => addKnowledge(api, vars.body) });
}

/** DELETE /knowledge/:id — Remove a source (platform copy first) (roles: owner, admin, editor). */
export function deleteKnowledge(api: ApiClient, params: { id: string }) {
  return api.del(`/knowledge/${enc(params.id)}`, knowledgeDeletedResponse);
}

export function useDeleteKnowledge(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => deleteKnowledge(api, vars.params) });
}

/** GET /knowledge/:id — One source and its sync state. */
export function getKnowledge(api: ApiClient, params: { id: string }) {
  return api.get(`/knowledge/${enc(params.id)}`, knowledgeSourceResponse);
}

export function useGetKnowledge(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getKnowledge', params], queryFn: () => getKnowledge(api, params), ...options });
}

/** GET /leads — C1 table — leads matching the filters, a page with the total; a viewer sees the phone masked — CRM §13, ADR 0053. */
export function listLeads(api: ApiClient, query?: z.input<typeof leadsQuery>) {
  return api.get(`/leads${qs(query)}`, leadsPage);
}

export function useListLeads(api: ApiClient, query?: z.input<typeof leadsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listLeads', query ?? null], queryFn: () => listLeads(api, query), ...options });
}

/** POST /leads — C1 "+ Lead" — a lead for a person (found or created by phone) in a funnel at an open stage (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function createLead(api: ApiClient, body: z.input<typeof createLeadRequest>) {
  return api.post(`/leads`, body, leadDetail);
}

export function useCreateLead(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createLeadRequest> }) => createLead(api, vars.body) });
}

/** DELETE /leads/:id — Delete a lead (kept for its calls and history, never listed again) (roles: owner, admin) — CRM §13, ADR 0053. */
export function deleteLead(api: ApiClient, params: { id: string }) {
  return api.del(`/leads/${enc(params.id)}`, deletedResponse);
}

export function useDeleteLead(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => deleteLead(api, vars.params) });
}

/** GET /leads/:id — C2 — one lead with its card fields, linked leads and newest timeline entries — CRM §13, ADR 0053. */
export function getLead(api: ApiClient, params: { id: string }) {
  return api.get(`/leads/${enc(params.id)}`, leadDetail);
}

export function useGetLead(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getLead', params], queryFn: () => getLead(api, params), ...options });
}

/** PATCH /leads/:id — C1/C2 — edit the person, the owner, tags, interest, value, card fields, or pause dialing (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function updateLead(api: ApiClient, params: { id: string }, body: z.input<typeof updateLeadRequest>) {
  return api.patch(`/leads/${enc(params.id)}`, body, leadDetail);
}

export function useUpdateLead(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof updateLeadRequest> }) => updateLead(api, vars.params, vars.body) });
}

/** POST /leads/:id/consent — Record calling consent on a lead: who agreed, when, how and the evidence. A new consent record; this lead only; places and queues no call (roles: owner, admin, editor) — CRM §15, ADR 0053 §17. */
export function recordLeadConsent(api: ApiClient, params: { id: string }, body: z.input<typeof recordLeadConsentRequest>) {
  return api.post(`/leads/${enc(params.id)}/consent`, body, leadDetail);
}

export function useRecordLeadConsent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof recordLeadConsentRequest> }) => recordLeadConsent(api, vars.params, vars.body) });
}

/** POST /leads/:id/consent-suggestions/:suggestionId/confirm — Confirm calling consent the after-call read heard on a call: the member's confirmation writes the consent record, with the words heard; places no call (roles: owner, admin, editor) — CRM §15, ADR 0053 §18. */
export function confirmLeadConsentSuggestion(api: ApiClient, params: { id: string; suggestionId: string }) {
  return api.post(`/leads/${enc(params.id)}/consent-suggestions/${enc(params.suggestionId)}/confirm`, {}, leadDetail);
}

export function useConfirmLeadConsentSuggestion(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; suggestionId: string } }) => confirmLeadConsentSuggestion(api, vars.params) });
}

/** POST /leads/:id/consent-suggestions/:suggestionId/reject — Reject a consent suggestion: it is closed and the lead's consent is unchanged (roles: owner, admin, editor) — CRM §15, ADR 0053 §18. */
export function rejectLeadConsentSuggestion(api: ApiClient, params: { id: string; suggestionId: string }, body: z.input<typeof rejectConsentSuggestionRequest>) {
  return api.post(`/leads/${enc(params.id)}/consent-suggestions/${enc(params.suggestionId)}/reject`, body, leadDetail);
}

export function useRejectLeadConsentSuggestion(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string; suggestionId: string }; body: z.input<typeof rejectConsentSuggestionRequest> }) => rejectLeadConsentSuggestion(api, vars.params, vars.body) });
}

/** POST /leads/:id/consent/withdraw — Remove a lead's calling consent: a withdrawn record beside the kept history, the lead back to none, its queued calls cancelled (roles: owner, admin, editor) — CRM §15, ADR 0053 §17. */
export function withdrawLeadConsent(api: ApiClient, params: { id: string }, body: z.input<typeof withdrawLeadConsentRequest>) {
  return api.post(`/leads/${enc(params.id)}/consent/withdraw`, body, leadDetail);
}

export function useWithdrawLeadConsent(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof withdrawLeadConsentRequest> }) => withdrawLeadConsent(api, vars.params, vars.body) });
}

/** POST /leads/:id/dnc — C2 "Mark DNC" — the person's phone goes on the workspace's do-not-call list (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function markLeadDnc(api: ApiClient, params: { id: string }, body: z.input<typeof leadDncRequest>) {
  return api.post(`/leads/${enc(params.id)}/dnc`, body, leadDetail);
}

export function useMarkLeadDnc(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof leadDncRequest> }) => markLeadDnc(api, vars.params, vars.body) });
}

/** POST /leads/:id/handoff — C1/C2 "Hand off" — a new linked lead for the same person in another funnel; consent carries over, do-not-call refuses (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function handOffLead(api: ApiClient, params: { id: string }, body: z.input<typeof leadHandoffRequest>) {
  return api.post(`/leads/${enc(params.id)}/handoff`, body, leadDetail);
}

export function useHandOffLead(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof leadHandoffRequest> }) => handOffLead(api, vars.params, vars.body) });
}

/** POST /leads/:id/merge — C2 "Merge with…" — fold a duplicate lead of the same funnel into this open lead (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function mergeLead(api: ApiClient, params: { id: string }, body: z.input<typeof leadMergeRequest>) {
  return api.post(`/leads/${enc(params.id)}/merge`, body, leadDetail);
}

export function useMergeLead(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof leadMergeRequest> }) => mergeLead(api, vars.params, vars.body) });
}

/** POST /leads/:id/notes — C2 "Add note" — a note on the lead's timeline (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function addLeadNote(api: ApiClient, params: { id: string }, body: z.input<typeof leadNoteRequest>) {
  return api.post(`/leads/${enc(params.id)}/notes`, body, leadTimelineItem);
}

export function useAddLeadNote(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof leadNoteRequest> }) => addLeadNote(api, vars.params, vars.body) });
}

/** PATCH /leads/:id/stage — C1 drag / C2 Advance and Mark lost — a manual stage move; back needs a reason, Lost a lost reason (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function moveLeadStage(api: ApiClient, params: { id: string }, body: z.input<typeof moveLeadStageRequest>) {
  return api.patch(`/leads/${enc(params.id)}/stage`, body, leadDetail);
}

export function useMoveLeadStage(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof moveLeadStageRequest> }) => moveLeadStage(api, vars.params, vars.body) });
}

/** GET /leads/board — C1 board — one column per stage of a funnel (the default funnel when none is named) with its count and first cards — CRM §13, ADR 0053. */
export function getLeadsBoard(api: ApiClient, query?: z.input<typeof leadsBoardQuery>) {
  return api.get(`/leads/board${qs(query)}`, leadsBoardResponse);
}

export function useGetLeadsBoard(api: ApiClient, query?: z.input<typeof leadsBoardQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getLeadsBoard', query ?? null], queryFn: () => getLeadsBoard(api, query), ...options });
}

/** POST /leads/bulk — C1 bulk actions — move stage, assign owner, mark DNC, pause or resume dialing, hand off, add tag, delete (owner/admin) (roles: owner, admin, editor) — CRM §13, ADR 0053. */
export function bulkLeads(api: ApiClient, body: z.input<typeof leadsBulkRequest>) {
  return api.post(`/leads/bulk`, body, leadsBulkResponse);
}

export function useBulkLeads(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof leadsBulkRequest> }) => bulkLeads(api, vars.body) });
}

/** GET /me — The signed-in person: email, verification, this session’s second factor, Terms status — §6.3. */
export function getAccount(api: ApiClient) {
  return api.get(`/me`, accountResponse);
}

export function useGetAccount(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getAccount'], queryFn: () => getAccount(api), ...options });
}

/** POST /me/devices/forget — A4 — every remembered device asks for the second factor again — §6.3 A4. */
export function forgetRememberedDevices(api: ApiClient) {
  return api.post(`/me/devices/forget`, {}, forgetDevicesResponse);
}

export function useForgetRememberedDevices(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => forgetRememberedDevices(api) });
}

/** POST /me/mfa/disable — D6 — turn two-factor off, after a fresh challenge — §10 D6 Security. */
export function disableMfa(api: ApiClient) {
  return api.post(`/me/mfa/disable`, {}, mfaDisableResponse);
}

export function useDisableMfa(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => disableMfa(api) });
}

/** GET /me/sign-in-methods — D6 — the sign-in methods linked to this person — §10 D6 Security. */
export function getSignInMethods(api: ApiClient) {
  return api.get(`/me/sign-in-methods`, signInMethodsResponse);
}

export function useGetSignInMethods(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getSignInMethods'], queryFn: () => getSignInMethods(api), ...options });
}

/** POST /me/terms — A1 — accept the Terms of Service and Privacy Policy in force (409 for another version) — §6.3 A1. */
export function acceptTerms(api: ApiClient, body: z.input<typeof termsAcceptRequest>) {
  return api.post(`/me/terms`, body, termsStatus);
}

export function useAcceptTerms(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof termsAcceptRequest> }) => acceptTerms(api, vars.body) });
}

/** POST /me/verification-email — A2 — send the verification email again (60-second cooldown, 5 an hour) — §6.3 A2. */
export function resendVerificationEmail(api: ApiClient) {
  return api.post(`/me/verification-email`, {}, verificationEmailResponse);
}

export function useResendVerificationEmail(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => resendVerificationEmail(api) });
}

/** GET /members — Members and their roles. */
export function listMembers(api: ApiClient) {
  return api.get(`/members`, memberResponse.array());
}

export function useListMembers(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listMembers'], queryFn: () => listMembers(api), ...options });
}

/** DELETE /members/:id — Remove a member (roles: owner, admin). */
export function removeMember(api: ApiClient, params: { id: string }) {
  return api.del(`/members/${enc(params.id)}`, removedResponse);
}

export function useRemoveMember(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => removeMember(api, vars.params) });
}

/** PATCH /members/:id — Change a member’s role (roles: owner, admin) — §6.1. */
export function updateMember(api: ApiClient, params: { id: string }, body: z.input<typeof updateMemberRequest>) {
  return api.patch(`/members/${enc(params.id)}`, body, memberResponse);
}

export function useUpdateMember(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof updateMemberRequest> }) => updateMember(api, vars.params, vars.body) });
}

/** GET /notifications — §7.2 bell — the caller’s recent notifications from the outbox, newest first, with the unread count — §7.2, §13.1. */
export function listNotifications(api: ApiClient) {
  return api.get(`/notifications`, notificationsResponse);
}

export function useListNotifications(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listNotifications'], queryFn: () => listNotifications(api), ...options });
}

/** POST /notifications/seen — §7.2 bell — the caller opened it; everything up to now is read — §7.2. */
export function markNotificationsSeen(api: ApiClient) {
  return api.post(`/notifications/seen`, {}, notificationsSeenResponse);
}

export function useMarkNotificationsSeen(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => markNotificationsSeen(api) });
}

/** GET /numbers — D4 — every number, including released ones. */
export function listNumbers(api: ApiClient) {
  return api.get(`/numbers`, phoneNumberResponse.array());
}

export function useListNumbers(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listNumbers'], queryFn: () => listNumbers(api), ...options });
}

/** DELETE /numbers/:id — Release on the platform first; the row stays as released (roles: owner, admin). */
export function releaseNumber(api: ApiClient, params: { id: string }) {
  return api.del(`/numbers/${enc(params.id)}`, releasedResponse);
}

export function useReleaseNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => releaseNumber(api, vars.params) });
}

/** GET /numbers/:id — One number. */
export function getNumber(api: ApiClient, params: { id: string }) {
  return api.get(`/numbers/${enc(params.id)}`, phoneNumberResponse);
}

export function useGetNumber(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getNumber', params], queryFn: () => getNumber(api, params), ...options });
}

/** PATCH /numbers/:id — Routing and labels: agent, hours, transfer targets, blocklist, pause, the forwarded line (roles: owner, admin, editor). */
export function updateNumber(api: ApiClient, params: { id: string }, body: z.input<typeof updateNumberRequest>) {
  return api.patch(`/numbers/${enc(params.id)}`, body, phoneNumberResponse);
}

export function useUpdateNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof updateNumberRequest> }) => updateNumber(api, vars.params, vars.body) });
}

/** POST /numbers/:id/forwarding/test — D17 — ring the customer's own line from an Option B number and watch for it to be forwarded back (roles: owner, admin, editor). */
export function testNumberForwarding(api: ApiClient, params: { id: string }) {
  return api.post(`/numbers/${enc(params.id)}/forwarding/test`, {}, phoneNumberResponse);
}

export function useTestNumberForwarding(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => testNumberForwarding(api, vars.params) });
}

/** POST /numbers/:id/sip/verify — D16 — re-check an imported SIP trunk (optionally with new credentials) and re-sync the platform copy (roles: owner, admin). */
export function verifyNumberSip(api: ApiClient, params: { id: string }, body: z.input<typeof sipVerifyRequest>) {
  return api.post(`/numbers/${enc(params.id)}/sip/verify`, body, phoneNumberResponse);
}

export function useVerifyNumberSip(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof sipVerifyRequest> }) => verifyNumberSip(api, vars.params, vars.body) });
}

/** POST /numbers/buy — Option A — buy a number and bind it, as a job (202) (roles: owner, admin). */
export function buyNumber(api: ApiClient, body: z.input<typeof buyNumberRequest>) {
  return api.post(`/numbers/buy`, body, numberAccepted);
}

export function useBuyNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof buyNumberRequest> }) => buyNumber(api, vars.body) });
}

/** GET /numbers/forwarding-guide — Option B — carrier forwarding steps — §11.2. */
export function getForwardingGuide(api: ApiClient, query?: z.input<typeof forwardingGuideQuery>) {
  return api.get(`/numbers/forwarding-guide${qs(query)}`, forwardingGuide);
}

export function useGetForwardingGuide(api: ApiClient, query?: z.input<typeof forwardingGuideQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getForwardingGuide', query ?? null], queryFn: () => getForwardingGuide(api, query), ...options });
}

/** POST /numbers/import — Option C — import a SIP trunk, as a job (202) (roles: owner, admin). */
export function importNumber(api: ApiClient, body: z.input<typeof importNumberRequest>) {
  return api.post(`/numbers/import`, body, numberAccepted);
}

export function useImportNumber(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof importNumberRequest> }) => importNumber(api, vars.body) });
}

/** GET /outbound — D18 — the D6 Outbound calling tab: business verification, voicemail setting, caller IDs, today's use — ADR 0031. */
export function getOutboundOverview(api: ApiClient) {
  return api.get(`/outbound`, outboundOverview);
}

export function useGetOutboundOverview(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getOutboundOverview'], queryFn: () => getOutboundOverview(api), ...options });
}

/** POST /outbound/kyc — D18 — submit the business details for verification (moves the workspace to pending) (roles: owner, admin) — ADR 0031 §1. */
export function submitKyc(api: ApiClient, body: z.input<typeof kycDetails>) {
  return api.post(`/outbound/kyc`, body, outboundOverview);
}

export function useSubmitKyc(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof kycDetails> }) => submitKyc(api, vars.body) });
}

/** PUT /outbound/settings — D18 — what an outbound call does at a voicemail box (roles: owner, admin) — ADR 0031 §5. */
export function updateOutboundSettings(api: ApiClient, body: z.input<typeof outboundSettings>) {
  return api.put(`/outbound/settings`, body, outboundOverview);
}

export function useUpdateOutboundSettings(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof outboundSettings> }) => updateOutboundSettings(api, vars.body) });
}

/** GET /pricing — Current pricing config: packs, rates, recurring charges, wallet policy — §5, §13.12. */
export function getPricing(api: ApiClient, query?: z.input<typeof pricingQuery>) {
  return api.get(`/pricing${qs(query)}`, pricingResponse);
}

export function useGetPricing(api: ApiClient, query?: z.input<typeof pricingQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getPricing', query ?? null], queryFn: () => getPricing(api, query), ...options });
}

/** GET /sessions — D6 Security — where you are signed in: your own sessions, any workspace — §6.2. */
export function listSessions(api: ApiClient) {
  return api.get(`/sessions`, accountSessionsResponse);
}

export function useListSessions(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listSessions'], queryFn: () => listSessions(api), ...options });
}

/** DELETE /sessions/:id — D6 Security — sign one of your sessions out and revoke its refresh tokens — §6.2. */
export function endSession(api: ApiClient, params: { id: string }) {
  return api.del(`/sessions/${enc(params.id)}`, endSessionResponse);
}

export function useEndSession(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string } }) => endSession(api, vars.params) });
}

/** GET /stats — D1 — totals, per-day series and (D17) real callers per channel, in the workspace timezone. */
export function getStats(api: ApiClient, query?: z.input<typeof statsQuery>) {
  return api.get(`/stats${qs(query)}`, statsResponse);
}

export function useGetStats(api: ApiClient, query?: z.input<typeof statsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getStats', query ?? null], queryFn: () => getStats(api, query), ...options });
}

/** GET /support/tickets — D7 Help — this workspace’s tickets, newest first, public thread only — §16, admin §4 SA4. */
export function listSupportTickets(api: ApiClient, query?: z.input<typeof supportTicketsQuery>) {
  return api.get(`/support/tickets${qs(query)}`, paginated(supportTicketResponse));
}

export function useListSupportTickets(api: ApiClient, query?: z.input<typeof supportTicketsQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listSupportTickets', query ?? null], queryFn: () => listSupportTickets(api, query), ...options });
}

/** POST /support/tickets — D7 Help — open a support ticket with a first message (roles: owner, admin, editor) — §16, admin §4 SA4. */
export function createSupportTicket(api: ApiClient, body: z.input<typeof createSupportTicketRequest>) {
  return api.post(`/support/tickets`, body, supportTicketResponse);
}

export function useCreateSupportTicket(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createSupportTicketRequest> }) => createSupportTicket(api, vars.body) });
}

/** POST /support/tickets/:id/messages — D7 Help — reply on a ticket; a pending or resolved ticket reopens (roles: owner, admin, editor) — §16, admin §4 SA4. */
export function replySupportTicket(api: ApiClient, params: { id: string }, body: z.input<typeof supportTicketMessageRequest>) {
  return api.post(`/support/tickets/${enc(params.id)}/messages`, body, supportTicketResponse);
}

export function useReplySupportTicket(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof supportTicketMessageRequest> }) => replySupportTicket(api, vars.params, vars.body) });
}

/** GET /templates — W1 — the template catalogue — §9.2. */
export function listTemplates(api: ApiClient) {
  return api.get(`/templates`, templateSummary.array());
}

export function useListTemplates(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listTemplates'], queryFn: () => listTemplates(api), ...options });
}

/** GET /voices — W3 — the voice catalogue with tier badges. */
export function listVoices(api: ApiClient, query?: z.input<typeof voicesQuery>) {
  return api.get(`/voices${qs(query)}`, voicesResponse);
}

export function useListVoices(api: ApiClient, query?: z.input<typeof voicesQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listVoices', query ?? null], queryFn: () => listVoices(api, query), ...options });
}

/** POST /voices/:id/preview — W3 — a preview clip for one voice. */
export function previewVoice(api: ApiClient, params: { id: string }, body: z.input<typeof voicePreviewRequest>) {
  return api.post(`/voices/${enc(params.id)}/preview`, body, voicePreviewResponse);
}

export function usePreviewVoice(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { id: string }; body: z.input<typeof voicePreviewRequest> }) => previewVoice(api, vars.params, vars.body) });
}

/** GET /wallet — D5 — balance, plan, next expiry, auto top-up. */
export function getWallet(api: ApiClient) {
  return api.get(`/wallet`, walletResponse);
}

export function useGetWallet(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getWallet'], queryFn: () => getWallet(api), ...options });
}

/** PUT /wallet/auto-topup — §5.4 — auto top-up settings (roles: owner, admin). */
export function updateAutoTopup(api: ApiClient, body: z.input<typeof autoTopupRequest>) {
  return api.put(`/wallet/auto-topup`, body, autoTopup);
}

export function useUpdateAutoTopup(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof autoTopupRequest> }) => updateAutoTopup(api, vars.body) });
}

/** POST /wallet/checkout — §13.7 — a hosted Checkout session for a pack, or `in_review` for a first purchase over the §17 limit (roles: owner, admin). */
export function createCheckout(api: ApiClient, body: z.input<typeof checkoutRequest>) {
  return api.post(`/wallet/checkout`, body, checkoutResponse);
}

export function useCreateCheckout(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof checkoutRequest> }) => createCheckout(api, vars.body) });
}

/** POST /wallet/checkout/confirm — §13.7 — back from Stripe: verify the session with Stripe and credit the pack if the webhook has not (roles: owner, admin). */
export function confirmCheckout(api: ApiClient, body: z.input<typeof checkoutConfirmRequest>) {
  return api.post(`/wallet/checkout/confirm`, body, checkoutConfirmResponse);
}

export function useConfirmCheckout(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof checkoutConfirmRequest> }) => confirmCheckout(api, vars.body) });
}

/** GET /wallet/invoices — Stripe invoices mirrored for the workspace (roles: owner, admin). */
export function listInvoices(api: ApiClient, query?: z.input<typeof invoicesQuery>) {
  return api.get(`/wallet/invoices${qs(query)}`, paginated(invoiceResponse));
}

export function useListInvoices(api: ApiClient, query?: z.input<typeof invoicesQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listInvoices', query ?? null], queryFn: () => listInvoices(api, query), ...options });
}

/** GET /wallet/invoices/:id/links — The invoice page and PDF links as the payment provider issues them now (roles: owner, admin). */
export function getInvoiceLinks(api: ApiClient, params: { id: string }) {
  return api.get(`/wallet/invoices/${enc(params.id)}/links`, invoiceLinksResponse);
}

export function useGetInvoiceLinks(api: ApiClient, params: { id: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getInvoiceLinks', params], queryFn: () => getInvoiceLinks(api, params), ...options });
}

/** GET /wallet/ledger — Every credit movement. */
export function listLedger(api: ApiClient, query?: z.input<typeof ledgerQuery>) {
  return api.get(`/wallet/ledger${qs(query)}`, paginated(ledgerEntryResponse));
}

export function useListLedger(api: ApiClient, query?: z.input<typeof ledgerQuery>, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listLedger', query ?? null], queryFn: () => listLedger(api, query), ...options });
}

/** GET /wallet/lots — Credit lots and their expiry. */
export function listCreditLots(api: ApiClient) {
  return api.get(`/wallet/lots`, creditLotResponse.array());
}

export function useListCreditLots(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listCreditLots'], queryFn: () => listCreditLots(api), ...options });
}

/** POST /wallet/portal-session — A Stripe Customer Portal session (roles: owner, admin). */
export function createPortalSession(api: ApiClient, body: z.input<typeof portalSessionRequest>) {
  return api.post(`/wallet/portal-session`, body, portalSessionResponse);
}

export function useCreatePortalSession(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof portalSessionRequest> }) => createPortalSession(api, vars.body) });
}

/** GET /widget/:key — D17 public — what the embedded button shows (business and agent name, language) — §11.5. */
export function getWidgetConfig(api: ApiClient, params: { key: string }) {
  return api.get(`/widget/${enc(params.key)}`, widgetConfig);
}

export function useGetWidgetConfig(api: ApiClient, params: { key: string }, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getWidgetConfig', params], queryFn: () => getWidgetConfig(api, params), ...options });
}

/** POST /widget/:key/call — D17 public — a website visitor starts a browser call with the published agent — §11.5. */
export function startWidgetCall(api: ApiClient, params: { key: string }, body: z.input<typeof widgetCallRequest>) {
  return api.post(`/widget/${enc(params.key)}/call`, body, widgetCallResponse);
}

export function useStartWidgetCall(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { params: { key: string }; body: z.input<typeof widgetCallRequest> }) => startWidgetCall(api, vars.params, vars.body) });
}

/** GET /workspace — The current workspace with the caller’s role. */
export function getWorkspace(api: ApiClient) {
  return api.get(`/workspace`, workspaceResponse);
}

export function useGetWorkspace(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getWorkspace'], queryFn: () => getWorkspace(api), ...options });
}

/** PATCH /workspace — D6 Settings — name, timezone, hours, recording and privacy defaults (roles: owner, admin). */
export function updateWorkspace(api: ApiClient, body: z.input<typeof updateWorkspaceRequest>) {
  return api.patch(`/workspace`, body, workspaceResponse);
}

export function useUpdateWorkspace(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof updateWorkspaceRequest> }) => updateWorkspace(api, vars.body) });
}

/** GET /workspace/checklist — D1 onboarding checklist. */
export function getWorkspaceChecklist(api: ApiClient) {
  return api.get(`/workspace/checklist`, workspaceChecklist);
}

export function useGetWorkspaceChecklist(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getWorkspaceChecklist'], queryFn: () => getWorkspaceChecklist(api), ...options });
}

/** DELETE /workspace/delete-request — D6 — withdraw the open deletion request before staff carry it out (QA-081) (roles: owner) — §17. */
export function withdrawWorkspaceDeletion(api: ApiClient) {
  return api.del(`/workspace/delete-request`, revokedResponse);
}

export function useWithdrawWorkspaceDeletion(api: ApiClient) {
  return useMutation({ mutationFn: (_vars: void) => withdrawWorkspaceDeletion(api) });
}

/** GET /workspace/delete-request — D6 — the open request to delete this workspace, or null (QA-081) — §17. */
export function getWorkspaceDeletionRequest(api: ApiClient) {
  return api.get(`/workspace/delete-request`, workspaceDeletionRequest.nullable());
}

export function useGetWorkspaceDeletionRequest(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getWorkspaceDeletionRequest'], queryFn: () => getWorkspaceDeletionRequest(api), ...options });
}

/** POST /workspace/delete-request — D6 — ask for this workspace to be deleted, with its name typed; staff carry it out (§17). The open request if one exists (QA-081) (roles: owner) — §17. */
export function requestWorkspaceDeletion(api: ApiClient, body: z.input<typeof deleteWorkspaceRequest>) {
  return api.post(`/workspace/delete-request`, body, workspaceDeletionRequest);
}

export function useRequestWorkspaceDeletion(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof deleteWorkspaceRequest> }) => requestWorkspaceDeletion(api, vars.body) });
}

/** GET /workspace/notification-settings — The caller’s effective notification preferences — §15. */
export function getNotificationSettings(api: ApiClient) {
  return api.get(`/workspace/notification-settings`, notificationSettingsResponse);
}

export function useGetNotificationSettings(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['getNotificationSettings'], queryFn: () => getNotificationSettings(api), ...options });
}

/** PATCH /workspace/notification-settings — Update the caller’s own preferences. */
export function updateNotificationSettings(api: ApiClient, body: z.input<typeof updateNotificationSettingsRequest>) {
  return api.patch(`/workspace/notification-settings`, body, notificationSettingsResponse);
}

export function useUpdateNotificationSettings(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof updateNotificationSettingsRequest> }) => updateNotificationSettings(api, vars.body) });
}

/** POST /workspace/onboarding-dismiss — Save and exit the wizard: open the dashboard with a "Finish setup" card (§6.4 dismissal) (roles: owner, admin, editor) — §7.3. */
export function dismissOnboarding(api: ApiClient, body: z.input<typeof dismissOnboardingRequest>) {
  return api.post(`/workspace/onboarding-dismiss`, body, workspaceResponse);
}

export function useDismissOnboarding(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof dismissOnboardingRequest> }) => dismissOnboarding(api, vars.body) });
}

/** POST /workspace/onboarding-step — Move the wizard resume pointer forward (never back) (roles: owner, admin, editor) — §6.4. */
export function advanceOnboardingStep(api: ApiClient, body: z.input<typeof advanceOnboardingRequest>) {
  return api.post(`/workspace/onboarding-step`, body, workspaceResponse);
}

export function useAdvanceOnboardingStep(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof advanceOnboardingRequest> }) => advanceOnboardingStep(api, vars.body) });
}

/** POST /workspace/transfer-ownership — Hand the owner role to another member (roles: owner) — §6.1. */
export function transferOwnership(api: ApiClient, body: z.input<typeof transferOwnershipRequest>) {
  return api.post(`/workspace/transfer-ownership`, body, memberResponse.array());
}

export function useTransferOwnership(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof transferOwnershipRequest> }) => transferOwnership(api, vars.body) });
}

/** GET /workspaces — A7 — the workspaces the signed-in user belongs to. */
export function listMyWorkspaces(api: ApiClient) {
  return api.get(`/workspaces`, workspaceMembershipSummary.array());
}

export function useListMyWorkspaces(api: ApiClient, options: QueryHookOptions = {}) {
  return useQuery({ queryKey: ['listMyWorkspaces'], queryFn: () => listMyWorkspaces(api), ...options });
}

/** POST /workspaces — A4 — create a workspace (tenant, owner membership, trial credits) — §13.2. */
export function createWorkspace(api: ApiClient, body: z.input<typeof createWorkspaceRequest>) {
  return api.post(`/workspaces`, body, workspaceResponse);
}

export function useCreateWorkspace(api: ApiClient) {
  return useMutation({ mutationFn: (vars: { body: z.input<typeof createWorkspaceRequest> }) => createWorkspace(api, vars.body) });
}

