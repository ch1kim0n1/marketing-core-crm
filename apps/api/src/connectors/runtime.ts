import type { ConnectorProvider } from '@bc/contracts';
import { providerConfigFromEnv, type ProviderRuntime } from '@bc/migration-core';

import type { ConnectorProviderPort, ConnectorProvidersPort } from './ports.ts';

// Adapts the provider definitions in @bc/migration-core to the small port the routes use. A provider
// without a client id and secret is reported as not configured and cannot start a connection.
function toPort(runtime: ProviderRuntime): ConnectorProviderPort {
  const clientId = runtime.clientId ?? '';
  const clientSecret = runtime.clientSecret ?? '';
  return {
    id: runtime.provider,
    name: runtime.definition.name,
    configured: runtime.configured && runtime.clientId !== null && runtime.clientSecret !== null,
    authorizeUrl: ({ state, redirectUrl }) =>
      runtime.definition.authorizeUrl({ state, redirectUri: redirectUrl, clientId }),
    exchangeCode: async ({ code, redirectUrl }) => {
      const tokens = await runtime.definition.exchangeCode(fetch, { code, redirectUri: redirectUrl, clientId, clientSecret });
      return {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
        api_base: tokens.api_base,
        display_name: tokens.display_name,
        scopes: tokens.scopes,
      };
    },
    revokeToken: async ({ accessToken, refreshToken }) => {
      if (accessToken === null) throw new Error('nothing to revoke');
      const confirmed = await runtime.definition.revoke(fetch, { accessToken, refreshToken, clientId, clientSecret, apiBase: null });
      // The route reports revoked_at_provider from whether this resolves; the provider module resolves false when it could not confirm.
      if (!confirmed) throw new Error('provider did not confirm the revoke');
    },
  };
}

export function createConnectorProvidersPort(env: Record<string, string | undefined>): ConnectorProvidersPort {
  const config = providerConfigFromEnv(env);
  const ports = (Object.keys(config.providers) as ConnectorProvider[]).map((id) => toPort(config.providers[id]));
  return {
    get: (provider) => ports.find((port) => port.id === provider) ?? null,
    list: () => ports,
  };
}
