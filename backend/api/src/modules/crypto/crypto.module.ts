import { Global, Module } from '@nestjs/common';
import { CalendarTokenCipher, createCalendarTokenCipher } from './calendar-token';
import { IntegrationTokenCipher, createIntegrationTokenCipher } from './integration-token';
import { SipCredentialsCipher, createSipCredentialsCipher } from './sip-credentials';

/**
 * Envelope encryption for customer secrets (§17). Global: the numbers module seals on
 * the request path and the worker opens right before the platform call, and both must
 * resolve the same master.
 */
@Global()
@Module({
  providers: [
    { provide: SipCredentialsCipher, useFactory: () => createSipCredentialsCipher() },
    { provide: CalendarTokenCipher, useFactory: () => createCalendarTokenCipher() },
    { provide: IntegrationTokenCipher, useFactory: () => createIntegrationTokenCipher() },
  ],
  exports: [SipCredentialsCipher, CalendarTokenCipher, IntegrationTokenCipher],
})
export class CryptoModule {}
