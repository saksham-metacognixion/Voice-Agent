import { Body, Controller, Delete, Get, HttpCode, Post, Put, Query, Req, Res } from '@nestjs/common';
import {
  type CalendarConnectResponse,
  type CalendarDisconnectResponse,
  type CalendarListResponse,
  type CalendarOverview,
  selectCalendarRequest,
} from '@portal/schemas';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { portalUrl } from '../../common/env';
import { Ctx, Public, RequireEmailVerified, Roles } from '../auth';
import type { WorkspaceContext } from '../auth';
import { CalendarService } from './calendar.service';
import { clearConnectCookie, readConnectCookie, setConnectCookie } from './connect-cookie';
import { GoogleConfig } from './google.config';

/** Where the portal shows the outcome of a connection attempt. */
export function calendarReturnUrl(outcome: string): string {
  return `${portalUrl()}/app/settings/?tab=calendar&google=${encodeURIComponent(outcome)}`;
}

const cookieSecure = (config: GoogleConfig) => config.redirectUri.startsWith('https:');

/**
 * ADR 0051: the workspace's calendar connection. Reading the state is any member's;
 * connecting, choosing and disconnecting commit the business and are owner/admin.
 */
@Controller('calendar')
export class CalendarController {
  constructor(
    private readonly calendar: CalendarService,
    private readonly config: GoogleConfig,
  ) {}

  @Get()
  overview(@Ctx() ctx: WorkspaceContext): Promise<CalendarOverview> {
    return this.calendar.overview(ctx);
  }

  @Post('google/connect')
  @HttpCode(200)
  @Roles('owner', 'admin')
  @RequireEmailVerified()
  async connect(@Ctx() ctx: WorkspaceContext, @Res({ passthrough: true }) reply: FastifyReply): Promise<CalendarConnectResponse> {
    const { url, state, browserKey } = await this.calendar.startConnect(ctx);
    // The portal sends this request with credentials so the browser keeps the cookie.
    reply.header('set-cookie', setConnectCookie(state, browserKey, cookieSecure(this.config)));
    return { url };
  }

  @Get('google/calendars')
  @Roles('owner', 'admin')
  calendars(@Ctx() ctx: WorkspaceContext): Promise<CalendarListResponse> {
    return this.calendar.listCalendars(ctx);
  }

  @Put('google/calendar')
  @Roles('owner', 'admin')
  select(@Ctx() ctx: WorkspaceContext, @Body() body: unknown): Promise<CalendarOverview> {
    return this.calendar.selectCalendar(ctx, selectCalendarRequest.parse(body ?? {}));
  }

  @Delete('google')
  @Roles('owner', 'admin')
  disconnect(@Ctx() ctx: WorkspaceContext): Promise<CalendarDisconnectResponse> {
    return this.calendar.disconnect(ctx);
  }
}

/**
 * Where Google sends the browser after the consent screen. `@Public()`: the browser comes
 * from Google with no token of ours, and the one-time `state` is what names the workspace.
 * Always a redirect to the portal, never a JSON error: a person is looking at this.
 */
@Public()
@Controller('calendar/google')
export class GoogleCallbackController {
  constructor(
    private readonly calendar: CalendarService,
    private readonly config: GoogleConfig,
  ) {}

  @Get('callback')
  async callback(@Query() query: Record<string, unknown>, @Req() request: FastifyRequest, @Res() reply: FastifyReply): Promise<void> {
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const state = text(query.state);
    const browserKey = state ? readConnectCookie(request.headers.cookie, state) : undefined;
    const outcome = await this.calendar.finishConnect({ state, code: text(query.code), error: text(query.error) }, request.ip ?? null, browserKey);
    if (browserKey && state) reply.header('set-cookie', clearConnectCookie(state, cookieSecure(this.config)));
    // The address in the bar still holds Google's `code`; it must not be cached or sent on as a referrer.
    await reply.code(302).header('location', calendarReturnUrl(outcome)).header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').send();
  }
}
