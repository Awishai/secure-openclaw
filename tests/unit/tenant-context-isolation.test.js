/**
 * Tenant context isolation — multi-tenant safety regression tests.
 *
 * These tests pin the hard rule that two concurrent agent runs MUST NEVER
 * see each other's composioUserId. Until 20 May 2026 the tools/gateway.js
 * module exported a single mutable `gatewayContext` object, which meant
 * User B's incoming message could overwrite User A's composioUserId while
 * User A's agent was still mid-tool-call. That was the source of the
 * cross-tenant connected-account leak reported on the same date.
 *
 * The fix uses node:async_hooks AsyncLocalStorage so each agent run gets its
 * own isolated context — even when their async tool calls interleave.
 */
import { describe, it, expect } from 'vitest'
import {
  runWithTenantContext,
  getTenantContext,
  resolveTenantUserId
} from '../../tools/tenant-context.js'

describe('TenantContext', () => {
  describe('when two agent runs interleave', () => {
    it('should keep each run\'s composioUserId isolated', async () => {
      const observed = []

      const runA = runWithTenantContext(
        { composioUserId: 'user-A', sessionKey: 'sess-A' },
        async () => {
          // Yield so run B can interleave (this is what a real tool call does)
          await Promise.resolve()
          await Promise.resolve()
          observed.push({ run: 'A', seen: getTenantContext().composioUserId })
        }
      )

      const runB = runWithTenantContext(
        { composioUserId: 'user-B', sessionKey: 'sess-B' },
        async () => {
          await Promise.resolve()
          observed.push({ run: 'B', seen: getTenantContext().composioUserId })
        }
      )

      await Promise.all([runA, runB])

      const a = observed.find(o => o.run === 'A')
      const b = observed.find(o => o.run === 'B')
      expect(a.seen).toBe('user-A')
      expect(b.seen).toBe('user-B')
    })
  })

  describe('when no context is active', () => {
    it('should return an empty context object', () => {
      const ctx = getTenantContext()
      expect(ctx).toEqual({})
    })
  })

  describe('resolveTenantUserId', () => {
    it('should prefer an explicit override', async () => {
      await runWithTenantContext({ composioUserId: 'ctx-user' }, async () => {
        expect(resolveTenantUserId('override-user')).toBe('override-user')
      })
    })

    it('should use the active tenant context when no override given', async () => {
      await runWithTenantContext({ composioUserId: 'ctx-user' }, async () => {
        expect(resolveTenantUserId()).toBe('ctx-user')
      })
    })

    it('should throw in strict mode when no userId is available', () => {
      const prev = process.env.OPENCLAW_REQUIRE_USER_ID
      process.env.OPENCLAW_REQUIRE_USER_ID = 'true'
      try {
        expect(() => resolveTenantUserId()).toThrow(/userId is required/i)
      } finally {
        if (prev === undefined) delete process.env.OPENCLAW_REQUIRE_USER_ID
        else process.env.OPENCLAW_REQUIRE_USER_ID = prev
      }
    })

    it('should NOT fall back to COMPOSIO_ENTITY_ID in strict mode', () => {
      const prev = process.env.OPENCLAW_REQUIRE_USER_ID
      const prevEntity = process.env.COMPOSIO_ENTITY_ID
      process.env.OPENCLAW_REQUIRE_USER_ID = 'true'
      process.env.COMPOSIO_ENTITY_ID = 'shared-default'
      try {
        expect(() => resolveTenantUserId()).toThrow()
      } finally {
        if (prev === undefined) delete process.env.OPENCLAW_REQUIRE_USER_ID
        else process.env.OPENCLAW_REQUIRE_USER_ID = prev
        if (prevEntity === undefined) delete process.env.COMPOSIO_ENTITY_ID
        else process.env.COMPOSIO_ENTITY_ID = prevEntity
      }
    })

    it('should fall back to COMPOSIO_ENTITY_ID when strict mode is OFF', () => {
      const prev = process.env.OPENCLAW_REQUIRE_USER_ID
      const prevEntity = process.env.COMPOSIO_ENTITY_ID
      process.env.OPENCLAW_REQUIRE_USER_ID = 'false'
      process.env.COMPOSIO_ENTITY_ID = 'dev-default'
      try {
        expect(resolveTenantUserId()).toBe('dev-default')
      } finally {
        if (prev === undefined) delete process.env.OPENCLAW_REQUIRE_USER_ID
        else process.env.OPENCLAW_REQUIRE_USER_ID = prev
        if (prevEntity === undefined) delete process.env.COMPOSIO_ENTITY_ID
        else process.env.COMPOSIO_ENTITY_ID = prevEntity
      }
    })
  })

  describe('UUID validation for tenant userId', () => {
    it('should accept canonical awish.ai UUIDs', async () => {
      await runWithTenantContext(
        { composioUserId: 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5' },
        async () => {
          expect(resolveTenantUserId()).toBe('b6beaf2d-a8fb-46e5-9490-5f7ae61454e5')
        }
      )
    })
  })
})
