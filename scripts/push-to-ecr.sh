#!/usr/bin/env bash
# push-to-ecr.sh — Build, tag, and push the secure-openclaw image to AWS ECR.
#
# Usage:
#   bash scripts/push-to-ecr.sh [IMAGE_TAG]
#
#   IMAGE_TAG defaults to "latest" if omitted.
#
# Prerequisites:
#   - AWS CLI v2 installed and configured (aws configure / env vars)
#   - Docker running
#   - IAM permissions: ecr:GetAuthorizationToken, ecr:CreateRepository,
#     ecr:BatchCheckLayerAvailability, ecr:CompleteLayerUpload,
#     ecr:InitiateLayerUpload, ecr:PutImage, ecr:UploadLayerPart
#
# Environment variables (all optional — fall back to docker-compose defaults):
#   AWS_REGION        (default: eu-north-1)
#   ECR_REPO_NAME     (default: awish-composio-secureclaw)
#   IMAGE_SHA         (default: sha256:e2563b23f74e3ec43a4afdbdb0d2712944e662933a0aa3637569ec3b9de4d748)

set -euo pipefail

# ── Configuration ─────────────────────────────────────────────────────────────
IMAGE_TAG="${1:-${IMAGE_TAG:-latest}}"
REGION="${AWS_REGION:-eu-north-1}"
REPO_NAME="${ECR_REPO_NAME:-awish-composio-secureclaw}"
IMAGE_SHA="${IMAGE_SHA:-sha256:e2563b23f74e3ec43a4afdbdb0d2712944e662933a0aa3637569ec3b9de4d748}"

# ── Colours ───────────────────────────────────────────────────────────────────
C_RESET='\033[0m'
C_BOLD='\033[1m'
C_GREEN='\033[32m'
C_BLUE='\033[34m'
C_YELLOW='\033[33m'
C_RED='\033[31m'

step()  { echo -e "\n${C_BOLD}${C_BLUE}▶ $*${C_RESET}"; }
ok()    { echo -e "  ${C_GREEN}✓${C_RESET} $*"; }
warn()  { echo -e "  ${C_YELLOW}⚠${C_RESET} $*"; }
fail()  { echo -e "  ${C_RED}✗${C_RESET} $*" >&2; exit 1; }

# ── 1) Verify prerequisites ───────────────────────────────────────────────────
step "Checking prerequisites"

command -v aws    >/dev/null 2>&1 || fail "AWS CLI not found. Install: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html"
command -v docker >/dev/null 2>&1 || fail "Docker not found or not running."

ok "AWS CLI: $(aws --version 2>&1 | head -1)"
ok "Docker: $(docker --version)"

# ── 2) Resolve AWS account ID ─────────────────────────────────────────────────
step "Resolving AWS account ID (region: ${REGION})"

ACCOUNT_ID="$(aws sts get-caller-identity --region "${REGION}" --query 'Account' --output text 2>&1)" \
  || fail "Cannot authenticate with AWS. Run 'aws configure' or export AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY.\n  Details: ${ACCOUNT_ID}"

ok "Account: ${ACCOUNT_ID}"
ok "ARN:     $(aws sts get-caller-identity --region "${REGION}" --query 'Arn' --output text)"

ECR_REGISTRY="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"
ECR_URI="${ECR_REGISTRY}/${REPO_NAME}:${IMAGE_TAG}"

# ── 3) Create ECR repository if it doesn't exist ─────────────────────────────
step "Ensuring ECR repository '${REPO_NAME}' exists"

if aws ecr describe-repositories \
     --repository-names "${REPO_NAME}" \
     --region "${REGION}" \
     --output text >/dev/null 2>&1; then
  ok "Repository already exists — skipping creation"
else
  warn "Repository not found — creating..."
  aws ecr create-repository \
    --repository-name "${REPO_NAME}" \
    --region "${REGION}" \
    --image-scanning-configuration scanOnPush=true \
    --encryption-configuration encryptionType=AES256 \
    --output text >/dev/null
  ok "Repository created: ${ECR_REGISTRY}/${REPO_NAME}"
fi

# ── 4) Authenticate Docker to ECR ─────────────────────────────────────────────
step "Authenticating Docker to ECR (${ECR_REGISTRY})"

aws ecr get-login-password --region "${REGION}" \
  | docker login --username AWS --password-stdin "${ECR_REGISTRY}"

ok "Docker authenticated to ECR"

# ── 5) Verify the local image exists ─────────────────────────────────────────
step "Verifying local image (${IMAGE_SHA})"

docker image inspect "${IMAGE_SHA}" --format '{{.Id}}' >/dev/null 2>&1 \
  || fail "Image '${IMAGE_SHA}' not found locally. Is Docker running and was the image built?"

ok "Image found: ${IMAGE_SHA}"

# ── 6) Tag the image ──────────────────────────────────────────────────────────
step "Tagging image → ${ECR_URI}"

docker tag "${IMAGE_SHA}" "${ECR_URI}"

# Also tag with the full SHA as a stable reference
SHA_TAG="${ECR_REGISTRY}/${REPO_NAME}:${IMAGE_SHA##sha256:}"
docker tag "${IMAGE_SHA}" "${SHA_TAG}"

ok "Tagged as: ${ECR_URI}"
ok "Tagged as: ${SHA_TAG}"

# ── 7) Push to ECR ────────────────────────────────────────────────────────────
step "Pushing to ECR — this may take a few minutes..."

docker push "${ECR_URI}"
docker push "${SHA_TAG}"

ok "Push complete!"

# ── 8) Summary ────────────────────────────────────────────────────────────────
echo -e "\n${C_BOLD}${C_GREEN}════════════════════════════════════════${C_RESET}"
echo -e "${C_BOLD}  ECR Push Summary${C_RESET}"
echo -e "${C_GREEN}════════════════════════════════════════${C_RESET}"
echo    "  Registry : ${ECR_REGISTRY}"
echo    "  Image    : ${ECR_URI}"
echo    "  SHA ref  : ${SHA_TAG}"
echo    "  Region   : ${REGION}"
echo -e "\n  ${C_BOLD}Update k8s/deployment.yaml image to:${C_RESET}"
echo    "  ${ECR_URI}"
echo -e "\n  ${C_BOLD}Next steps:${C_RESET}"
echo    "  1) Update k8s/secret.yaml with real values"
echo    "  2) kubectl apply -f k8s/"
echo    "  3) kubectl get svc -n awish   # grab LoadBalancer IP"
echo -e "${C_GREEN}════════════════════════════════════════${C_RESET}\n"
