import { describe, it, expect, vi } from 'vitest'
import { generateOAuthUrl } from '../../lib/oauth-link.js'

/**
 * Build a fake Composio SDK object with controllable behaviour.
 * @param {object} opts
 * @param {Array<{id: string, toolkit?: {slug?: string, name?: string}}>} [opts.existingAuthConfigs]
 * @param {boolean | Error} [opts.listThrows]
 * @param {{ id: string } | Error} [opts.createResult]
 * @param {{ redirectUrl?: string, connectedAccountId?: string } | Error} [opts.initiateResult]
 */
function fakeComposio({
  existingAuthConfigs = [],
  listThrows = false,
  createResult,
  initiateResult = { redirectUrl: 'https://composio.example/oauth/start?token=abc', connectedAccountId: 'ca_1' }
} = {}) {
  return {
    authConfigs: {
      list: vi.fn(async () => {
        if (listThrows) throw listThrows instanceof Error ? listThrows : new Error('list failed')
        return { items: existingAuthConfigs }
      }),
      create: vi.fn(async (toolkit, options) => {
        if (createResult instanceof Error) throw createResult
        if (createResult) return createResult
        return { id: `ac_auto_${toolkit}`, toolkit: { slug: toolkit }, isComposioManaged: true }
      })
    },
    connectedAccounts: {
      initiate: vi.fn(async () => {
        if (initiateResult instanceof Error) throw initiateResult
        return initiateResult
      })
    }
  }
}

describe('generateOAuthUrl', () => {
  describe('when an authConfig for the app already exists', () => {
    it('should reuse it and not call create', async () => {
      const composio = fakeComposio({
        existingAuthConfigs: [{ id: 'ac_existing', toolkit: { slug: 'gmail', name: 'Gmail' } }]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(result).toMatchObject({
        redirectUrl: 'https://composio.example/oauth/start?token=abc',
        connectedAccountId: 'ca_1',
        app: 'gmail',
        createdAuthConfig: false
      })
      expect(composio.authConfigs.create).not.toHaveBeenCalled()
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith({
        authConfigId: 'ac_existing',
        userId: 'u-1'
      })
    })
  })

  describe('when no authConfig exists for the app', () => {
    it('should auto-create one using Composio-managed auth and then initiate', async () => {
      const composio = fakeComposio({
        existingAuthConfigs: [{ id: 'ac_other', toolkit: { slug: 'notion' } }]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(composio.authConfigs.create).toHaveBeenCalledTimes(1)
      expect(composio.authConfigs.create).toHaveBeenCalledWith('gmail', { type: 'use_composio_managed_auth' })
      expect(result).toMatchObject({
        redirectUrl: 'https://composio.example/oauth/start?token=abc',
        app: 'gmail',
        createdAuthConfig: true
      })
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith({
        authConfigId: 'ac_auto_gmail',
        userId: 'u-1'
      })
    })
  })

  describe('when the toolkit does not exist on Composio', () => {
    it('should return a helpful error and never call initiate', async () => {
      const notFound = Object.assign(new Error('Toolkit not found'), { status: 404 })
      const composio = fakeComposio({ existingAuthConfigs: [], createResult: notFound })

      const result = await generateOAuthUrl({ composio, appName: 'fakeapp123', userId: 'u-1' })

      expect(result.error).toMatch(/fakeapp123/i)
      expect(result.error).toMatch(/not supported|not found|unknown/i)
      expect(composio.connectedAccounts.initiate).not.toHaveBeenCalled()
    })
  })

  describe('when initiate returns no redirectUrl', () => {
    it('should surface an error', async () => {
      const composio = fakeComposio({
        existingAuthConfigs: [{ id: 'ac_x', toolkit: { slug: 'gmail' } }],
        initiateResult: { connectedAccountId: 'ca_2' } // missing redirectUrl
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(result.error).toMatch(/no redirect/i)
    })
  })

  describe('when authConfigs.list throws', () => {
    it('should return an error wrapping the message', async () => {
      const composio = fakeComposio({ listThrows: new Error('boom') })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(result.error).toMatch(/boom/)
      expect(composio.authConfigs.create).not.toHaveBeenCalled()
    })
  })

  describe('when both userId and appName must be provided', () => {
    it('should reject calls missing userId', async () => {
      const composio = fakeComposio()
      const result = await generateOAuthUrl({ composio, appName: 'gmail' })
      expect(result.error).toMatch(/userId/i)
    })

    it('should reject calls missing appName', async () => {
      const composio = fakeComposio()
      const result = await generateOAuthUrl({ composio, userId: 'u-1' })
      expect(result.error).toMatch(/app/i)
    })
  })

  describe('when the toolkit slug needs normalisation', () => {
    it('should lower-case and strip whitespace before matching', async () => {
      const composio = fakeComposio({
        existingAuthConfigs: [{ id: 'ac_gmail', toolkit: { slug: 'gmail' } }]
      })

      const result = await generateOAuthUrl({ composio, appName: '  Gmail  ', userId: 'u-1' })

      expect(result.createdAuthConfig).toBe(false)
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith({
        authConfigId: 'ac_gmail',
        userId: 'u-1'
      })
    })
  })
})
