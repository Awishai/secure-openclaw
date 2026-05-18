#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# One-time setup for GitHub Actions CI/CD on awish-composio-secureclaw-v2.
#
# What this does:
#  1. Ensures the GitHub OIDC provider exists in your AWS account.
#  2. Deploys the github-oidc-role CFN stack (least-privilege deploy role).
#  3. Grants the deploy role kubectl-level access to the EKS cluster via
#     `eksctl create iamidentitymapping` so it can update the openclaw deployment.
#  4. Prints the GitHub repo settings to copy/paste.
#
# Run once after Phase 1 (cluster) and Phase 3 (workloads) are deployed.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

GITHUB_ORG="${GITHUB_ORG:-Awishai}"
REPO_NAME="${REPO_NAME:-awish-composio-secureclaw-v2}"
REGION="${REGION:-us-east-1}"
CLUSTER_NAME="${CLUSTER_NAME:-awish-automation-prod}"
ECR_REPO="${ECR_REPO:-awish-composio-secureclaw}"
STACK_NAME="${STACK_NAME:-github-${REPO_NAME}-oidc}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

require() { command -v "$1" >/dev/null 2>&1 || { echo "❌ missing: $1"; exit 1; }; }

main() {
  require aws
  require eksctl
  require kubectl

  ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
  echo "▶ AWS account: ${ACCOUNT_ID}, region: ${REGION}"

  # 1) GitHub OIDC provider
  if aws iam get-open-id-connect-provider \
       --open-id-connect-provider-arn "arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com" \
       >/dev/null 2>&1; then
    echo "✓ GitHub OIDC provider already exists"
  else
    echo "▶ creating GitHub OIDC provider"
    aws iam create-open-id-connect-provider \
      --url "https://token.actions.githubusercontent.com" \
      --client-id-list "sts.amazonaws.com" \
      --thumbprint-list "6938fd4d98bab03faadb97b34396831e3780aea1" \
      --tags "Key=Project,Value=awish-ai"
  fi

  # 2) Deploy role
  echo "▶ deploying CloudFormation stack ${STACK_NAME}"
  aws cloudformation deploy \
    --stack-name "${STACK_NAME}" \
    --template-file "${SCRIPT_DIR}/github-oidc-role.cfn.yaml" \
    --capabilities CAPABILITY_NAMED_IAM \
    --no-fail-on-empty-changeset \
    --region "${REGION}" \
    --parameter-overrides \
        GitHubOrg="${GITHUB_ORG}" \
        RepoName="${REPO_NAME}" \
        EcrRepository="${ECR_REPO}" \
        EksClusterName="${CLUSTER_NAME}" \
        Region="${REGION}"

  ROLE_ARN="$(aws cloudformation describe-stacks \
    --region "${REGION}" \
    --stack-name "${STACK_NAME}" \
    --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" \
    --output text)"

  # 3) EKS access — bind to a k8s ClusterRole through aws-auth
  echo "▶ binding ${ROLE_ARN} to system:masters-equivalent k8s group for cluster ${CLUSTER_NAME}"
  if eksctl get iamidentitymapping --cluster "${CLUSTER_NAME}" --region "${REGION}" \
       --arn "${ROLE_ARN}" >/dev/null 2>&1; then
    echo "✓ identity mapping already present"
  else
    eksctl create iamidentitymapping \
      --cluster "${CLUSTER_NAME}" \
      --region "${REGION}" \
      --arn "${ROLE_ARN}" \
      --group system:authenticated \
      --group awish:deployers \
      --username "github-cicd"
  fi

  # 4) Minimal RBAC for the cicd group (deploy & rollback only, no secret read)
  kubectl apply -f "${SCRIPT_DIR}/rbac-cicd.yaml"

  # 5) Print GitHub settings
  cat <<INFO

────────────────────────────────────────────────────────────────────────────
GitHub repo settings to add (Settings → Secrets and variables → Actions):

  Repository variables:
    AWS_DEPLOY_ROLE_ARN = ${ROLE_ARN}
    AWS_REGION          = ${REGION}
    AWS_ACCOUNT_ID      = ${ACCOUNT_ID}
    ECR_REPOSITORY      = ${ECR_REPO}
    EKS_CLUSTER_NAME    = ${CLUSTER_NAME}
    EKS_NAMESPACE       = awish-prod
    DEPLOYMENT_NAME     = openclaw
    HEALTHCHECK_URL     = https://api.awish.ai/health

  Environments (Settings → Environments):
    Create environment "production" with required reviewers (Altan).

  Branch protection (Settings → Branches):
    main → require status checks: ci/unit, ci/phases
    main → restrict who can push (Altan + maintainers only)

No long-lived AWS keys are needed.
────────────────────────────────────────────────────────────────────────────
INFO
}

main "$@"
