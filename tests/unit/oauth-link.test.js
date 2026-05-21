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
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_existing')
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
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_auto_gmail')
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
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_gmail')
    })
  })

  // Bug fixed 21 May 2026 — Composio v3 returns authConfigs with the toolkit
  // slug as a FLAT `toolkit_slug` field (snake_case), not as nested
  // `toolkit.slug`. The old matcher only looked at the nested shape, so it
  // never found existing configs and `generateOAuthUrl` created a fresh
  // `auth_config_<slug>_<timestamp>` on every call. In production this
  // produced 3 Gmail auth_configs in 18 minutes and split one user's
  // connections across two of them.
  describe('when the SDK returns the v3 flat shape (toolkit_slug)', () => {
    it('should still find the existing auth config and skip create', async () => {
      const composio = fakeComposio({
        existingAuthConfigs: [
          { id: 'ac_v3_gmail', toolkit_slug: 'gmail', name: 'auth_config_gmail_1779313144302' }
        ]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(composio.authConfigs.create).not.toHaveBeenCalled()
      expect(result.createdAuthConfig).toBe(false)
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_v3_gmail')
    })

    it('should recognise the auto-generated "auth_config_<slug>_<ts>" name pattern even when toolkit info is missing', async () => {
      // Some v3 responses omit toolkit_slug for older records — the name
      // we set at create-time is the only remaining clue.
      const composio = fakeComposio({
        existingAuthConfigs: [
          { id: 'ac_orphan_other', name: 'auth_config_notion_1779313000000' },
          { id: 'ac_legacy_gmail', name: 'auth_config_gmail_1779313144302' }
        ]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(composio.authConfigs.create).not.toHaveBeenCalled()
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_legacy_gmail')
    })

    it('should NOT match an unrelated app whose name merely contains the slug as a substring', async () => {
      // Guards against the old `itemName.includes(slug)` foot-gun where
      // app "gmailextended" or a custom name "my-gmailish-thing" would
      // be picked for an actual "gmail" request.
      const composio = fakeComposio({
        existingAuthConfigs: [
          { id: 'ac_fake', toolkit_slug: 'gmailextended', name: 'gmailextended' }
        ]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(composio.authConfigs.create).toHaveBeenCalledTimes(1)
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_auto_gmail')
      expect(result.createdAuthConfig).toBe(true)
    })

    it('should prefer the auth config that already has connections when multiple match', async () => {
      // Real-world: we ended up with 3 Gmail configs; 1 is orphan with 0
      // connections, 2 have live users. Reusing the busiest one keeps
      // future connections grouped with their existing siblings.
      const composio = fakeComposio({
        existingAuthConfigs: [
          { id: 'ac_orphan', toolkit_slug: 'gmail', no_of_connections: 0 },
          { id: 'ac_busy',   toolkit_slug: 'gmail', no_of_connections: 4 },
          { id: 'ac_some',   toolkit_slug: 'gmail', no_of_connections: 3 }
        ]
      })

      const result = await generateOAuthUrl({ composio, appName: 'gmail', userId: 'u-1' })

      expect(composio.authConfigs.create).not.toHaveBeenCalled()
      expect(composio.connectedAccounts.initiate).toHaveBeenCalledWith('u-1', 'ac_busy')
      expect(result.createdAuthConfig).toBe(false)
    })
  })
})
