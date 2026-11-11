import type { ConnectorProvider } from '@bc/contracts';

import { createHubSpotProvider } from './hubspot.ts';
import { createPipedriveProvider } from './pipedrive.ts';
import type { ProviderDefinition, ProviderEndpoints } from './types.ts';

// Provider registry and server configuration (CONTRACTS m11c section 3).
// getProvider returns a definition with production endpoints; the API and
// the worker use providerConfigFromEnv so client credentials, the redirect
// URL and test URL overrides come from the environment in one place.

export { toExportCsv } from './csv-out.ts';
export { createHubSpotProvider, HUBSPOT_SCOPES } from './hubspot.ts';
export { createPipedriveProvider, pipedriveApiBase } from './pipedrive.ts';
export {
  ConnectorError,
  basicAuth,
  connectorErrorForStatus,
  fetchJson,
  isRecord,
  parseTokens,
  postForm,
  retryAfterSeconds,
  tokenFields,
} from './types.ts';
export type {
  ApiRow,
  ConnectorErrorKind,
  ConnectorFetch,
  ConnectorTokens,
  ExportLookups,
  ProviderCallContext,
  ProviderDefinition,
  ProviderEndpoints,
  ProviderTable,
} from './types.ts';

const HUBSPOT_DEFAULTS: ProviderEndpoints = {
  authUrl: 'https://app.hubspot.com/oauth/authorize',
  tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
  apiBaseUrl: null,
};
const PIPEDRIVE_DEFAULTS: ProviderEndpoints = {
  authUrl: 'https://oauth.pipedrive.com/oauth/authorize',
  tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
  apiBaseUrl: null,
};

export function getProvider(id: ConnectorProvider | string): ProviderDefinition {
  switch (id) {
    case 'hubspot':
      return createHubSpotProvider();
    case 'pipedrive':
      return createPipedriveProvider();
    default:
      throw new Error(`Unknown connector provider: ${String(id)}`);
  }
}

/** One provider as the server sees it: definition plus client configuration. */
export interface ProviderRuntime {
  provider: ConnectorProvider;
  definition: ProviderDefinition;
  /** False when the server has no client id and secret; Connect is then unavailable. */
  configured: boolean;
  clientId: string | null;
  clientSecret: string | null;
  /** Where the provider sends the person back; null when no web URL is configured. */
  redirectUrl: string | null;
}

export interface ConnectorEnvConfig {
  /** True only when CONNECTOR_ALLOW_INSECURE=1; test URL overrides apply then. */
  allowInsecure: boolean;
  providers: Record<ConnectorProvider, ProviderRuntime>;
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

// URL overrides for tests are honored only with CONNECTOR_ALLOW_INSECURE=1.
// Production never sets it, so a stray env var cannot redirect tokens.
function pickOverride(value: string | undefined, fallback: string | null, allow: boolean): string | null {
  if (!allow) return fallback;
  return nonEmpty(value) ?? fallback;
}

export function providerConfigFromEnv(env: Record<string, string | undefined>): ConnectorEnvConfig {
  const allowInsecure = env.CONNECTOR_ALLOW_INSECURE === '1';
  const webBase = nonEmpty(env.WEB_PUBLIC_URL);
  const redirectUrl =
    nonEmpty(env.CONNECTOR_REDIRECT_URL) ?? (webBase !== null ? `${webBase}/connect/callback` : null);

  const hubspotId = nonEmpty(env.HUBSPOT_CLIENT_ID);
  const hubspotSecret = nonEmpty(env.HUBSPOT_CLIENT_SECRET);
  const pipedriveId = nonEmpty(env.PIPEDRIVE_CLIENT_ID);
  const pipedriveSecret = nonEmpty(env.PIPEDRIVE_CLIENT_SECRET);

  const hubspotEndpoints: ProviderEndpoints = {
    authUrl: pickOverride(env.HUBSPOT_AUTH_URL, HUBSPOT_DEFAULTS.authUrl, allowInsecure)!,
    tokenUrl: pickOverride(env.HUBSPOT_TOKEN_URL, HUBSPOT_DEFAULTS.tokenUrl, allowInsecure)!,
    apiBaseUrl: allowInsecure ? nonEmpty(env.HUBSPOT_API_BASE) : null,
  };
  const pipedriveEndpoints: ProviderEndpoints = {
    authUrl: pickOverride(env.PIPEDRIVE_AUTH_URL, PIPEDRIVE_DEFAULTS.authUrl, allowInsecure)!,
    tokenUrl: pickOverride(env.PIPEDRIVE_TOKEN_URL, PIPEDRIVE_DEFAULTS.tokenUrl, allowInsecure)!,
    apiBaseUrl: null,
  };

  return {
    allowInsecure,
    providers: {
      hubspot: {
        provider: 'hubspot',
        definition: createHubSpotProvider({ endpoints: hubspotEndpoints, allowInsecure }),
        configured: hubspotId !== null && hubspotSecret !== null,
        clientId: hubspotId,
        clientSecret: hubspotSecret,
        redirectUrl,
      },
      pipedrive: {
        provider: 'pipedrive',
        definition: createPipedriveProvider({ endpoints: pipedriveEndpoints, allowInsecure }),
        configured: pipedriveId !== null && pipedriveSecret !== null,
        clientId: pipedriveId,
        clientSecret: pipedriveSecret,
        redirectUrl,
      },
    },
  };
}
