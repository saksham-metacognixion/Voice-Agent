import { Injectable, Logger } from '@nestjs/common';
import { EnvelopeCipher, EnvelopeUnreadable, type Envelope, type KeyWrapper, envelope } from './envelope';
import { customerSecretsWrapper } from './sip-credentials';
import type { KmsLike } from './envelope';

/**
 * The only code that encrypts or decrypts a calendar refresh token (ADR 0051). Sealed once,
 * when the account is connected; opened on the stack right before a request to the
 * calendar provider. Nothing here logs an argument.
 */
@Injectable()
export class CalendarTokenCipher {
  private readonly log = new Logger(CalendarTokenCipher.name);
  private readonly cipher: EnvelopeCipher | null;

  constructor(wrapper: KeyWrapper | null) {
    this.cipher = wrapper ? new EnvelopeCipher(wrapper) : null;
    if (!wrapper) this.log.warn('Customer-secret encryption is not configured (SIP_CREDENTIALS_KMS_KEY_ID / SIP_CREDENTIALS_LOCAL_KEY unset); a calendar cannot be connected.');
  }

  get configured(): boolean {
    return this.cipher !== null;
  }

  /**
   * Pins a token to its workspace: the envelope copied to another workspace's row does not
   * open. The workspace, not the row id, because a workspace has one connection and two
   * connects finishing together must not seal under an id the surviving row does not have.
   */
  private static aad(workspaceId: string): string {
    return `calendar_connections:${workspaceId}:refresh_token`;
  }

  async seal(workspaceId: string, refreshToken: string): Promise<Envelope> {
    if (!this.cipher) throw new Error('customer-secret encryption is not configured');
    return this.cipher.encrypt(refreshToken, CalendarTokenCipher.aad(workspaceId));
  }

  /**
   * Throws `EnvelopeUnreadable` when the stored value can never be opened here, and
   * anything else when the master could not be asked (KMS throttled, timed out, denied).
   */
  async open(workspaceId: string, stored: unknown): Promise<string> {
    if (!this.cipher) throw new Error('customer-secret encryption is not configured');
    const read = envelope.safeParse(stored);
    if (!read.success) throw new EnvelopeUnreadable('not an envelope');
    return this.cipher.decrypt(read.data, CalendarTokenCipher.aad(workspaceId));
  }
}

export function createCalendarTokenCipher(env: NodeJS.ProcessEnv = process.env, kms?: KmsLike): CalendarTokenCipher {
  return new CalendarTokenCipher(customerSecretsWrapper(env, kms));
}
