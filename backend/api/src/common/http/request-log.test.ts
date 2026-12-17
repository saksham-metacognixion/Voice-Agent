import Fastify, { type FastifyInstance } from 'fastify';
import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLoggedFailure, registerRequestLog, requestId, requestLogLine, safeParams } from './request-log';

describe('requestLogLine', () => {
  it('names the route, the status, the code, who asked and the ids in the path', () => {
    expect(
      requestLogLine({
        method: 'POST',
        route: '/agents/:id/generate',
        url: '/agents/7b9e/generate?x=1',
        status: 503,
        ms: 1839.6,
        id: 'r1',
        code: 'UPSTREAM_UNAVAILABLE',
        workspaceId: 'w1',
        userId: 'u1',
        params: { id: '7b9e' },
      }),
    ).toBe('POST /agents/:id/generate 503 UPSTREAM_UNAVAILABLE 1840ms req=r1 ws=w1 user=u1 id=7b9e');
  });

  it('logs an unmatched path without its query string', () => {
    const line = requestLogLine({ method: 'GET', url: '/nope?token=secret', status: 404, ms: 1, id: 'r2' });
    expect(line).toBe('GET /nope (no route) 404 1ms req=r2');
  });
});

describe('safeParams', () => {
  it('leaves out anything named like a credential', () => {
    expect(safeParams({ id: 'a1', token: 't', number_token: 'n', key: 'k', v: '3' })).toEqual([
      ['id', 'a1'],
      ['v', '3'],
    ]);
  });
});

describe('isLoggedFailure', () => {
  it('is every 4xx and 5xx except the health probes', () => {
    expect(isLoggedFailure(200, '/agents')).toBe(false);
    expect(isLoggedFailure(404, '/agents')).toBe(true);
    expect(isLoggedFailure(503, '/health/ready')).toBe(false);
  });
});

describe('registerRequestLog on a real Fastify instance', () => {
  let fastify: FastifyInstance | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    await fastify?.close();
  });

  async function build(): Promise<FastifyInstance> {
    fastify = Fastify({ genReqId: requestId });
    registerRequestLog({ getHttpAdapter: () => ({ getInstance: () => fastify }) } as unknown as NestFastifyApplication);
    fastify.get('/ok', async () => ({ ok: true }));
    fastify.get('/invites/:token/preview', async (request, reply) => {
      request.errorCode = 'INVITE_EXPIRED';
      return reply.code(410).send({ code: 'INVITE_EXPIRED' });
    });
    fastify.get('/boom/:id', async (_request, reply) => reply.code(500).send({ code: 'INTERNAL' }));
    await fastify.ready();
    return fastify;
  }

  it('answers every request with its id and logs nothing for a success', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/ok' });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('logs a 4xx as a warning with the code and the id the caller was sent, never the token', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const app = await build();
    const res = await app.inject({ method: 'GET', url: '/invites/s3cret-invite/preview?next=/x' });
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain('GET /invites/:token/preview 410 INVITE_EXPIRED');
    expect(line).toContain(`req=${String(res.headers['x-request-id'])}`);
    expect(line).not.toContain('s3cret-invite');
    expect(line).not.toContain('next=');
  });

  it('logs a 5xx as an error', async () => {
    const error = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const app = await build();
    await app.inject({ method: 'GET', url: '/boom/abc' });
    expect(String(error.mock.calls[0]?.[0])).toMatch(/^GET \/boom\/:id 500 \d+ms req=\S+ id=abc$/);
  });
});
