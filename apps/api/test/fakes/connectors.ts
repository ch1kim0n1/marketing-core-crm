import type { ConnectorProvider } from '@bc/contracts';

import type {
  ConnectorProviderPort,
  ConnectorProvidersPort,
  ConnectorTokenSet,
} from '../../src/connectors/ports.ts';

// Fake provider definitions for connector route tests. Both providers are
// configured by default; tests flip `configured`, `exchangeError` or
// `revokeError` to exercise the failure paths. Every call is recorded so
// tests can assert the code, redirect URL and opened tokens.

export interface FakeConnectorProvider extends ConnectorProviderPort {
  configured: boolean;
  exchangeCalls: Array<{ code: string; redirectUrl: string }>;
  revokeCalls: Array<{ accessToken: string | null; refreshToken: string | null }>;
  exchangeResult: ConnectorTokenSet;
  exchangeError: Error | null;
  revokeError: Error | null;
}

function fakeProvider(id: ConnectorProvider, name: string): FakeConnectorProvider {
  const provider: FakeConnectorProvider = {
    id,
    name,
    configured: true,
    exchangeCalls: [],
    revokeCalls: [],
    exchangeResult: {
      access_token: `fake-access-token-${id}`,
      refresh_token: `fake-refresh-token-${id}`,
      expires_in: 3600,
      api_base: id === 'pipedrive' ? 'https://api.pipedrive.com' : null,
      display_name: `Example ${name} workspace`,
      scopes: ['crm.objects.contacts.read'],
    },
    exchangeError: null,
    revokeError: null,
    authorizeUrl(input) {
      return `https://provider.test/${id}/authorize?state=${input.state}&redirect_uri=${encodeURIComponent(input.redirectUrl)}`;
    },
    async exchangeCode(input) {
      provider.exchangeCalls.push(input);
      if (provider.exchangeError !== null) throw provider.exchangeError;
      return provider.exchangeResult;
    },
    async revokeToken(input) {
      provider.revokeCalls.push(input);
      if (provider.revokeError !== null) throw provider.revokeError;
    },
  };
  return provider;
}

export interface FakeConnectorProviders extends ConnectorProvidersPort {
  readonly hubspot: FakeConnectorProvider;
  readonly pipedrive: FakeConnectorProvider;
  provider(id: ConnectorProvider): FakeConnectorProvider;
}

export function createFakeConnectorProviders(): FakeConnectorProviders {
  const hubspot = fakeProvider('hubspot', 'HubSpot');
  const pipedrive = fakeProvider('pipedrive', 'Pipedrive');
  const byId = new Map<ConnectorProvider, FakeConnectorProvider>([
    ['hubspot', hubspot],
    ['pipedrive', pipedrive],
  ]);
  return {
    hubspot,
    pipedrive,
    provider: (id) => {
      const found = byId.get(id);
      if (found === undefined) throw new Error(`no fake provider ${id}`);
      return found;
    },
    get: (id) => byId.get(id) ?? null,
    list: () => [hubspot, pipedrive],
  };
}
