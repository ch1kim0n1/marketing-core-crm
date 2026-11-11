# Connector setup: HubSpot and Pipedrive

How the workspace owner registers the two vendor apps so the read-only
connectors in Settings, Connections work against the real providers. Until
this is done the connectors are verified only against a local mock, and the
product claim stays "built and tested against a mock".

Nothing in this document is automated. It needs a HubSpot account and a
Pipedrive account that can own test data.

## What the server needs

Two variables per provider on BOTH the api and the worker Railway services,
plus optionally one shared redirect override:

- `HUBSPOT_CLIENT_ID`, `HUBSPOT_CLIENT_SECRET`
- `PIPEDRIVE_CLIENT_ID`, `PIPEDRIVE_CLIENT_SECRET`
- `CONNECTOR_REDIRECT_URL` (optional; defaults to `<WEB_PUBLIC_URL>/connect/callback`)
- `CONNECTOR_ENABLED=1` on the worker (default), `CONNECTOR_POLL_MS` optional
- `BC_SECRET_KEY` must already be set; it seals the stored tokens
- `CONNECTOR_ALLOW_INSECURE` stays `0` everywhere real

A provider without both id and secret shows as "not set up" and Connect
answers NOT_CONFIGURED.

## HubSpot

1. Sign in to the HubSpot developer portal (developers.hubspot.com) and
   create a developer account if needed.
2. Create an app. Name it something like `<Company> Business Core connector`.
3. On the app's Auth tab set the redirect URL to exactly
   `<web origin>/connect/callback`, where `<web origin>` is the public URL of
   the web app (the same value as `WEB_PUBLIC_URL`, for example
   `https://app.example.com`). No trailing slash, no extra path.
4. Under scopes choose read-only access to contacts, companies and deals:
   `crm.objects.contacts.read`, `crm.objects.companies.read`,
   `crm.objects.deals.read`. Add nothing else; the connector never writes.
5. Copy the client id and client secret from the app's Auth or Overview page.
6. Set `HUBSPOT_CLIENT_ID` and `HUBSPOT_CLIENT_SECRET` as Railway variables on
   the api service and the worker service. Redeploy both.
7. You need a real HubSpot account with test contacts, companies and deals to
   connect. A developer test account works. Do not connect a customer portal.

## Pipedrive

1. Sign in to the Pipedrive developer hub (developers.pipedrive.com) and
   create an app. Name it like `<Company> Business Core connector`.
2. In the app's OAuth settings set the redirect URI to exactly
   `<web origin>/connect/callback` (same rule as HubSpot).
3. Grant read-only access to persons, organizations and deals. Pipedrive
   calls contacts "persons". Add no write scopes.
4. Copy the client id and client secret.
5. Set `PIPEDRIVE_CLIENT_ID` and `PIPEDRIVE_CLIENT_SECRET` on the api and
   worker services. Redeploy both.
6. You need a real Pipedrive account with test persons, organizations and
   deals. A trial or sandbox account works. Do not connect a customer
   company account.

## Verify

1. Run `node scripts/staging-smoke.mjs` inside the api container. The final
   `m11c` step lists both providers and saves and reads a readiness snapshot.
   It passes even before the apps exist; `configured` will be false.
2. After the variables are set and both services are redeployed, open the web
   app as a workspace admin, go to Settings, Connections, and click Connect
   on HubSpot. Approve on the HubSpot consent screen. You should land back on
   `/connect/callback` and see the account as Connected.
3. Click Sync now. A run appears under recent runs and finishes DONE with
   three tables (contacts, companies, deals for HubSpot; persons,
   organizations, deals for Pipedrive). Each table links to the import it
   created; open one and confirm the detected source is hubspot or pipedrive.
4. Repeat for Pipedrive.
5. Check that Disconnect clears the connection and that a later Sync now
   answers not found.

Until steps 2 to 4 have run once against each real vendor, report the
connectors as "built and tested against a mock" only.
