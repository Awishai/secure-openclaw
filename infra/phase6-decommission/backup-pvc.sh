#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 6 — snapshot every EBS volume backing a PVC in the OLD cluster
# (n8n-production) before decommission. Snapshots survive cluster deletion.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

: "${OLD_CLUSTER:=n8n-production}"
: "${OLD_NAMESPACES:=awish n8n-manager}"

echo "▶ collecting EBS volume IDs from PVCs in ${OLD_CLUSTER}"
vols=()
for ns in ${OLD_NAMESPACES}; do
  while read -r pv; do
    [[ -z "$pv" ]] && continue
    vol=$(kubectl --context "${OLD_CLUSTER}" get pv "$pv" \
      -o jsonpath='{.spec.csi.volumeHandle}{.spec.awsElasticBlockStore.volumeID}' 2>/dev/null \
      | sed 's|aws://[^/]*/||')
    [[ -n "$vol" ]] && vols+=("$vol|$ns|$pv")
  done < <(kubectl --context "${OLD_CLUSTER}" -n "$ns" get pvc -o jsonpath='{.items[*].spec.volumeName}' | tr ' ' '\n')
done

if [[ ${#vols[@]} -eq 0 ]]; then
  echo "no PVC-backed EBS volumes found"
  exit 0
fi

echo "▶ creating snapshots..."
for entry in "${vols[@]}"; do
  IFS='|' read -r vol ns pv <<< "$entry"
  desc="awish-decommission-backup ${ns}/${pv} $(date -u +%Y%m%dT%H%M%SZ)"
  aws ec2 create-snapshot \
    --volume-id "$vol" \
    --description "$desc" \
    --tag-specifications "ResourceType=snapshot,Tags=[{Key=Project,Value=awish-ai},{Key=Source,Value=decommission},{Key=PVC,Value=${ns}/${pv}}]" \
    --query 'SnapshotId' --output text
done

echo "✓ snapshots created. List with:"
echo "  aws ec2 describe-snapshots --filters Name=tag:Source,Values=decommission"
