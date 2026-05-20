# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `lib/oauth-link.js` — `generateOAuthUrl({ composio, appName, userId })`
  pure helper. When no `authConfig` exists for the requested toolkit it
  now **auto-creates one using Composio-managed auth**
  (`{ type: 'use_composio_managed_auth' }`) and proceeds to `initiate`,
  so end-users never have to visit `app.composio.dev` to wire up a new
  integration. Returns `{ redirectUrl, connectedAccountId, app, createdAuthConfig }`
  on success or `{ error, details? }` on failure.
- `tests/unit/oauth-link.test.js` — 8 unit tests covering reuse,
  auto-create, unsupported toolkit, missing redirect URL, list failure,
  argument validation, and slug normalisation.

### Changed
- `tools/triggers.js` — the `generate_oauth_url` tool handler is now a
  thin wrapper around `generateOAuthUrl`. The tool description was
  updated to make clear that the user does NOT need to touch the
  Composio dashboard.

### Added
- `lib/identity.js` — HS256 identity-token verifier for the awish.ai
  api-server → openclaw boundary. Zero external dependencies (uses
  `node:crypto`). Validates algorithm (`HS256` only — `alg: none` rejected),
  signature (constant-time `timingSafeEqual`), issuer (`awish-api-server`),
  audience (`openclaw`), expiry (with 30 s clock skew), and presence of
  the `sub` claim.
- `tests/unit/identity.test.js` — 10 unit tests covering happy path,
  malformed tokens, signature mismatch, `alg: none` attack, expired tokens,
  audience/issuer mismatch, missing `sub`, and short-secret refusal.

### Changed
- `adapters/webchat.js` — when `OPENCLAW_IDENTITY_JWT_SECRET` is set,
  every `GET /events` and `POST /message` request MUST carry
  `Authorization: Bearer <identity-jwt>`. The token's `sub` claim
  becomes the authoritative `userId`; any `userId` supplied in the URL
  or request body is ignored. When the env var is unset, behaviour is
  unchanged (dev/standalone mode).
- `k8s/configmap.yaml` — added `OPENCLAW_REQUIRE_USER_ID: "true"` as an
  explicit production default.
- `k8s/secret.yaml` — added `OPENCLAW_IDENTITY_JWT_SECRET` placeholder
  (must match `IDENTITY_JWT_SECRET` in the awish-ui api-server secret).
- `k8s/deployment.yaml` — wires `OPENCLAW_IDENTITY_JWT_SECRET` into the
  `openclaw` container via `secretKeyRef`.
- `.env.example` — documents `OPENCLAW_REQUIRE_USER_ID` and
  `OPENCLAW_IDENTITY_JWT_SECRET`.

### Security
- Closes a multi-tenant isolation gap where `userId` was trusted from
  the request URL/body. Combined with the awish-ui api-server's new
  `requireVerifiedUser` middleware (which checks the JWT subject
  against the `users` table), no chat turn can run without a
  DB-verified Secure Claw user_id.
