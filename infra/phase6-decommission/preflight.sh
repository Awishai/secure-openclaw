#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 6 — preflight: refuse to decommission unless the new cluster is healthy
# AND Route53 is serving ≥ 95% of api.awish.ai traffic from the new ALB.
# Exits 0 → safe to proceed | non-zero → halt.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

: "${HOSTED_ZONE_ID:?must export HOSTED_ZONE_ID}"
: "${NEW_CLUSTER:=awish-automation-prod}"
: "${NAMESPACE:=awish-prod}"
: "${ENDPOINT:=https://api.awish.ai/health}"

echo "▶ checking new cluster reachability via Route53 weighted record"
WEIGHTS=$(aws route53 list-resource-record-sets \
  --hosted-zone-id "${HOSTED_ZONE_ID}" \
  --query "ResourceRecordSets[?Name=='api.awish.ai.' && Type=='A'].[SetIdentifier,Weight]" \
  --output text)
echo "current weights:"; echo "${WEIGHTS}"

new_weight=$(echo "${WEIGHTS}" | awk '$1=="new-cluster"{print $2}')
old_weight=$(echo "${WEIGHTS}" | awk '$1=="old-cluster"{print $2}')
if [[ -z "${new_weight:-}" || "${new_weight}" -lt 95 ]]; then
  echo "❌ new-cluster weight ${new_weight:-0}% < 95% — abort"
  exit 1
fi
echo "✓ new cluster carries ${new_weight}% of traffic (old=${old_weight:-0}%)"

echo "▶ healthcheck → ${ENDPOINT}"
http_code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 10 "${ENDPOINT}")
if [[ "${http_code}" != "200" ]]; then
  echo "❌ ${ENDPOINT} returned HTTP ${http_code}"
  exit 2
fi
echo "✓ endpoint healthy (200)"

echo "▶ verifying openclaw deployment on new cluster"
kubectl --context "${NEW_CLUSTER}" -n "${NAMESPACE}" rollout status deploy/openclaw --timeout=60s
ready=$(kubectl --context "${NEW_CLUSTER}" -n "${NAMESPACE}" \
  get deploy openclaw -o jsonpath='{.status.readyReplicas}')
[[ "${ready:-0}" -ge 3 ]] || { echo "❌ readyReplicas=${ready:-0} < 3"; exit 3; }

echo "✓✓ PREFLIGHT PASSED — safe to run cleanup.sh"
