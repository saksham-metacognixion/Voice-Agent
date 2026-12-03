import { Body, Controller, HttpCode, Logger, Post, Req } from '@nestjs/common';
import type { BookAppointmentAnswer, CheckAvailabilityAnswer, SendInvitationAnswer } from '@portal/schemas';
import type { FastifyRequest } from 'fastify';
import { AppError } from '../../common/errors/app-error';
import { Public } from '../auth';
import { RetellGateway, type ToolCallFacts, toolCallFacts } from '../retell';
import { BookingToolsService } from './booking-tools.service';

/**
 * ADR 0050: the agent's booking tools. After the signature, every answer is HTTP 200
 * with a status of ours: on a 5xx the model is read our response body word for word.
 */
@Public()
@Controller('webhooks/retell/tools')
export class BookingToolsController {
  private readonly log = new Logger(BookingToolsController.name);

  constructor(
    private readonly retell: RetellGateway,
    private readonly tools: BookingToolsService,
  ) {}

  @Post('check_availability')
  @HttpCode(200)
  async checkAvailability(@Req() request: FastifyRequest, @Body() body: unknown): Promise<CheckAvailabilityAnswer> {
    const receivedAt = Date.now();
    const facts = await this.verified(request, body, 'check_availability');
    if (!facts) return { status: 'unavailable', times: [], say: 'The free times could not be read. Offer to take a message so the team can call back.' };
    const answer = await this.tools.checkAvailability(facts, receivedAt);
    this.log.log(`check_availability ${facts.callId ?? '-'}: ${answer.status}, ${answer.times.length} times, ${Date.now() - receivedAt} ms`);
    return answer;
  }

  @Post('book_appointment')
  @HttpCode(200)
  async bookAppointment(@Req() request: FastifyRequest, @Body() body: unknown): Promise<BookAppointmentAnswer> {
    const receivedAt = Date.now();
    const facts = await this.verified(request, body, 'book_appointment');
    if (!facts) return { status: 'not_confirmed', say: 'The appointment is not confirmed. Tell the caller the team will follow up to confirm it.' };
    const answer = await this.tools.book(facts, receivedAt);
    this.log.log(`book_appointment ${facts.callId ?? '-'} ${facts.toolCallId ?? '-'}: ${answer.status}, ${Date.now() - receivedAt} ms`);
    return answer;
  }

  @Post('send_invitation')
  @HttpCode(200)
  async sendInvitation(@Req() request: FastifyRequest, @Body() body: unknown): Promise<SendInvitationAnswer> {
    const receivedAt = Date.now();
    const facts = await this.verified(request, body, 'send_invitation');
    if (!facts) return { status: 'not_sent', say: 'The invitation could not be sent. Tell the caller the team will send it.' };
    const answer = await this.tools.invite(facts, receivedAt);
    this.log.log(`send_invitation ${facts.callId ?? '-'}: ${answer.status}, ${Date.now() - receivedAt} ms`);
    return answer;
  }

  /** The request's facts once its signature verified; null for a signed body that is not a tool envelope. */
  private async verified(request: FastifyRequest, body: unknown, tool: string): Promise<ToolCallFacts | null> {
    const header = request.headers['x-retell-signature'];
    if (!(await this.retell.verifyWebhookSignature(request.rawBody, Array.isArray(header) ? header[0] : header))) {
      this.log.warn(`x-retell-signature did not verify on ${tool}; refusing`);
      throw new AppError('INVALID_SIGNATURE', 'Signature did not verify.');
    }
    const facts = toolCallFacts(body, tool);
    if (!facts) this.log.error(`${tool}: the signed body is not a tool request`);
    return facts;
  }
}
