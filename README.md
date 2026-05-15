# Awish Composio SecureClaw — PoC

> Multi-tenant, OAuth-secured AI assistant that turns **natural-language requests
> into automations across 1000+ apps** via [Composio Tool Router](https://docs.composio.dev/docs/tool-router/overview)
> and the [Claude Agent SDK](https://platform.claude.com/docs/en/agent-sdk/overview).

Built on top of [`ComposioHQ/secure-openclaw`](https://github.com/ComposioHQ/secure-openclaw) (MIT).

---

## 📍 Start Here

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

## 🛠️ Quick Start (Day-1 bootstrap)

> ℹ️ **This repo holds the work package & engineering rules only.** The actual
> codebase we build on is **`ComposioHQ/secure-openclaw`**. Fork it under the
> Awishai org first, then clone the fork as a sibling directory.

### 1. Fork the upstream repo

Open in browser and click **Fork**:
👉 https://github.com/ComposioHQ/secure-openclaw

Suggested target: **`Awishai/secure-openclaw`**.

### 2. Clone the fork next to this repo

```powershell
# Windows / PowerShell — clone as a sibling of the work-package repo
cd "$HOME\OneDrive\Masaüstü"
git clone https://github.com/Awishai/secure-openclaw.git
cd secure-openclaw

# Install deps
npm install

# Configure environment
Copy-Item .env.example .env
notepad .env
```

Required environment variables (see [`WORK_PACKAGE.md` §3](./WORK_PACKAGE.md#3-tech-stack--accounts-to-create)):

| Variable | Where to get it |
|---|---|
| `ANTHROPIC_API_KEY` | https://console.anthropic.com/ |
| `COMPOSIO_API_KEY` | https://platform.composio.dev/ |
| `TELEGRAM_BOT_TOKEN` | https://core.telegram.org/bots/features#botfather |

### 3. Sanity check

```powershell
node cli.js chat       # ask "What's 2+2?" — should answer
```

### 4. Keep this work-package repo alongside

Reference [`WORK_PACKAGE.md`](./WORK_PACKAGE.md) and
[`.github/copilot-instructions.md`](./.github/copilot-instructions.md) while
working on the fork. **Copy `.github/copilot-instructions.md` into the fork
on Day 1** so Copilot picks up the rules there too.

Full Day-1 checklist → [`WORK_PACKAGE.md` §5 Day 1](./WORK_PACKAGE.md#day-1--mon-04-may--bootstrap--discovery).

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
