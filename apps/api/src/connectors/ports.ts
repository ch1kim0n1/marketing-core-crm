import type { ConnectorProvider } from '@bc/contracts';

// Local port for the provider definitions lane conn13 ships in
// @bc/migration-core (CONTRACTS [M11c] section 3). The real module adapts to
// this shape in main.ts; tests inject a fake. Tokens returned here are
// plaintext and must be sealed before they reach the repository; they are
// never logged.
export interface ConnectorTokenSet {
  readonly access_token: string;
  readonly refresh_token: string | null;
  /** Seconds until the access token expires; null when the provider does not say. */
  readonly expires_in: number | null;
  /** Provider API base for data calls (Pipedrive api_domain); null for HubSpot. */
  readonly api_base: string | null;
  readonly display_name: string | null;
  readonly scopes: readonly string[];
}

export interface ConnectorProviderPort {
  readonly id: ConnectorProvider;
  readonly name: string;
  /** False when the server has no client id and secret for this provider. */
  readonly configured: boolean;
  /** Consent page URL for the given state and redirect URI. */
  authorizeUrl(input: { state: string; redirectUrl: string }): string;
  /** Exchanges the callback code for tokens. Throws on any provider failure. */
  exchangeCode(input: { code: string; redirectUrl: string }): Promise<ConnectorTokenSet>;
  /** Best-effort token revocation at the provider. Throws on failure. */
  revokeToken(input: {
    accessToken: string | null;
    refreshToken: string | null;
  }): Promise<void>;
}

export interface ConnectorProvidersPort {
  get(provider: ConnectorProvider): ConnectorProviderPort | null;
  list(): readonly ConnectorProviderPort[];
}
