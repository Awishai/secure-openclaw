/**
 * Unit tests for lib/identity.js — HS256 identity-token verifier.
 *
 * The awish.ai api-server signs short-lived tokens with audience='openclaw'
 * and issuer='awish-api-server'. This verifier is the gateway-side check that
 * lets openclaw treat the embedded `sub` claim as a DB-verified user_id.
 *
 * No third-party JWT lib — implementation uses node:crypto only.
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { createHmac } from 'crypto'
import { verifyIdentityToken } from '../../lib/identity.js'

const SECRET = 'this-is-a-test-secret-with-32-bytes!!'

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function makeToken(payload, { secret = SECRET, header = { alg: 'HS256', typ: 'JWT' } } = {}) {
  const h = b64url(JSON.stringify(header))
  const p = b64url(JSON.stringify(payload))
  const sig = b64url(createHmac('sha256', secret).update(`${h}.${p}`).digest())
  return `${h}.${p}.${sig}`
}

describe('verifyIdentityToken', () => {
  let now

  beforeEach(() => {
    now = Math.floor(Date.now() / 1000)
  })

  describe('when token is valid', () => {
    it('should return the decoded claims', () => {
      const token = makeToken({
        sub: 'user-123',
        aud: 'openclaw',
        iss: 'awish-api-server',
        iat: now,
        exp: now + 60
      })

      const claims = verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET })

      expect(claims.sub).toBe('user-123')
      expect(claims.aud).toBe('openclaw')
      expect(claims.iss).toBe('awish-api-server')
    })
  })

  describe('when token is malformed', () => {
    it('should throw on missing dots', () => {
      expect(() => verifyIdentityToken('not-a-jwt', { audience: 'openclaw', secret: SECRET }))
        .toThrow(/malformed/i)
    })

    it('should throw on empty token', () => {
      expect(() => verifyIdentityToken('', { audience: 'openclaw', secret: SECRET }))
        .toThrow()
    })
  })

  describe('when signature is wrong', () => {
    it('should throw', () => {
      const token = makeToken(
        { sub: 'user-123', aud: 'openclaw', iss: 'awish-api-server', exp: now + 60 },
        { secret: 'a-completely-different-secret-key!!' }
      )

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/signature/i)
    })
  })

  describe('when algorithm is not HS256', () => {
    it('should throw (defends against alg=none attack)', () => {
      const token = makeToken(
        { sub: 'user-123', aud: 'openclaw', iss: 'awish-api-server', exp: now + 60 },
        { header: { alg: 'none', typ: 'JWT' } }
      )

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/algorithm/i)
    })
  })

  describe('when expired', () => {
    it('should throw', () => {
      const token = makeToken({
        sub: 'user-123', aud: 'openclaw', iss: 'awish-api-server',
        iat: now - 120, exp: now - 60
      })

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/expired/i)
    })
  })

  describe('when audience does not match', () => {
    it('should throw (engine-bound token must not work on openclaw)', () => {
      const token = makeToken({
        sub: 'user-123', aud: 'engine', iss: 'awish-api-server', exp: now + 60
      })

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/audience/i)
    })
  })

  describe('when issuer is wrong', () => {
    it('should throw', () => {
      const token = makeToken({
        sub: 'user-123', aud: 'openclaw', iss: 'someone-else', exp: now + 60
      })

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/issuer/i)
    })
  })

  describe('when sub claim is missing', () => {
    it('should throw', () => {
      const token = makeToken({
        aud: 'openclaw', iss: 'awish-api-server', exp: now + 60
      })

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: SECRET }))
        .toThrow(/sub/i)
    })
  })

  describe('when secret is too short', () => {
    it('should throw before attempting verification', () => {
      const token = makeToken({ sub: 'u', aud: 'openclaw', iss: 'awish-api-server', exp: now + 60 })

      expect(() => verifyIdentityToken(token, { audience: 'openclaw', secret: 'short' }))
        .toThrow(/secret/i)
    })
  })
})
