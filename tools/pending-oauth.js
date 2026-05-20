import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * Per-tenant pending-OAuth registry.
 *
 * Why a separate module from `tools/triggers.js`?
 *   The trigger tools file mixes too many concerns (Composio SDK glue,
 *   automations CRUD, tool definitions, OAuth pending). The OAuth resume
 *   path has a distinct invariant — multi-tenant safety — and a distinct
 *   test target, so it lives on its own.
 *
 * File layout (under `dir()`):
 *   pending-oauth-<userId>.json   one record per awish.ai user.
 *
 * Records carry a `baselineConnectionIds` array captured at register-time.
 * The poller compares the current connection list against that baseline
 * to spot the just-finished OAuth, instead of trying to learn a baseline
 * lazily on first poll (the latter races with users who finish faster
 * than the poll cadence).
 *
 * @typedef {{
 *   userId: string,
 *   app: string,
 *   sessionKey: string,
 *   chatId: string,
 *   platform: string,
 *   resumeMessage: string,
 *   baselineConnectionIds: string[],
 *   registeredAt: number
 * }} PendingOAuthRecord
 */

const DEFAULT_DIR = path.join(os.homedir(), 'secure-openclaw')
const TTL_MS = 30 * 60 * 1000 // 30 minutes

/** Resolve the directory used to store pending records. Tests override via env. */
function dir() {
  return process.env.OPENCLAW_PENDING_OAUTH_DIR || DEFAULT_DIR
}

function ensureDir() {
  const d = dir()
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
}

/** awish.ai user ids are short and URL-safe; this matches webchat's VALID_USER_ID. */
const SAFE_USER_ID = /^[a-zA-Z0-9_-]{1,128}$/

function fileFor(userId) {
  if (!SAFE_USER_ID.test(String(userId))) {
    throw new Error('pending-oauth: userId is malformed')
  }
  return path.join(dir(), `pending-oauth-${userId}.json`)
}

/**
 * Persist a pending-OAuth record for one awish.ai user.
 * Overwrites any prior pending record for the SAME user (a user who clicks
 * "connect Gmail" twice in a row gets only the latest pending captured),
 * but never touches another user's record because the file path is per-user.
 *
 * @param {Omit<PendingOAuthRecord,'registeredAt'> & { registeredAt?: number }} record
 */
export function registerPendingOAuthRecord(record) {
  if (!record || typeof record !== 'object') {
    throw new Error('pending-oauth: record is required')
  }
  if (!record.userId) {
    throw new Error('pending-oauth: userId is required')
  }
  if (!Array.isArray(record.baselineConnectionIds)) {
    throw new Error('pending-oauth: baselineConnectionIds must be an array')
  }
  ensureDir()
  const fullRecord = { registeredAt: Date.now(), ...record }
  fs.writeFileSync(fileFor(record.userId), JSON.stringify(fullRecord, null, 2))
}

/**
 * Read and (if expired) delete the pending record for one user.
 * Returns null when no fresh record exists.
 * @param {string} userId
 * @returns {PendingOAuthRecord|null}
 */
export function consumePendingOAuthFor(userId) {
  try {
    const file = fileFor(userId)
    if (!fs.existsSync(file)) return null
    const record = JSON.parse(fs.readFileSync(file, 'utf-8'))
    if (Date.now() - (record.registeredAt || 0) > TTL_MS) {
      try { fs.unlinkSync(file) } catch {}
      return null
    }
    return record
  } catch {
    return null
  }
}

/** Delete the pending record for one user (called after a successful resume). */
export function clearPendingOAuthFor(userId) {
  try {
    const file = fileFor(userId)
    if (fs.existsSync(file)) fs.unlinkSync(file)
  } catch { /* swallow — best effort */ }
}

/**
 * Enumerate user ids that currently have a pending-OAuth record on disk.
 * @returns {string[]}
 */
export function listPendingOAuthUserIds() {
  try {
    if (!fs.existsSync(dir())) return []
    return fs.readdirSync(dir())
      .map(name => /^pending-oauth-(.+)\.json$/.exec(name))
      .filter(Boolean)
      .map(m => m[1])
  } catch {
    return []
  }
}

/**
 * Given the current ACTIVE Composio connection list for the pending user,
 * return the new connection that completes the pending app — or null when
 * the user hasn't finished the OAuth dance yet.
 *
 * @param {Array<{id: string, appName?: string, status?: string}>} currentConnections
 * @param {PendingOAuthRecord} pending
 * @returns {{ id: string, appName: string }|null}
 */
export function findCompletedOAuth(currentConnections, pending) {
  if (!pending || !Array.isArray(currentConnections)) return null
  const baseline = new Set(pending.baselineConnectionIds || [])
  const wantApp = String(pending.app || '').toLowerCase().replace(/[\s_-]+/g, '')

  for (const conn of currentConnections) {
    if (!conn || !conn.id) continue
    if (baseline.has(conn.id)) continue
    if (conn.status && String(conn.status).toUpperCase() !== 'ACTIVE') continue

    const gotApp = String(conn.appName || '').toLowerCase().replace(/[\s_-]+/g, '')
    // Loose match — agent might say "googlesheets" while Composio reports
    // "GoogleSheets" or "google_sheets". Substring check both ways covers
    // everyday slug variations without false positives across distinct apps.
    if (gotApp && wantApp && (gotApp.includes(wantApp) || wantApp.includes(gotApp))) {
      return { id: conn.id, appName: conn.appName }
    }
  }
  return null
}
