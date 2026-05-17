#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 1 bootstrap — creates the awish-automation-prod EKS cluster.
# Idempotent: re-running on an existing cluster is safe (eksctl detects state).
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLUSTER_CFG="${SCRIPT_DIR}/cluster.yaml"
CLUSTER_NAME="awish-automation-prod"
REGION="us-east-1"

require() {
  command -v "$1" >/dev/null 2>&1 || { echo "❌ missing tool: $1"; exit 1; }
}

main() {
  require eksctl
  require aws
  require kubectl
  require helm

  echo "▶ checking AWS identity..."
  aws sts get-caller-identity >/dev/null

  if eksctl get cluster --region "${REGION}" --name "${CLUSTER_NAME}" >/dev/null 2>&1; then
    echo "✓ cluster ${CLUSTER_NAME} already exists — running upgrade/refresh"
    eksctl upgrade cluster -f "${CLUSTER_CFG}" --approve || true
    eksctl utils write-kubeconfig --cluster "${CLUSTER_NAME}" --region "${REGION}"
  else
    echo "▶ creating cluster ${CLUSTER_NAME} (this takes ~15 min)..."
    eksctl create cluster -f "${CLUSTER_CFG}"
  fi

  echo "▶ installing aws-load-balancer-controller (ALB ingress)..."
  helm repo add eks https://aws.github.io/eks-charts >/dev/null 2>&1 || true
  helm repo update >/dev/null
  helm upgrade --install aws-load-balancer-controller eks/aws-load-balancer-controller \
    --namespace kube-system \
    --set clusterName="${CLUSTER_NAME}" \
    --set serviceAccount.create=false \
    --set serviceAccount.name=aws-load-balancer-controller

  echo "▶ installing metrics-server (required for HPA)..."
  kubectl apply -f https://github.com/kubernetes-sigs/metrics-server/releases/latest/download/components.yaml

  echo "✓ Phase 1 done. Cluster context:"
  kubectl config current-context
  kubectl get nodes -o wide
}

main "$@"
