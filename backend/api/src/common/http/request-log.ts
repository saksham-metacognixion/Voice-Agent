import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';

/**
 * One log line per request that failed, so `docker compose logs api` on the instance says
 * which route answered what, to which workspace, and under which request id.
 *
 *   POST /agents/:id/generate 503 UPSTREAM_UNAVAILABLE 1840ms req=5f0c… ws=8a1e… user=c2d4… id=7b9e…
 *
 * A 4xx is a warning, a 5xx an error (its stack is the exception filter's line, same
 * `req=`). Successful requests are not logged: the §13.9 inbound path runs at thousands a
 * second, and a decline there is a 200.
 *
 * What a line never holds: the query string (signed recording tokens, `session_id`,
 * OAuth `code`), a body, a header, or a path parameter named like a credential
 * (`:token`, `:number_token`, `:key`). The route is logged as its pattern for that reason.
 *
 * The request id is ours (`requestId()`, handed to the FastifyAdapter as `genReqId`), is
 * what `ctx.requestId` and the audit rows already store, and goes back to the caller as
 * `X-Request-Id`, so a report from a browser's network tab leads to the line.
 */

declare module 'fastify' {
  interface FastifyRequest {
    /** The §16 code this request was refused with, noted by whoever answered it. */
    errorCode?: string;
  }
}

export const REQUEST_ID_HEADER = 'x-request-id';

export function requestId(): string {
  return randomUUID();
}

const CREDENTIAL_PARAM = /token|key|secret|password/i;
const MAX_VALUE = 64;
const MAX_PATH = 120;

export interface RequestFacts {
  method: string;
  /** The route pattern, undefined when nothing matched. */
  route?: string;
  /** The raw URL, used only when no route matched, and then without its query. */
  url: string;
  status: number;
  ms: number;
  id: string;
  code?: string;
  workspaceId?: string;
  userId?: string;
  staffId?: string;
  impersonationId?: string;
  params?: unknown;
}

export function requestLogLine(facts: RequestFacts): string {
  const route = facts.route ?? `${clip(facts.url.split('?')[0] ?? '', MAX_PATH)} (no route)`;
  const parts = [`${facts.method} ${route} ${facts.status}`];
  if (facts.code) parts.push(facts.code);
  parts.push(`${Math.round(facts.ms)}ms`, `req=${facts.id}`);
  if (facts.workspaceId) parts.push(`ws=${facts.workspaceId}`);
  if (facts.userId) parts.push(`user=${facts.userId}`);
  if (facts.staffId) parts.push(`staff=${facts.staffId}`);
  if (facts.impersonationId) parts.push(`view_as=${facts.impersonationId}`);
  for (const [name, value] of safeParams(facts.params)) parts.push(`${name}=${value}`);
  return parts.join(' ');
}

/** Path parameters worth a grep: ids. Anything named like a credential is left out. */
export function safeParams(params: unknown): [string, string][] {
  if (!params || typeof params !== 'object') return [];
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(params as Record<string, unknown>)) {
    if (name === '*' || CREDENTIAL_PARAM.test(name) || typeof value !== 'string') continue;
    out.push([name, clip(value.replace(/\s+/g, ''), MAX_VALUE)]);
  }
  return out;
}

export function isLoggedFailure(status: number, path: string): boolean {
  return status >= 400 && path !== '/health' && !path.startsWith('/health/');
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** What the hook reads of a request: structural, because the API resolves two fastify builds. */
interface LoggedRequest {
  errorCode?: string;
  ctx?: { workspaceId: string; userId: string };
  auth?: { userId: string };
  staff?: { staffId: string };
  impersonation?: { id: string };
}

/** Register before `registerRequestLimits`, so a 429 or a refused origin carries the id too. */
export function registerRequestLog(app: NestFastifyApplication): void {
  const logger = new Logger('Request');
  const fastify = app.getHttpAdapter().getInstance();

  fastify.addHook('onRequest', (request, reply, done) => {
    void reply.header(REQUEST_ID_HEADER, String(request.id));
    done();
  });

  fastify.addHook('onResponse', (request, reply, done) => {
    const status = reply.statusCode;
    if (isLoggedFailure(status, request.url.split('?')[0] ?? '')) {
      const who = request as unknown as LoggedRequest;
      const line = requestLogLine({
        method: request.method,
        route: request.routeOptions?.url,
        url: request.url,
        status,
        ms: reply.elapsedTime,
        id: String(request.id),
        code: who.errorCode,
        workspaceId: who.ctx?.workspaceId,
        userId: who.auth?.userId ?? who.ctx?.userId,
        staffId: who.staff?.staffId,
        impersonationId: who.impersonation?.id,
        params: request.params,
      });
      if (status >= 500) logger.error(line);
      else logger.warn(line);
    }
    done();
  });
}
