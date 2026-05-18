# CI/CD runbook — `awish-composio-secureclaw-v2`

This document is the operator's handbook for the GitHub Actions pipeline that
ships changes from `main` to the `awish-automation-prod` EKS cluster.

**Owner:** Altan (production approver and primary maintainer).
**Audience:** Altan + any future maintainer with `Admin` access to the repo.

---

## Architecture (TL;DR)

```
 push to main ─▶ ci.yml (unit + phases + docker build) ─▶ ✅
                                                          │
                                          (workflow_run completed=success)
                                                          ▼
                                                   cd.yml (production env)
                                                          │
        OIDC ──▶ assume AWS_DEPLOY_ROLE_ARN ──▶ ecr push  │
                                                          │
        kubectl set image openclaw ──▶ rollout status ────┤
                                                          │
        smoke test https://api.awish.ai/health ───────────┤
                                                          │
        on any failure ──▶ rollback to previous image     │
                                                          ▼
                                                     green pod live
```

No long-lived AWS keys. All AWS access happens through GitHub's OIDC token
which is exchanged for short-lived STS credentials scoped to the deploy role.

---

## One-time setup (run once by Altan)

> **TL;DR** — login to AWS + GitHub once, then run the bot. Two commands.
> The bot does everything else (IAM, CFN, EKS aws-auth, RBAC, GitHub Variables,
> production Environment, required reviewer, branch protection). Idempotent —
> safe to re-run.

### Prerequisites (install once)

- AWS CLI v2, GitHub CLI (`gh`), `kubectl`, `eksctl` on PATH.
- AWS credentials with admin on account `132334511886`.
- `gh auth login` as a GitHub user that is **admin** on
  `Awishai/awish-composio-secureclaw-v2`.

### Run the bot

**Windows (PowerShell):**
```powershell
aws sso login                    # or `aws configure` once
gh auth login                    # once

cd infra/phase8-cicd
.\bootstrap-cicd.ps1
```

**Linux / macOS:**
```bash
aws sso login
gh auth login

cd infra/phase8-cicd
chmod +x bootstrap-cicd.sh
./bootstrap-cicd.sh
```

That's it. The bot:

1. Verifies prerequisites + AWS/GitHub auth.
2. Creates the GitHub OIDC provider in IAM (skipped if present).
3. Deploys `github-awish-composio-secureclaw-v2-oidc` CFN stack →
   IAM role with least-privilege ECR + EKS-describe permissions.
4. Maps the role into the EKS cluster (`eksctl create iamidentitymapping`).
5. Applies the namespaced kubectl RBAC (`cicd-deployer` Role + RoleBinding).
6. Sets **all 8** GitHub repository Variables via `gh variable set`.
7. Creates the `production` GitHub Environment with **you as the required
   reviewer** (or anyone you pass with `-ApproverGitHubLogin <login>`).
8. Restricts that Environment to the `main` and `production` branches.
9. Configures branch protection on `main` (CI checks required, no force push).
10. Prints a one-page status report.

**Re-runnable.** If you change anything (move regions, rotate the role,
swap the approver), just run it again — every step is idempotent.

### Useful flags

```powershell
# Preview everything, change nothing in AWS/GitHub
.\bootstrap-cicd.ps1 -DryRun

# Run before Phase 1 cluster exists — skips EKS aws-auth/RBAC
.\bootstrap-cicd.ps1 -SkipClusterBinding

# Different approver
.\bootstrap-cicd.ps1 -ApproverGitHubLogin altan

# Different repo / region
.\bootstrap-cicd.ps1 -GitHubOrg Awishai -RepoName some-other-repo -Region eu-west-1
```

```bash
DRY_RUN=1 ./bootstrap-cicd.sh                # nope, the bash bot uses env vars:
SKIP_CLUSTER_BINDING=1 ./bootstrap-cicd.sh
APPROVER=altan ./bootstrap-cicd.sh
GITHUB_ORG=Awishai REPO_NAME=foo ./bootstrap-cicd.sh
```

### Verify

After the bot finishes, sanity-check via `gh`:

```bash
gh variable list --repo Awishai/awish-composio-secureclaw-v2
gh api repos/Awishai/awish-composio-secureclaw-v2/environments/production --jq .
```

You should see all 8 variables and one reviewer on the environment.

---

## Manual setup (only if the bot is unavailable)

Go to `https://github.com/Awishai/awish-composio-secureclaw-v2/settings`.

**Settings → Secrets and variables → Actions → Variables tab**, add:

| Variable | Value (example) |
|---|---|
| `AWS_DEPLOY_ROLE_ARN` | `arn:aws:iam::132334511886:role/github-awish-composio-secureclaw-v2-deploy` |
| `AWS_REGION` | `us-east-1` |
| `AWS_ACCOUNT_ID` | `132334511886` |
| `ECR_REPOSITORY` | `awish-composio-secureclaw` |
| `EKS_CLUSTER_NAME` | `awish-automation-prod` |
| `EKS_NAMESPACE` | `awish-prod` |
| `DEPLOYMENT_NAME` | `openclaw` |
| `HEALTHCHECK_URL` | `https://api.awish.ai/health` |

> These are **Variables**, not Secrets — they're not sensitive. The only
> secret here is the OIDC trust relationship, which lives in IAM.

**Settings → Environments → New environment → `production`:**

- **Required reviewers:** add `Altan` (or a small group).
- **Wait timer:** 0 (or longer if you want a cooldown).
- **Deployment branches:** Selected branches → `main`, `production`.

**Settings → Branches → Branch protection rule for `main`:**

- Require pull request before merging.
- Require status checks to pass before merging:
  - `unit`
  - `phases`
  - `docker-build` (optional)
- Require branches to be up to date.
- Restrict who can push: maintainers only.

### Step 3 — Verify

Trigger a no-op CI run by pushing a trivial change to a branch and opening
a PR to `main`. Confirm:

- `ci.yml` runs to green.
- After merge, `cd.yml` is queued and waits for Altan's approval (because of
  the `production` environment gate).
- After approval, the image lands in ECR and a new pod rolls out.
- `https://api.awish.ai/health` returns 200.

---

## Normal flow (everyday usage by Altan)

1. Branch from `main`, commit, open PR.
2. CI runs unit + phase tests + a no-push Docker build. PR can be merged
   only after all three are green.
3. After merge to `main`, CD waits in the **production** environment for
   Altan's one-click approval.
4. Click "Review deployments" → "Approve and deploy".
5. CD builds the image, tags it with the commit SHA, pushes to ECR, updates
   the `openclaw` deployment, watches the rollout, then runs a smoke test
   against `/health`.
6. The "Deployment summary" tab shows the new image SHA and outcome.

If the rollout fails or the smoke test errors, CD automatically calls
`kubectl set image …PREVIOUS_IMAGE…` and waits for the rollback to settle.
The pipeline run is marked failed and Altan gets a notification.

---

## Rollback

### Automatic

Already wired — failure of `rollout status` or `Smoke test` in `cd.yml`
triggers the `Auto-rollback on failure` step.

### Manual

Use this when a deploy was technically successful but behaves badly in
production.

1. Go to **Actions → rollback → Run workflow**.
2. Branch: `main`.
3. `image_tag`:
   - `previous` → kubectl `rollout undo` (go one revision back).
   - `<commit-sha>` → roll forward to a specific ECR tag.
4. `confirm`: type `ROLLBACK` (required, prevents accidental triggers).
5. Approve in the `production` environment.

You can also do an in-cluster rollback without GitHub:

```bash
aws eks update-kubeconfig --name awish-automation-prod --region us-east-1
kubectl -n awish-prod rollout history deployment/openclaw
kubectl -n awish-prod rollout undo deployment/openclaw --to-revision=N
```

---

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Error: Could not assume role with OIDC` | repo variable `AWS_DEPLOY_ROLE_ARN` missing or wrong | re-run `setup.sh`, copy the printed ARN into repo Variables |
| `error: Unauthorized` from kubectl | aws-auth mapping missing | `eksctl get iamidentitymapping --cluster awish-automation-prod`; re-run `setup.sh` |
| CD doesn't trigger after CI | branch isn't `main`/`production`, or CI failed | check the `guard` job in `cd.yml` and the CI conclusion |
| Smoke test fails on first deploy | `HEALTHCHECK_URL` wrong or DNS not yet pointed | temporarily set it to the LB hostname, fix in Phase 4 |
| `ImagePullBackOff` in pod | ECR repo policy or wrong tag | `kubectl describe pod` and check the image ref |

---

## Security notes

- The deploy role's trust policy hard-codes the repo owner, repo name, and
  branch list. Even an attacker with another GitHub repo on the same account
  cannot assume it.
- The role has **no** `iam:*`, **no** `s3:*`, **no** `secretsmanager:*`,
  **no** `*` on Action or Resource.
- In the cluster the role lands in a namespaced Role bound to `awish-prod`
  with read on pods/events and patch on deployments. **It cannot read
  secrets and cannot mutate RBAC.**
- All deploys go through the `production` GitHub Environment which requires
  Altan's manual approval.
- Image tags are immutable (`commit SHA`). The `latest` tag is a convenience
  pointer; rollbacks use the SHA tag, never `latest`.
- ECR scan-on-push and image immutability are configured on the repository.

---

## File map

```
.github/workflows/
  ci.yml         # tests on every push / PR
  cd.yml         # build + push + rollout on main, gated by production env
  rollback.yml   # manual rollback, confirm=ROLLBACK required

infra/phase8-cicd/
  github-oidc-role.cfn.yaml   # CloudFormation: OIDC trust + deploy role
  rbac-cicd.yaml              # namespaced k8s Role + RoleBinding
  bootstrap-cicd.ps1          # ★ THE BOT (Windows) — one-shot zero-touch setup
  bootstrap-cicd.sh           # ★ THE BOT (Linux/macOS) — same behaviour
  setup.sh                    # legacy/manual bootstrap (kept for reference)

tests/phases/phase8.cicd.test.js  # 33 structural assertions for everything above
```
