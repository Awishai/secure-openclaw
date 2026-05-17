/**
 * Phase 5 — Observability stack validation.
 */
import { describe, it, expect } from 'vitest'
import { readYaml, readJson, exists, readText } from './helpers.js'

const ALARMS = 'infra/phase5-observability/cloudwatch-alarms.cfn.yaml'
const PROM   = 'infra/phase5-observability/prometheus-rules.yaml'
const GRAF   = 'infra/phase5-observability/grafana-dashboard.json'
const FB     = 'infra/phase5-observability/fluent-bit-values.yaml'

describe('Phase 5 — Observability', () => {
  it('artifacts exist', () => {
    for (const f of [ALARMS, PROM, GRAF, FB]) expect(exists(f), `missing ${f}`).toBe(true)
  })

  it('CloudWatch template defines ≥5 alarms', () => {
    const t = readYaml(ALARMS)
    const alarms = Object.values(t.Resources ?? {}).filter(r =>
      r.Type === 'AWS::CloudWatch::Alarm'
    )
    expect(alarms.length).toBeGreaterThanOrEqual(5)
    // Must cover CPU, memory, restarts/errors, latency, 5xx
    const names = alarms.map(a => (a.Properties.AlarmName ?? '').toLowerCase()).join(' ')
    for (const kw of ['cpu', 'memory', 'restart', 'latency', '5xx']) {
      expect(names.includes(kw), `alarm missing keyword: ${kw}`).toBe(true)
    }
  })

  it('Prometheus rules YAML has groups[*].rules[*]', () => {
    const r = readYaml(PROM)
    expect(Array.isArray(r.groups)).toBe(true)
    expect(r.groups.length).toBeGreaterThan(0)
    for (const g of r.groups) {
      expect(Array.isArray(g.rules)).toBe(true)
      expect(g.rules.length).toBeGreaterThan(0)
      for (const rule of g.rules) {
        // each rule must have either record or alert
        expect(rule.record || rule.alert).toBeTruthy()
        expect(rule.expr).toBeTruthy()
      }
    }
  })

  it('Grafana dashboard JSON has panels and an SLO panel', () => {
    const d = readJson(GRAF)
    expect(Array.isArray(d.panels)).toBe(true)
    expect(d.panels.length).toBeGreaterThan(0)
    const titles = d.panels.map(p => (p.title ?? '').toLowerCase()).join(' ')
    expect(titles.includes('slo') || titles.includes('availability')).toBe(true)
  })

  it('Fluent-bit values YAML parses and references CloudWatch output', () => {
    const v = readYaml(FB)
    const txt = readText(FB)
    expect(v).toBeDefined()
    expect(txt.toLowerCase().includes('cloudwatch')).toBe(true)
  })
})
