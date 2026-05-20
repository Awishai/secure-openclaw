/**
 * Generate a working OAuth connection URL for a Composio app.
 *
 * Behaviour:
 *   1. Look up an existing `authConfig` matching the toolkit slug.
 *   2. If none exists, auto-create one using Composio-managed auth
 *      (`{ type: 'use_composio_managed_auth' }`) so the end-user never
 *      has to touch the Composio dashboard.
 *   3. Call `connectedAccounts.initiate(userId, authConfigId)`
 *      and return the redirect URL.
 *
 * NOTE: @composio/core 0.6.3 uses the POSITIONAL signature
 *   `initiate(userId, authConfigId, options?)`. Passing an options
 *   object instead causes the SDK to send `authConfigIds: [undefined]`
 *   internally and the backend rejects the request with a parse error.
 *
 * The unit under test is this function — therefore the `composio`
 * dependency is injected and may be a real SDK client or a fake.
 *
 * @param {object} params
 * @param {object} params.composio  A Composio SDK instance (or fake).
 * @param {string} params.appName   Toolkit slug, e.g. "gmail".
 * @param {string} params.userId    Composio entity id for the end-user.
 * @returns {Promise<
 *   | { redirectUrl: string, connectedAccountId?: string, app: string, createdAuthConfig: boolean }
 *   | { error: string, details?: unknown }
 * >}
 */
export async function generateOAuthUrl({ composio, appName, userId }) {
  if (!userId || typeof userId !== 'string') {
    return { error: 'userId is required to generate an OAuth URL' }
  }
  if (!appName || typeof appName !== 'string') {
    return { error: 'app_name is required to generate an OAuth URL' }
  }

  const slug = appName.trim().toLowerCase().replace(/\s+/g, '')
  let createdAuthConfig = false
  let authConfigId

  // Step 1 — look for an existing authConfig for this toolkit.
  try {
    const acRes = await composio.authConfigs.list({})
    const items = acRes?.items ?? []
    const match = items.find((i) => {
      const itemSlug = i.toolkit?.slug?.toLowerCase()
      const itemName = i.toolkit?.name?.toLowerCase() ?? ''
      return itemSlug === slug || itemName === slug || itemName.includes(slug)
    })
    if (match) authConfigId = match.id
  } catch (err) {
    return { error: `Failed to list auth configs: ${err.message}` }
  }

  // Step 2 — if missing, auto-create with Composio-managed auth.
  if (!authConfigId) {
    try {
      const created = await composio.authConfigs.create(slug, { type: 'use_composio_managed_auth' })
      if (!created?.id) {
        return { error: `Could not auto-create an auth config for "${slug}"` }
      }
      authConfigId = created.id
      createdAuthConfig = true
    } catch (err) {
      const msg = String(err?.message ?? err)
      // 404 / not found from Composio means the toolkit slug is unknown
      // or managed auth is not supported for it.
      const looksUnsupported =
        err?.status === 404 || /not found|unknown|unsupported/i.test(msg)
      return {
        error: looksUnsupported
          ? `App "${slug}" is not supported by Composio-managed auth. Original error: ${msg}`
          : `Failed to auto-create auth config for "${slug}": ${msg}`,
        details: msg
      }
    }
  }

  // Step 3 — initiate the connection.
  // SDK 0.6.3 expects POSITIONAL args: initiate(userId, authConfigId, options?).
  try {
    const result = await composio.connectedAccounts.initiate(userId, authConfigId)
    if (!result?.redirectUrl) {
      return { error: 'No redirect URL returned by Composio', details: result }
    }
    return {
      redirectUrl: result.redirectUrl,
      connectedAccountId: result.connectedAccountId ?? result.id,
      app: slug,
      createdAuthConfig
    }
  } catch (err) {
    return { error: `Failed to initiate connection: ${err.message}` }
  }
}
