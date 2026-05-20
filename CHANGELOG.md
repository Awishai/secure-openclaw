# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security — Multi-tenant isolation (cross-tenant Composio account leak fix)
**Severity: high.** Reported 20 May 2026: a logged-in awish.ai user could see
another user's connected Composio accounts (e.g. the wrong Gmail address)
because three code paths silently fell back to a shared `agentId`/
`COMPOSIO_ENTITY_ID` default when the per-tenant userId was unavailable or
when concurrent runs raced on a module-level global. All three are now
closed.

### Added
- `tools/tenant-context.js` — AsyncLocalStorage-backed per-run tenant
  context. `runWithTenantContext(ctx, fn)` binds `composioUserId` for
  the entire async chain of one agent turn, so interleaving tool calls
  from two concurrent users can no longer see each other's tenant id.
  Exposes `resolveTenantUserId(override?)` which **throws in strict
  mode** (`OPENCLAW_REQUIRE_USER_ID=true`, the production default) when
  no userId can be resolved — refuses to fall back to a shared default.
- `tests/unit/tenant-context-isolation.test.js` — 8 unit tests covering
  concurrent-run isolation, empty default context, override precedence,
  strict-mode hard-fail, and dev-mode env fallback.

### Changed
- `agent/runner.js` `executeRun()` now wraps the entire run body in
  `runWithTenantContext({ composioUserId, sessionKey, awishUserId })`
  before delegating to a new `_executeRunInner()`. Every downstream
  tool call therefore resolves the tenant from AsyncLocalStorage rather
  than from a shared singleton.
- `agent/claude-agent.js` no longer writes `currentComposioUserId` into
  the shared `gatewayContext` singleton. The tenant id is propagated
  via AsyncLocalStorage only.
- `tools/triggers.js` `resolveComposioUserId()` now delegates to
  `resolveTenantUserId()` — single source of truth, hard-fails in
  strict mode, never silently returns the shared `COMPOSIO_ENTITY_ID`
  default.
- `gateway.js` `getComposioMcpServers(userId)` throws in strict mode
  when `userId` is null/empty (was: silently used `config.agentId`,
  i.e. the shared session that mixed tenants).
- `gateway.js` `setupAdapter` rejects webchat messages that arrive
  without `meta.userId` in strict mode (defence in depth — the webchat
  adapter already enforces this at the HTTP boundary).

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
