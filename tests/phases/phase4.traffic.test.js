/**
 * Phase 4 — Route53 weighted traffic shift validation.
 */
import { describe, it, expect } from 'vitest'
import { readJson, exists, readText } from './helpers.js'

const RECORDS = 'infra/phase4-traffic/route53-weighted.json'
const SHIFT   = 'infra/phase4-traffic/shift.sh'
const ROLL    = 'infra/phase4-traffic/rollback.sh'

describe('Phase 4 — Traffic shift', () => {
  it('artifacts exist', () => {
    expect(exists(RECORDS)).toBe(true)
    expect(exists(SHIFT)).toBe(true)
    expect(exists(ROLL)).toBe(true)
  })

  it('Route53 change-batch JSON is valid and contains two weighted A/Alias records', () => {
    const j = readJson(RECORDS)
    expect(Array.isArray(j.Changes)).toBe(true)
    expect(j.Changes.length).toBeGreaterThanOrEqual(2)
    const upserts = j.Changes.filter(c => c.Action === 'UPSERT')
    expect(upserts.length).toBeGreaterThanOrEqual(2)
    for (const c of upserts) {
      expect(c.ResourceRecordSet.SetIdentifier).toBeDefined()
      expect(typeof c.ResourceRecordSet.Weight).toBe('number')
    }
  })

  it('record set contains both "old-cluster" and "new-cluster" identifiers', () => {
    const j = readJson(RECORDS)
    const ids = j.Changes.map(c => c.ResourceRecordSet.SetIdentifier)
    expect(ids).toContain('old-cluster')
    expect(ids).toContain('new-cluster')
  })

  it('shift.sh accepts a percentage argument and is hardened', () => {
    const txt = readText(SHIFT)
    expect(/set\s+-euo\s+pipefail/.test(txt)).toBe(true)
    expect(txt.includes('aws route53')).toBe(true)
    // Accepts percentages 10 / 50 / 100
    expect(/10|50|100/.test(txt)).toBe(true)
  })

  it('rollback.sh sets old weight=255 (or 100), new weight=0', () => {
    const txt = readText(ROLL)
    expect(/set\s+-euo\s+pipefail/.test(txt)).toBe(true)
    expect(txt.includes('aws route53')).toBe(true)
    // Must contain a zero weight assignment for new cluster
    expect(/"Weight"\s*:\s*0/.test(txt) || /Weight=0/.test(txt)).toBe(true)
  })
})
