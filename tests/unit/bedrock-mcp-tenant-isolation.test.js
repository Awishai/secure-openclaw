/**
 * BedrockProvider MCP tool dispatch — multi-tenant URL routing.
 *
 * Regression test for the cross-tenant data leak reported 20 May 2026.
 *
 * Background
 * ──────────
 * `BedrockProvider._registerMcpTools` runs once per process and caches the
 * Composio MCP `_serverUrl` it discovers on the first call. Every Composio
 * MCP session URL is bound to a single tenant entity_id (the
 * `composio.create(userId)` session is per-user). Re-using that cached URL
 * for a different tenant's tool call causes Composio to execute against
 * the FIRST tenant's connected accounts — exactly what we observed in prod
 * (`Multiple connected accounts found for user b6e438c2-…`).
 *
 * Fix contract
 * ────────────
 * Per-tenant MCP server configs may expose a `resolveServer(tenantId)`
 * function. When present, `_executeMcpTool` MUST call it with the active
 * tenant id from `tools/tenant-context.js` and dispatch to the freshly
 * resolved URL+headers instead of the cached pair.
 *
 * This test runs two interleaved `runWithTenantContext` blocks and asserts
 * each call hits the URL that the resolver returned for that tenant.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { runWithTenantContext } from '../../tools/tenant-context.js'
import { BedrockProvider } from '../../providers/bedrock-provider.js'

/**
 * Build a fetch mock that:
 *   - returns a single tool definition on `tools/list`
 *   - returns a tenant-stamped echo response on `tools/call`
 *   - records every call so we can assert per-URL dispatch
 */
function makeFetchMock() {
  const calls = []

  const handler = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {}
    calls.push({ url, method: body.method, headers: opts.headers })

    if (body.method === 'tools/list') {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'COMPOSIO_TEST_TOOL', description: 't', input_schema: { type: 'object' } }] }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }

    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: { content: [{ type: 'text', text: `ok-from:${url}` }] }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }

  return { handler, calls }
}

describe('BedrockProvider MCP tool dispatch', () => {
  let provider
  let fetchMock

  beforeEach(() => {
    provider = new BedrockProvider({})
    fetchMock = makeFetchMock()
    vi.spyOn(global, 'fetch').mockImplementation(fetchMock.handler)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('when a per-tenant MCP server exposes resolveServer()', () => {
    it('should dispatch each call to the URL of the active tenant context', async () => {
      const serverFor = {
        'user-A': { url: 'https://composio.example/u/A', headers: { 'x-tenant': 'A' } },
        'user-B': { url: 'https://composio.example/u/B', headers: { 'x-tenant': 'B' } }
      }

      const mcpServers = {
        composio: {
          // Bootstrap URL used only for tools/list discovery.
          type: 'http',
          url: 'https://composio.example/bootstrap',
          headers: { 'x-tenant': 'bootstrap' },
          // The contract under test: provider must call this per dispatch.
          resolveServer: async (tenantId) => {
            const cfg = serverFor[tenantId]
            if (!cfg) throw new Error(`no server cfg for tenant ${tenantId}`)
            return cfg
          }
        }
      }

      await provider._registerMcpTools(mcpServers)

      // Run two tenants interleaved (mimics two concurrent chats).
      const runA = runWithTenantContext({ composioUserId: 'user-A' }, async () => {
        await Promise.resolve()
        return provider._executeMcpTool('COMPOSIO_TEST_TOOL', { foo: 1 })
      })
      const runB = runWithTenantContext({ composioUserId: 'user-B' }, async () => {
        await Promise.resolve()
        await Promise.resolve()
        return provider._executeMcpTool('COMPOSIO_TEST_TOOL', { foo: 2 })
      })

      const [resA, resB] = await Promise.all([runA, runB])

      // tools/call dispatches — exactly two, one per tenant URL.
      const dispatchCalls = fetchMock.calls.filter(c => c.method === 'tools/call')
      expect(dispatchCalls).toHaveLength(2)

      const urlsByTenant = Object.fromEntries(
        dispatchCalls.map(c => [c.headers['x-tenant'], c.url])
      )

      expect(urlsByTenant['A']).toBe('https://composio.example/u/A')
      expect(urlsByTenant['B']).toBe('https://composio.example/u/B')

      // Bootstrap URL must NEVER be used for a real tool call — only for discovery.
      expect(dispatchCalls.find(c => c.url === 'https://composio.example/bootstrap')).toBeUndefined()

      // Echo strings confirm the responses came back to the right caller.
      expect(resA).toContain('https://composio.example/u/A')
      expect(resB).toContain('https://composio.example/u/B')
    })

    it('should throw when the active tenant context is missing', async () => {
      const mcpServers = {
        composio: {
          type: 'http',
          url: 'https://composio.example/bootstrap',
          headers: {},
          resolveServer: async (tenantId) => ({ url: `https://x/${tenantId}`, headers: {} })
        }
      }

      const prev = process.env.OPENCLAW_REQUIRE_USER_ID
      process.env.OPENCLAW_REQUIRE_USER_ID = 'true'
      try {
        await provider._registerMcpTools(mcpServers)
        // No runWithTenantContext wrapper → no tenant id → must fail loudly.
        await expect(
          provider._executeMcpTool('COMPOSIO_TEST_TOOL', { foo: 1 })
        ).rejects.toThrow(/tenant/i)
      } finally {
        if (prev === undefined) delete process.env.OPENCLAW_REQUIRE_USER_ID
        else process.env.OPENCLAW_REQUIRE_USER_ID = prev
      }
    })
  })

  describe('when an MCP server has no resolveServer() (legacy / static)', () => {
    it('should keep using the cached _serverUrl from registration', async () => {
      const mcpServers = {
        legacy: {
          type: 'http',
          url: 'https://legacy.example/static',
          headers: { 'x-static': '1' }
        }
      }

      await provider._registerMcpTools(mcpServers)

      // Even with a tenant context, a non-per-tenant server stays on its URL.
      await runWithTenantContext({ composioUserId: 'user-A' }, async () => {
        await provider._executeMcpTool('COMPOSIO_TEST_TOOL', { foo: 1 })
      })

      const dispatch = fetchMock.calls.find(c => c.method === 'tools/call')
      expect(dispatch.url).toBe('https://legacy.example/static')
      expect(dispatch.headers['x-static']).toBe('1')
    })
  })
})
