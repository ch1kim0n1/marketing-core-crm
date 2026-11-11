import { describe, expect, it } from 'vitest';

import { createConnectorProvidersPort } from '../../src/connectors/runtime.ts';

describe('connector providers from the environment', () => {
  it('reports a provider without a client id and secret as not configured', () => {
    const port = createConnectorProvidersPort({ HUBSPOT_CLIENT_ID: 'id-only' });
    expect(port.list().map((p) => [p.id, p.configured])).toEqual([
      ['hubspot', false],
      ['pipedrive', false],
    ]);
  });

  it('builds a consent link carrying the state and redirect for a configured provider', () => {
    const port = createConnectorProvidersPort({ HUBSPOT_CLIENT_ID: 'cid', HUBSPOT_CLIENT_SECRET: 'csecret' });
    const hubspot = port.get('hubspot');
    expect(hubspot?.configured).toBe(true);
    const url = new URL(hubspot!.authorizeUrl({ state: 'state-abc', redirectUrl: 'https://app.example.test/connect/callback' }));
    expect(url.host).toBe('app.hubspot.com');
    expect(url.searchParams.get('state')).toBe('state-abc');
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.test/connect/callback');
    expect(url.searchParams.get('client_id')).toBe('cid');
    expect(url.toString()).not.toContain('csecret');
  });

  it('ignores URL overrides unless the insecure test switch is on', () => {
    const env = { HUBSPOT_CLIENT_ID: 'cid', HUBSPOT_CLIENT_SECRET: 's', HUBSPOT_AUTH_URL: 'http://127.0.0.1:9/oauth' };
    const normal = createConnectorProvidersPort(env).get('hubspot')!.authorizeUrl({ state: 'x', redirectUrl: 'https://a.test/c' });
    expect(normal).toContain('app.hubspot.com');
    const test = createConnectorProvidersPort({ ...env, CONNECTOR_ALLOW_INSECURE: '1' }).get('hubspot')!.authorizeUrl({ state: 'x', redirectUrl: 'https://a.test/c' });
    expect(test).toContain('127.0.0.1');
  });
});
