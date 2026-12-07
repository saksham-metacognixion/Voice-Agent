import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put } from '@nestjs/common';
import type { FunnelResponse, FunnelTemplatesResponse, FunnelsResponse } from '@portal/schemas';
import { Ctx, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { FunnelsService } from './funnels.service';

/** CRM §13 Funnels. Reading is any member's; a funnel is the owner's and admins' to change (CRM §10). */
@Controller('funnels')
export class FunnelsController {
  constructor(private readonly funnels: FunnelsService) {}

  @Get('templates')
  templates(@Ctx() ctx: WorkspaceContext): Promise<FunnelTemplatesResponse> {
    return this.funnels.templates(ctx);
  }

  @Get()
  list(@Ctx() ctx: WorkspaceContext): Promise<FunnelsResponse> {
    return this.funnels.list(ctx);
  }

  @Post()
  @Roles('owner', 'admin')
  create(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<FunnelResponse> {
    return this.funnels.create(ctx, body);
  }

  @Get(':id')
  get(@Ctx() ctx: WorkspaceContext, @Param('id') id: string): Promise<FunnelResponse> {
    return this.funnels.get(ctx, id);
  }

  @Patch(':id')
  @Roles('owner', 'admin')
  update(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<FunnelResponse> {
    return this.funnels.update(ctx, id, body);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @Roles('owner', 'admin')
  archive(@Ctx() ctx: WorkspaceContext, @Param('id') id: string): Promise<FunnelResponse> {
    return this.funnels.archive(ctx, id);
  }

  @Post(':id/stages')
  @Roles('owner', 'admin')
  addStage(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<FunnelResponse> {
    return this.funnels.addStage(ctx, id, body);
  }

  @Put(':id/stages/order')
  @Roles('owner', 'admin')
  reorderStages(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<FunnelResponse> {
    return this.funnels.reorderStages(ctx, id, body);
  }

  @Patch(':id/stages/:stageId')
  @Roles('owner', 'admin')
  updateStage(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Param('stageId') stageId: string, @Body() body: unknown): Promise<FunnelResponse> {
    return this.funnels.updateStage(ctx, id, stageId, body);
  }

  @Delete(':id/stages/:stageId')
  @Roles('owner', 'admin')
  deleteStage(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Param('stageId') stageId: string): Promise<FunnelResponse> {
    return this.funnels.deleteStage(ctx, id, stageId);
  }
}
