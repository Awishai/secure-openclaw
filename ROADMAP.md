# awish-composio-secureclaw → Production Roadmap

> **Goal:** Move OpenClaw gateway from the shared `n8n-production` EKS cluster
> (single `t3.medium`, single AZ) onto a dedicated, multi-AZ, HA, autoscaling
> production cluster that powers natural-language automations for every
> `awish.ai` user.
>
> **Driving principle:** every phase has an automated test suite that must
> pass before the phase is considered "done". No manual "looks good to me".

## Architecture target

```
                  Route53 (awish.ai)
                          │
                          ▼
                    AWS ALB + WAF
                          │
                          ▼
            ┌─────────────────────────────┐
            │  EKS: awish-automation-prod │
            │  3× m7i-flex.xlarge (multi-AZ)
            │  Karpenter autoscaler
            │  IRSA · NetworkPolicy · PDB │
            └──────────────┬──────────────┘
                           │
            ┌──────────────┼──────────────────┐
            ▼              ▼                  ▼
       openclaw       awish-engine        side-cars
       (HPA 3-12)     (existing)          (fluent-bit)
            │
            ├────────► RDS PostgreSQL 15 (Multi-AZ, gp3)
            └────────► ElastiCache Redis 7 (Multi-AZ replica)
```

## Phases

| # | Phase                       | Output                                                  | Test gate                                               |
|---|-----------------------------|---------------------------------------------------------|---------------------------------------------------------|
| 1 | EKS cluster bootstrap       | `infra/phase1-cluster/cluster.yaml` (eksctl)            | `tests/phases/phase1.cluster.test.js`                   |
| 2 | Managed data layer          | `infra/phase2-data/*.cfn.yaml` (CloudFormation)         | `tests/phases/phase2.data.test.js`                      |
| 3 | Production k8s manifests    | `infra/phase3-k8s/*.yaml`                               | `tests/phases/phase3.k8s.test.js` (kubectl dry-run)     |
| 4 | Route53 weighted traffic    | `infra/phase4-traffic/*.json` + shift/rollback scripts  | `tests/phases/phase4.traffic.test.js`                   |
| 5 | Observability stack         | `infra/phase5-observability/*` (CloudWatch+Prom+Grafana)| `tests/phases/phase5.observability.test.js`             |
| 6 | Decommission old cluster    | `infra/phase6-decommission/cleanup.sh` + checklist      | `tests/phases/phase6.decommission.test.js`              |

## Phase exit criteria

### Phase 1 — Cluster
- [ ] `eksctl create cluster -f cluster.yaml --dry-run` is valid
- [ ] Cluster name = `awish-automation-prod`
- [ ] Region = `us-east-1`
- [ ] ≥ 3 availability zones
- [ ] Instance type contains `m7i-flex.xlarge` (or m6i.xlarge fallback)
- [ ] OIDC / IRSA enabled
- [ ] Karpenter or managed-nodegroup autoscaling configured

### Phase 2 — Data
- [ ] CFN templates `aws cloudformation validate-template` clean
- [ ] RDS Postgres `MultiAZ: true`, `Engine: postgres`, version ≥ 15
- [ ] ElastiCache Redis `AutomaticFailoverEnabled: true`, ≥ 2 nodes
- [ ] Storage encryption enabled on both
- [ ] Security groups restrict to VPC CIDR

### Phase 3 — k8s manifests
- [ ] All YAML pass `kubectl apply --dry-run=client -f`
- [ ] Deployment has ≥ 3 replicas, `RollingUpdate` strategy
- [ ] HPA covering min=3 max=12, CPU target=70
- [ ] PDB `minAvailable: 2`
- [ ] NetworkPolicy with default-deny + explicit allows
- [ ] Pod uses ServiceAccount with `eks.amazonaws.com/role-arn` annotation (IRSA)
- [ ] Pod resources: req `cpu=1, memory=2Gi` / limit `cpu=4, memory=6Gi`
- [ ] `podAntiAffinity` across hostname topology
- [ ] gp3 StorageClass present, used by PVCs
- [ ] Container runs as non-root, readOnlyRootFilesystem aware

### Phase 4 — Traffic shift
- [ ] Route53 records JSON parseable
- [ ] Health-check configured on new ALB
- [ ] Weight schedule: 10 → 50 → 100 documented
- [ ] Rollback script restores 100% to old ALB in one command

### Phase 5 — Observability
- [ ] CloudWatch Container Insights enabled in cluster YAML
- [ ] Prometheus rules pass YAML schema check (groups/rules present)
- [ ] Grafana dashboard JSON parses + has SLO panel
- [ ] At least 5 CloudWatch alarms defined (CPU, memory, restarts, p95 latency, 5xx)
- [ ] Fluent-bit values valid Helm

### Phase 6 — Decommission
- [ ] Backup of old PVC data documented
- [ ] Cleanup script is idempotent (`set -euo pipefail`)
- [ ] Pre-flight check confirms new ALB serving 100% before any delete
- [ ] Old image NOT deleted from ECR (rollback safety)

## Honesty contract

Tests in this repo validate **structure & policy compliance** of infrastructure
artifacts. They do **NOT** create real AWS resources — that requires the
operator to run the deployment scripts with valid credentials and explicit
confirmation. Anything beyond structural validation is clearly marked
`it.skip` with a reason when AWS credentials are absent.

Last updated: 2026-05-15
