import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req, Res } from '@nestjs/common';
import {
  type AutomationItem,
  type AutomationsResponse,
  type IntegrationConnectResponse,
  type IntegrationDisconnectResponse,
  type IntegrationsOverview,
  setAutomationRequest,
} from '@portal/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { portalUrl } from '../../common/env';
import { type ConnectCookieScope, clearConnectCookie, readConnectCookie, setConnectCookie } from '../../common/http/connect-cookie';
import { Ctx, Public, RequireEmailVerified, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { AutomationsService } from './automations.service';
import { HubSpotConnectionService } from './hubspot-connection.service';
import { HUBSPOT_CALLBACK_PATH, HubSpotConfig } from './hubspot.config';

/** The automation catalogue and the workspace's switches (Settings → Integrations). */
@Controller('automations')
export class AutomationsController {
  constructor(private readonly automations: AutomationsService) {}

  @Get()
  @Roles('owner', 'admin')
  list(@Ctx() ctx: WorkspaceContext): Promise<AutomationsResponse> {
    return this.automations.list(ctx);
  }

  @Put(':id')
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  set(@Ctx() ctx: WorkspaceContext, @Param('id') id: string, @Body() body: unknown): Promise<AutomationItem> {
    return this.automations.set(ctx, id, setAutomationRequest.parse(body ?? {}));
  }
}

/** Where the portal shows the outcome of a HubSpot connection attempt. */
export function hubspotReturnUrl(outcome: string): string {
  return `${portalUrl()}/app/settings/?tab=integrations&app=hubspot&hubspot=${encodeURIComponent(outcome)}`;
}

const HUBSPOT_COOKIE: ConnectCookieScope = { prefix: 'hsc', path: HUBSPOT_CALLBACK_PATH };
const cookieSecure = (config: HubSpotConfig) => config.redirectUri.startsWith('https:');

/** ADR 0055: the workspace's connections to other products. All of it is owner/admin, like the catalogue. */
@Controller('integrations')
export class IntegrationsController {
  constructor(
    private readonly hubspot: HubSpotConnectionService,
    private readonly config: HubSpotConfig,
  ) {}

  @Get()
  @Roles('owner', 'admin')
  async overview(@Ctx() ctx: WorkspaceContext): Promise<IntegrationsOverview> {
    return { items: [await this.hubspot.overview(ctx)] };
  }

  @Post('hubspot/connect')
  @HttpCode(200)
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  async connect(@Ctx() ctx: WorkspaceContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<IntegrationConnectResponse> {
    const { url, state, browserKey } = await this.hubspot.startConnect(ctx);
    // The portal sends this request with credentials so the browser keeps the cookie.
    reply.header('set-cookie', setConnectCookie(HUBSPOT_COOKIE, state, browserKey, cookieSecure(this.config)));
    return { url };
  }

  @Delete('hubspot')
  @Roles('owner', 'admin')
  disconnect(@Ctx() ctx: WorkspaceContext): Promise<IntegrationDisconnectResponse> {
    return this.hubspot.disconnect(ctx);
  }
}

/**
 * Where HubSpot sends the browser after its consent screen. `@Public()`: the browser comes
 * from HubSpot with no token of ours, and the one-time `state` is what names the workspace.
 * Always a redirect to the portal, never a JSON error: a person is looking at this.
 */
@Public()
@Controller('integrations/hubspot')
export class HubSpotCallbackController {
  constructor(
    private readonly hubspot: HubSpotConnectionService,
    private readonly config: HubSpotConfig,
  ) {}

  @Get('callback')
  async callback(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const state = text(query.state);
    const browserKey = state ? readConnectCookie(HUBSPOT_COOKIE, request.headers.cookie, state) : undefined;
    const outcome = await this.hubspot.finishConnect({ state, code: text(query.code), error: text(query.error) }, request.ip ?? null, browserKey);
    if (browserKey && state) reply.header('set-cookie', clearConnectCookie(HUBSPOT_COOKIE, state, cookieSecure(this.config)));
    // The address in the bar still holds HubSpot's `code`; it must not be cached or sent on as a referrer.
    await reply.code(302).header('location', hubspotReturnUrl(outcome)).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').send();
  }
}
