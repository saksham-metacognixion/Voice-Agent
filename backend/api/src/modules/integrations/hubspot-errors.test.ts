import { describe, expect, it } from 'vitest';
import { AppError } from '../../common/errors/app-error';
import { AccessFailure } from './hubspot-connection.service';
import { HubSpotRejected, HubSpotUnavailable, errorWords } from './hubspot.gateway';
import { diagnose } from './integration-delivery.service';

describe('errorWords', () => {
  it('keeps single machine words, once each, in the order given', () => {
    expect(errorWords('VALIDATION_ERROR', 'crm.propertyValidation.PROPERTY_DOESNT_EXIST', 'VALIDATION_ERROR')).toBe('VALIDATION_ERROR/crm.propertyValidation.PROPERTY_DOESNT_EXIST');
    expect(errorWords('RATE_LIMIT', undefined, 'DAILY')).toBe('RATE_LIMIT/DAILY');
  });

  it('drops anything that could hold a value: a sentence, an email, a number, an object', () => {
    expect(errorWords('Property values were not valid', 'kim@example.com', '+14165550100', 4165550100, { category: 'X' }, null, '')).toBeNull();
    expect(errorWords('a'.repeat(65))).toBeNull();
  });
});

describe('diagnose', () => {
  it('reads the step, the status and the word from a gateway error', () => {
    expect(diagnose(new HubSpotUnavailable('create', 429, 10_000, 'RATE_LIMIT/DAILY'))).toEqual({ step: 'create', status: 429, error: 'RATE_LIMIT/DAILY' });
    expect(diagnose(new HubSpotRejected('update', 403, 'MISSING_SCOPES'))).toEqual({ step: 'update', status: 403, error: 'MISSING_SCOPES' });
    expect(diagnose(new HubSpotUnavailable('search', null, null, 'timeout'))).toEqual({ step: 'search', status: null, error: 'timeout' });
  });

  it('reads why no access token came from the error’s cause', () => {
    const error = new AppError('UPSTREAM_UNAVAILABLE', 'We could not reach HubSpot. Please try again in a moment.');
    error.cause = new AccessFailure('refresh', 502, null);
    expect(diagnose(error)).toEqual({ step: 'refresh', status: 502, error: null });
  });

  it('names an error of our own by its kind and never by its message', () => {
    expect(diagnose(new RangeError('lead kim@example.com'))).toEqual({ step: 'internal', status: null, error: 'RangeError' });
    expect(diagnose('boom')).toEqual({ step: 'internal', status: null, error: 'unknown' });
  });
});
