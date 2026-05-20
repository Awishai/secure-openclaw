/**
 * OAuth-resume snapshot tests.
 *
 * Bug fixed (20 May 2026):
 *   The OAuth poller used a single global `pending-oauth.json` and a
 *   `knownConnections` baseline that was only initialised on the first
 *   poll AFTER `register_pending_oauth` was called. If the user finished
 *   the OAuth dance faster than the 15s poll cadence, the new connection
 *   was already present when the baseline was taken and the poller never
 *   fired the resume. Two concurrent users also clobbered each other's
 *   pending records because the file path had no userId in it.
 *
 * Contract pinned by these tests:
 *   - The snapshot of existing connection ids is captured at register time
 *     (when the OAuth link is generated) and stored in the pending record.
 *   - Pending records are stored per-userId at `pending-oauth-<userId>.json`,
 *     so two awish users can have independent pending OAuth flows in flight.
 *   - `findCompletedOAuth(currentConnectionIds, pending)` returns the new
 *     connection id (i.e. the one not present in the snapshot) or null.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import {
  registerPendingOAuthRecord,
  consumePendingOAuthFor,
  listPendingOAuthUserIds,
  findCompletedOAuth
} from '../../tools/pending-oauth.js'

const TEST_DIR = path.join(os.tmpdir(), `pending-oauth-test-${Date.now()}`)

beforeEach(() => {
  process.env.OPENCLAW_PENDING_OAUTH_DIR = TEST_DIR
  fs.mkdirSync(TEST_DIR, { recursive: true })
})

afterEach(() => {
  delete process.env.OPENCLAW_PENDING_OAUTH_DIR
  try { fs.rmSync(TEST_DIR, { recursive: true, force: true }) } catch {}
})

describe('PendingOAuth', () => {
  describe('when two users register at the same time', () => {
    it('should keep their pending records isolated', () => {
      registerPendingOAuthRecord({
        userId: 'user-A',
        app: 'gmail',
        sessionKey: 'sk-A',
        chatId: 'c-A',
        platform: 'webchat',
        resumeMessage: 'A continues',
        baselineConnectionIds: ['ca_existing_A']
      })
      registerPendingOAuthRecord({
        userId: 'user-B',
        app: 'googlesheets',
        sessionKey: 'sk-B',
        chatId: 'c-B',
        platform: 'webchat',
        resumeMessage: 'B continues',
        baselineConnectionIds: []
      })

      const recA = consumePendingOAuthFor('user-A')
      const recB = consumePendingOAuthFor('user-B')
      expect(recA.app).toBe('gmail')
      expect(recA.sessionKey).toBe('sk-A')
      expect(recB.app).toBe('googlesheets')
      expect(recB.sessionKey).toBe('sk-B')
    })

    it('should enumerate both pending user ids', () => {
      registerPendingOAuthRecord({
        userId: 'user-A', app: 'gmail', sessionKey: 'sk-A',
        chatId: 'c-A', platform: 'webchat', resumeMessage: '',
        baselineConnectionIds: []
      })
      registerPendingOAuthRecord({
        userId: 'user-B', app: 'gmail', sessionKey: 'sk-B',
        chatId: 'c-B', platform: 'webchat', resumeMessage: '',
        baselineConnectionIds: []
      })
      const ids = listPendingOAuthUserIds().sort()
      expect(ids).toEqual(['user-A', 'user-B'])
    })
  })

  describe('findCompletedOAuth', () => {
    const baseRec = {
      userId: 'user-A',
      app: 'googlesheets',
      sessionKey: 'sk-A',
      chatId: 'c-A',
      platform: 'webchat',
      resumeMessage: '',
      baselineConnectionIds: ['ca_existing_1']
    }

    it('should return the new connection id when one appeared post-baseline', () => {
      const result = findCompletedOAuth(
        [
          { id: 'ca_existing_1', appName: 'github', status: 'ACTIVE' },
          { id: 'ca_NEW_42',     appName: 'googlesheets', status: 'ACTIVE' }
        ],
        baseRec
      )
      expect(result).toEqual({ id: 'ca_NEW_42', appName: 'googlesheets' })
    })

    it('should return null when no new connections exist yet', () => {
      const result = findCompletedOAuth(
        [{ id: 'ca_existing_1', appName: 'github', status: 'ACTIVE' }],
        baseRec
      )
      expect(result).toBeNull()
    })

    it('should ignore new connections for a DIFFERENT app than the pending one', () => {
      const result = findCompletedOAuth(
        [
          { id: 'ca_existing_1', appName: 'github',   status: 'ACTIVE' },
          { id: 'ca_NEW_42',     appName: 'slack',    status: 'ACTIVE' }
        ],
        baseRec
      )
      expect(result).toBeNull()
    })

    it('should ignore non-ACTIVE new connections (still in OAuth dance)', () => {
      const result = findCompletedOAuth(
        [
          { id: 'ca_existing_1', appName: 'github',       status: 'ACTIVE' },
          { id: 'ca_NEW_42',     appName: 'googlesheets', status: 'INITIALIZING' }
        ],
        baseRec
      )
      expect(result).toBeNull()
    })

    it('should match app name case-insensitively and tolerate slug variants', () => {
      const result = findCompletedOAuth(
        [{ id: 'ca_NEW', appName: 'GOOGLESHEETS', status: 'ACTIVE' }],
        baseRec
      )
      expect(result).toEqual({ id: 'ca_NEW', appName: 'GOOGLESHEETS' })
    })
  })

  describe('consumePendingOAuthFor', () => {
    it('should return null when there is no pending record for the user', () => {
      expect(consumePendingOAuthFor('nobody')).toBeNull()
    })

    it('should expire records older than 30 minutes', () => {
      registerPendingOAuthRecord({
        userId: 'user-A', app: 'gmail', sessionKey: 'sk-A',
        chatId: 'c-A', platform: 'webchat', resumeMessage: '',
        baselineConnectionIds: [],
        registeredAt: Date.now() - (31 * 60 * 1000) // 31 min ago
      })
      expect(consumePendingOAuthFor('user-A')).toBeNull()
    })

    it('should return the record when it is fresh', () => {
      registerPendingOAuthRecord({
        userId: 'user-A', app: 'gmail', sessionKey: 'sk-A',
        chatId: 'c-A', platform: 'webchat', resumeMessage: 'do X',
        baselineConnectionIds: ['ca_existing']
      })
      const rec = consumePendingOAuthFor('user-A')
      expect(rec).toMatchObject({
        userId: 'user-A',
        app: 'gmail',
        sessionKey: 'sk-A',
        resumeMessage: 'do X',
        baselineConnectionIds: ['ca_existing']
      })
    })
  })
})
