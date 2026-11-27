import { describe, expect, it } from 'vitest';
import { GoogleConfig } from './google.config';

const CLIENT = { GOOGLE_OAUTH_CLIENT_ID: 'id', GOOGLE_OAUTH_CLIENT_SECRET: 'secret' };

describe('GoogleConfig', () => {
  it('is unconfigured, naming what is missing, when nothing is set', () => {
    const config = new GoogleConfig({ APP_ENV: 'staging' });
    expect(config.configured).toBe(false);
    expect(config.missing).toEqual(['GOOGLE_OAUTH_CLIENT_ID', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GOOGLE_OAUTH_REDIRECT_URI']);
  });

  it('defaults the redirect URI to the local API on a dev box only', () => {
    expect(new GoogleConfig({ ...CLIENT, APP_ENV: 'dev' }).redirectUri).toBe('http://localhost:4000/calendar/google/callback');
    expect(new GoogleConfig({ ...CLIENT, APP_ENV: 'dev', API_PORT: '4001' }).redirectUri).toBe('http://localhost:4001/calendar/google/callback');
    for (const env of ['staging', 'prod']) {
      const config = new GoogleConfig({ ...CLIENT, APP_ENV: env });
      expect(config.configured).toBe(false);
      expect(config.missing).toEqual(['GOOGLE_OAUTH_REDIRECT_URI']);
    }
  });

  it('uses the explicit redirect URI as written', () => {
    const config = new GoogleConfig({ ...CLIENT, APP_ENV: 'prod', GOOGLE_OAUTH_REDIRECT_URI: ' https://api.oraly.ai/calendar/google/callback ' });
    expect(config.configured).toBe(true);
    expect(config.redirectUri).toBe('https://api.oraly.ai/calendar/google/callback');
  });
});
