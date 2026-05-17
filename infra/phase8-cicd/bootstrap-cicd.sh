#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# bootstrap-cicd.sh — One-shot CI/CD bootstrap bot (Linux/macOS twin of
# bootstrap-cicd.ps1). Idempotent. Same behaviour as the PS1 version.
#
# Usage:
#   ./bootstrap-cicd.sh                    # use all defaults
#   GITHUB_ORG=Awishai REPO_NAME=foo \
#   APPROVER=altan ./bootstrap-cicd.sh
#
# Required tooling on PATH: aws, gh, kubectl, eksctl, jq
# Required auth: `aws sso login` + `gh auth login` (admin on the repo)
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

GITHUB_ORG="${GITHUB_ORG:-Awishai}"
REPO_NAME="${REPO_NAME:-awish-composio-secureclaw-v2}"
REGION="${REGION:-us-east-1}"
CLUSTER_NAME="${CLUSTER_NAME:-awish-automation-prod}"
ECR_REPO="${ECR_REPO:-awish-composio-secureclaw}"
NAMESPACE="${NAMESPACE:-awish-prod}"
DEPLOYMENT_NAME="${DEPLOYMENT_NAME:-openclaw}"
HEALTHCHECK_URL="${HEALTHCHECK_URL:-https://api.awish.ai/health}"
APPROVER="${APPROVER:-}"
SKIP_BRANCH_PROTECTION="${SKIP_BRANCH_PROTECTION:-0}"
SKIP_CLUSTER_BINDING="${SKIP_CLUSTER_BINDING:-0}"

REPO="${GITHUB_ORG}/${REPO_NAME}"
STACK_NAME="github-${REPO_NAME}-oidc"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

c() { printf '\033[%sm%s\033[0m\n' "$1" "$2"; }
step()  { c '1;36' "▶ $*"; }
ok()    { c '1;32' "✓ $*"; }
skip()  { c '0;90' "↷ $*"; }
warn()  { c '1;33' "⚠ $*"; }
die()   { c '1;31' "✗ $*"; exit 1; }

require() { command -v "$1" >/dev/null 2>&1 || die "missing on PATH: $1"; }

# 0) prerequisites
step "checking prerequisites"
for c in aws gh kubectl eksctl jq; do require "$c"; done

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)" \
    || die "aws sts get-caller-identity failed — run 'aws sso login'"
ok "AWS account ${ACCOUNT_ID}"

gh auth status >/dev/null 2>&1 || die "gh not authenticated — run 'gh auth login'"
GH_USER="$(gh api user --jq .login)"
[ -z "${APPROVER}" ] && APPROVER="${GH_USER}"
ok "GitHub: ${GH_USER}; approver=${APPROVER}"

DEFAULT_BRANCH="$(gh repo view "${REPO}" --json defaultBranchRef --jq .defaultBranchRef.name)"
[ -z "${DEFAULT_BRANCH}" ] && die "cannot view repo ${REPO}"
ok "repo ${REPO}; default branch ${DEFAULT_BRANCH}"

# 1) GitHub OIDC provider
step "ensuring GitHub OIDC provider"
OIDC_ARN="arn:aws:iam::${ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
if aws iam get-open-id-connect-provider --open-id-connect-provider-arn "${OIDC_ARN}" >/dev/null 2>&1; then
    ok "OIDC provider already present"
else
    aws iam create-open-id-connect-provider \
        --url "https://token.actions.githubusercontent.com" \
        --client-id-list "sts.amazonaws.com" \
        --thumbprint-list "6938fd4d98bab03faadb97b34396831e3780aea1" \
        --tags "Key=Project,Value=awish-ai" "Key=ManagedBy,Value=bootstrap-cicd" >/dev/null
    ok "OIDC provider created"
fi

# 2) Deploy CFN stack
step "deploying CFN stack ${STACK_NAME}"
aws cloudformation deploy \
    --stack-name "${STACK_NAME}" \
    --template-file "${SCRIPT_DIR}/github-oidc-role.cfn.yaml" \
    --capabilities CAPABILITY_NAMED_IAM \
    --no-fail-on-empty-changeset \
    --region "${REGION}" \
    --parameter-overrides \
        "GitHubOrg=${GITHUB_ORG}" \
        "RepoName=${REPO_NAME}" \
        "EcrRepository=${ECR_REPO}" \
        "EksClusterName=${CLUSTER_NAME}" \
        "Region=${REGION}"

ROLE_ARN="$(aws cloudformation describe-stacks \
    --region "${REGION}" \
    --stack-name "${STACK_NAME}" \
    --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" \
    --output text)"
[ -z "${ROLE_ARN}" ] && die "could not read DeployRoleArn output"
ok "deploy role: ${ROLE_ARN}"

# 3) EKS aws-auth + RBAC
if [ "${SKIP_CLUSTER_BINDING}" = "1" ]; then
    skip "skipping EKS aws-auth / RBAC (SKIP_CLUSTER_BINDING=1)"
elif ! aws eks describe-cluster --name "${CLUSTER_NAME}" --region "${REGION}" >/dev/null 2>&1; then
    warn "cluster ${CLUSTER_NAME} not found — skipping EKS binding (run again after Phase 1)"
else
    step "binding deploy role to EKS cluster ${CLUSTER_NAME}"
    if eksctl get iamidentitymapping --cluster "${CLUSTER_NAME}" --region "${REGION}" --arn "${ROLE_ARN}" 2>/dev/null \
         | grep -q "${ROLE_ARN}"; then
        ok "aws-auth mapping already present"
    else
        eksctl create iamidentitymapping \
            --cluster "${CLUSTER_NAME}" \
            --region "${REGION}" \
            --arn "${ROLE_ARN}" \
            --group system:authenticated \
            --group awish:deployers \
            --username "github-cicd"
        ok "aws-auth mapping created"
    fi
    aws eks update-kubeconfig --region "${REGION}" --name "${CLUSTER_NAME}" >/dev/null
    kubectl apply -f "${SCRIPT_DIR}/rbac-cicd.yaml"
    ok "namespaced RBAC applied"
fi

# 4) GitHub repo Variables
step "setting GitHub repository Variables"
set_var() {
    gh variable set "$1" --body "$2" --repo "${REPO}" >/dev/null
    ok "  $1 = $2"
}
set_var AWS_DEPLOY_ROLE_ARN "${ROLE_ARN}"
set_var AWS_REGION          "${REGION}"
set_var AWS_ACCOUNT_ID      "${ACCOUNT_ID}"
set_var ECR_REPOSITORY      "${ECR_REPO}"
set_var EKS_CLUSTER_NAME    "${CLUSTER_NAME}"
set_var EKS_NAMESPACE       "${NAMESPACE}"
set_var DEPLOYMENT_NAME     "${DEPLOYMENT_NAME}"
set_var HEALTHCHECK_URL     "${HEALTHCHECK_URL}"

# 5) Production environment + reviewer
step "configuring 'production' GitHub Environment"
REVIEWER_ID="$(gh api "users/${APPROVER}" --jq .id 2>/dev/null || echo '')"
if [ -z "${REVIEWER_ID}" ]; then
    warn "could not resolve user id for ${APPROVER}; env will have no required reviewer"
    REVIEWERS_JSON='[]'
else
    REVIEWERS_JSON="[{\"type\":\"User\",\"id\":${REVIEWER_ID}}]"
fi
ENV_BODY="$(jq -nc \
    --argjson reviewers "${REVIEWERS_JSON}" \
    '{wait_timer:0, prevent_self_review:false,
      reviewers:$reviewers,
      deployment_branch_policy:{protected_branches:false, custom_branch_policies:true}}')"
echo "${ENV_BODY}" | gh api --method PUT "repos/${REPO}/environments/production" --input - >/dev/null
ok "environment 'production' configured (approver: ${APPROVER})"

for B in main production; do
    echo "{\"name\":\"${B}\"}" | \
        gh api --method POST "repos/${REPO}/environments/production/deployment-branch-policies" --input - \
        >/dev/null 2>&1 || true
done
ok "deployment branch policies: main, production"

# 6) Branch protection
if [ "${SKIP_BRANCH_PROTECTION}" = "1" ]; then
    skip "skipping branch protection (SKIP_BRANCH_PROTECTION=1)"
else
    step "configuring branch protection on ${DEFAULT_BRANCH}"
    PROTECTION_BODY="$(jq -nc '{
        required_status_checks: {strict:true, contexts:["unit","phases"]},
        enforce_admins: false,
        required_pull_request_reviews: {required_approving_review_count:1, dismiss_stale_reviews:true},
        restrictions: null,
        allow_force_pushes: false,
        allow_deletions: false,
        required_conversation_resolution: true
    }')"
    if echo "${PROTECTION_BODY}" | gh api --method PUT \
         -H "Accept: application/vnd.github+json" \
         "repos/${REPO}/branches/${DEFAULT_BRANCH}/protection" --input - >/dev/null 2>&1; then
        ok "branch protection on '${DEFAULT_BRANCH}' set"
    else
        warn "branch protection failed (often requires paid plan for private repos)"
    fi
fi

cat <<EOF

────────────────────────────────────────────────────────────────────────────
 CI/CD BOOTSTRAP COMPLETE  ✔
────────────────────────────────────────────────────────────────────────────
 AWS account     : ${ACCOUNT_ID}
 Region          : ${REGION}
 Deploy role ARN : ${ROLE_ARN}
 EKS cluster     : ${CLUSTER_NAME}  (namespace: ${NAMESPACE})
 ECR repo        : ${ECR_REPO}
 Deployment      : ${DEPLOYMENT_NAME}
 Healthcheck     : ${HEALTHCHECK_URL}
 Repo            : https://github.com/${REPO}
 Approver        : ${APPROVER}
────────────────────────────────────────────────────────────────────────────
 Next push to '${DEFAULT_BRANCH}' will:
   1. run ci.yml         (unit + phases + docker build)
   2. queue cd.yml       (waits for ${APPROVER} in 'production' env)
   3. on approval:       build → ECR push → kubectl rollout → smoke test
   4. on failure:        auto-rollback to previous image
────────────────────────────────────────────────────────────────────────────
EOF
