#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 4 — emergency rollback to old cluster.
# Sets old-cluster Weight=100, new-cluster Weight=0 in one Route53 call.
# Run if api.awish.ai shows elevated error rate or latency from new cluster.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

: "${HOSTED_ZONE_ID:?must export HOSTED_ZONE_ID}"
: "${OLD_HC_ID:?must export OLD_HC_ID}"
: "${NEW_HC_ID:?must export NEW_HC_ID}"
: "${OLD_ALB_DNS:?must export OLD_ALB_DNS}"
: "${NEW_ALB_DNS:?must export NEW_ALB_DNS}"
: "${ELB_HOSTED_ZONE:=Z35SXDOTRQ7X7K}"

CHANGE_BATCH=$(cat <<'JSON'
{
  "Comment": "ROLLBACK -> old=100, new=0",
  "Changes": [
    {
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.awish.ai.",
        "Type": "A",
        "SetIdentifier": "old-cluster",
        "Weight": 100,
        "HealthCheckId": "__OLD_HC__",
        "AliasTarget": {
          "HostedZoneId": "__ELBZ__",
          "DNSName": "__OLD_ALB__.",
          "EvaluateTargetHealth": true
        }
      }
    },
    {
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.awish.ai.",
        "Type": "A",
        "SetIdentifier": "new-cluster",
        "Weight": 0,
        "HealthCheckId": "__NEW_HC__",
        "AliasTarget": {
          "HostedZoneId": "__ELBZ__",
          "DNSName": "__NEW_ALB__.",
          "EvaluateTargetHealth": true
        }
      }
    }
  ]
}
JSON
)

CHANGE_BATCH="${CHANGE_BATCH//__OLD_HC__/${OLD_HC_ID}}"
CHANGE_BATCH="${CHANGE_BATCH//__NEW_HC__/${NEW_HC_ID}}"
CHANGE_BATCH="${CHANGE_BATCH//__OLD_ALB__/${OLD_ALB_DNS}}"
CHANGE_BATCH="${CHANGE_BATCH//__NEW_ALB__/${NEW_ALB_DNS}}"
CHANGE_BATCH="${CHANGE_BATCH//__ELBZ__/${ELB_HOSTED_ZONE}}"

echo "⚠ ROLLING BACK api.awish.ai → 100% old cluster"
aws route53 change-resource-record-sets \
  --hosted-zone-id "${HOSTED_ZONE_ID}" \
  --change-batch "${CHANGE_BATCH}"

echo "✓ rollback submitted. Propagation: 60s TTL."
