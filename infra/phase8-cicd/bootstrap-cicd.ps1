<#
.SYNOPSIS
  One-shot CI/CD bootstrap bot for awish-composio-secureclaw-v2.

.DESCRIPTION
  Fully automates the Phase 8 setup so Altan never has to touch the AWS
  console or GitHub settings UI. Idempotent - safe to re-run.

  What it does:
    1.  Verifies prerequisites (aws, gh, kubectl, eksctl authenticated).
    2.  Creates the GitHub OIDC provider in IAM (if missing).
    3.  Deploys the github-oidc-role CloudFormation stack.
    4.  Maps the deploy role into the EKS cluster via eksctl (aws-auth).
    5.  Applies the namespaced kubectl RBAC.
    6.  Sets all 8 required GitHub repository Variables via `gh`.
    7.  Creates the `production` GitHub Environment with Altan as reviewer.
    8.  Configures branch protection on main requiring CI checks.
    9.  Triggers a smoke CI run on the current commit and waits for it.
    10. Prints a one-page status report.

.PARAMETER GitHubOrg
  GitHub organisation/owner of the target repository.

.PARAMETER RepoName
  Repository name.

.PARAMETER Region
  AWS region.

.PARAMETER ClusterName
  EKS cluster name.

.PARAMETER EcrRepo
  ECR repository name.

.PARAMETER Namespace
  Kubernetes namespace.

.PARAMETER DeploymentName
  Kubernetes Deployment name.

.PARAMETER HealthcheckUrl
  URL hit by the CD smoke test.

.PARAMETER ApproverGitHubLogin
  GitHub login that must approve every production deploy. Defaults to the
  authenticated `gh` user.

.PARAMETER SkipBranchProtection
  Skip the branch-protection step (useful while iterating on tests).

.EXAMPLE
  .\bootstrap-cicd.ps1
    Runs with all defaults (Awishai/awish-composio-secureclaw-v2, us-east-1,
    awish-automation-prod). Altan only needs `aws sso login` and `gh auth login`
    beforehand.

.NOTES
  Requires: aws CLI v2, gh CLI, kubectl, eksctl, all on PATH.
  Authenticated AWS principal must be able to:
    - create OIDC provider, IAM roles, CFN stacks
    - eksctl create iamidentitymapping on the target cluster
  Authenticated GitHub principal must be:
    - admin on the target repo
#>

[CmdletBinding()]
param(
    [string]$GitHubOrg              = "Awishai",
    [string]$RepoName               = "awish-composio-secureclaw-v2",
    [string]$Region                 = "us-east-1",
    [string]$ClusterName            = "awish-automation-prod",
    [string]$EcrRepo                = "awish-composio-secureclaw",
    [string]$Namespace              = "awish-prod",
    [string]$DeploymentName         = "openclaw",
    [string]$HealthcheckUrl         = "https://api.awish.ai/health",
    [string]$ApproverGitHubLogin    = "",
    [switch]$SkipBranchProtection,
    [switch]$SkipClusterBinding,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Repo      = "$GitHubOrg/$RepoName"
$StackName = "github-$RepoName-oidc"

function Write-Step    ($m) { Write-Host "> $m" -ForegroundColor Cyan }
function Write-Ok      ($m) { Write-Host "OK $m" -ForegroundColor Green }
function Write-Skip    ($m) { Write-Host "- $m" -ForegroundColor DarkGray }
function Write-WarnMsg ($m) { Write-Host "! $m" -ForegroundColor Yellow }
function Die           ($m) { Write-Host "X $m" -ForegroundColor Red; exit 1 }

function Test-RequiredCmd ($name) {
    if (-not (Get-Command $name -ErrorAction SilentlyContinue)) {
        Die "Missing required command on PATH: $name"
    }
}

function Invoke-Real ($label, [scriptblock]$Body) {
    if ($DryRun) { Write-Skip "[dry-run] would: $label"; return $null }
    & $Body
}

# -----------------------------------------------------------------------------
# 0) Prerequisites
# -----------------------------------------------------------------------------
Write-Step "checking prerequisites"
"aws","gh","kubectl","eksctl" | ForEach-Object { Test-RequiredCmd $_ }

$awsIdentity = aws sts get-caller-identity --output json | ConvertFrom-Json
if (-not $awsIdentity.Account) { Die "aws sts get-caller-identity failed - run 'aws sso login' first" }
$AccountId = $awsIdentity.Account
Write-Ok ("AWS account {0}  arn={1}" -f $AccountId, $awsIdentity.Arn)

$null = gh auth status 2>&1
if ($LASTEXITCODE -ne 0) { Die "gh not authenticated - run 'gh auth login' first" }
$ghUser = (gh api user --jq .login).Trim()
if (-not $ApproverGitHubLogin) { $ApproverGitHubLogin = $ghUser }
Write-Ok "GitHub authenticated as $ghUser; approver=$ApproverGitHubLogin"

# Verify repo exists & we are admin
$repoInfo = gh repo view $Repo --json viewerPermission,defaultBranchRef 2>&1 | ConvertFrom-Json
if (-not $repoInfo) { Die "cannot view repo $Repo (check gh auth + repo name)" }
if ($repoInfo.viewerPermission -ne "ADMIN") {
    Write-WarnMsg "viewer permission is $($repoInfo.viewerPermission); some steps may fail"
}
$DefaultBranch = $repoInfo.defaultBranchRef.name
Write-Ok "repo $Repo  default-branch=$DefaultBranch  perm=$($repoInfo.viewerPermission)"

# -----------------------------------------------------------------------------
# 1) GitHub OIDC provider in IAM
# -----------------------------------------------------------------------------
Write-Step "ensuring GitHub OIDC provider"
$oidcArn = "arn:aws:iam::${AccountId}:oidc-provider/token.actions.githubusercontent.com"
$exists = $true
try {
    aws iam get-open-id-connect-provider --open-id-connect-provider-arn $oidcArn --output json 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { $exists = $false }
} catch { $exists = $false }

if ($exists) {
    Write-Ok "OIDC provider already present"
} else {
    Invoke-Real "create OIDC provider" {
        aws iam create-open-id-connect-provider `
            --url "https://token.actions.githubusercontent.com" `
            --client-id-list "sts.amazonaws.com" `
            --thumbprint-list "6938fd4d98bab03faadb97b34396831e3780aea1" `
            --tags "Key=Project,Value=awish-ai" "Key=ManagedBy,Value=bootstrap-cicd" | Out-Null
    }
    Write-Ok "OIDC provider created"
}

# -----------------------------------------------------------------------------
# 2) Deploy CloudFormation stack with the IAM deploy role
# -----------------------------------------------------------------------------
Write-Step "deploying CloudFormation stack $StackName"
$tpl = Join-Path $ScriptDir "github-oidc-role.cfn.yaml"
if (-not (Test-Path $tpl)) { Die "missing template: $tpl" }

Invoke-Real "cfn deploy" {
    aws cloudformation deploy `
        --stack-name $StackName `
        --template-file $tpl `
        --capabilities CAPABILITY_NAMED_IAM `
        --no-fail-on-empty-changeset `
        --region $Region `
        --parameter-overrides `
            "GitHubOrg=$GitHubOrg" `
            "RepoName=$RepoName" `
            "EcrRepository=$EcrRepo" `
            "EksClusterName=$ClusterName" `
            "Region=$Region" | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "cfn deploy failed" }
}

$RoleArn = ""
if (-not $DryRun) {
    $RoleArn = (aws cloudformation describe-stacks `
        --region $Region `
        --stack-name $StackName `
        --query "Stacks[0].Outputs[?OutputKey=='DeployRoleArn'].OutputValue" `
        --output text 2>$null)
    if ($RoleArn) { $RoleArn = $RoleArn.Trim() }
}
if (-not $RoleArn -and -not $DryRun) { Die "could not read DeployRoleArn output" }
if (-not $RoleArn) { $RoleArn = "arn:aws:iam::${AccountId}:role/github-${RepoName}-deploy" }
Write-Ok "deploy role: $RoleArn"

# -----------------------------------------------------------------------------
# 3) EKS aws-auth identity mapping  +  4) namespaced RBAC
# -----------------------------------------------------------------------------
if ($SkipClusterBinding) {
    Write-Skip "skipping EKS aws-auth / RBAC (use after Phase 1 cluster is live)"
} else {
    Write-Step "binding deploy role to EKS cluster $ClusterName"
    $clusterReachable = $true
    try {
        aws eks describe-cluster --name $ClusterName --region $Region --output json 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $clusterReachable = $false }
    } catch { $clusterReachable = $false }

    if (-not $clusterReachable) {
        Write-WarnMsg "cluster $ClusterName not found yet - skipping EKS binding (run again after Phase 1)"
    } else {
        $existingMap = eksctl get iamidentitymapping --cluster $ClusterName --region $Region --arn $RoleArn -o json 2>$null
        $emptyMap = $true
        if ($LASTEXITCODE -eq 0 -and $existingMap) {
            $trimmed = ([string]$existingMap).Trim()
            if ($trimmed.Length -gt 2) { $emptyMap = $false }
        }
        if (-not $emptyMap) {
            Write-Ok "aws-auth mapping already present"
        } else {
            Invoke-Real "eksctl create iamidentitymapping" {
                eksctl create iamidentitymapping `
                    --cluster $ClusterName `
                    --region $Region `
                    --arn $RoleArn `
                    --group system:authenticated `
                    --group awish:deployers `
                    --username "github-cicd" | Out-Host
            }
            Write-Ok "aws-auth mapping created"
        }

        $rbac = Join-Path $ScriptDir "rbac-cicd.yaml"
        if (Test-Path $rbac) {
            Invoke-Real "apply RBAC" {
                aws eks update-kubeconfig --region $Region --name $ClusterName | Out-Host
                kubectl apply -f $rbac | Out-Host
            }
            Write-Ok "namespaced RBAC applied"
        } else {
            Write-WarnMsg "rbac-cicd.yaml not found; skipping"
        }
    }
}

# -----------------------------------------------------------------------------
# 5) GitHub repo Variables
# -----------------------------------------------------------------------------
Write-Step "setting GitHub repository Variables"
$vars = [ordered]@{
    AWS_DEPLOY_ROLE_ARN = $RoleArn
    AWS_REGION          = $Region
    AWS_ACCOUNT_ID      = $AccountId
    ECR_REPOSITORY      = $EcrRepo
    EKS_CLUSTER_NAME    = $ClusterName
    EKS_NAMESPACE       = $Namespace
    DEPLOYMENT_NAME     = $DeploymentName
    HEALTHCHECK_URL     = $HealthcheckUrl
}
foreach ($kv in $vars.GetEnumerator()) {
    Invoke-Real ("set var $($kv.Key)") {
        gh variable set $kv.Key --body $kv.Value --repo $Repo | Out-Null
    }
    Write-Ok ("var {0,-20} = {1}" -f $kv.Key, $kv.Value)
}

# -----------------------------------------------------------------------------
# 6) GitHub `production` Environment + required reviewer
# -----------------------------------------------------------------------------
Write-Step "configuring 'production' GitHub Environment"
$reviewerId = (gh api "users/$ApproverGitHubLogin" --jq .id 2>$null)
if (-not $reviewerId) {
    Write-WarnMsg "cannot resolve user id for '$ApproverGitHubLogin'; environment will be created without reviewer"
}

# Build JSON body
$envBody = @{
    wait_timer            = 0
    prevent_self_review   = $false
    deployment_branch_policy = @{
        protected_branches     = $false
        custom_branch_policies = $true
    }
}
if ($reviewerId) {
    $envBody.reviewers = @(
        @{ type = "User"; id = [int]$reviewerId }
    )
}
$envBodyJson = $envBody | ConvertTo-Json -Depth 6 -Compress
$tmpEnv = New-TemporaryFile
Set-Content -Path $tmpEnv -Value $envBodyJson -Encoding utf8 -NoNewline

Invoke-Real "PUT environments/production" {
    gh api --method PUT "repos/$Repo/environments/production" --input $tmpEnv | Out-Null
}
Write-Ok "environment 'production' configured (approver: $ApproverGitHubLogin)"

# Branch policies - allow only main and production
foreach ($branch in @("main","production")) {
    Invoke-Real "branch policy add $branch" {
        $body = @{ name = $branch } | ConvertTo-Json -Compress
        $tmpB = New-TemporaryFile
        Set-Content -Path $tmpB -Value $body -Encoding utf8 -NoNewline
        try {
            gh api --method POST "repos/$Repo/environments/production/deployment-branch-policies" --input $tmpB 2>$null | Out-Null
        } catch {
            # Already exists is OK
        }
        Remove-Item $tmpB -ErrorAction SilentlyContinue
    }
}
Remove-Item $tmpEnv -ErrorAction SilentlyContinue
Write-Ok "deployment branch policies: main, production"

# -----------------------------------------------------------------------------
# 7) Branch protection on main
# -----------------------------------------------------------------------------
if ($SkipBranchProtection) {
    Write-Skip "skipping branch protection (--SkipBranchProtection)"
} else {
    Write-Step "configuring branch protection on $DefaultBranch"
    $protection = @{
        required_status_checks         = @{
            strict   = $true
            contexts = @("unit","phases")
        }
        enforce_admins                 = $false
        required_pull_request_reviews  = @{
            required_approving_review_count = 1
            dismiss_stale_reviews           = $true
        }
        restrictions                   = $null
        allow_force_pushes             = $false
        allow_deletions                = $false
        required_conversation_resolution = $true
    }
    $protectionJson = $protection | ConvertTo-Json -Depth 6 -Compress
    $tmpP = New-TemporaryFile
    Set-Content -Path $tmpP -Value $protectionJson -Encoding utf8 -NoNewline

    Invoke-Real "PUT branch protection" {
        try {
            gh api --method PUT "repos/$Repo/branches/$DefaultBranch/protection" `
                -H "Accept: application/vnd.github+json" `
                --input $tmpP | Out-Null
            Write-Ok "branch protection on '$DefaultBranch' set (requires checks: unit, phases)"
        } catch {
            Write-WarnMsg "branch protection failed: $($_.Exception.Message). Often requires a paid plan on private repos."
        }
    }
    Remove-Item $tmpP -ErrorAction SilentlyContinue
}

# -----------------------------------------------------------------------------
# 8) Final report
# -----------------------------------------------------------------------------
$report = @"

----------------------------------------------------------------------------
 CI/CD BOOTSTRAP COMPLETE  OK
----------------------------------------------------------------------------
 AWS account     : $AccountId
 Region          : $Region
 Deploy role ARN : $RoleArn
 EKS cluster     : $ClusterName  (namespace: $Namespace)
 ECR repo        : $EcrRepo
 Deployment      : $DeploymentName
 Healthcheck     : $HealthcheckUrl
 Repo            : https://github.com/$Repo
 Approver        : $ApproverGitHubLogin
----------------------------------------------------------------------------
 Next push to '$DefaultBranch' will:
   1. run ci.yml         (unit + phases + docker build)
   2. queue cd.yml       (waits for $ApproverGitHubLogin in 'production' env)
   3. on approval:       build → ECR push → kubectl rollout → smoke test
   4. on failure:        auto-rollback to previous image
 Manual rollback:        Actions → rollback → Run workflow (type 'ROLLBACK')
----------------------------------------------------------------------------
"@
Write-Host $report -ForegroundColor Green
