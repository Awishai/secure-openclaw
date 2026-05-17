# Phase 6 — Decommission Checklist

> Run **only** after Phase 4 has shifted 100% of `api.awish.ai` traffic to the
> new cluster `awish-automation-prod` and the SLO dashboard has been green
> for at least 24 hours.

## Pre-flight gates

- [ ] `infra/phase4-traffic/shift.sh 100` executed at least 24h ago
- [ ] CloudWatch SLO dashboard green for 24h
- [ ] No `severity: critical` alerts firing
- [ ] RDS Postgres performance insights show healthy read/write QPS
- [ ] ElastiCache Redis primary node healthy, no failover events
- [ ] On-call engineer notified in #ops-deploys

## Backup gates

- [ ] `infra/phase6-decommission/backup-pvc.sh` → snapshots created
- [ ] Snapshot IDs recorded in retention vault
- [ ] RDS final snapshot policy confirmed (`DeletionPolicy: Snapshot`)
- [ ] Application-level DB dump:
      ```bash
      kubectl --context=awish-automation-prod -n awish-prod exec -i \
        deploy/openclaw -- pg_dump --no-owner > backups/openclaw-$(date +%F).sql
      ```

## Execution

1. `./preflight.sh`
2. `./cleanup.sh --dry-run` — review output
3. `./cleanup.sh --confirm I_AM_SURE`
4. Wait 7 days, monitor — if all good:
   `eksctl delete cluster --name n8n-production --region us-east-1`

## Explicit non-actions

- ❌ Do **not** delete the `awish-composio-secureclaw` ECR repository.
- ❌ Do **not** delete EBS snapshots taken by `backup-pvc.sh` for at least 90 days.
- ❌ Do **not** delete Route53 health checks until cluster is gone.

## Rollback (within 7-day window)

If something is wrong after cleanup:
1. `cd ../phase4-traffic && ./rollback.sh`  (returns traffic to old ALB)
2. Restore old workloads from snapshots: create PVCs from snapshot IDs, re-apply
   `dump/awish-composio/` manifests captured in the workspace.
