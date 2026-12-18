import { Body, Controller, Delete, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import { type HubSpotImportStatus, type IntegrationBackfillResponse, type IntegrationBackfillStatus, type IntegrationConnectResponse, type IntegrationDisconnectResponse, type ZohoViewsResponse, startZohoImportRequest } from '@portal/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { portalUrl } from '../../common/env';
import { type ConnectCookieScope, clearConnectCookie, readConnectCookie, setConnectCookie } from '../../common/http/connect-cookie';
import { Ctx, Public, RequireEmailVerified, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { HubSpotBackfillService } from './hubspot-backfill.service';
import { ZohoImportService } from './zoho-import.service';
import { ZohoConnectionService } from './zoho-connection.service';
import { ZOHO_CALLBACK_PATH, ZohoConfig } from './zoho.config';

/** Where the portal shows the outcome of a Zoho connection attempt. */
export function zohoReturnUrl(outcome: string): string {
  return `${portalUrl()}/app/settings/?tab=integrations&app=zoho&zoho=${encodeURIComponent(outcome)}`;
}

const ZOHO_COOKIE: ConnectCookieScope = { prefix: 'zhc', path: ZOHO_CALLBACK_PATH };
const cookieSecure = (config: ZohoConfig) => config.redirectUri.startsWith('https:');

/** ADR 0056: the workspace's Zoho CRM connection. Owner/admin, like HubSpot's. */
@Controller('integrations/zoho')
export class ZohoController {
  constructor(
    private readonly zoho: ZohoConnectionService,
    private readonly config: ZohoConfig,
    private readonly backfill: HubSpotBackfillService,
    private readonly imports: ZohoImportService,
  ) {}

  @Get('views')
  @Roles('owner', 'admin')
  views(@Ctx() ctx: WorkspaceContext): Promise<ZohoViewsResponse> {
    return this.imports.views(ctx);
  }

  @Get('import')
  @Roles('owner', 'admin')
  importStatus(@Ctx() ctx: WorkspaceContext): Promise<HubSpotImportStatus> {
    return this.imports.status(ctx);
  }

  @Post('import')
  @HttpCode(200)
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  startImport(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<HubSpotImportStatus> {
    return this.imports.start(ctx, startZohoImportRequest.parse(body ?? {}));
  }

  @Get('backfill')
  @Roles('owner', 'admin')
  backfillStatus(@Ctx() ctx: WorkspaceContext): Promise<IntegrationBackfillStatus> {
    return this.backfill.status(ctx, 'zoho');
  }

  @Post('backfill')
  @HttpCode(200)
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  startBackfill(@Ctx() ctx: WorkspaceContext): Promise<IntegrationBackfillResponse> {
    return this.backfill.start(ctx, 'zoho');
  }

  @Post('connect')
  @HttpCode(200)
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  async connect(@Ctx() ctx: WorkspaceContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<IntegrationConnectResponse> {
    const { url, state, browserKey } = await this.zoho.startConnect(ctx);
    // The portal sends this request with credentials so the browser keeps the cookie.
    reply.header('set-cookie', setConnectCookie(ZOHO_COOKIE, state, browserKey, cookieSecure(this.config)));
    return { url };
  }

  @Delete()
  @Roles('owner', 'admin')
  disconnect(@Ctx() ctx: WorkspaceContext): Promise<IntegrationDisconnectResponse> {
    return this.zoho.disconnect(ctx);
  }
}

/**
 * Where Zoho sends the browser after its consent screen. `@Public()`: the browser comes from
 * Zoho with no token of ours, and the one-time `state` is what names the workspace. Always a
 * redirect to the portal, never a JSON error: a person is looking at this.
 */
@Public()
@Controller('integrations/zoho')
export class ZohoCallbackController {
  constructor(
    private readonly zoho: ZohoConnectionService,
    private readonly config: ZohoConfig,
  ) {}

  @Get('callback')
  async callback(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const state = text(query.state);
    const browserKey = state ? readConnectCookie(ZOHO_COOKIE, request.headers.cookie, state) : undefined;
    const outcome = await this.zoho.finishConnect(
      { state, code: text(query.code), error: text(query.error), location: text(query.location), accountsServer: text(query['accounts-server']) },
      request.ip ?? null,
      browserKey,
    );
    if (browserKey && state) reply.header('set-cookie', clearConnectCookie(ZOHO_COOKIE, state, cookieSecure(this.config)));
    // The address in the bar still holds Zoho's `code`; it must not be cached or sent on as a referrer.
    await reply.code(302).header('location', zohoReturnUrl(outcome)).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').send();
  }
}
