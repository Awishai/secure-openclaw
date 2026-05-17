# Awish Composio SecureClaw — PoC

> Multi-tenant, OAuth-secured AI assistant that turns **natural-language requests
> into automations across 1000+ apps** via [Composio Tool Router](https://docs.composio.dev/docs/tool-router/overview)
> and the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview).

Built on top of [`ComposioHQ/secure-openclaw`](https://github.com/ComposioHQ/secure-openclaw) (MIT).

---

## � Production deployment (2026-05-16)

Production infrastructure for the dedicated EKS cluster `awish-automation-prod`
lives under [`infra/`](./infra) and is fully test-gated:

| Phase | Artifact location               | Tests (vitest)                                 |
|------:|---------------------------------|------------------------------------------------|
|   1   | `infra/phase1-cluster/`         | `tests/phases/phase1.cluster.test.js`          |
|   2   | `infra/phase2-data/`            | `tests/phases/phase2.data.test.js`             |
|   3   | `infra/phase3-k8s/`             | `tests/phases/phase3.k8s.test.js`              |
|   4   | `infra/phase4-traffic/`         | `tests/phases/phase4.traffic.test.js`          |
|   5   | `infra/phase5-observability/`   | `tests/phases/phase5.observability.test.js`    |
|   6   | `infra/phase6-decommission/`    | `tests/phases/phase6.decommission.test.js`     |
|   8   | `infra/phase8-cicd/` + `.github/workflows/` | `tests/phases/phase8.cicd.test.js` |

Run the full test suite locally:
```bash
npm install
npm run test:all      # 113 tests, ~20s (incl. live kubectl --dry-run=client)
npm run test:phases   # phase tests only
npm test              # original unit tests only
```

Step-by-step rollout: [`PRODUCTION_DEPLOYMENT.md`](./PRODUCTION_DEPLOYMENT.md).
CI/CD pipeline (for repo maintainers): [`CICD.md`](./CICD.md).
Plan & status: [`ROADMAP.md`](./ROADMAP.md) · [`TODOS.md`](./TODOS.md).

### CI/CD at a glance

- **One-shot setup**: `cd infra/phase8-cicd && .\bootstrap-cicd.ps1` (or `.sh`).
  Bot creates the IAM OIDC role, deploys the CFN stack, binds the EKS cluster,
  sets all 8 GitHub repo Variables, configures the `production` environment +
  required-reviewer, and locks branch protection on `main`. **Two commands
  total**: `aws sso login`, then run the bot. Idempotent.
- **Push to any branch** → `ci.yml` runs unit + phase tests + Docker build (no push).
- **Merge to `main`** → `cd.yml` waits for approval in the GitHub `production` environment, then builds the image, pushes to ECR, rolls out `deployment/openclaw` on `awish-automation-prod`, smoke-tests `/health`, and auto-rolls-back on any failure.
- **Auth**: short-lived GitHub OIDC → AWS IAM role (no static keys to manage).
- **Rollback**: `Actions → rollback → Run workflow` (confirm `ROLLBACK`).

---

## �📍 Start Here

| You are... | Read this first |
|---|---|
| 👤 **Team Lead / Engineer** | [`WORK_PACKAGE.md`](./WORK_PACKAGE.md) — the 2-week sprint plan (04–15 May 2026) |
| 🤖 **AI Coding Agent** (Copilot, Claude, Cursor) | [`.github/copilot-instructions.md`](./.github/copilot-instructions.md) — **mandatory engineering rules** |
| 🆕 **New contributor** | Both, in that order |

---

## 🎯 What This Repo Will Become

By **Friday, 15 May 2026**, this repo ships a working PoC where a user can:

1. Send a natural-language message on **Telegram** or via **HTTP API**
   *("Read my last 5 Gmail messages and summarize them in a Notion page")*.
2. The agent dynamically discovers the right tools via Composio Tool Router.
3. OAuth flow handles per-tenant authentication (no plaintext credentials).
4. Tools execute in Composio's remote sandbox.
5. Every action is audit-logged in Postgres.
6. Scheduled jobs and event-driven triggers work end-to-end.

Full architecture diagram → [`WORK_PACKAGE.md` §2](./WORK_PACKAGE.md#2-target-architecture).

---

## 🚦 Engineering Principles (non-negotiable)

These are enforced by [`.github/copilot-instructions.md`](./.github/copilot-instructions.md):

1. **Test-First (TDD).** No production code without a failing test that describes
   the externally observable behaviour. Reality-close tests (real Postgres / Redis /
   recorded HTTP) over in-memory fakes.
2. **Microservices.** Each concern is its own deployable service with its own
   `Dockerfile`, `tests/`, `README.md`, `CHANGELOG.md`. No shared mutable state.
3. **Single Responsibility, even for one-liners.** A new concern goes in a new
   file, regardless of size. No "utils" buckets.
4. **Coverage gates.** Lines ≥ 85 %, branches ≥ 80 %, new code ≥ 90 %.
5. **Security defaults.** No secrets in git, every Composio call carries
   `entity_id`, every webhook is signature-verified.

If you (human or agent) cannot satisfy a rule, **stop and surface the conflict**.

---

## 🗓️ Sprint at a Glance

```
Week 1 — Foundation
Mon 04 May  Bootstrap + repo + keys
Tue 05 May  Telegram round-trip
Wed 06 May  Composio Tool Router smoke test
Thu 07 May  Multi-tenancy (entity_id refactor)
Fri 08 May  Postgres + audit log

Week 2 — Hardening
Mon 11 May  🎯 LOCAL PoC MILESTONE (demo)
Tue 12 May  HTTP API + JWT
Wed 13 May  Rate limit + cost cap + PII
Thu 14 May  Observability + Triggers
Fri 15 May  🚀 Final demo + production roadmap
```

Detailed day-by-day breakdown → [`WORK_PACKAGE.md` §5](./WORK_PACKAGE.md#5-sprint-plan-day-by-day).

---

## � Quick Start

> **Requires:** Node.js 20 ([`.nvmrc`](./.nvmrc) — `nvm use` to switch automatically), Docker & Docker Compose.

### Option A — Docker (Linux / macOS, recommended)

```bash
git clone https://github.com/Awishai/awish-composio-secureclaw-v2.git
cd awish-composio-secureclaw-v2
bash setup.sh   # installs Docker if missing, prompts for keys, starts all services
```

`setup.sh` spins up the app, Postgres, and Redis automatically. Once done:

| Endpoint | URL |
|---|---|
| WhatsApp QR | `http://localhost:4096/qr` |
| Status | `http://localhost:4096/` |
| Logs | `docker compose logs -f` |

### Option B — Manual (Windows / PowerShell or any OS)

```powershell
git clone https://github.com/Awishai/awish-composio-secureclaw-v2.git
cd awish-composio-secureclaw-v2

# 1. Set Node version (requires nvm-windows: https://github.com/coreybutler/nvm-windows)
nvm use 20

# 2. Install dependencies
npm install

# 3. Configure environment
Copy-Item .env.example .env
notepad .env   # fill in the required keys below

# 4. Start (needs a running Postgres + Redis, or use Docker Compose for infra only)
docker compose up -d postgres redis
npm start
```

### Required API keys

| Variable | Required | Where to get it |
|---|---|---|
| `COMPOSIO_API_KEY` | ✅ Always | https://platform.composio.dev/ |
| `ANTHROPIC_API_KEY` | Only when `AGENT_PROVIDER=claude` | https://console.anthropic.com/ |
| `AWS_ACCESS_KEY_ID` / `SECRET` | Only when `AGENT_PROVIDER=bedrock` | AWS IAM |
| `TELEGRAM_BOT_TOKEN` | Only for Telegram adapter | https://t.me/BotFather |

> **Free option:** Leave `AGENT_PROVIDER=opencode` (default) — no API credits needed.

### Sanity check

```bash
node cli.js chat   # type "What's 2+2?" — agent should respond
```

---

## 📂 Repository Layout (target)

```
.
├── README.md
├── WORK_PACKAGE.md              # Sprint plan
├── .github/
│   └── copilot-instructions.md  # Engineering rules (TDD, microservices, SRP)
├── services/                    # Independently deployable microservices
│   ├── gateway-telegram/
│   ├── gateway-http/
│   ├── agent-runner/
│   ├── connection-manager/
│   ├── audit-writer/
│   ├── scheduler/
│   ├── memory/
│   └── webhook-receiver/
├── libs/                        # Shared, versioned libraries
│   ├── contracts/               # JSON schemas + generated types
│   ├── observability/           # Pino + OTEL setup
│   └── composio-client/         # Typed Composio HTTP wrapper
├── docs/
│   ├── CODE_TOUR.md             # Day 1 deliverable
│   ├── TOOL_ROUTER_FLOW.md      # Day 3
│   ├── DEMO_SCRIPT.md           # Day 6
│   ├── PRODUCTION_ROADMAP.md    # Day 10
│   └── SECURITY_REVIEW.md       # Day 10
├── docker-compose.yml
└── .env.example
```

---

## 📚 Key External References

- **Composio Tool Router** — https://docs.composio.dev/docs/tool-router/overview
- **Composio REST API** — https://docs.composio.dev/reference
- **Claude Agent SDK** — https://platform.claude.com/docs/en/agent-sdk/overview
- **Standard Webhooks (V3 spec)** — https://www.standardwebhooks.com/
- **Upstream repo (`secure-openclaw`)** — https://github.com/ComposioHQ/secure-openclaw

Full link library → [`WORK_PACKAGE.md` §9](./WORK_PACKAGE.md#9-resource-links).

---

## 📝 License

MIT — same as upstream `ComposioHQ/secure-openclaw`.
