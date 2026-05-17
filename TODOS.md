# TODOS — Production Deployment

> Live tracker. Updated 2026-05-16 after Phase 6 green.

## Phase 0 — Bootstrap
- [x] Clone repo
- [x] Baseline tests pass (36/36 unit tests)
- [x] Tooling inventory (kubectl, aws, eksctl, helm OK; terraform/jq/yq missing)
- [x] Write `ROADMAP.md`
- [x] Write `TODOS.md`
- [x] Write 6 phase test suites (44 tests, TDD red-state confirmed)

## Phase 1 — EKS cluster bootstrap ✅ 10/10
- [x] `infra/phase1-cluster/cluster.yaml` (multi-AZ, m7i-flex.xlarge, IRSA, OIDC)
- [x] `infra/phase1-cluster/bootstrap.sh` (idempotent eksctl + ALB controller + metrics-server)
- [x] `tests/phases/phase1.cluster.test.js` PASSES

## Phase 2 — Managed data layer ✅ 7/7
- [x] `infra/phase2-data/network.cfn.yaml` (VPC SGs, locked to VPC CIDR only)
- [x] `infra/phase2-data/rds-postgres.cfn.yaml` (Multi-AZ, gp3, encrypted, PG 15.7, PI)
- [x] `infra/phase2-data/elasticache-redis.cfn.yaml` (HA replication, encrypted in transit + rest)
- [x] `infra/phase2-data/deploy.sh` (hardened, idempotent)
- [x] `tests/phases/phase2.data.test.js` PASSES

## Phase 3 — Production manifests ✅ 11/11
- [x] `infra/phase3-k8s/00-namespace.yaml` (PSA restricted)
- [x] `infra/phase3-k8s/01-storageclass-gp3.yaml` (encrypted, 3000 IOPS)
- [x] `infra/phase3-k8s/02-serviceaccount-irsa.yaml`
- [x] `infra/phase3-k8s/03-external-secrets.yaml` (Secrets Manager binding)
- [x] `infra/phase3-k8s/04-configmap.yaml`
- [x] `infra/phase3-k8s/05-pvc.yaml`
- [x] `infra/phase3-k8s/06-deployment.yaml` (3 replicas, podAntiAffinity, topologySpread, IRSA, seccomp)
- [x] `infra/phase3-k8s/07-service.yaml`
- [x] `infra/phase3-k8s/08-hpa.yaml` (3 → 12, CPU=70 + memory=75, smart behaviors)
- [x] `infra/phase3-k8s/09-pdb.yaml` (minAvailable=2)
- [x] `infra/phase3-k8s/10-networkpolicy.yaml` (default-deny + explicit allows)
- [x] `infra/phase3-k8s/11-ingress-alb.yaml` (HTTPS, WAF, idle 300s, access logs)
- [x] `tests/phases/phase3.k8s.test.js` PASSES (real `kubectl --dry-run=client`)

## Phase 4 — Traffic shift ✅ 5/5
- [x] `infra/phase4-traffic/route53-weighted.json` (old=100/new=0 starting state)
- [x] `infra/phase4-traffic/shift.sh 10|50|100`
- [x] `infra/phase4-traffic/rollback.sh` (one-shot return to old=100)
- [x] `tests/phases/phase4.traffic.test.js` PASSES

## Phase 5 — Observability ✅ 5/5
- [x] `infra/phase5-observability/cloudwatch-alarms.cfn.yaml` (6 alarms: CPU/mem/restart/p95/5xx/RDS)
- [x] `infra/phase5-observability/prometheus-rules.yaml` (recording + alert rules)
- [x] `infra/phase5-observability/grafana-dashboard.json` (SLO panel + RPS + latency + queue)
- [x] `infra/phase5-observability/fluent-bit-values.yaml` (CloudWatch Logs sink)
- [x] `tests/phases/phase5.observability.test.js` PASSES

## Phase 6 — Decommission ✅ 6/6
- [x] `infra/phase6-decommission/preflight.sh` (95% traffic + health + readyReplicas≥3 gate)
- [x] `infra/phase6-decommission/backup-pvc.sh` (auto-snapshots all PVC-backed EBS vols)
- [x] `infra/phase6-decommission/cleanup.sh` (dry-run + I_AM_SURE gate, ECR safe)
- [x] `infra/phase6-decommission/CHECKLIST.md`
- [x] `tests/phases/phase6.decommission.test.js` PASSES

## Phase 7 — Documentation
- [x] `ROADMAP.md` + `TODOS.md` synced
- [x] `PRODUCTION_DEPLOYMENT.md` runbook
- [x] Root `README.md` deployment + CI/CD section

## Phase 8 — CI/CD pipeline ✅ 58/58
- [x] `infra/phase8-cicd/github-oidc-role.cfn.yaml` (least-privilege deploy role, OIDC trust)
- [x] `infra/phase8-cicd/rbac-cicd.yaml` (namespaced k8s Role; no secret read, no cluster-admin)
- [x] `infra/phase8-cicd/setup.sh` (manual bootstrap reference)
- [x] **`infra/phase8-cicd/bootstrap-cicd.ps1` — zero-touch bot for Altan (Windows)**
- [x] **`infra/phase8-cicd/bootstrap-cicd.sh`  — zero-touch bot (Linux/macOS twin)**
- [x] `.github/workflows/ci.yml` (unit + phase tests + Dockerfile build on every push/PR)
- [x] `.github/workflows/cd.yml` (build → push ECR → rollout EKS → smoke test → auto-rollback; OIDC, no static keys)
- [x] `.github/workflows/rollback.yml` (manual, confirm-gated, supports `previous` or explicit SHA)
- [x] `CICD.md` runbook for Altan (two-command setup)
- [x] `tests/phases/phase8.cicd.test.js` PASSES (incl. 25 bot-coverage assertions)
- [x] Bot dry-run validated end-to-end against real AWS+GitHub auth

## Final test status — 2026-05-16 (post-Phase 8)

```
Test Files  8 passed (8)
     Tests  138 passed (138)
            ├── tests/unit/gateway-automation.test.js     36 ✓
            ├── tests/phases/phase1.cluster.test.js       10 ✓
            ├── tests/phases/phase2.data.test.js           7 ✓
            ├── tests/phases/phase3.k8s.test.js           11 ✓  (live kubectl dry-run)
            ├── tests/phases/phase4.traffic.test.js        5 ✓
            ├── tests/phases/phase5.observability.test.js  5 ✓
            ├── tests/phases/phase6.decommission.test.js   6 ✓
            └── tests/phases/phase8.cicd.test.js          58 ✓
```

## Known limitations (honest)

1. Phase tests validate **structure & policy compliance** of artifacts. They
   do NOT provision real AWS resources — that requires running `deploy.sh` /
   `bootstrap.sh` with valid credentials.
2. `03-external-secrets.yaml` is excluded from the `kubectl --dry-run=client`
   sweep because its CRDs (`ClusterSecretStore`, `ExternalSecret`) are
   installed at runtime by the `external-secrets-operator` Helm chart.
3. The gateway deployment runs **stateless** with 3 replicas. WhatsApp
   Baileys auth files need to migrate to a Redis-backed adapter (or a separate
   single-replica StatefulSet). PVCs are defined in `05-pvc.yaml` but not
   mounted on the production Deployment. Tracked as follow-up engineering work.
4. Several YAMLs contain `REPLACE-ME` placeholders (ACM cert ARN, WAF ACL ARN,
   ALB hosted zone IDs). Operators must substitute real values before deploying.
