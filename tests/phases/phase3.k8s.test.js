/**
 * Phase 3 — Production k8s manifests validation.
 * Uses kubectl --dry-run=client (no live cluster needed) + structural assertions.
 */
import { describe, it, expect } from 'vitest'
import path from 'node:path'
import fs from 'node:fs'
import { readYaml, readYamlAll, exists, readText, kubectlClientDryRun, hasBinary, repoRoot } from './helpers.js'

const K8S = 'infra/phase3-k8s'
const files = {
  ns:       `${K8S}/00-namespace.yaml`,
  sc:       `${K8S}/01-storageclass-gp3.yaml`,
  sa:       `${K8S}/02-serviceaccount-irsa.yaml`,
  esecrets: `${K8S}/03-external-secrets.yaml`,
  cm:       `${K8S}/04-configmap.yaml`,
  pvc:      `${K8S}/05-pvc.yaml`,
  dep:      `${K8S}/06-deployment.yaml`,
  svc:      `${K8S}/07-service.yaml`,
  hpa:      `${K8S}/08-hpa.yaml`,
  pdb:      `${K8S}/09-pdb.yaml`,
  netpol:   `${K8S}/10-networkpolicy.yaml`,
  ing:      `${K8S}/11-ingress-alb.yaml`
}

describe('Phase 3 — k8s production manifests', () => {
  it('all manifest files exist', () => {
    for (const [k, p] of Object.entries(files)) {
      expect(exists(p), `missing manifest: ${k} -> ${p}`).toBe(true)
    }
  })

  if (hasBinary('kubectl')) {
    it('all manifests pass kubectl --dry-run=client', () => {
      // ExternalSecret CRDs are installed at runtime by the external-secrets-operator
      // Helm chart — kubectl client cannot resolve their RESTMapping locally, so
      // we skip CRD-only manifests in the dry-run sweep.
      const skipCrdOnly = new Set(['esecrets'])
      for (const [k, p] of Object.entries(files)) {
        if (skipCrdOnly.has(k)) continue
        const abs = path.join(repoRoot, p)
        const res = kubectlClientDryRun(abs)
        expect(res.code, `kubectl dry-run failed for ${p}:\n${res.stderr}`).toBe(0)
      }
    })
  } else {
    it.skip('kubectl not present — skipping dry-run validation', () => {})
  }

  it('namespace is awish-prod', () => {
    const ns = readYaml(files.ns)
    expect(ns.kind).toBe('Namespace')
    expect(ns.metadata.name).toBe('awish-prod')
  })

  it('StorageClass uses gp3 + ebs.csi.aws.com provisioner', () => {
    const sc = readYaml(files.sc)
    expect(sc.kind).toBe('StorageClass')
    expect(sc.provisioner).toBe('ebs.csi.aws.com')
    expect(sc.parameters.type).toBe('gp3')
  })

  it('ServiceAccount is annotated for IRSA', () => {
    const sa = readYaml(files.sa)
    expect(sa.kind).toBe('ServiceAccount')
    const ann = sa.metadata.annotations ?? {}
    expect(Object.keys(ann)).toContain('eks.amazonaws.com/role-arn')
  })

  it('Deployment has ≥3 replicas, RollingUpdate, anti-affinity, IRSA SA, prod resources', () => {
    const d = readYaml(files.dep)
    expect(d.kind).toBe('Deployment')
    expect(d.spec.replicas).toBeGreaterThanOrEqual(3)
    expect(d.spec.strategy.type).toBe('RollingUpdate')

    const pod = d.spec.template.spec
    expect(pod.serviceAccountName).toBeDefined()
    expect(pod.affinity?.podAntiAffinity).toBeDefined()

    const c = pod.containers[0]
    expect(c.resources.requests.cpu).toBe('1')
    expect(c.resources.requests.memory).toBe('2Gi')
    expect(c.resources.limits.cpu).toBe('4')
    expect(c.resources.limits.memory).toBe('6Gi')

    // Security
    expect(c.securityContext?.runAsNonRoot).toBe(true)
    expect(c.securityContext?.allowPrivilegeEscalation).toBe(false)
  })

  it('HPA covers 3..12 replicas with CPU target 70', () => {
    const h = readYaml(files.hpa)
    expect(h.kind).toBe('HorizontalPodAutoscaler')
    expect(h.spec.minReplicas).toBe(3)
    expect(h.spec.maxReplicas).toBe(12)
    const cpuMetric = (h.spec.metrics ?? []).find(m =>
      m.type === 'Resource' && m.resource?.name === 'cpu'
    )
    expect(cpuMetric).toBeDefined()
    expect(cpuMetric.resource.target.averageUtilization).toBe(70)
  })

  it('PDB minAvailable=2', () => {
    const p = readYaml(files.pdb)
    expect(p.kind).toBe('PodDisruptionBudget')
    expect(p.spec.minAvailable).toBe(2)
  })

  it('NetworkPolicy enforces default-deny baseline', () => {
    const docs = readYamlAll(files.netpol).filter(Boolean)
    expect(docs.length).toBeGreaterThanOrEqual(1)
    const defaultDeny = docs.find(d =>
      d.kind === 'NetworkPolicy' && d.metadata?.name === 'default-deny'
    )
    expect(defaultDeny, 'default-deny NetworkPolicy missing').toBeDefined()
    expect(defaultDeny.spec.policyTypes).toContain('Ingress')
    expect(defaultDeny.spec.policyTypes).toContain('Egress')
  })

  it('Ingress uses AWS ALB controller', () => {
    const i = readYaml(files.ing)
    expect(i.kind).toBe('Ingress')
    const cls = i.spec.ingressClassName ?? i.metadata.annotations?.['kubernetes.io/ingress.class']
    expect(cls).toBe('alb')
    const ann = i.metadata.annotations ?? {}
    expect(ann['alb.ingress.kubernetes.io/scheme']).toBe('internet-facing')
  })

  it('PVCs reference the gp3 StorageClass', () => {
    const txt = readText(files.pvc)
    expect(txt.includes('gp3-awish')).toBe(true)
  })
})
