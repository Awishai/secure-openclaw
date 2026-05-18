# GitHub Copilot Instructions — Secure OpenClaw PoC

> These rules apply to **every** code generation, edit, refactor, and review the
> Copilot agent performs in this repository. Treat them as **non-negotiable contracts**.
> When in doubt, prefer the stricter interpretation. If a rule conflicts with a
> user request, surface the conflict and ask before proceeding.

---

## 🥇 Golden Rule: Test First, Always

**No production code may be written before a failing test exists for it.**
This is strict TDD (Red → Green → Refactor). The agent must:

1. **Write the test first.** The test must describe the externally observable
   behaviour, not the internal implementation.
2. **Run the test and confirm it fails** for the right reason (assertion failure,
   not import error). Capture and show the failing output.
3. **Write the minimum code** that makes the test pass.
4. **Run the test again and confirm it passes.**
5. **Refactor** only after the test is green.

### What "as close to reality as possible" means

- ❌ **Do NOT** mock the unit under test itself.
- ✅ **DO** use real Postgres (testcontainers / docker compose), real Redis,
  real BullMQ. In-memory fakes hide concurrency bugs.
- ✅ **DO** use [`nock`](https://github.com/nock/nock) or [`msw`](https://mswjs.io/)
  to record real HTTP responses from Composio/Anthropic the **first time**, then
  replay them. Re-record when the contract changes.
- ✅ **DO** write at least one **integration test** that exercises the path
  `HTTP → queue → agent → Composio (mocked at network) → DB write`.
- ✅ **DO** include a **contract test** for every external API we depend on
  (Composio Tool Router, Anthropic, Telegram). It pins the response schema and
  fails loudly when upstream changes.
- ❌ **Do NOT** write tests that pass when the system is broken (no
  `expect(true).toBe(true)`, no swallowed errors, no `try { } catch {}` without
  re-throw or assertion).

### Test pyramid (target ratios)

| Level | Share | Tooling | Speed |
|---|---|---|---|
| Unit | 60% | Vitest / Jest | < 50 ms each |
| Integration | 30% | Vitest + Testcontainers | < 5 s each |
| Contract | 5% | Pact / nock recordings | < 2 s each |
| End-to-end | 5% | Playwright / supertest | < 30 s each |

### Coverage gates (CI must enforce)

- Lines: **≥ 85 %**
- Branches: **≥ 80 %**
- New code in a PR: **≥ 90 %** (ratchet, never decrease)

### Forbidden in test code

- `skip`, `only`, `xit`, `xdescribe` left in `main` branch
- Sleeping with `setTimeout` to "wait for stuff" — use deterministic waits
- Reading from production secrets
- Network calls to real third parties in CI (Composio, Anthropic) —
  always go through recorded fixtures or local stubs

---

## 🧱 Microservice Architecture

The repo is a **polyglot monorepo of small, independently-deployable services**.
Each service owns its data, its deploy pipeline, and its on-call alert.

### Service boundaries

```
services/
├── gateway-telegram/     # only Telegram protocol; emits CloudEvents
├── gateway-http/         # Fastify; JWT auth; rate limit; emits CloudEvents
├── agent-runner/         # Claude SDK loop, Composio tool calls
├── connection-manager/   # OAuth flows, token refresh, expiry watcher
├── audit-writer/         # consumes events → Postgres
├── scheduler/            # cron / one-shot jobs (BullMQ)
├── memory/               # MEMORY.md per tenant, namespaced
└── webhook-receiver/     # Composio triggers in (Standard Webhooks signed)

libs/
├── contracts/            # JSON schemas + TS types shared via versioned package
├── observability/        # Pino + OTEL setup, single import for all services
└── composio-client/      # thin typed wrapper around Composio HTTP API
```

### Rules per service

1. **One purpose per service.** If you find yourself adding an `if/else` branch
   that selects between two responsibilities, split the service.
2. **Communicate via events** (Redis Streams or NATS), not direct HTTP, except
   for synchronous request/reply where latency requires it (HTTP gateway → agent).
3. **Each service has its own** `package.json`, `Dockerfile`, `tsconfig.json`,
   `tests/`, `README.md`, and `CHANGELOG.md`.
4. **Schema-first.** Cross-service payloads live in `libs/contracts/` as JSON
   schemas. Generate types from schemas, never the reverse.
5. **No shared mutable state.** No service may read another service's database
   table. Cross-service reads happen via published events or an API.
6. **Versioned contracts.** Breaking a contract requires `v1 → v2` and a
   deprecation window of ≥ 1 sprint.
7. **Liveness + readiness probes** at `/healthz` and `/readyz` for every service.
8. **Graceful shutdown** on `SIGTERM` within 25 s (drain queue, flush logs).

---

## 🪚 Single Responsibility & Separation of Concerns

> **Even a one-line addition belongs in its own context-appropriate file when it
> represents a distinct concern.**

### When to create a new file/module

Create a new file when **any** of these is true:

- The new logic answers a **different question** than the file it would land in
  (e.g. *"how do we redact PII?"* is a different question from
  *"how do we send a Telegram message?"*).
- The new logic has a **different test target** (a separate `describe` block in
  isolation feels natural).
- The new logic could plausibly be **reused** by another module within the same
  service.
- The new logic has a **different change driver** (Conway's Law / Single
  Reason to Change). If team A changes it for reason X and team B changes it
  for reason Y, separate files.

### Example — DO

```ts
// libs/observability/redact.ts
export const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g;
export const PHONE_RE = /\+?\d{10,15}/g;

export const redact = (s: string): string =>
  s.replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[phone]');
```

```ts
// services/gateway-telegram/src/handlers/message.ts
import { redact } from '@openclaw/observability/redact';
log.info({ text: redact(msg.text) }, 'inbound');
```

### Example — DON'T

```ts
// ❌ Inlined regex inside an unrelated handler
log.info({
  text: msg.text
    .replace(/\b[\w.+-]+@[\w-]+\.[\w.-]+\b/g, '[email]'),
});
```

### Anti-patterns to refuse

- ❌ "Utils" or "helpers" buckets that grow without theme
- ❌ Files > 300 LOC (split before the limit)
- ❌ Functions > 50 LOC (extract sub-functions)
- ❌ Cyclomatic complexity > 10
- ❌ More than 3 levels of nesting
- ❌ Two unrelated exports from the same file

---

## 🔁 Definition of Done (per change)

A change is complete only when ALL of these hold:

- [ ] A failing test was written **first** and is now green.
- [ ] No `skip`, `only`, `xit` left.
- [ ] Coverage of changed lines ≥ 90 %.
- [ ] Lint (`eslint`) and type-check (`tsc --noEmit`) pass with zero warnings.
- [ ] All new code lives in a file appropriate to its concern.
- [ ] Public functions have JSDoc / TSDoc with `@param`, `@returns`, `@throws`.
- [ ] Contract changes (cross-service) include a schema bump in `libs/contracts/`.
- [ ] PR description references the test that proves the change works.
- [ ] CHANGELOG.md (of the affected service) updated.
- [ ] Demo recording (≤ 90 s) for user-visible changes.

---

## 🧪 Default Test Layout

```
services/<svc>/
└── tests/
    ├── unit/                  # one file per source file
    │   └── feature.test.ts
    ├── integration/           # touches DB / queue / docker compose
    │   └── feature.int.test.ts
    ├── contract/              # against recorded upstream
    │   └── composio.contract.test.ts
    ├── e2e/                   # full HTTP → queue → tool execution
    │   └── happy-path.e2e.test.ts
    ├── fixtures/              # recorded HTTP responses
    └── helpers/
        └── testcontainers.ts  # spins up pg/redis once per suite
```

### Test naming convention

```
describe('FeatureName', () => {
  describe('when <precondition>', () => {
    it('should <observable outcome>', async () => { /* ... */ });
  });
});
```

Avoid:

- `it('test 1')`, `it('works')`, `it('it should work correctly')`

---

## 🔒 Security Defaults (mandatory)

- Never commit secrets. `.env` is gitignored; `.env.example` documents shape.
- Run `gitleaks` on every PR (CI must block on findings).
- All secrets read from env via a **single** `Settings` object (Zod-validated).
- Never log raw user input or third-party API responses without redaction.
- Every Composio call carries an `entity_id` scoped to the tenant.
- Every webhook is signature-verified before any DB write.
- Tools that mutate user data require explicit user confirmation in the prompt.

---

## 🎯 Tooling & Versions (pin these)

- **Node.js:** 20 LTS (`.nvmrc`)
- **Package manager:** pnpm 9 (workspaces)
- **TypeScript:** strict mode, `"noUncheckedIndexedAccess": true`
- **Linter:** ESLint + `eslint-plugin-unicorn` + `@typescript-eslint`
- **Formatter:** Prettier (run on save)
- **Test runner:** Vitest with `--coverage` enabled
- **Schema:** Zod for runtime validation; Prisma for DB
- **Logger:** Pino with redact paths
- **Tracing:** OpenTelemetry SDK with OTLP exporter
- **Docker base:** `node:20-alpine` for runtime, `node:20` for build

Forbidden without lead approval:

- `any`, `as unknown as ...`, `// @ts-ignore`, `// @ts-expect-error`
  (use `unknown` + type narrowing instead)
- `eval`, `new Function`, `process.env` outside `Settings`
- Adding a new direct dependency (must justify in PR description)

---

## 🤖 Copilot Agent Operating Procedure

When the user requests **any** code change, follow this sequence:

1. **Restate the goal in one sentence** and confirm scope.
2. **Locate the right service** — if no existing service fits, propose creating one.
3. **Identify the failing-test starting point.** Show the test file path and
   the assertion you intend to add.
4. **Write the test.** Run it. Show the failing output.
5. **Implement the smallest change** that satisfies the test.
6. **Run the full test suite** of the affected service. Show the green output.
7. **Run lint + type-check.** Show the clean output.
8. **Update CHANGELOG and README** of the affected service.
9. **Summarise**: files touched, tests added, coverage delta, follow-ups.

If at any step a tool returns an error, **stop and explain** before guessing.

### Refusal triggers

The agent must refuse and explain when asked to:

- Skip writing a test for non-trivial logic.
- Inline secrets, tokens, or production URLs.
- Bypass the gateway and call Composio directly from a UI.
- Add a feature flag without a removal date.
- Mutate `main` branch protections.
- Use `any` to silence a type error.

---

## 📚 Required Reading Before First Commit

Every contributor (human or agent) must skim:

1. `WORK_PACKAGE.md` (sprint plan)
2. `docs/architecture.md` (this file's sibling — to be added Day 2)
3. [Composio Tool Router overview](https://docs.composio.dev/docs/tool-router/overview)
4. [Standard Webhooks spec](https://www.standardwebhooks.com/)
5. [Trunk-based development](https://trunkbaseddevelopment.com/)
6. [Test-Driven Development (Kent Beck, summary)](https://martinfowler.com/bliki/TestDrivenDevelopment.html)

---

## 📝 Commit & PR Conventions

- **Commits:** Conventional Commits — `feat(scope): …`, `fix(scope): …`,
  `test(scope): …`, `chore: …`. Each commit must compile and pass tests.
- **Branches:** `feat/<ticket>-<slug>`, `fix/<ticket>-<slug>`.
- **PRs:** ≤ 400 LOC of production code. Larger → split.
- **Reviews:** ≥ 1 approval, plus green CI. Self-merge prohibited.

---

## 🚨 Escalation

If the agent encounters one of the following, it must **stop and surface the
issue** rather than work around it:

- Failing tests it cannot diagnose in 3 attempts
- Schema drift between Composio responses and our contracts
- Quota / rate-limit errors from upstream
- Suspected secret leak in logs
- Conflicting instructions between user and these rules

---

## ✅ Quick Self-Check Before Finishing a Task

The agent must answer **YES** to all of these, in writing, in the PR description:

1. Did I write the test before the code? *(Yes / No — link)*
2. Did I run the test and see it fail first? *(Yes / No — log excerpt)*
3. Did I keep the change scoped to one concern? *(Yes / No — file list)*
4. Did I split into a new file/module if the concern is distinct? *(Yes / No — why)*
5. Did I touch only the affected microservice? *(Yes / No — service name)*
6. Did I update the changelog and the service README? *(Yes / No — diff)*
7. Did I avoid `any`, secrets, and inline regexes? *(Yes / No)*
8. Did I run lint, type-check, and full tests locally? *(Yes / No — output)*

---

## 🚦 Pipeline-Safe Push Workflow (mandatory for every push to `main`)

> This section was added 18 May 2026 after three consecutive broken pushes
> caused by an unsupervised merge. **The agent must follow this checklist
> verbatim** before letting any commit reach `origin/main`.

### Repo facts the agent must remember

- **Production cluster:** `awish-automation-prod` (EKS) in `us-east-1`, account `132334511886`.
- **Live URL:** `https://api.awish.ai/health` must return **HTTP 200** at all times.
- **CI workflow:** `.github/workflows/ci.yml` runs three jobs in this order — `unit tests` → `phase tests (structural)` → `docker build (no push)`.
- **CD workflow:** `.github/workflows/cd.yml` is `workflow_run`-triggered by CI and **only fires on green CI on `main`**. It builds an ECR image tagged with the commit SHA, runs `kubectl set image`, then smoke-tests the live endpoint.
- **Branch protection:** **NOT enforceable** (GitHub Free + private). Discipline is the only guard. CD will refuse to deploy if CI is red, but a kept-red `main` blocks everyone.
- **CRITICAL files that break the pipeline if mis-edited:**
  - [`package.json`](../package.json) — must keep the `test:phases` script and the `yaml` devDependency.
  - [`package-lock.json`](../package-lock.json) — must stay byte-identical-in-sync with `package.json` (`npm ci` enforces this).
  - [`.nvmrc`](../.nvmrc) — pins Node version used by the runner.
  - [`tests/phases/helpers.js`](../tests/phases/helpers.js) — imports `yaml` and `kubeconform`. Don't move it.
  - [`infra/phase3-k8s/*.yaml`](../infra/phase3-k8s) — validated by kubeconform; schema-broken YAML fails CI.

### Pre-push checklist (run locally — no exceptions)

The agent must execute all four commands and **show the output to the user**
before running `git push`. If any fails, **STOP** and fix before pushing.

```powershell
# 1. Lock file is in sync — catches "added a dep without updating lock"
npm ci --dry-run

# 2. Phase tests pass — catches missing scripts, broken manifests, schema drift
npm run test:phases

# 3. Unit tests pass — catches behavioural regressions
npm test

# 4. Branch is rebased on origin/main — catches "you'll fast-forward over someone's commit"
git fetch origin main; git status -sb
```

Expected outputs (the agent must verify these literally):
- (1) prints `up to date` or `added 0 packages`, exit 0.
- (2) prints `Test Files  7 passed`, exit 0.
- (3) prints all unit tests passed, exit 0.
- (4) shows `## main...origin/main` with no `[behind ...]` indicator.

### Push rules

- ✅ **Use `git pull --rebase origin main` before pushing**, never plain `git pull`.
  A merge commit on `main` makes archaeology painful and is the exact mechanism
  that silently dropped scripts on 18 May 2026.
- ✅ **Prefer feature branches + PRs** even though branch protection isn't enforced.
  Open a PR, wait for CI green, then merge with **"Squash and merge"**.
- ✅ **Push once per logical change.** Don't push three rapid commits "to see
  if CI passes" — each push burns ~2 minutes of pipeline time and pollutes
  history.
- ❌ **Never force-push to `main`** (`git push --force` or `--force-with-lease`).
- ❌ **Never resolve merge conflicts with "ours" / "theirs" blindly.** Read the
  diff. The 18 May incident happened because a `prefer local` strategy silently
  removed four npm scripts.
- ❌ **Never edit `package-lock.json` by hand.** Regenerate with
  `npm install --package-lock-only`.
- ❌ **Never delete the `test:phases` script, the `yaml` devDependency, or any
  file under `infra/phase3-k8s/`** without first updating the corresponding test.

### Merge-conflict procedure

If `git pull --rebase` reports a conflict in `package.json` or `package-lock.json`:

1. **Abort first**, look around: `git rebase --abort`.
2. Run `git log origin/main --oneline -10` to see what the other side did.
3. If the other commit already does what your fix would do (idempotent), drop
   your local commit: `git reset --hard origin/main`.
4. Otherwise re-apply: `git pull --rebase origin main`, edit conflicts by hand
   reading **both sides**, run the pre-push checklist again, then push.

### What to do when CI fails on `main`

1. **Don't panic — production is fine.** CD won't deploy a red CI build, so
   `api.awish.ai` keeps serving the last green image.
2. Run `gh run view <run-id> --repo Awishai/awish-composio-secureclaw-v2 --log-failed | Select -Last 50`
   to see the actual error.
3. The two most common failure patterns from history:
   - `Missing script: "X"` → someone removed a script from [`package.json`](../package.json). Restore it.
   - `Missing: <pkg>@<ver> from lock file` → [`package-lock.json`](../package-lock.json) is stale. Run `npm install --package-lock-only`, commit both files.
4. Fix locally, run the **full** pre-push checklist, then push the smallest
   possible repair commit. Don't try to fix forward with three separate pushes;
   the user will lose patience (and rightly so).

### When the agent must refuse to push

The agent must **stop and ask the user** instead of pushing when:

- [`tests/`](../tests) directory has any files with `.only` / `.skip` left in.
- [`package.json`](../package.json) lost any of: `test`, `test:phases`, `yaml` devDep, or the `start` script.
- [`infra/phase3-k8s/06-deployment.yaml`](../infra/phase3-k8s/06-deployment.yaml)'s container `image:` line was changed by hand. The CD pipeline owns that field via `kubectl set image`. Hand edits create drift.
- More than 400 lines of production code changed in one commit.
- `.github/workflows/*.yml` was modified — workflow changes need a dry-run
  via `act` or a sacrificial branch, not a direct push to `main`.

---

**These instructions override all generic best-practice defaults.**
Last updated: 18 May 2026 — v1.1 (added Pipeline-Safe Push Workflow)
