import { Injectable, Logger } from '@nestjs/common';
import { EnvelopeCipher, EnvelopeUnreadable, type Envelope, type KeyWrapper, envelope } from './envelope';
import { customerSecretsWrapper } from './sip-credentials';
import type { KmsLike } from './envelope';

/**
 * The only code that encrypts or decrypts the refresh token of a connection to another
 * product (ADR 0055). Sealed when the account is connected or the product issues a new
 * token; opened on the stack right before a request to it. Nothing here logs an argument.
 */
@Injectable()
export class IntegrationTokenCipher {
  private readonly log = new Logger(IntegrationTokenCipher.name);
  private readonly cipher: EnvelopeCipher | null;

  constructor(wrapper: KeyWrapper | null) {
    this.cipher = wrapper ? new EnvelopeCipher(wrapper) : null;
    if (!wrapper) this.log.warn('Customer-secret encryption is not configured (SIP_CREDENTIALS_KMS_KEY_ID / SIP_CREDENTIALS_LOCAL_KEY unset); another product cannot be connected.');
  }

  get configured(): boolean {
    return this.cipher !== null;
  }

  /**
   * Pins a token to its workspace and product: the envelope copied to another workspace's
   * row, or to another product's, does not open. Not the row id, for the reason
   * `CalendarTokenCipher` gives: two connects finishing together must seal under a name
   * the surviving row has.
   */
  private static aad(workspaceId: string, provider: string): string {
    return `integration_connections:${workspaceId}:${provider}:refresh_token`;
  }

  async seal(workspaceId: string, provider: string, refreshToken: string): Promise<Envelope> {
    if (!this.cipher) throw new Error('customer-secret encryption is not configured');
    return this.cipher.encrypt(refreshToken, IntegrationTokenCipher.aad(workspaceId, provider));
  }

  /**
   * Throws `EnvelopeUnreadable` when the stored value can never be opened here, and
   * anything else when the master could not be asked (KMS throttled, timed out, denied).
   */
  async open(workspaceId: string, provider: string, stored: unknown): Promise<string> {
    if (!this.cipher) throw new Error('customer-secret encryption is not configured');
    const read = envelope.safeParse(stored);
    if (!read.success) throw new EnvelopeUnreadable('not an envelope');
    return this.cipher.decrypt(read.data, IntegrationTokenCipher.aad(workspaceId, provider));
  }
}

export function createIntegrationTokenCipher(env: NodeJS.ProcessEnv = process.env, kms?: KmsLike): IntegrationTokenCipher {
  return new IntegrationTokenCipher(customerSecretsWrapper(env, kms));
}
