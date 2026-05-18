/**
 * Phase 8 — CI/CD pipeline (structural).
 *
 * Validates that the GitHub Actions wiring, OIDC IAM role, and runbook
 * exist and meet the security/operational requirements that let Altan
 * push to main and get a deploy without managing AWS keys.
 */
import { describe, it, expect } from 'vitest'
import {
  exists, readText, readYaml, shellHardened
} from './helpers.js'

const CI = '.github/workflows/ci.yml'
const CD = '.github/workflows/cd.yml'
const RB = '.github/workflows/rollback.yml'
const OIDC = 'infra/phase8-cicd/github-oidc-role.cfn.yaml'
const RBAC = 'infra/phase8-cicd/rbac-cicd.yaml'
const SETUP = 'infra/phase8-cicd/setup.sh'
const BOOT_SH = 'infra/phase8-cicd/bootstrap-cicd.sh'
const BOOT_PS = 'infra/phase8-cicd/bootstrap-cicd.ps1'
const RUNBOOK = 'CICD.md'

describe('phase 8 — CI/CD scaffold present', () => {
  it.each([CI, CD, RB, OIDC, RBAC, SETUP, BOOT_SH, BOOT_PS, RUNBOOK])(
    'file exists: %s', (p) => {
      expect(exists(p), `${p} should exist`).toBe(true)
    }
  )
})

describe('phase 8 — CI workflow', () => {
  const wf = readYaml(CI)

  it('runs on push and pull_request', () => {
    // YAML key `on:` is parsed as boolean `true` in some libs; accept either.
    const trig = wf.on ?? wf[true]
    expect(trig).toBeTruthy()
    expect(trig.push).toBeTruthy()
    expect(trig.pull_request).toBeTruthy()
  })

  it('has unit + phase test jobs', () => {
    expect(wf.jobs.unit).toBeTruthy()
    expect(wf.jobs.phases).toBeTruthy()
    const unitRun = JSON.stringify(wf.jobs.unit.steps)
    expect(unitRun).toMatch(/npm (test|ci)/)
    const phaseRun = JSON.stringify(wf.jobs.phases.steps)
    expect(phaseRun).toMatch(/test:phases/)
  })

  it('uses pinned actions (no @main)', () => {
    const raw = readText(CI)
    expect(raw, 'never reference @main for third-party actions').not.toMatch(/uses:\s+[^\s]+@main/)
  })
})

describe('phase 8 — CD workflow', () => {
  const wf = readYaml(CD)
  const raw = readText(CD)

  it('only fires after CI success on main/production or manual dispatch', () => {
    const trig = wf.on ?? wf[true]
    expect(trig.workflow_run).toBeTruthy()
    expect(trig.workflow_run.workflows).toContain('ci')
    expect(trig.workflow_dispatch).toBeDefined()
  })

  it('requests id-token: write for OIDC', () => {
    expect(wf.permissions['id-token']).toBe('write')
  })

  it('gates on workflow_run conclusion=success', () => {
    expect(raw).toMatch(/workflow_run\.conclusion\s*==\s*'success'/)
  })

  it('uses configure-aws-credentials with role-to-assume (no static keys)', () => {
    expect(raw).toMatch(/aws-actions\/configure-aws-credentials@v\d/)
    expect(raw).toMatch(/role-to-assume:\s+\$\{\{\s*vars\.AWS_DEPLOY_ROLE_ARN/)
    expect(raw, 'never use AWS_ACCESS_KEY_ID in CD').not.toMatch(/AWS_ACCESS_KEY_ID/)
    expect(raw, 'never use AWS_SECRET_ACCESS_KEY in CD').not.toMatch(/AWS_SECRET_ACCESS_KEY/)
  })

  it('builds + pushes to ECR and rolls out openclaw deployment', () => {
    expect(raw).toMatch(/amazon-ecr-login@v\d/)
    expect(raw).toMatch(/docker\/build-push-action@v\d/)
    expect(raw).toMatch(/aws eks update-kubeconfig/)
    // kubectl set image uses line continuations (\), so match across whitespace
    expect(raw).toMatch(/kubectl[\s\S]+?set image[\s\S]+?deployment\/\$\{?DEPLOYMENT_NAME/)
    expect(raw).toMatch(/kubectl[\s\S]+?rollout status/)
  })

  it('has smoke test and auto-rollback on failure', () => {
    expect(raw).toMatch(/Smoke test/i)
    expect(raw).toMatch(/if:\s+failure\(\)/)
    expect(raw).toMatch(/Auto-rollback/i)
  })

  it('restricts deploy job to main/production via guard step', () => {
    // GitHub Free private repos have no Environment protection rules — security
    // comes from the OIDC trust policy (refs scoped) + repo collaborator list.
    expect(raw).toMatch(/refs\/heads\/main|head_branch\s*==\s*'main'/)
  })

  it('uses pinned actions (no @main)', () => {
    expect(raw).not.toMatch(/uses:\s+[^\s]+@main/)
  })
})

describe('phase 8 — rollback workflow', () => {
  const wf = readYaml(RB)
  const raw = readText(RB)

  it('is manual-only with a confirm gate', () => {
    const trig = wf.on ?? wf[true]
    expect(trig.workflow_dispatch).toBeTruthy()
    expect(trig.push).toBeFalsy()
    expect(raw).toMatch(/inputs\.confirm\s*==\s*'ROLLBACK'/)
  })

  it('requires id-token: write and uses OIDC role', () => {
    expect(wf.permissions['id-token']).toBe('write')
    expect(raw).toMatch(/vars\.AWS_DEPLOY_ROLE_ARN/)
  })

  it('supports both "previous" and explicit image tag', () => {
    expect(raw).toMatch(/rollout undo/)
    expect(raw).toMatch(/set image/)
  })
})

describe('phase 8 — OIDC IAM role (CloudFormation)', () => {
  const tpl = readYaml(OIDC)

  it('declares a deploy role', () => {
    expect(tpl.Resources.GitHubActionsDeployRole).toBeTruthy()
    expect(tpl.Resources.GitHubActionsDeployRole.Type).toBe('AWS::IAM::Role')
  })

  it('federated trust is GitHub Actions OIDC, audience sts.amazonaws.com', () => {
    const raw = readText(OIDC)
    expect(raw).toMatch(/token\.actions\.githubusercontent\.com/)
    expect(raw).toMatch(/sts\.amazonaws\.com/)
  })

  it('restricts subs to main + production refs (no wildcards)', () => {
    const raw = readText(OIDC)
    expect(raw).toMatch(/refs\/heads\/main/)
    expect(raw).toMatch(/refs\/heads\/production/)
    // No wildcards in the federated sub claim (the only line that matters).
    expect(raw).not.toMatch(/:sub:\s*['"]?\*/)
    expect(raw).not.toMatch(/sub:\s*-\s*['"]?\*/)
  })

  it('grants only ECR push + EKS describe (least privilege)', () => {
    const raw = readText(OIDC)
    expect(raw).toMatch(/ecr:PutImage/)
    expect(raw).toMatch(/ecr:GetAuthorizationToken/)
    expect(raw).toMatch(/eks:DescribeCluster/)
    expect(raw, 'never iam:* on CI role').not.toMatch(/iam:\*/)
    expect(raw, 'never *:* on CI role').not.toMatch(/Action:\s*"?\*"?/)
  })

  it('outputs the DeployRoleArn for the GitHub repo variable', () => {
    expect(tpl.Outputs?.DeployRoleArn).toBeTruthy()
  })
})

describe('phase 8 — k8s RBAC for CICD group', () => {
  const raw = readText(RBAC)

  it('binds to the awish:deployers group, not cluster-admin', () => {
    expect(raw).toMatch(/awish:deployers/)
    expect(raw, 'never grant cluster-admin to CICD').not.toMatch(/cluster-admin/)
  })

  it('scoped to awish-prod namespace only', () => {
    expect(raw).toMatch(/namespace:\s+awish-prod/)
    expect(raw, 'use namespaced Role not ClusterRole').not.toMatch(/^kind:\s+ClusterRole/m)
  })

  it('cannot read secrets', () => {
    expect(raw, 'CICD must never read secrets').not.toMatch(/resources:\s*\[[^\]]*secrets/)
  })
})

describe('phase 8 — setup script', () => {
  const raw = readText(SETUP)

  it('is hardened bash', () => {
    expect(shellHardened(raw)).toBe(true)
  })

  it('creates OIDC provider, deploys CFN, binds aws-auth, prints repo vars', () => {
    expect(raw).toMatch(/create-open-id-connect-provider/)
    expect(raw).toMatch(/cloudformation deploy/)
    expect(raw).toMatch(/eksctl create iamidentitymapping/)
    expect(raw).toMatch(/AWS_DEPLOY_ROLE_ARN/)
  })
})

describe('phase 8 — runbook', () => {
  const md = readText(RUNBOOK)

  it('documents the one-time setup, normal flow, and rollback', () => {
    expect(md).toMatch(/one[- ]time setup/i)
    expect(md).toMatch(/rollback/i)
    expect(md).toMatch(/AWS_DEPLOY_ROLE_ARN/)
    expect(md).toMatch(/ECR_REPOSITORY/)
    expect(md).toMatch(/EKS_CLUSTER_NAME/)
  })

  it('mentions Altan as the production approver', () => {
    expect(md.toLowerCase()).toMatch(/altan/)
  })
})

describe('phase 8 — bootstrap bot (zero-touch automation)', () => {
  const sh = readText(BOOT_SH)
  const ps = readText(BOOT_PS)

  it('bash version is hardened with set -euo pipefail', () => {
    expect(sh).toMatch(/set\s+-euo\s+pipefail/)
  })

  it('powershell version uses strict error handling', () => {
    expect(ps).toMatch(/\$ErrorActionPreference\s*=\s*"Stop"/)
  })

  it.each([
    ['create the OIDC provider',              /create-open-id-connect-provider/],
    ['deploy the CFN role stack',             /cloudformation deploy/],
    ['read the DeployRoleArn output',         /DeployRoleArn/],
    ['create the EKS iamidentitymapping',     /eksctl create iamidentitymapping/],
    ['apply the namespaced RBAC',             /kubectl apply -f[^\n]*rbac-cicd\.yaml/],
    ['set GitHub Variables via gh',           /gh variable set/],
    ['create the production environment',     /environments\/production/],
    ['set deployment branch policies',        /deployment-branch-policies/],
    ['configure branch protection',           /branches\/[^"\s]+\/protection/],
  ])('bash bot can %s', (_label, rx) => {
    expect(sh).toMatch(rx)
  })

  it.each([
    ['create the OIDC provider',              /create-open-id-connect-provider/],
    ['deploy the CFN role stack',             /cloudformation deploy/],
    ['read the DeployRoleArn output',         /DeployRoleArn/],
    ['create the EKS iamidentitymapping',     /eksctl create iamidentitymapping/],
    ['apply the namespaced RBAC',             /kubectl apply -f\s+\$\w+/],
    ['set GitHub Variables via gh',           /gh variable set/],
    ['create the production environment',     /environments\/production/],
    ['configure branch protection',           /branches\/\$?[^"\s]+\/protection/],
  ])('powershell bot can %s', (_label, rx) => {
    expect(ps).toMatch(rx)
  })

  it('bash bot sets all 8 required GitHub Variables', () => {
    const required = [
      'AWS_DEPLOY_ROLE_ARN', 'AWS_REGION', 'AWS_ACCOUNT_ID',
      'ECR_REPOSITORY', 'EKS_CLUSTER_NAME', 'EKS_NAMESPACE',
      'DEPLOYMENT_NAME', 'HEALTHCHECK_URL'
    ]
    for (const v of required) {
      expect(sh, `bash bot must set ${v}`).toMatch(new RegExp(`set_var\\s+${v}\\b`))
    }
  })

  it('powershell bot sets all 8 required GitHub Variables', () => {
    const required = [
      'AWS_DEPLOY_ROLE_ARN', 'AWS_REGION', 'AWS_ACCOUNT_ID',
      'ECR_REPOSITORY', 'EKS_CLUSTER_NAME', 'EKS_NAMESPACE',
      'DEPLOYMENT_NAME', 'HEALTHCHECK_URL'
    ]
    for (const v of required) {
      expect(ps, `ps bot must declare ${v}`).toMatch(new RegExp(`\\b${v}\\b`))
    }
  })

  it('bots are idempotent (re-runnable without breaking)', () => {
    // bash: uses "already present" guard for OIDC, mapping; --no-fail-on-empty-changeset for CFN
    expect(sh).toMatch(/no-fail-on-empty-changeset/)
    expect(sh).toMatch(/already present/)
    expect(ps).toMatch(/no-fail-on-empty-changeset/)
    expect(ps).toMatch(/already present/)
  })

  it('bots never embed long-lived AWS keys', () => {
    expect(sh).not.toMatch(/AWS_ACCESS_KEY_ID\s*=/)
    expect(sh).not.toMatch(/AWS_SECRET_ACCESS_KEY\s*=/)
    expect(ps).not.toMatch(/AWS_ACCESS_KEY_ID\s*=/)
    expect(ps).not.toMatch(/AWS_SECRET_ACCESS_KEY\s*=/)
  })
})
