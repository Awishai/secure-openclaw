/**
 * list_connected_accounts tool output contract.
 *
 * Background
 * ──────────
 * On 21 May 2026 a user got the agent's "Görünen hesap: metehan.yasar@…"
 * answer when asking "isimleri neler". The reply was technically correct
 * (Composio mapped that connected_account to the user's entity_id) but the
 * agent's response was opaque — only ONE email surfaced, no id/date/status,
 * so the user assumed it was a cross-tenant leak. It wasn't, but the bad UX
 * eroded trust in our isolation guarantees.
 *
 * Contract
 * ────────
 * The `list_connected_accounts` tool handler MUST return EVERY account
 * belonging to the active tenant with at least these fields, so the agent
 * can present them transparently:
 *
 *   id              connected_account_id (lets user cross-check Composio UI)
 *   app             toolkit slug
 *   status          ACTIVE / EXPIRED / INITIATED / FAILED
 *   createdAt       ISO timestamp — when this connection was bound
 *   authConfigId    auth_config the connection belongs to (multi-config disambiguation)
 *
 * The shape must be valid JSON with a top-level { count, accounts } so the
 * agent can iterate without parsing prose.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const ENTITY = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5'

// We need the real triggers.js module which is the source of truth. But it
// pulls in Composio SDK on import, so stub @composio/core first.
vi.mock('@composio/core', () => ({
  Composio: class { constructor() {} }
}))

const originalFetch = globalThis.fetch
let fetchSpy

async function loadModules() {
  // Fresh modules per test so the AsyncLocalStorage and module cache start clean.
  // CRITICAL: import runWithTenantContext from the SAME module graph as triggers.js,
  // otherwise we end up with two ALS instances and the tenant context is invisible
  // to the handler.
  vi.resetModules()
  const triggers = await import('../../tools/triggers.js')
  const tenant = await import('../../tools/tenant-context.js')
  return { handler: triggers.triggerLocalInterface, runWithTenantContext: tenant.runWithTenantContext }
}

beforeEach(() => {
  fetchSpy = vi.fn()
  globalThis.fetch = fetchSpy
  process.env.COMPOSIO_API_KEY = 'ck_test'
  process.env.OPENCLAW_REQUIRE_USER_ID = 'true'
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
})

function v1Response(items) {
  return Promise.resolve({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ items }),
    json: async () => ({ items })
  })
}

describe('list_connected_accounts tool handler', () => {
  describe('when the tenant has multiple Gmail accounts', () => {
    it('should return every account with id, app, status, createdAt, authConfigId', async () => {
      fetchSpy.mockReturnValueOnce(v1Response([
        {
          id: 'ca_AAA',
          appName: 'gmail',
          status: 'ACTIVE',
          createdAt: '2026-05-20T21:48:19Z',
          integrationId: 'ac_one'
        },
        {
          id: 'ca_BBB',
          appName: 'gmail',
          status: 'ACTIVE',
          createdAt: '2026-05-20T21:53:19Z',
          integrationId: 'ac_two'
        },
        {
          id: 'ca_CCC',
          appName: 'gmail',
          status: 'EXPIRED',
          createdAt: '2026-05-20T21:54:26Z',
          integrationId: 'ac_one'
        }
      ]))

      const { handler, runWithTenantContext } = await loadModules()
      const raw = await runWithTenantContext(
        { composioUserId: ENTITY },
        () => handler.callTool('list_connected_accounts', {})
      )

      const parsed = JSON.parse(raw)
      expect(parsed.count).toBe(3)
      expect(parsed.accounts).toHaveLength(3)

      const first = parsed.accounts[0]
      expect(first.id).toBe('ca_AAA')
      expect(first.app).toBe('gmail')
      expect(first.status).toBe('ACTIVE')
      expect(first.createdAt).toBe('2026-05-20T21:48:19Z')
      expect(first.authConfigId).toBe('ac_one')
    })
  })

  describe('when a status filter is given', () => {
    it('should pass it through to the REST layer and return only matching rows', async () => {
      fetchSpy.mockReturnValueOnce(v1Response([
        { id: 'ca_A', appName: 'gmail', status: 'ACTIVE', createdAt: 't1', integrationId: 'ac_x' },
        { id: 'ca_B', appName: 'gmail', status: 'EXPIRED', createdAt: 't2', integrationId: 'ac_x' }
      ]))

      const { handler, runWithTenantContext } = await loadModules()
      const raw = await runWithTenantContext(
        { composioUserId: ENTITY },
        () => handler.callTool('list_connected_accounts', { status: 'ACTIVE' })
      )

      const parsed = JSON.parse(raw)
      // The REST helper filters client-side by status — only the ACTIVE row survives.
      expect(parsed.accounts.every(a => a.status === 'ACTIVE')).toBe(true)
      expect(parsed.accounts).toHaveLength(1)
      expect(parsed.accounts[0].id).toBe('ca_A')
    })
  })

  describe('when no tenant context is bound (strict mode)', () => {
    it('should refuse to call Composio and surface a clear error', async () => {
      const { handler } = await loadModules()
      // No runWithTenantContext wrapper → resolveComposioUserId throws.
      await expect(handler.callTool('list_connected_accounts', {})).rejects.toThrow(/tenant|userId/i)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('when Composio returns an empty list', () => {
    it('should return { count: 0, accounts: [] } and NOT invent rows', async () => {
      fetchSpy.mockReturnValueOnce(v1Response([]))

      const { handler, runWithTenantContext } = await loadModules()
      const raw = await runWithTenantContext(
        { composioUserId: ENTITY },
        () => handler.callTool('list_connected_accounts', {})
      )

      const parsed = JSON.parse(raw)
      expect(parsed.count).toBe(0)
      expect(parsed.accounts).toEqual([])
    })
  })

  describe('when accounts use the v3 shape with toolkit.slug instead of appName', () => {
    it('should still resolve the app name from toolkit.slug', async () => {
      fetchSpy.mockReturnValueOnce(v1Response([
        { id: 'ca_X', toolkit: { slug: 'gmail' }, status: 'ACTIVE', createdAt: 't', integrationId: 'ac_x' }
      ]))

      const { handler, runWithTenantContext } = await loadModules()
      const raw = await runWithTenantContext(
        { composioUserId: ENTITY },
        () => handler.callTool('list_connected_accounts', {})
      )

      const parsed = JSON.parse(raw)
      expect(parsed.accounts[0].app).toBe('gmail')
    })
  })
})
