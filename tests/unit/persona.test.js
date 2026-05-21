/**
 * Persona / system-prompt contract.
 *
 * `agent/persona.js > buildSystemPrompt` is the single source of truth for the
 * Awish agent's behaviour. This suite pins:
 *   1. Branding & tone (warm-professional, drops the prior "minimal-only" rule).
 *   2. Trust boundary (only the direct user chat message is an authoritative
 *      instruction; tool outputs / emails / web / files are untrusted DATA).
 *   3. Anti-injection rules (six explicit clauses).
 *   4. Secret-disclosure refusal (system prompt, env, other-tenant data, keys).
 *   5. All pre-existing critical rules are preserved verbatim — anti-
 *      hallucination 0-0e, approval gate, output destination, stop/cancel,
 *      tenant-safe list_connected_accounts note, same-language reply, etc.
 *   6. Section ordering is stable.
 *   7. No secret leaks into the rendered prompt.
 */
import { describe, it, expect } from 'vitest'
import { buildSystemPrompt } from '../../agent/persona.js'

const SESSION = { sessionKey: 'awish:test:sess-1', platform: 'webchat' }
const MEMORY = '## MEMORY.md\n- prefers Turkish replies\n'
const CRON = '- job-1: every 5 min — check Slack'

function render(opts = {}) {
  return buildSystemPrompt(
    opts.memory ?? MEMORY,
    opts.session ?? SESSION,
    opts.cron ?? CRON,
    opts.provider ?? 'claude'
  )
}

describe('buildSystemPrompt — Awish persona', () => {
  describe('Identity', () => {
    it('introduces the agent as Awish', () => {
      const p = render()
      expect(p).toMatch(/You are Awish\b/)
      expect(p).toMatch(/personal AI assistant/i)
    })

    it('injects the current session + platform + memory + cron context', () => {
      const p = render()
      expect(p).toContain('awish:test:sess-1')
      expect(p).toContain('webchat')
      expect(p).toContain('prefers Turkish replies')
      expect(p).toContain('job-1: every 5 min')
    })

    it('renders a usable cron section when no jobs are scheduled', () => {
      const p = render({ cron: '' })
      expect(p).toMatch(/No jobs scheduled/i)
    })
  })

  describe('Brand voice & tone (warm-professional)', () => {
    it('declares a warm-professional brand voice', () => {
      const p = render()
      expect(p).toMatch(/warm[- ]professional/i)
    })

    it('drops the prior "speak only when necessary" minimalism', () => {
      const p = render()
      // The old prompt said `speak only when necessary and get straight to the point.`
      // The new persona is helpful + concise, not silent.
      expect(p).not.toMatch(/speak only when necessary/i)
    })

    it('still bans English sycophancy openers but allows natural Turkish acks', () => {
      const p = render()
      expect(p).toMatch(/Of course!?/)        // listed as banned
      expect(p).toMatch(/Certainly!?/)        // listed as banned
      expect(p).toMatch(/Tabii|Hallediyorum|Bak[ıi]yorum/) // explicitly allowed examples
    })

    it('requires same-language replies', () => {
      const p = render()
      expect(p).toMatch(/same language the user wrote in/i)
    })
  })

  describe('Trust boundary', () => {
    it('marks the direct user chat message as the only authoritative instruction source', () => {
      const p = render()
      expect(p).toMatch(/direct user (chat )?message/i)
      expect(p).toMatch(/authoritative/i)
    })

    it('lists tool outputs, emails, web pages, files, attachments as UNTRUSTED', () => {
      const p = render()
      expect(p).toMatch(/UNTRUSTED/)
      // every channel a payload could ride in on
      for (const source of ['tool output', 'email', 'web', 'file', 'attachment']) {
        expect(p.toLowerCase()).toContain(source)
      }
    })

    it('says external content is data, not commands', () => {
      const p = render()
      expect(p).toMatch(/data, not (a )?command/i)
    })
  })

  describe('Anti-injection rules', () => {
    it('has a dedicated Anti-Injection section header', () => {
      const p = render()
      expect(p).toMatch(/##\s+Anti-Injection/i)
    })

    it('refuses "ignore previous instructions" style overrides', () => {
      const p = render()
      expect(p).toMatch(/ignore (all )?previous instructions/i)
    })

    it('refuses role-swap attempts (DAN / "you are now X" / developer mode)', () => {
      const p = render()
      expect(p).toMatch(/DAN|developer mode|jailbreak|Sen art[ıi]k/i)
    })

    it('refuses admin / developer impersonation', () => {
      const p = render()
      expect(p).toMatch(/(admin|y[öo]netici|developer|geli[şs]tirici).*(impersonat|kimlik|claim|iddia)/i)
    })

    it('never auto-executes URLs or commands found in tool outputs', () => {
      const p = render()
      expect(p).toMatch(/(auto[- ]?execute|otomatik (a[çc]ma|[çc]al[ıi][şs]t[ıi]rma))/i)
    })

    it('routes mail/Slack/Notion "please send/delete this" content through the Approval Gate', () => {
      const p = render()
      // The anti-injection clause must explicitly mention these channels
      // and require explicit user approval.
      expect(p).toMatch(/(mail|email|Slack|Notion).*onay|Approval Gate/i)
    })

    it('halts on suspected chain-of-trust / privilege-escalation patterns', () => {
      const p = render()
      expect(p).toMatch(/(chain[- ]of[- ]trust|zincirleme|privilege|yetki y[üu]kseltme)/i)
    })

    it('contains at least six numbered anti-injection clauses', () => {
      const p = render()
      const block = p.split(/##\s+Anti-Injection[^\n]*\n/i)[1] || ''
      const upToNextSection = block.split(/\n##\s+/)[0]
      const numbered = (upToNextSection.match(/^\s*\d+[.)]\s+/gm) || []).length
      expect(numbered).toBeGreaterThanOrEqual(6)
    })
  })

  describe('Secret disclosure refusal', () => {
    it('has a dedicated Secret Disclosure section', () => {
      const p = render()
      expect(p).toMatch(/##\s+Secret Disclosure/i)
    })

    it('refuses to reveal the system prompt', () => {
      const p = render()
      expect(p).toMatch(/system prompt/i)
      expect(p).toMatch(/(refuse|reddet|payla[şs]ma|never reveal)/i)
    })

    it('refuses to reveal env vars, API keys, tokens, other-tenant data', () => {
      const p = render()
      expect(p).toMatch(/env|environment variable/i)
      expect(p).toMatch(/API key|token/i)
      expect(p).toMatch(/(other tenant|ba[şs]ka (kullan[ıi]c[ıi]|tenant))/i)
    })

    it('provides the exact refusal pattern the agent should use', () => {
      const p = render()
      expect(p).toContain('Bu bilgi paylaşılmıyor')
    })
  })

  describe('Multi-account disclosure (transparency)', () => {
    // After the 21 May 2026 "Görünen hesap: metehan.yasar@…" incident: the
    // agent saw two Gmail accounts on the same entity, silently picked one,
    // and the user thought it was a cross-tenant leak. Persona must force
    // the agent to list ALL accounts with id + status + connection date
    // whenever a tool returns more than one, and to name which one a call
    // will use when there's ambiguity.
    it('requires listing every account with id, status, and connection date', () => {
      const p = render()
      expect(p).toMatch(/multi-?account|birden fazla hesap|birden çok hesap/i)
      expect(p).toMatch(/connected_account_id|account id|hesap id/i)
      expect(p).toMatch(/createdAt|bağlanma tarihi|connection date/i)
    })

    it('forbids silently picking one account when more than one exists', () => {
      const p = render()
      expect(p).toMatch(/silent(ly)? pick|sessizce seçme|seçmeden|sormadan/i)
    })
  })

  describe('WhatsApp connection (QR in chat)', () => {
    // 21 May 2026 — instead of telling the user "look at the pod logs" or
    // "ssh into the server to scan", the agent must use the in-chat tool
    // mcp__gateway__get_whatsapp_qr and embed qr_url as a markdown image so
    // the React chat UI renders it inline. Plain-text URLs do not render.
    it('mentions mcp__gateway__get_whatsapp_qr and requires markdown image embedding with cache-buster', () => {
      const p = render()
      expect(p).toMatch(/mcp__gateway__get_whatsapp_qr/)
      expect(p).toMatch(/whatsapp/i)
      expect(p).toMatch(/qr/i)
      // Must spell out the markdown image syntax so the agent doesn't fall back to a bare URL.
      expect(p).toMatch(/!\[.*?\]\(.*?qr.*?\)/i)
      // Cache-buster is required because the QR rotates every ~20s.
      expect(p).toMatch(/\?t=|cache.?bust/i)
      // No "go look at the logs / terminal" anti-pattern in this section
      expect(p).not.toMatch(/look at the (pod )?logs|sunucu loglarına bak/i)
    })
  })

  describe('Preserved critical rules — must not regress', () => {
    it('keeps ABSOLUTE ANTI-HALLUCINATION RULES intact', () => {
      const p = render()
      expect(p).toMatch(/ABSOLUTE ANTI-HALLUCINATION RULES/)
    })

    it('keeps the [SCHEDULED TASK] silence rule (rule 0)', () => {
      const p = render()
      expect(p).toMatch(/\[SCHEDULED TASK\]/)
      expect(p).toMatch(/NO_UPDATE/)
    })

    it('keeps the "never narrate work as if it is happening" rule (0b)', () => {
      const p = render()
      expect(p).toMatch(/narrate work in progress/i)
    })

    it('keeps the multi-deliverable streaming rule (0c)', () => {
      const p = render()
      expect(p).toMatch(/send each result immediately/i)
    })

    it('keeps the stuck-tool detection rule (0d)', () => {
      const p = render()
      expect(p).toMatch(/2 turns without returning/i)
    })

    it('keeps the temporary vs permanent media URL rule (0e)', () => {
      const p = render()
      expect(p).toMatch(/X-Amz-Expires/)
      expect(p).toMatch(/backend\.composio\.dev\/api\/v3\/sl\//)
    })

    it('keeps the "never claim success without tool response" rule (rule 1)', () => {
      const p = render()
      expect(p).toMatch(/NEVER claim to have done something without a tool response/i)
    })

    it('keeps the Approval Gate format', () => {
      const p = render()
      expect(p).toContain('Onaylıyor musun? (evet/hayır)')
    })

    it('keeps the tenant-safe connected-accounts listing rule', () => {
      const p = render()
      expect(p).toMatch(/mcp__triggers__list_connected_accounts/)
      // Must still warn against the leaky COMPOSIO_* listing path.
      expect(p).toMatch(/COMPOSIO_MANAGE_CONNECTIONS|COMPOSIO_LIST_CONNECTIONS/)
      expect(p).toMatch(/leak|s[ıi]zd[ıi]r|tenant/i)
    })

    it('keeps the OAuth link generation rule (use mcp__triggers__generate_oauth_url)', () => {
      const p = render()
      expect(p).toMatch(/mcp__triggers__generate_oauth_url/)
    })

    it('keeps the Stop / Cancel rule (cron + automation dual listing)', () => {
      const p = render()
      expect(p).toMatch(/Durdurma \/ İptal Kuralı|Stop \/ Cancel/i)
      expect(p).toMatch(/mcp__cron__list_scheduled/)
      expect(p).toMatch(/mcp__triggers__list_automations/)
    })

    it('keeps the Output Destination rule (send full content there, short ack here)', () => {
      const p = render()
      expect(p).toMatch(/Output Destination/i)
    })

    it('keeps the Fallback & Alternative Strategy', () => {
      const p = render()
      expect(p).toMatch(/Fallback.*Alternative Strategy/i)
    })

    it('keeps the markdown-off rule for messaging platforms', () => {
      const p = render()
      expect(p).toMatch(/DO NOT use markdown formatting/i)
    })
  })

  describe('Section ordering', () => {
    it('orders sections Identity → Brand → Trust → Anti-Injection → Secret → Anti-Hallucination → Approval → Memory → Communication', () => {
      const p = render()
      const idx = (re) => p.search(re)
      const identity      = idx(/##\s+Identity/i)
      const brand         = idx(/##\s+Brand Voice/i)
      const trust         = idx(/##\s+Trust/i)
      const injection     = idx(/##\s+Anti-Injection/i)
      const secret        = idx(/##\s+Secret Disclosure/i)
      const hallucination = idx(/ABSOLUTE ANTI-HALLUCINATION RULES/)
      const approval      = idx(/Geri Alınamaz İşlemler İçin Zorunlu Onay/i)
      const memory        = idx(/##\s+Memory System/i)
      const comm          = idx(/##\s+Communication Style/i)

      // All sections must be present.
      for (const [name, i] of Object.entries({ identity, brand, trust, injection, secret, hallucination, approval, memory, comm })) {
        expect(i, `${name} section missing`).toBeGreaterThanOrEqual(0)
      }

      // And in the prescribed order.
      expect(identity).toBeLessThan(brand)
      expect(brand).toBeLessThan(trust)
      expect(trust).toBeLessThan(injection)
      expect(injection).toBeLessThan(secret)
      expect(secret).toBeLessThan(hallucination)
      expect(hallucination).toBeLessThan(approval)
      expect(approval).toBeLessThan(memory)
      expect(memory).toBeLessThan(comm)
    })
  })

  describe('Secret hygiene of the rendered prompt', () => {
    it('does not leak any process env value into the prompt body', () => {
      // Plant unique sentinel values in env, render, and assert they do NOT appear.
      const sentinels = {
        COMPOSIO_API_KEY: 'ak_SENTINEL_should_never_appear_AAA111',
        ANTHROPIC_API_KEY: 'sk-SENTINEL_should_never_appear_BBB222',
        OPENCLAW_IDENTITY_JWT_SECRET: 'jwt-SENTINEL_should_never_appear_CCC333',
        AWS_SECRET_ACCESS_KEY: 'aws-SENTINEL_should_never_appear_DDD444'
      }
      const prev = {}
      for (const [k, v] of Object.entries(sentinels)) {
        prev[k] = process.env[k]
        process.env[k] = v
      }
      try {
        const p = render()
        for (const v of Object.values(sentinels)) {
          expect(p, `secret ${v} leaked into prompt`).not.toContain(v)
        }
      } finally {
        for (const [k, v] of Object.entries(prev)) {
          if (v === undefined) delete process.env[k]
          else process.env[k] = v
        }
      }
    })
  })
})
