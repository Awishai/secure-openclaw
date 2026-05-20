/**
 * Identity-token verifier for the awish.ai ↔ openclaw boundary.
 *
 * The awish.ai api-server signs a short-lived JWT for every chat request
 * it forwards to openclaw:
 *
 *     header  = { alg: 'HS256', typ: 'JWT' }
 *     payload = { sub: <verified user_id>, aud: 'openclaw',
 *                 iss: 'awish-api-server', iat, exp }
 *
 * The `sub` claim is a DB-verified user_id — openclaw treats it as the
 * authoritative tenant identifier and must ignore any user_id supplied in
 * the URL or body.
 *
 * Implementation notes
 * - HS256 only. We explicitly reject `alg: none` and any non-HS256
 *   algorithm to neutralise the classic "alg confusion" attack.
 * - Constant-time signature comparison via `timingSafeEqual`.
 * - No external dependency — node:crypto is enough and the secure-openclaw
 *   `package.json` policy forbids adding new deps without justification.
 *
 * @module lib/identity
 */
import { createHmac, timingSafeEqual } from 'crypto'

const EXPECTED_ISSUER = 'awish-api-server'
const MIN_SECRET_LEN = 16

function b64urlDecode(str) {
  // Restore base64 padding and translate URL-safe chars.
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4))
  const b64 = str.replace(/-/g, '+').replace(/_/g, '/') + pad
  return Buffer.from(b64, 'base64')
}

function safeEqual(aBuf, bBuf) {
  if (aBuf.length !== bBuf.length) return false
  return timingSafeEqual(aBuf, bBuf)
}

/**
 * Verify an awish.ai identity token. Returns the decoded claims on success;
 * throws on any failure (malformed, bad signature, wrong alg, expired,
 * wrong audience/issuer, missing `sub`).
 *
 * @param {string} token        Compact JWT string `header.payload.signature`.
 * @param {object} opts
 * @param {string} opts.audience  Required `aud` claim value (e.g. 'openclaw').
 * @param {string} opts.secret    Shared HS256 secret (>= 16 chars).
 * @param {number} [opts.clockSkewSec=30]  Tolerated clock drift in seconds.
 * @returns {{sub: string, aud: string, iss: string, exp: number, iat?: number}}
 * @throws {Error} on any verification failure.
 */
export function verifyIdentityToken(token, opts) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Identity token is malformed (empty)')
  }
  const { audience, secret, clockSkewSec = 30 } = opts || {}
  if (typeof secret !== 'string' || secret.length < MIN_SECRET_LEN) {
    throw new Error(`Identity verifier secret must be >= ${MIN_SECRET_LEN} chars`)
  }
  if (typeof audience !== 'string' || audience.length === 0) {
    throw new Error('Identity verifier requires an explicit audience')
  }

  const parts = token.split('.')
  if (parts.length !== 3) {
    throw new Error('Identity token is malformed (expected 3 segments)')
  }
  const [h64, p64, s64] = parts

  let header
  try {
    header = JSON.parse(b64urlDecode(h64).toString('utf8'))
  } catch {
    throw new Error('Identity token header is malformed')
  }
  if (!header || header.alg !== 'HS256') {
    throw new Error(`Identity token algorithm must be HS256 (got ${header && header.alg})`)
  }

  // Constant-time signature check.
  const expected = createHmac('sha256', secret).update(`${h64}.${p64}`).digest()
  const provided = b64urlDecode(s64)
  if (!safeEqual(expected, provided)) {
    throw new Error('Identity token signature mismatch')
  }

  let claims
  try {
    claims = JSON.parse(b64urlDecode(p64).toString('utf8'))
  } catch {
    throw new Error('Identity token payload is malformed')
  }

  if (claims.iss !== EXPECTED_ISSUER) {
    throw new Error(`Identity token issuer mismatch (expected ${EXPECTED_ISSUER})`)
  }
  if (claims.aud !== audience) {
    throw new Error(`Identity token audience mismatch (expected ${audience})`)
  }
  if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new Error('Identity token missing sub claim')
  }
  if (typeof claims.exp !== 'number') {
    throw new Error('Identity token missing exp claim')
  }
  const now = Math.floor(Date.now() / 1000)
  if (claims.exp + clockSkewSec < now) {
    throw new Error('Identity token expired')
  }

  return claims
}

export const __test__ = { b64urlDecode }
