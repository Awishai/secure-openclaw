/**
 * Phase 6 — Decommission validation.
 * Ensures cleanup is safe, idempotent, and guarded by preflight checks.
 */
import { describe, it, expect } from 'vitest'
import { exists, readText } from './helpers.js'

const PREFLIGHT = 'infra/phase6-decommission/preflight.sh'
const BACKUP    = 'infra/phase6-decommission/backup-pvc.sh'
const CLEANUP   = 'infra/phase6-decommission/cleanup.sh'
const CHECKLIST = 'infra/phase6-decommission/CHECKLIST.md'

describe('Phase 6 — Decommission', () => {
  it('artifacts exist', () => {
    for (const f of [PREFLIGHT, BACKUP, CLEANUP, CHECKLIST]) {
      expect(exists(f), `missing ${f}`).toBe(true)
    }
  })

  it('all scripts are shell-hardened', () => {
    for (const f of [PREFLIGHT, BACKUP, CLEANUP]) {
      expect(/set\s+-euo\s+pipefail/.test(readText(f)), `${f} not hardened`).toBe(true)
    }
  })

  it('cleanup.sh is dry-run aware and refuses without confirmation', () => {
    const txt = readText(CLEANUP)
    expect(/--dry-run|DRY_RUN/.test(txt)).toBe(true)
    expect(/--confirm|CONFIRM|I_AM_SURE/.test(txt)).toBe(true)
  })

  it('cleanup.sh does NOT delete the ECR repository (rollback safety)', () => {
    const txt = readText(CLEANUP)
    expect(/aws\s+ecr\s+delete-repository/.test(txt)).toBe(false)
  })

  it('preflight.sh verifies the new ALB is serving traffic', () => {
    const txt = readText(PREFLIGHT)
    expect(/awish\.ai|curl|aws elbv2|aws route53/.test(txt)).toBe(true)
  })

  it('backup-pvc.sh creates an EBS snapshot', () => {
    const txt = readText(BACKUP)
    expect(/aws ec2 create-snapshot/.test(txt)).toBe(true)
  })
})
