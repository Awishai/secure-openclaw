/**
 * Phase 1 — EKS cluster bootstrap validation.
 * Verifies infra/phase1-cluster/cluster.yaml meets production policy:
 *   - eksctl ClusterConfig schema
 *   - region=us-east-1, ≥3 AZs
 *   - instance type m7i-flex.xlarge (or m6i.xlarge/m7i.xlarge fallback)
 *   - OIDC + IRSA enabled
 *   - autoscaling configured (managed nodegroup or Karpenter)
 *   - CloudWatch Container Insights logging
 */
import { describe, it, expect } from 'vitest'
import { readYaml, exists, readText } from './helpers.js'

const CLUSTER_FILE = 'infra/phase1-cluster/cluster.yaml'
const BOOTSTRAP    = 'infra/phase1-cluster/bootstrap.sh'

describe('Phase 1 — EKS cluster', () => {
  it('cluster.yaml exists', () => {
    expect(exists(CLUSTER_FILE)).toBe(true)
  })

  it('is an eksctl ClusterConfig with correct apiVersion', () => {
    const c = readYaml(CLUSTER_FILE)
    expect(c.kind).toBe('ClusterConfig')
    expect(c.apiVersion).toMatch(/^eksctl\.io\/v1alpha5$/)
  })

  it('targets cluster name and region', () => {
    const c = readYaml(CLUSTER_FILE)
    expect(c.metadata?.name).toBe('awish-automation-prod')
    expect(c.metadata?.region).toBe('us-east-1')
  })

  it('uses ≥ 3 availability zones', () => {
    const c = readYaml(CLUSTER_FILE)
    expect(Array.isArray(c.availabilityZones)).toBe(true)
    expect(c.availabilityZones.length).toBeGreaterThanOrEqual(3)
  })

  it('uses an m7i-flex or m7i/m6i instance type', () => {
    const c = readYaml(CLUSTER_FILE)
    const ng = c.managedNodeGroups ?? c.nodeGroups ?? []
    expect(ng.length).toBeGreaterThan(0)
    const types = ng.flatMap(n => n.instanceTypes ?? [n.instanceType]).filter(Boolean)
    expect(types.some(t => /^m7i-flex\.|^m7i\.|^m6i\./.test(t))).toBe(true)
  })

  it('has IAM OIDC + IRSA enabled', () => {
    const c = readYaml(CLUSTER_FILE)
    expect(c.iam?.withOIDC).toBe(true)
  })

  it('enables Container Insights / control plane logging', () => {
    const c = readYaml(CLUSTER_FILE)
    const logs = c.cloudWatch?.clusterLogging?.enableTypes ?? []
    expect(Array.isArray(logs)).toBe(true)
    expect(logs.length).toBeGreaterThan(0)
  })

  it('declares min/max/desired capacity ≥ 2/6/3', () => {
    const c = readYaml(CLUSTER_FILE)
    const ng = (c.managedNodeGroups ?? c.nodeGroups ?? [])[0]
    expect(ng.minSize).toBeGreaterThanOrEqual(2)
    expect(ng.maxSize).toBeGreaterThanOrEqual(6)
    expect(ng.desiredCapacity).toBeGreaterThanOrEqual(3)
  })

  it('addons include vpc-cni, coredns, kube-proxy, ebs-csi', () => {
    const c = readYaml(CLUSTER_FILE)
    const addonNames = (c.addons ?? []).map(a => a.name)
    for (const required of ['vpc-cni', 'coredns', 'kube-proxy', 'aws-ebs-csi-driver']) {
      expect(addonNames).toContain(required)
    }
  })

  it('bootstrap.sh exists and is shell-hardened', () => {
    expect(exists(BOOTSTRAP)).toBe(true)
    const txt = readText(BOOTSTRAP)
    expect(/set\s+-[a-z]*e/.test(txt)).toBe(true)
    expect(txt.includes('eksctl')).toBe(true)
  })
})
