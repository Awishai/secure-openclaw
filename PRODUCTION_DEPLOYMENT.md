# Production Deployment Runbook — awish-composio-secureclaw

> Step-by-step procedure to roll the openclaw gateway onto the new dedicated
> production cluster `awish-automation-prod`. Every step has an automated
> validation. Do not skip the gates.

## Prerequisites

| Tool      | Min version | Verify                          |
|-----------|-------------|---------------------------------|
| `aws`     | 2.15        | `aws --version`                 |
| `eksctl`  | 0.190       | `eksctl version`                |
| `kubectl` | 1.32        | `kubectl version --client`      |
| `helm`    | 3.14        | `helm version --short`          |

AWS account: `132334511886`. Region: `us-east-1`. Caller identity must have
permissions for: EKS, IAM, EC2, RDS, ElastiCache, Route53, ACM, ALB, KMS,
SecretsManager, CloudFormation, CloudWatch.

## 0. Local verification

```powershell
cd awish-composio-secureclaw-v2
npm install
npm run test:all     # 80 tests must all be green
```

## 1. Phase 1 — Cluster

```bash
# Edit infra/phase1-cluster/cluster.yaml if needed
bash infra/phase1-cluster/bootstrap.sh
```

This provisions:
- VPC `10.42.0.0/16` across `us-east-1a/b/c`
- 3× m7i-flex.xlarge managed nodes (autoscale 2–6)
- IRSA roles for openclaw / external-secrets / ALB controller / EBS CSI / autoscaler
- AddOns: vpc-cni · coredns · kube-proxy · aws-ebs-csi-driver
- AWS Load Balancer Controller via Helm
- metrics-server

Re-run is safe (idempotent).

## 2. Phase 2 — Data

Create Secrets Manager entries:

```bash
aws secretsmanager create-secret --name awish/openclaw/prod-pg \
  --secret-string '{"username":"awishadmin","password":"<STRONG-PASS>"}'
aws secretsmanager create-secret --name awish/openclaw/prod-redis \
  --secret-string '{"authToken":"<STRONG-TOKEN-32+CHARS>"}'
```

Export discovery variables, then deploy:

```bash
export VPC_ID=$(aws eks describe-cluster --name awish-automation-prod \
  --query 'cluster.resourcesVpcConfig.vpcId' --output text)
export PRIVATE_SUBNET_IDS=$(aws ec2 describe-subnets \
  --filters "Name=vpc-id,Values=${VPC_ID}" "Name=tag:aws:cloudformation:logical-id,Values=*Private*" \
  --query 'Subnets[*].SubnetId' --output text | tr '\t' ',')
export PG_PASSWORD_SECRET_ARN=$(aws secretsmanager describe-secret \
  --secret-id awish/openclaw/prod-pg --query ARN --output text)
export REDIS_TOKEN_SECRET_ARN=$(aws secretsmanager describe-secret \
  --secret-id awish/openclaw/prod-redis --query ARN --output text)

bash infra/phase2-data/deploy.sh
```

Wait ~15 min for both stacks to reach `CREATE_COMPLETE`.

Populate the unified `awish/openclaw/prod` secret used by ExternalSecret:

```bash
PG_HOST=$(aws cloudformation list-exports \
  --query "Exports[?Name=='awish-automation-prod-postgres-endpoint'].Value | [0]" --output text)
REDIS_HOST=$(aws cloudformation list-exports \
  --query "Exports[?Name=='awish-automation-prod-redis-primary-endpoint'].Value | [0]" --output text)

aws secretsmanager create-secret --name awish/openclaw/prod --secret-string "$(jq -n \
  --arg pg "postgresql://awishadmin:<PASS>@${PG_HOST}:5432/openclaw?sslmode=require" \
  --arg redis "rediss://default:<TOKEN>@${REDIS_HOST}:6379" \
  --arg anthropic "$ANTHROPIC_API_KEY" --arg composio "$COMPOSIO_API_KEY" \
  --arg tg "$TELEGRAM_BOT_TOKEN" --arg brevo "$BREVO_API_KEY" --arg sender "$SMS_SENDER_NAME" \
  '{DATABASE_URL:$pg, REDIS_URL:$redis, ANTHROPIC_API_KEY:$anthropic, COMPOSIO_API_KEY:$composio,
    TELEGRAM_BOT_TOKEN:$tg, BREVO_API_KEY:$brevo, SMS_SENDER_NAME:$sender}')"
```

## 3. Phase 3 — k8s manifests

Install External Secrets Operator first (provides CRDs):

```bash
helm repo add external-secrets https://charts.external-secrets.io
helm install external-secrets external-secrets/external-secrets \
  -n external-secrets --create-namespace --wait
```

Replace placeholders in `infra/phase3-k8s/11-ingress-alb.yaml`:
- `<ACM_CERT_ARN>`  → ARN of the validated `*.awish.ai` ACM cert in us-east-1
- `<WAF_ACL_ARN>`   → ARN of `awish-waf` regional WebACL

Apply manifests:

```bash
kubectl apply -f infra/phase3-k8s/00-namespace.yaml
kubectl apply -f infra/phase3-k8s/01-storageclass-gp3.yaml
kubectl apply -f infra/phase3-k8s/02-serviceaccount-irsa.yaml
kubectl apply -f infra/phase3-k8s/04-configmap.yaml
kubectl apply -f infra/phase3-k8s/03-external-secrets.yaml   # creates the openclaw-secrets Secret
kubectl apply -f infra/phase3-k8s/05-pvc.yaml
kubectl apply -f infra/phase3-k8s/07-service.yaml
kubectl apply -f infra/phase3-k8s/06-deployment.yaml
kubectl apply -f infra/phase3-k8s/08-hpa.yaml
kubectl apply -f infra/phase3-k8s/09-pdb.yaml
kubectl apply -f infra/phase3-k8s/10-networkpolicy.yaml
kubectl apply -f infra/phase3-k8s/11-ingress-alb.yaml

kubectl -n awish-prod rollout status deploy/openclaw --timeout=5m
```

Capture the ALB DNS:

```bash
NEW_ALB_DNS=$(kubectl -n awish-prod get ingress openclaw \
  -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')
echo "$NEW_ALB_DNS"
```

## 4. Phase 4 — Traffic shift

Create Route53 health checks (one per ALB), capture their IDs, then:

```bash
export HOSTED_ZONE_ID=<your zone id>
export OLD_HC_ID=<...>
export NEW_HC_ID=<...>
export OLD_ALB_DNS=<old alb dns>
export NEW_ALB_DNS=<new alb dns>

bash infra/phase4-traffic/shift.sh 10     # canary
# observe for 1h, watch CloudWatch dashboards
bash infra/phase4-traffic/shift.sh 50     # half
# observe 2-4h
bash infra/phase4-traffic/shift.sh 100    # full cutover
```

If anything goes wrong: `bash infra/phase4-traffic/rollback.sh`.

## 5. Phase 5 — Observability

```bash
# CloudWatch alarms
aws cloudformation deploy --stack-name awish-automation-prod-alarms \
  --template-file infra/phase5-observability/cloudwatch-alarms.cfn.yaml \
  --capabilities CAPABILITY_NAMED_IAM \
  --parameter-overrides \
    LoadBalancerFullName="$(aws elbv2 describe-load-balancers --query "LoadBalancers[?DNSName=='${NEW_ALB_DNS}'].LoadBalancerArn" --output text | awk -F'loadbalancer/' '{print $2}')" \
    TargetGroupFullName="$(aws elbv2 describe-target-groups --load-balancer-arn ... )" \
    AlertTopicArn="arn:aws:sns:us-east-1:132334511886:awish-pagerduty"

# Prometheus rules
kubectl apply -f infra/phase5-observability/prometheus-rules.yaml -n monitoring

# Grafana dashboard
curl -X POST $GRAFANA_URL/api/dashboards/db \
  -H "Authorization: Bearer $GRAFANA_TOKEN" \
  -d @infra/phase5-observability/grafana-dashboard.json

# Fluent-bit
helm repo add fluent https://fluent.github.io/helm-charts
helm upgrade --install fluent-bit fluent/fluent-bit -n amazon-cloudwatch \
  --create-namespace -f infra/phase5-observability/fluent-bit-values.yaml
```

## 6. Phase 6 — Decommission (only after 24h of green SLO @ 100% traffic)

```bash
bash infra/phase6-decommission/backup-pvc.sh          # creates EBS snapshots
bash infra/phase6-decommission/preflight.sh           # must exit 0
bash infra/phase6-decommission/cleanup.sh --dry-run
bash infra/phase6-decommission/cleanup.sh --confirm I_AM_SURE
```

After 7 calendar days of zero issues, an operator may delete the old EKS
cluster manually. The ECR repository and EBS snapshots remain.

## Rollback decision tree

| Symptom                                  | Action                                       |
|------------------------------------------|----------------------------------------------|
| p95 latency > 3s for 5m on new cluster   | `phase4-traffic/rollback.sh`                 |
| 5xx > 5% sustained                        | `phase4-traffic/rollback.sh`                 |
| Pod CrashLoopBackOff after deploy        | `kubectl rollout undo deploy/openclaw -n awish-prod` |
| RDS write throughput collapse            | Scale up `db.t4g.medium → db.m6g.large`      |
| Redis OOM evictions                      | `cache.t4g.small → cache.t4g.medium`         |

## Cost guardrails

Expected monthly run-rate: **≈ $800** (RI/savings plan: **≈ $600**).
Set up an AWS Budget alert at $1000/mo for the `awish-automation-prod` tag.
