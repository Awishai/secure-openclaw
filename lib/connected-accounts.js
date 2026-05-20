/**
 * Per-entity Composio connected-accounts client.
 *
 * Why this file exists:
 *   `@composio/core` 0.6.3 (currently pinned) has a bug where
 *   `composio.connectedAccounts.list({ userId })` does not actually
 *   apply the userId filter — it returns every connected account under
 *   the API key. Verified on 20 May 2026 against production: two distinct
 *   awish users got identical first pages of 10 accounts. That is a
 *   cross-tenant information leak.
 *
 *   The Composio REST endpoint `/api/v1/connectedAccounts?entityId=<id>`
 *   does filter correctly. Until the SDK is upgraded, every per-tenant
 *   listing must go through this module.
 *
 *   Production sample (post-fix, 20 May 2026):
 *     entityId=b6beaf2d-... → 39 accounts, 9 ACTIVE
 *     entityId=6df22b6d-... → 0 accounts
 *   Confirming the entity isolation in the database itself is correct;
 *   only the listing call needed fixing.
 *
 * @typedef {{ apiKey?: string, baseUrl?: string, fetchImpl?: typeof fetch, status?: string }} ListOptions
 */

const DEFAULT_BASE_URL = 'https://backend.composio.dev'
const SAFE_ENTITY_ID = /^[a-zA-Z0-9_-]{1,128}$/

/**
 * List connected accounts for one Composio entity (== one awish user).
 *
 * @param {string} entityId  Composio entity id, equal to the awish user_id.
 * @param {ListOptions} [options]
 *   - apiKey:   Composio API key. Defaults to `process.env.COMPOSIO_API_KEY`.
 *   - baseUrl:  REST base URL. Defaults to `process.env.COMPOSIO_BASE_URL`
 *               or `https://backend.composio.dev`.
 *   - fetchImpl: Injection point for tests; defaults to global `fetch`.
 *   - status:   Optional ACTIVE / INITIALIZING / EXPIRED filter applied
 *               client-side after the v1 response is parsed.
 * @returns {Promise<Array<object>>} The `items` array from the response.
 * @throws if `entityId` is malformed, `apiKey` is missing, or the API
 *   returns a non-ok status.
 */
export async function listConnectedAccountsFor(entityId, options = {}) {
  if (!entityId || typeof entityId !== 'string' || !SAFE_ENTITY_ID.test(entityId)) {
    throw new Error('listConnectedAccountsFor: entityId is required and must be URL-safe')
  }
  const apiKey = options.apiKey || process.env.COMPOSIO_API_KEY
  if (!apiKey) {
    throw new Error('listConnectedAccountsFor: apiKey is required (set COMPOSIO_API_KEY)')
  }
  const baseUrl = options.baseUrl || process.env.COMPOSIO_BASE_URL || DEFAULT_BASE_URL
  const fetchImpl = options.fetchImpl || globalThis.fetch

  const url = `${baseUrl}/api/v1/connectedAccounts?entityId=${encodeURIComponent(entityId)}&pageSize=200`
  const response = await fetchImpl(url, {
    headers: {
      'x-api-key': apiKey,
      'accept': 'application/json'
    }
  })

  if (!response.ok) {
    let body = ''
    try { body = await response.text() } catch { /* ignore */ }
    throw new Error(`listConnectedAccountsFor: Composio API returned ${response.status} ${body.slice(0, 120)}`)
  }

  const json = await response.json()
  const items = Array.isArray(json.items) ? json.items : []
  if (options.status) {
    const want = String(options.status).toUpperCase()
    return items.filter(a => String(a.status || '').toUpperCase() === want)
  }
  return items
}
