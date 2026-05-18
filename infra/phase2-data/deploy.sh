#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# Phase 2 deploy — provisions network SGs, RDS Postgres, ElastiCache Redis.
# Requires:
#   - awish-automation-prod cluster already created (Phase 1)
#   - AWS credentials with cloudformation:* / rds:* / elasticache:* / secretsmanager:*
#
# Inputs (env vars, override as needed):
#   VPC_ID, VPC_CIDR, PRIVATE_SUBNET_IDS (comma-separated)
#   PG_PASSWORD_SECRET_ARN, REDIS_TOKEN_SECRET_ARN
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGION="${REGION:-us-east-1}"
CLUSTER_NAME="${CLUSTER_NAME:-awish-automation-prod}"

: "${VPC_ID:?must export VPC_ID}"
: "${VPC_CIDR:=10.42.0.0/16}"
: "${PRIVATE_SUBNET_IDS:?must export PRIVATE_SUBNET_IDS (comma-separated)}"
: "${PG_PASSWORD_SECRET_ARN:?must export PG_PASSWORD_SECRET_ARN}"
: "${REDIS_TOKEN_SECRET_ARN:?must export REDIS_TOKEN_SECRET_ARN}"

deploy_stack() {
  local name="$1" template="$2"; shift 2
  echo "▶ aws cloudformation deploy → ${name}"
  aws cloudformation deploy \
    --region "${REGION}" \
    --stack-name "${name}" \
    --template-file "${template}" \
    --capabilities CAPABILITY_NAMED_IAM \
    --no-fail-on-empty-changeset \
    --parameter-overrides "$@"
}

main() {
  command -v aws >/dev/null 2>&1 || { echo "❌ aws CLI required"; exit 1; }
  aws sts get-caller-identity >/dev/null

  # 1) networking / security groups
  deploy_stack "${CLUSTER_NAME}-network" "${SCRIPT_DIR}/network.cfn.yaml" \
    VpcId="${VPC_ID}" \
    VpcCidr="${VPC_CIDR}" \
    ClusterName="${CLUSTER_NAME}"

  local pg_sg redis_sg
  pg_sg=$(aws cloudformation list-exports --region "${REGION}" \
    --query "Exports[?Name=='${CLUSTER_NAME}-postgres-sg-id'].Value | [0]" --output text)
  redis_sg=$(aws cloudformation list-exports --region "${REGION}" \
    --query "Exports[?Name=='${CLUSTER_NAME}-redis-sg-id'].Value | [0]" --output text)

  # 2) Postgres
  deploy_stack "${CLUSTER_NAME}-postgres" "${SCRIPT_DIR}/rds-postgres.cfn.yaml" \
    ClusterName="${CLUSTER_NAME}" \
    PostgresSubnetIds="${PRIVATE_SUBNET_IDS}" \
    PostgresSecurityGroupId="${pg_sg}" \
    MasterPasswordSecretArn="${PG_PASSWORD_SECRET_ARN}"

  # 3) Redis
  deploy_stack "${CLUSTER_NAME}-redis" "${SCRIPT_DIR}/elasticache-redis.cfn.yaml" \
    ClusterName="${CLUSTER_NAME}" \
    RedisSubnetIds="${PRIVATE_SUBNET_IDS}" \
    RedisSecurityGroupId="${redis_sg}" \
    AuthTokenSecretArn="${REDIS_TOKEN_SECRET_ARN}"

  echo "✓ Phase 2 complete. Endpoints:"
  aws cloudformation list-exports --region "${REGION}" \
    --query "Exports[?contains(Name, '${CLUSTER_NAME}-postgres') || contains(Name, '${CLUSTER_NAME}-redis')]" \
    --output table
}

main "$@"
