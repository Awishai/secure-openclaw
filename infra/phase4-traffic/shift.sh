#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 4 — shift traffic to the new cluster in steps: 10 → 50 → 100.
# Usage: ./shift.sh <percent_new>     # one of 10, 50, 100
# Requires: HOSTED_ZONE_ID env var.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

PCT="${1:-}"
case "${PCT}" in
  10|50|100) ;;
  *)
    echo "Usage: $0 <10|50|100>"
    exit 2
    ;;
esac

: "${HOSTED_ZONE_ID:?must export HOSTED_ZONE_ID}"
: "${OLD_HC_ID:?must export OLD_HC_ID}"
: "${NEW_HC_ID:?must export NEW_HC_ID}"
: "${OLD_ALB_DNS:?must export OLD_ALB_DNS}"
: "${NEW_ALB_DNS:?must export NEW_ALB_DNS}"
: "${ELB_HOSTED_ZONE:=Z35SXDOTRQ7X7K}"   # us-east-1 ALB hosted zone

NEW_WEIGHT="${PCT}"
OLD_WEIGHT=$((100 - PCT))

CHANGE_BATCH=$(cat <<JSON
{
  "Comment": "awish.ai shift -> new=${NEW_WEIGHT}%, old=${OLD_WEIGHT}%",
  "Changes": [
    {
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.awish.ai.",
        "Type": "A",
        "SetIdentifier": "old-cluster",
        "Weight": ${OLD_WEIGHT},
        "HealthCheckId": "${OLD_HC_ID}",
        "AliasTarget": {
          "HostedZoneId": "${ELB_HOSTED_ZONE}",
          "DNSName": "${OLD_ALB_DNS}.",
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
        "Weight": ${NEW_WEIGHT},
        "HealthCheckId": "${NEW_HC_ID}",
        "AliasTarget": {
          "HostedZoneId": "${ELB_HOSTED_ZONE}",
          "DNSName": "${NEW_ALB_DNS}.",
          "EvaluateTargetHealth": true
        }
      }
    }
  ]
}
JSON
)

echo "▶ shifting ${PCT}% of api.awish.ai to new cluster"
echo "${CHANGE_BATCH}" | jq . >/dev/null 2>&1 || true
aws route53 change-resource-record-sets \
  --hosted-zone-id "${HOSTED_ZONE_ID}" \
  --change-batch "${CHANGE_BATCH}"

echo "✓ submitted. Monitor with:"
echo "  aws route53 list-resource-record-sets --hosted-zone-id ${HOSTED_ZONE_ID} --query \"ResourceRecordSets[?Name=='api.awish.ai.']\""
echo "  watch -n5 'curl -s https://api.awish.ai/health'"
