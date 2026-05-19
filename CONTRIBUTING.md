# Contributing — Push & Deploy Playbook

> **One-line summary:** `npm ci && npm run test:phases && npm test` must be green
> on your machine **before** every `git push origin main`. If you skip this, you
> will break production for everyone else.

This file is the short, human-friendly version. The full rulebook lives in
[`.github/copilot-instructions.md`](.github/copilot-instructions.md) and applies
to AI agents (Copilot, Claude, Cursor, etc.) working in this repo.

---

## 🟢 The Golden Path (use this every time)

```powershell
# 1. Sync first — never push on top of a stale branch
git fetch origin main
git pull --rebase origin main

# 2. Make your changes, then verify locally
npm ci --dry-run            # lock file is in sync?
npm run test:phases         # 7 files, 102 tests — should be green
npm test                    # unit tests should be green

# 3. Commit with a conventional message
git add <files>
git commit -m "feat(scope): short description"

# 4. Push
git push origin main
```

**If any step in #2 fails, fix it locally. Do NOT push to `main` and "let CI tell
you" — you're holding everyone else's deploys hostage.**

---

## 🔴 The Hall of Shame (real incidents — learn from them)

### 18 May 2026 — Three broken pushes in 8 minutes

A merge with `prefer local on conflicts` silently dropped these from
[`package.json`](package.json):

- `yaml` devDependency → all phase tests crashed with `Failed to load url yaml`
- `test:phases` npm script → CI failed with `Missing script: "test:phases"`
- `package-lock.json` went out of sync → `npm ci` refused to run

Three sequential pushes were needed to repair, none of which would have happened
if the pre-push checklist had been run once.

**Lesson:** When you merge anything that touches [`package.json`](package.json),
**always** run `npm install` (which updates the lock file) and `npm run test:phases`
locally before pushing.

---

## 🚦 What the pipeline does (so you can read its output)

```
git push main
       │
       ▼
┌─────────────────────────────────────────┐
│ ci.yml (.github/workflows/ci.yml)       │
│   1. unit tests                         │
│   2. phase tests (kubeconform schemas)  │
│   3. docker build (no push)             │
└─────────────────────────────────────────┘
       │  (only on green)
       ▼
┌─────────────────────────────────────────┐
│ cd.yml (.github/workflows/cd.yml)       │
│   1. assume OIDC role in AWS            │
│   2. build & push image to ECR (sha tag)│
│   3. kubectl set image (rolling update) │
│   4. smoke test https://api.awish.ai    │
│   5. auto-rollback if smoke fails       │
└─────────────────────────────────────────┘
```

**If CI is red, CD doesn't run. Production stays on the last green image.**
That's the safety net — don't rely on it as a workflow.

---

## 🛡️ Files you must NOT touch by hand

| File | Why |
|---|---|
| [`package-lock.json`](package-lock.json) | Regenerate with `npm install --package-lock-only`. Manual edits silently break `npm ci`. |
| [`infra/phase3-k8s/06-deployment.yaml`](infra/phase3-k8s/06-deployment.yaml) `image:` line | The CD pipeline owns this field via `kubectl set image`. Hand edits = drift. |
| [`infra/phase3-k8s/00-namespace.yaml`](infra/phase3-k8s/00-namespace.yaml) `name` | Changing the namespace requires re-creating every secret, PVC, and IRSA. |
| `aws-auth` ConfigMap in `kube-system` | Managed by `eksctl create iamidentitymapping`. Direct edits get overwritten. |

---

## 🧪 Local test commands

```powershell
npm test                    # unit tests only (~3s)
npm run test:phases         # phase tests (kubeconform + yaml structural) (~2s)
npm run test:coverage       # full coverage report
npm run test:watch          # vitest in watch mode
```

Both `test:phases` and `npm test` run in CI. If either is red locally, it will
be red in CI.

---

## 🚨 Production health checks (any time)

```powershell
# Is the app up?
curl https://api.awish.ai/health             # expect HTTP 200

# What image is currently live?
kubectl -n awish-prod describe pod -l app=openclaw | Select-String "Image:"

# Recent rollouts
kubectl -n awish-prod rollout history deployment/openclaw

# Most recent pipeline runs
gh run list --repo Awishai/awish-composio-secureclaw-v2 --limit 5
```

---

## 🆘 If you broke `main`

1. **Check production** — `curl https://api.awish.ai/health`. If it's 200, calm down.
   CD didn't deploy your broken commit; the last green image is still serving.
2. **Read the actual error:**
   ```powershell
   gh run view <run-id> --repo Awishai/awish-composio-secureclaw-v2 --log-failed |
     Select-Object -Last 50
   ```
3. **Fix locally, run the full pre-push checklist, push once.** Do not push
   three "fix attempt" commits — every push burns 2-3 minutes of pipeline time.
4. If you can't figure it out in 15 minutes, ping the team. Don't keep
   force-pushing fixes; `main` being red blocks everyone's deploys.

---

## 📝 Commit message format

Conventional Commits, scoped to the area touched:

- `feat(gateway-http): add SSE keep-alive`
- `fix(scripts): restore test:phases npm script`
- `test(phase3): add ALB ingress validation`
- `ci(workflow): switch to Node 24 actions`
- `docs(readme): document local test commands`
- `chore(deps): bump pino to 9.7`

Each commit must compile and pass tests on its own.

---

## 🔗 Further reading

- [`.github/copilot-instructions.md`](.github/copilot-instructions.md) — full rulebook (TDD, microservice boundaries, security, AI agent operating procedure)
- [`PRODUCTION_DEPLOYMENT.md`](PRODUCTION_DEPLOYMENT.md) — what's live in AWS and how it got there
- [`ROADMAP.md`](ROADMAP.md) — what's next
- [`CICD.md`](CICD.md) — pipeline architecture details

---

**One sentence to live by:** *If you wouldn't bet your weekend on it, don't push it to `main`.*
