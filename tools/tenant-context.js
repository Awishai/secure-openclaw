import { AsyncLocalStorage } from 'node:async_hooks'

/**
 * Per-run tenant context.
 *
 * **Why a separate module from `tools/gateway.js`?**
 * The gateway module historically held tenant fields (`currentComposioUserId`)
 * on a module-level singleton object, which meant two concurrent agent runs
 * shared mutable state and could overwrite each other's tenant id mid-turn.
 * Moving the tenant fields into AsyncLocalStorage gives every run its own
 * isolated context — even when their async tool calls interleave.
 *
 * Why not just use the existing gatewayContext? Because the gateway/platform
 * fields (`gateway`, `currentPlatform`, `currentChatId`) are intentionally
 * shared across runs and don't need isolation. Mixing the two concerns on
 * one global object is what caused the leak in the first place.
 *
 * @typedef {{ composioUserId?: string|null, sessionKey?: string|null, awishUserId?: string|null }} TenantContext
 */

/** @type {AsyncLocalStorage<TenantContext>} */
const als = new AsyncLocalStorage()

/**
 * Run `fn` with the given tenant context bound to the async chain.
 * Every nested async call inside `fn` sees that exact context object,
 * regardless of what other runs are doing in parallel.
 *
 * @template T
 * @param {TenantContext} ctx
 * @param {() => Promise<T>|T} fn
 * @returns {Promise<T>}
 */
export function runWithTenantContext(ctx, fn) {
  // Freeze a defensive copy so callers can't mutate the active context
  // out-of-band (any change should require a nested runWithTenantContext).
  const frozen = Object.freeze({ ...(ctx || {}) })
  return als.run(frozen, fn)
}

/**
 * Return the active tenant context, or an empty object when no context
 * has been established on the current async chain.
 * @returns {TenantContext}
 */
export function getTenantContext() {
  return als.getStore() || {}
}

/**
 * Whether the strict multi-tenant guard is on.
 * Defaults to true in production; set OPENCLAW_REQUIRE_USER_ID=false only
 * for local development / standalone bots that have no end-user concept.
 */
function strictMode() {
  return (process.env.OPENCLAW_REQUIRE_USER_ID ?? 'true').toLowerCase() !== 'false'
}

/**
 * Resolve the Composio entity id for the current call.
 * Order:  explicit override → tenant context (set per-run) → env fallback.
 * In strict mode, missing-or-null userId is a hard error — we never silently
 * fall through to a shared default that could mix tenants.
 *
 * @param {string} [override] Explicit userId passed by the caller (rare).
 * @returns {string}
 * @throws {Error} if strict mode is on and no userId can be resolved.
 */
export function resolveTenantUserId(override) {
  if (typeof override === 'string' && override.length > 0) return override

  const ctx = getTenantContext()
  if (typeof ctx.composioUserId === 'string' && ctx.composioUserId.length > 0) {
    return ctx.composioUserId
  }

  if (strictMode()) {
    throw new Error(
      'Tenant userId is required (multi-tenant isolation): no override, ' +
      'no AsyncLocalStorage context, and OPENCLAW_REQUIRE_USER_ID=true. ' +
      'Refusing to fall back to a shared default.'
    )
  }

  // Non-strict (dev) fallback only.
  return process.env.COMPOSIO_ENTITY_ID || 'secure-openclaw'
}
