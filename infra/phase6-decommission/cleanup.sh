#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 6 — decommission the OLD openclaw workload.
#
# Safety contract:
#   - Requires --confirm I_AM_SURE
#   - --dry-run prints intended actions and exits 0
#   - Refuses to start unless preflight.sh passes
#   - Does NOT delete the ECR repository (rollback safety)
#   - Does NOT delete the EKS cluster itself (operator chooses when)
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

DRY_RUN=0
CONFIRM=""
OLD_CLUSTER="${OLD_CLUSTER:-n8n-production}"
OLD_NS_LIST="${OLD_NS_LIST:-awish}"

usage() {
  cat <<USAGE
usage: $0 [--dry-run] [--confirm I_AM_SURE]
  --dry-run            print actions, change nothing
  --confirm I_AM_SURE  required to actually mutate
USAGE
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --confirm) CONFIRM="${2:-}"; shift ;;
    -h|--help) usage ;;
    *) echo "unknown arg: $1"; usage ;;
  esac
  shift
done

if [[ "${DRY_RUN}" -eq 0 && "${CONFIRM}" != "I_AM_SURE" ]]; then
  echo "❌ refusing to mutate without --confirm I_AM_SURE"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

run() {
  if [[ "${DRY_RUN}" -eq 1 ]]; then
    echo "DRY-RUN: $*"
  else
    "$@"
  fi
}

echo "▶ running preflight"
if [[ "${DRY_RUN}" -eq 0 ]]; then
  "${SCRIPT_DIR}/preflight.sh"
else
  echo "DRY-RUN: ${SCRIPT_DIR}/preflight.sh"
fi

echo "▶ deleting old workloads in ${OLD_CLUSTER}"
for ns in ${OLD_NS_LIST}; do
  echo "  ns=${ns}"
  run kubectl --context "${OLD_CLUSTER}" -n "${ns}" delete deploy --all --ignore-not-found
  run kubectl --context "${OLD_CLUSTER}" -n "${ns}" delete sts    --all --ignore-not-found
  run kubectl --context "${OLD_CLUSTER}" -n "${ns}" delete svc    --all --ignore-not-found
  run kubectl --context "${OLD_CLUSTER}" -n "${ns}" delete ingress --all --ignore-not-found
  run kubectl --context "${OLD_CLUSTER}" -n "${ns}" delete cm,secret -l app=openclaw --ignore-not-found
done

echo "▶ leaving PVCs intact for ${OLD_NS_LIST} (snapshots taken by backup-pvc.sh)"
echo "▶ NOT removing ECR repository — rollback safety (operator must do that manually if desired)"

echo "✓ decommission step complete. Operator may now delete the cluster manually:"
echo "  eksctl delete cluster --name ${OLD_CLUSTER} --region us-east-1"
