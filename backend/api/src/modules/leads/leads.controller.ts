import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Res } from '@nestjs/common';
import { Readable } from 'node:stream';
import type { FastifyReply } from 'fastify';
import {
  type DeletedResponse,
  type LeadDetail,
  type LeadTimelineItem,
  type LeadsBoardResponse,
  type LeadsBulkResponse,
  type LeadsPage,
  createLeadRequest,
  leadDncRequest,
  recordLeadConsentRequest,
  withdrawLeadConsentRequest,
  rejectConsentSuggestionRequest,
  leadHandoffRequest,
  leadMergeRequest,
  leadNoteRequest,
  leadsBoardQuery,
  leadsBulkRequest,
  leadsExportRequest,
  leadsQuery,
  moveLeadStageRequest,
  updateLeadRequest,
} from '@portal/schemas';
import { Ctx, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { LeadsService } from './leads.service';

/**
 * CRM §13 Leads (C1 board and table, C2 lead detail). Any member reads, a viewer with the
 * phone masked; editors and up write; owners and admins delete (CRM §10).
 */
@Controller('leads')
export class LeadsController {
  constructor(private readonly leads: LeadsService) {}

  @Get()
  list(@Ctx() ctx: WorkspaceContext, @Query() query: Record<string, unknown>): Promise<LeadsPage> {
    return this.leads.list(ctx, leadsQuery.parse(query));
  }

  @Get('board')
  board(@Ctx() ctx: WorkspaceContext, @Query() query: Record<string, unknown>): Promise<LeadsBoardResponse> {
    return this.leads.board(ctx, leadsBoardQuery.parse(query));
  }

  @Post()
  @Roles('owner', 'admin', 'editor')
  create(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.create(ctx, createLeadRequest.parse(body ?? {}));
  }

  @Post('bulk')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  bulk(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<LeadsBulkResponse> {
    return this.leads.bulk(ctx, leadsBulkRequest.parse(body ?? {}));
  }

  /** C1 "Export CSV", streamed as it is read; the same filters as the table, or the selected ids. */
  @Post('export')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  async export(@Ctx() ctx: WorkspaceContext, @Body() body: unknown, @Res() reply: FastifyReply): Promise<void> {
    const request = leadsExportRequest.parse(body ?? {});
    const rows = await this.leads.exportCsv(ctx, request);
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    void reply
      .code(200)
      .headers({
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="leads-${stamp}.csv"`,
        'cache-control': 'private, no-store',
      })
      .send(Readable.from(rows));
  }

  @Get(':id')
  get(@Ctx() ctx: WorkspaceContext, @Param('id') id: string): Promise<LeadDetail> {
    return this.leads.get(ctx, id);
  }

  @Patch(':id')
  @Roles('owner', 'admin', 'editor')
  update(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.update(ctx, id, updateLeadRequest.parse(body ?? {}));
  }

  @Patch(':id/stage')
  @Roles('owner', 'admin', 'editor')
  moveStage(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.moveStage(ctx, id, moveLeadStageRequest.parse(body ?? {}));
  }

  @Post(':id/notes')
  @Roles('owner', 'admin', 'editor')
  addNote(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadTimelineItem> {
    return this.leads.addNote(ctx, id, leadNoteRequest.parse(body ?? {}).text);
  }

  @Post(':id/handoff')
  @Roles('owner', 'admin', 'editor')
  handoff(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.handoff(ctx, id, leadHandoffRequest.parse(body ?? {}));
  }

  @Post(':id/dnc')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  markDnc(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.markDnc(ctx, id, leadDncRequest.parse(body ?? {}).reason);
  }

  @Post(':id/consent')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  recordConsent(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.recordConsent(ctx, id, recordLeadConsentRequest.parse(body ?? {}));
  }

  @Post(':id/consent/withdraw')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  withdrawConsent(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.withdrawConsent(ctx, id, withdrawLeadConsentRequest.parse(body ?? {}).reason);
  }

  @Post(':id/consent-suggestions/:suggestionId/confirm')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  confirmConsentSuggestion(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Param('suggestionId') suggestionId: string): Promise<LeadDetail> {
    return this.leads.confirmConsentSuggestion(ctx, id, suggestionId);
  }

  @Post(':id/consent-suggestions/:suggestionId/reject')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  rejectConsentSuggestion(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Param('suggestionId') suggestionId: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.rejectConsentSuggestion(ctx, id, suggestionId, rejectConsentSuggestionRequest.parse(body ?? {}).reason);
  }

  @Post(':id/merge')
  @HttpCode(200)
  @Roles('owner', 'admin', 'editor')
  merge(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<LeadDetail> {
    return this.leads.merge(ctx, id, leadMergeRequest.parse(body ?? {}).from_lead_id);
  }

  @Delete(':id')
  @Roles('owner', 'admin')
  remove(@Ctx() ctx: WorkspaceContext, @Param('id') id: string): Promise<DeletedResponse> {
    return this.leads.remove(ctx, id);
  }
}
