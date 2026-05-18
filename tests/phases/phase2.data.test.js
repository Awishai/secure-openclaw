/**
 * Phase 2 — Managed data layer (RDS + ElastiCache) validation.
 * Verifies CloudFormation templates for production posture.
 */
import { describe, it, expect } from 'vitest'
import { readYaml, exists, readText } from './helpers.js'

const RDS_FILE   = 'infra/phase2-data/rds-postgres.cfn.yaml'
const REDIS_FILE = 'infra/phase2-data/elasticache-redis.cfn.yaml'
const NET_FILE   = 'infra/phase2-data/network.cfn.yaml'
const DEPLOY     = 'infra/phase2-data/deploy.sh'

function findResource (tpl, type) {
  return Object.values(tpl.Resources ?? {}).find(r => r.Type === type)
}

describe('Phase 2 — Managed data layer', () => {
  it('files exist', () => {
    expect(exists(RDS_FILE)).toBe(true)
    expect(exists(REDIS_FILE)).toBe(true)
    expect(exists(NET_FILE)).toBe(true)
    expect(exists(DEPLOY)).toBe(true)
  })

  it('RDS template is a CloudFormation document', () => {
    const t = readYaml(RDS_FILE)
    expect(t.AWSTemplateFormatVersion).toBeDefined()
    expect(t.Resources).toBeDefined()
  })

  it('RDS Postgres: Multi-AZ, encrypted, engine ≥ 15, gp3 storage', () => {
    const t = readYaml(RDS_FILE)
    const inst = findResource(t, 'AWS::RDS::DBInstance')
    expect(inst).toBeDefined()
    expect(inst.Properties.Engine).toBe('postgres')
    expect(String(inst.Properties.EngineVersion)).toMatch(/^15|^16/)
    expect(inst.Properties.MultiAZ).toBe(true)
    expect(inst.Properties.StorageEncrypted).toBe(true)
    expect(inst.Properties.StorageType).toBe('gp3')
    expect(inst.Properties.BackupRetentionPeriod).toBeGreaterThanOrEqual(7)
  })

  it('RDS exposes a DB subnet group spanning ≥ 2 subnets', () => {
    const t = readYaml(RDS_FILE)
    const sng = findResource(t, 'AWS::RDS::DBSubnetGroup')
    expect(sng).toBeDefined()
    expect(sng.Properties.SubnetIds.length).toBeGreaterThanOrEqual(2)
  })

  it('Redis replication group: AutomaticFailoverEnabled, ≥2 nodes, encrypted', () => {
    const t = readYaml(REDIS_FILE)
    const rg = findResource(t, 'AWS::ElastiCache::ReplicationGroup')
    expect(rg).toBeDefined()
    expect(rg.Properties.AutomaticFailoverEnabled).toBe(true)
    expect(rg.Properties.AtRestEncryptionEnabled).toBe(true)
    expect(rg.Properties.TransitEncryptionEnabled).toBe(true)
    const numNodes = rg.Properties.NumCacheClusters
      ?? rg.Properties.NumNodeGroups
      ?? rg.Properties.ReplicasPerNodeGroup
    expect(numNodes).toBeGreaterThanOrEqual(2)
  })

  it('Network template declares security groups with restricted CIDRs', () => {
    const t = readYaml(NET_FILE)
    const sg = findResource(t, 'AWS::EC2::SecurityGroup')
    expect(sg).toBeDefined()
    const ingress = sg.Properties.SecurityGroupIngress ?? []
    // No 0.0.0.0/0 on Postgres/Redis ports
    const wideOpen = ingress.some(r =>
      (r.CidrIp === '0.0.0.0/0') &&
      (r.FromPort === 5432 || r.FromPort === 6379)
    )
    expect(wideOpen).toBe(false)
  })

  it('deploy.sh is hardened (set -euo pipefail)', () => {
    const txt = readText(DEPLOY)
    expect(/set\s+-euo\s+pipefail/.test(txt)).toBe(true)
    expect(txt.includes('aws cloudformation')).toBe(true)
  })
})
