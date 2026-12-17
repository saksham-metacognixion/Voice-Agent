import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ZodError } from 'zod';
import { ERROR_STATUS, ErrorCode, type ErrorResponse, type FieldError } from '@portal/schemas';
import { isAppendOnlyViolation, isRlsViolation, isUniqueViolation } from '@portal/db';
import { AppError } from './app-error';
import { reportError } from '../../observability';

/**
 * Turns everything thrown anywhere into the §16 envelope: {code, message, fields?[]}.
 *
 * Two rules it exists to keep:
 *  - a client never sees a stack trace, a Prisma message or a raw SQL error;
 *  - an RLS or append-only rejection is logged as the bug it is, not passed off as a
 *    403, because the guard should have stopped it long before Postgres had to.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const reply = http.getResponse<FastifyReply>();
    const { status, body, logAs } = this.translate(exception);
    // Optional-chained: a filter that throws while logging or reporting would swallow the answer.
    const request = http.getRequest?.<{ id?: unknown; method?: string; routeOptions?: { url?: string }; errorCode?: string }>();
    // The request log's line (common/http/request-log.ts) names the code a request ended on.
    if (request) request.errorCode = body.code;

    if (logAs === 'error') {
      // `req=` is the id on the request log's line and in X-Request-Id.
      this.logger.error(
        `${body.code}: ${describe(exception)} (${request?.method ?? '?'} ${request?.routeOptions?.url ?? '?'} req=${String(request?.id ?? '?')})`,
        exception instanceof Error ? exception.stack : String(exception),
      );
      // D14: every error we log as a bug also reaches Sentry (a no-op without SENTRY_DSN).
      // A 4xx is the caller's mistake and never does.
      reportError(exception, { tags: { code: body.code, route: `${request?.method ?? '?'} ${request?.routeOptions?.url ?? '?'}` } });
    }

    void reply.status(status).send(body);
  }

  private translate(exception: unknown): {
    status: number;
    body: ErrorResponse;
    logAs: 'error' | 'none';
  } {
    if (exception instanceof AppError) {
      return {
        status: ERROR_STATUS[exception.code],
        body: exception.getResponse() as ErrorResponse,
        logAs: 'none',
      };
    }

    if (isZodError(exception)) {
      return {
        status: ERROR_STATUS.VALIDATION_FAILED,
        body: {
          code: ErrorCode.VALIDATION_FAILED,
          message: 'Some fields need attention.',
          fields: toFieldErrors(exception),
        },
        logAs: 'none',
      };
    }

    // A write that RLS or an append-only trigger refused is always our mistake: a
    // service reached outside the workspace in context, or tried to edit history.
    if (isRlsViolation(exception) || isAppendOnlyViolation(exception)) {
      return {
        status: ERROR_STATUS.INTERNAL,
        body: { code: ErrorCode.INTERNAL, message: 'Something went wrong on our side.' },
        logAs: 'error',
      };
    }

    // Postgres refuses a NUL byte in any text (22021). It reaches here as a Prisma error
    // from a search term or a body field, and it is the caller's input, not our fault
    // (D13 QA: `?q=%00` answered 500).
    if (isEncodingViolation(exception)) {
      return {
        status: ERROR_STATUS.VALIDATION_FAILED,
        body: {
          code: ErrorCode.VALIDATION_FAILED,
          message: 'Some fields need attention.',
          fields: [{ field: 'q', message: 'Text contains a character we cannot store.' }],
        },
        logAs: 'none',
      };
    }

    if (isUniqueViolation(exception)) {
      return {
        status: ERROR_STATUS.CONFLICT,
        body: { code: ErrorCode.CONFLICT, message: 'That already exists.' },
        logAs: 'none',
      };
    }

    if (exception instanceof HttpException) {
      return {
        status: exception.getStatus(),
        body: fromHttpException(exception),
        logAs: exception.getStatus() >= 500 ? 'error' : 'none',
      };
    }

    return {
      status: HttpStatus.INTERNAL_SERVER_ERROR,
      body: { code: ErrorCode.INTERNAL, message: 'Something went wrong on our side.' },
      logAs: 'error',
    };
  }
}

/** The error's own words for the log. The client is sent `body.message`, never this. */
function describe(exception: unknown): string {
  const text = exception instanceof Error ? `${exception.name}: ${exception.message}` : String(exception);
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

/**
 * `instanceof ZodError` alone is not enough in the compiled API: `@portal/schemas` is an
 * ES module and loads zod's ESM build, while this CommonJS build `require`s `index.cjs`
 * — two ZodError classes, so every schema parse error thrown from a shared schema fell
 * through to the 500 branch in production while the vitest suites (one module graph)
 * saw 422 (D11 QA, 25 Sep). Recognise the shape as well as the class.
 */
export function isZodError(exception: unknown): exception is ZodError {
  if (exception instanceof ZodError) return true;
  return exception instanceof Error && exception.name === 'ZodError' && Array.isArray((exception as { issues?: unknown }).issues);
}

function toFieldErrors(error: ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    field: issue.path.join('.') || '(body)',
    message: issue.message,
  }));
}

/** Nest's own exceptions (and nestjs-zod's) arrive in a handful of shapes. */
function fromHttpException(exception: HttpException): ErrorResponse {
  const response = exception.getResponse();
  const status = exception.getStatus();

  if (typeof response === 'object' && response !== null) {
    const body = response as Record<string, unknown>;
    if (typeof body.code === 'string' && typeof body.message === 'string') {
      return body as unknown as ErrorResponse;
    }
    if (Array.isArray(body.errors)) {
      return {
        code: ErrorCode.VALIDATION_FAILED,
        message: 'Some fields need attention.',
        fields: (body.errors as { path?: (string | number)[]; message?: string }[]).map((e) => ({
          field: (e.path ?? []).join('.') || '(body)',
          message: e.message ?? 'Invalid value',
        })),
      };
    }
    if (typeof body.message === 'string') {
      return { code: statusToCode(status), message: body.message };
    }
  }

  return { code: statusToCode(status), message: exception.message };
}

const STATUS_FALLBACK: Record<number, ErrorCode> = {
  400: ErrorCode.BAD_REQUEST,
  401: ErrorCode.UNAUTHENTICATED,
  403: ErrorCode.FORBIDDEN_ROLE,
  404: ErrorCode.NOT_FOUND,
  409: ErrorCode.CONFLICT,
  422: ErrorCode.VALIDATION_FAILED,
  429: ErrorCode.RATE_LIMITED,
  503: ErrorCode.UPSTREAM_UNAVAILABLE,
};

function statusToCode(status: number): ErrorCode {
  return STATUS_FALLBACK[status] ?? (status >= 500 ? ErrorCode.INTERNAL : ErrorCode.BAD_REQUEST);
}

/** Prisma surfaces Postgres 22021 ("invalid byte sequence for encoding") as a message, not a code. */
export function isEncodingViolation(exception: unknown): boolean {
  // Only a Prisma error, and only the SQLSTATE as a whole token: a bare substring match
  // turned any 500 whose message held an id like `5a22021b-…` into an unlogged 422.
  // Matched by name, not class, for the same two-builds reason as `isZodError`.
  if (!(exception instanceof Error) || !exception.name.startsWith('PrismaClient')) return false;
  return /(?<![\w-])22021(?![\w-])|invalid byte sequence for encoding/i.test(exception.message);
}
