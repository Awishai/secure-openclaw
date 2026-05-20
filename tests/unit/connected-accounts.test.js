/**
 * Per-entity connected-accounts listing — bypass for SDK v0.6.3 bug.
 *
 * The bug:
 *   `composio.connectedAccounts.list({ userId })` in @composio/core 0.6.3
 *   ignores the userId filter and returns every connected account under
 *   the API key. Confirmed live on 20 May 2026: two distinct awish users
 *   received identical first pages. The v1 REST endpoint
 *   `/api/v1/connectedAccounts?entityId=<id>` filters correctly.
 *
 * Until we upgrade the SDK, every code path that needs a per-tenant view
 * of connected accounts MUST go through `listConnectedAccountsFor()`.
 * `composio.connectedAccounts.list()` is reserved for admin/global ops.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { listConnectedAccountsFor } from '../../lib/connected-accounts.js'

const ENTITY_A = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5'
const ENTITY_B = '6df22b6d-1ae9-4eac-b6ef-0b1ef1c4d5f0'

const originalFetch = globalThis.fetch
let fetchSpy

beforeEach(() => {
  fetchSpy = vi.fn()
  globalThis.fetch = fetchSpy
})

afterEach(() => {
  globalThis.fetch = originalFetch
})

function ok(items) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ items })
  }
}

describe('listConnectedAccountsFor', () => {
  describe('when called with a valid entityId', () => {
    it('should call the v1 REST endpoint with entityId in the query string', async () => {
      fetchSpy.mockResolvedValueOnce(ok([]))
      await listConnectedAccountsFor(ENTITY_A, { apiKey: 'ck_test' })
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [url, opts] = fetchSpy.mock.calls[0]
      expect(url).toContain('/api/v1/connectedAccounts')
      expect(url).toContain(`entityId=${ENTITY_A}`)
      expect(opts.headers['x-api-key']).toBe('ck_test')
    })

    it('should return only the items the API returned for that entity', async () => {
      fetchSpy.mockResolvedValueOnce(ok([
        { id: 'ca_A1', appName: 'gmail',        status: 'ACTIVE' },
        { id: 'ca_A2', appName: 'googlesheets', status: 'ACTIVE' }
      ]))
      const items = await listConnectedAccountsFor(ENTITY_A, { apiKey: 'ck_test' })
      expect(items).toHaveLength(2)
      expect(items[0].id).toBe('ca_A1')
    })

    it('should return [] when the API returns no items', async () => {
      fetchSpy.mockResolvedValueOnce(ok([]))
      const items = await listConnectedAccountsFor(ENTITY_B, { apiKey: 'ck_test' })
      expect(items).toEqual([])
    })

    it('should send a separate request for each entity (no cross-tenant cache)', async () => {
      fetchSpy
        .mockResolvedValueOnce(ok([{ id: 'ca_A1', appName: 'gmail', status: 'ACTIVE' }]))
        .mockResolvedValueOnce(ok([]))
      const [a, b] = await Promise.all([
        listConnectedAccountsFor(ENTITY_A, { apiKey: 'ck_test' }),
        listConnectedAccountsFor(ENTITY_B, { apiKey: 'ck_test' })
      ])
      expect(a).toHaveLength(1)
      expect(b).toEqual([])
      expect(fetchSpy).toHaveBeenCalledTimes(2)
      const urls = fetchSpy.mock.calls.map(c => c[0])
      expect(urls.some(u => u.includes(ENTITY_A))).toBe(true)
      expect(urls.some(u => u.includes(ENTITY_B))).toBe(true)
    })

    it('should accept a custom baseUrl override (env or option)', async () => {
      fetchSpy.mockResolvedValueOnce(ok([]))
      await listConnectedAccountsFor(ENTITY_A, {
        apiKey: 'ck_test',
        baseUrl: 'https://staging.composio.dev'
      })
      expect(fetchSpy.mock.calls[0][0]).toMatch(/^https:\/\/staging\.composio\.dev\/api\/v1\/connectedAccounts/)
    })
  })

  describe('when called with a malformed entityId', () => {
    it('should refuse to make a request', async () => {
      await expect(listConnectedAccountsFor('', { apiKey: 'ck_test' })).rejects.toThrow(/entityId/)
      await expect(listConnectedAccountsFor(null, { apiKey: 'ck_test' })).rejects.toThrow(/entityId/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('when the API returns a non-ok status', () => {
    it('should throw with the status code in the message', async () => {
      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 502,
        text: async () => 'bad gateway'
      })
      await expect(listConnectedAccountsFor(ENTITY_A, { apiKey: 'ck_test' }))
        .rejects.toThrow(/502/)
    })
  })

  describe('when no apiKey is supplied', () => {
    it('should throw before making a request', async () => {
      await expect(listConnectedAccountsFor(ENTITY_A, {})).rejects.toThrow(/apiKey/)
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })
})
