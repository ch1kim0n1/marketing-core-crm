# Auth0 setup for Business Core sign-in

This guide takes the product from the local mock OIDC issuer to real sign-in
with Auth0. It is written for the owner; no code changes are needed, only
Auth0 dashboard steps and Railway environment variables.

Do not put real secrets in this file or in tickets. Every value below is a
placeholder in angle brackets.

## 1. Create the Auth0 tenant

1. Go to https://auth0.com and create an account if needed.
2. Create a tenant. Pick a tenant name such as `<company>-prod` and choose
   the **United States** region.
3. Note the domain Auth0 assigns, for example
   `<company>-prod.us.auth0.com`. Every URL below uses it.

## 2. Create the API

The API is the resource the web app and the backend agree on. Its
**Identifier** becomes the audience (`aud`) that tokens carry.

1. In the Auth0 dashboard open **Applications > APIs** and click **Create API**.
2. Name it `Business Core API`.
3. Identifier: a stable URI that does not have to resolve, for example
   `https://api.<your-domain>`. This exact string is `OIDC_AUDIENCE` and
   `NEXT_PUBLIC_OIDC_AUDIENCE`.
4. Signing Algorithm: **RS256** (the default).
5. Leave the rest as defaults and save.

## 3. Create the Single Page Application

1. Open **Applications > Applications** and click **Create Application**.
2. Name it `Business Core Web`, type **Single Page Application** (or
   "Regular Web Application" is not needed; SPA is correct for this app).
3. On the application **Settings** tab set:
   - **Allowed Callback URLs**:
     `https://<web-domain>/auth/callback`
   - **Allowed Logout URLs**: `https://<web-domain>`
   - **Allowed Web Origins**: `https://<web-domain>`
   Replace `<web-domain>` with the public origin of the web service, for
   example `app.<your-domain>` with no path and no trailing slash. Add the
   `http://localhost:3000` origin too if you want local sign-in against the
   same tenant.
4. On the same tab copy the **Client ID**. It is
   `NEXT_PUBLIC_OIDC_CLIENT_ID`. The Client Secret is not used by the SPA
   and must not be set on the web service.

## 4. Railway environment variables

Set these on each service in the Railway project. Restart or redeploy each
service after changing variables.

### API service

```
OIDC_ISSUER=https://<tenant>.us.auth0.com/
OIDC_JWKS_URI=https://<tenant>.us.auth0.com/.well-known/jwks.json
OIDC_AUDIENCE=https://api.<your-domain>
```

- `OIDC_ISSUER` must end with a trailing slash. The API compares token
  issuers after normalizing one trailing slash, and Auth0 issues tokens
  whose `iss` has no trailing slash; the configured value keeps discovery
  and comparison consistent.
- `OIDC_JWKS_URI` is the tenant's JWKS endpoint shown above.
- `OIDC_AUDIENCE` must equal the API Identifier from step 2 exactly.

The API does not need the SPA Client ID or any Auth0 secret. It also owns
the bucket CORS setting, so add the web origin there:

```
S3_CORS_ORIGINS=https://<web-domain>
WEB_PUBLIC_URL=https://<web-domain>
```

`S3_CORS_ORIGINS` is a comma separated list of browser origins allowed to
PUT upload files directly to the bucket. The API applies it to the bucket
at startup; use the web origin, plus any others you serve the app from.
`WEB_PUBLIC_URL` is the public origin of the web service; the API uses it
to build invitation accept links (`<web>/invite#token=...`).

### Worker service

The import worker does not verify sign-in tokens, so it needs no OIDC
variables. It needs the usual data and storage variables plus the M11a
retention settings:

```
RETENTION_ENABLED=1
RETENTION_INTERVAL_MS=3600000
RETENTION_UPLOAD_DAYS=30
RETENTION_AUDIT_DAYS=365
RETENTION_PURGE_DAYS=30
S3_ENDPOINT=...
S3_BUCKET=...
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
DATABASE_URL=...
MIGRATION_DATABASE_URL=...
```

### Web service

```
NEXT_PUBLIC_OIDC_ISSUER=https://<tenant>.us.auth0.com/
NEXT_PUBLIC_OIDC_CLIENT_ID=<spa client id>
NEXT_PUBLIC_OIDC_AUDIENCE=https://api.<your-domain>
NEXT_PUBLIC_OIDC_LOGOUT_STYLE=auth0
NEXT_PUBLIC_API_URL=https://<api-domain>
```

- `NEXT_PUBLIC_OIDC_ISSUER` is the same tenant URL; the web app strips
  trailing slashes itself.
- `NEXT_PUBLIC_OIDC_AUDIENCE` is the API Identifier. The sign-in request
  asks Auth0 for a token for this audience.
- `NEXT_PUBLIC_OIDC_LOGOUT_STYLE=auth0` makes sign-out call Auth0's
  `/v2/logout` endpoint so the Auth0 session ends too. Use `standard` only
  for providers that expose a plain end-session endpoint.
- `NEXT_PUBLIC_API_URL` is the public URL of the API service.

**Build time warning:** every `NEXT_PUBLIC_*` variable is inlined into the
web bundle when the app is built. Changing one in Railway does nothing until
the web service is rebuilt and redeployed. After editing any
`NEXT_PUBLIC_*` value, trigger a redeploy of the web service.

## 5. Verify

After all three services are redeployed:

1. Open `https://<web-domain>` and sign in with a real Auth0 user. You
   should land in the app, not on an error page.
2. Run the staging smoke script inside the API container:
   `node scripts/staging-smoke.mjs`. It performs a full synthetic import
   plus the guarded `m11a` step that reads roles, AI settings and retention.
3. Check the API logs for token validation errors. A wrong
   `OIDC_AUDIENCE` shows up as every request returning 401.
4. Sign out and confirm Auth0's logout page appears (logout style `auth0`).

## 6. Before any public domain

The local development setup uses a mock OIDC issuer
(`OIDC_ISSUER=http://localhost:58080/default`, client id `bc-dev`, the
`/api/dev-token` route on the web app). Before the product is reachable on
a public domain:

- Remove `NEXT_PUBLIC_AUTH_MODE=dev` and `NEXT_PUBLIC_API_MOCKS` from the
  web service if they are set.
- Remove or disable the `/api/dev-token` route usage; it exists for local
  development only.
- Confirm `OIDC_ISSUER`, `OIDC_JWKS_URI` and `OIDC_AUDIENCE` on the API
  point at the real tenant, not `localhost:58080`.
- Confirm the web service has no `NEXT_PUBLIC_OIDC_ISSUER` fallback to the
  mock; production builds already require the real issuer.
