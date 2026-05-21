/**
 * Static safety check for direct Composio SDK use.
 *
 * Background
 * ──────────
 * `@composio/core` 0.6.3 has a confirmed bug where
 * `composio.connectedAccounts.list({ userId })` does NOT filter by userId.
 * The fix is to go through `lib/connected-accounts.js` which hits the v1
 * REST endpoint with `entityId=` and verifies isolation.
 *
 * This test grep-pins the contract: NO production source file may call
 * `connectedAccounts.list(...)` directly except the wrapper itself.
 *
 * If a future contributor adds a direct call, this test fails loudly with
 * the file + line so we can route it through the wrapper before it ships.
 *
 * Admin/diagnostic scripts under `scripts/` may opt out by placing the
 * sentinel comment `// composio-safety:allow-admin-list` on the SAME or
 * PREVIOUS line, acknowledging they intentionally do a cross-tenant read.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'fs'
import { join, relative, posix, sep } from 'path'
import { fileURLToPath } from 'url'

const ROOT = join(fileURLToPath(import.meta.url), '..', '..', '..')

const SCAN_DIRS = ['adapters', 'agent', 'commands', 'lib', 'providers', 'tools', 'scripts']
const SKIP_DIRS = new Set(['node_modules', 'tests', 'sessions', 'memory', 'infra', 'k8s', '.git', 'coverage'])
const WRAPPER = posix.join('lib', 'connected-accounts.js')
const SENTINEL = 'composio-safety:allow-admin-list'

const CALL_REGEX = /connectedAccounts\.list\s*\(/

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) walk(full, out)
    else if (st.isFile() && name.endsWith('.js')) out.push(full)
  }
  return out
}

describe('Composio client safety', () => {
  describe('connectedAccounts.list direct call surface', () => {
    it('should not be called outside lib/connected-accounts.js (unless allow-admin-list)', () => {
      const offenders = []

      for (const subdir of SCAN_DIRS) {
        const abs = join(ROOT, subdir)
        for (const file of walk(abs)) {
          const rel = relative(ROOT, file).split(sep).join('/')
          if (rel === WRAPPER) continue // the wrapper itself is the exception

          const lines = readFileSync(file, 'utf8').split(/\r?\n/)
          for (let i = 0; i < lines.length; i++) {
            if (!CALL_REGEX.test(lines[i])) continue

            // Skip if the sentinel comment is on the same line or the one before.
            const onSame = lines[i].includes(SENTINEL)
            const onPrev = i > 0 && lines[i - 1].includes(SENTINEL)
            if (onSame || onPrev) continue

            offenders.push(`${rel}:${i + 1}: ${lines[i].trim()}`)
          }
        }
      }

      expect(
        offenders,
        `Direct connectedAccounts.list(...) outside the safe wrapper:\n  ${offenders.join('\n  ')}\n` +
        `Route the call through listConnectedAccountsFor() in lib/connected-accounts.js, ` +
        `or — for one-off admin scripts — add a comment "${SENTINEL}" on the line above.`
      ).toEqual([])
    })
  })
})
