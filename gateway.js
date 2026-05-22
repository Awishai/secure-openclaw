import 'dotenv/config'
import http from 'http'
import https from 'https'
import fs from 'fs'
import os from 'os'
import path from 'path'
import QRCode from 'qrcode'
import config from './config.js'
import WhatsAppAdapter from './adapters/whatsapp.js'
import iMessageAdapter from './adapters/imessage.js'
import TelegramAdapter from './adapters/telegram.js'
import SignalAdapter from './adapters/signal.js'
import WebChatAdapter from './adapters/webchat.js'
import SessionManager from './sessions/manager.js'
import AgentRunner from './agent/runner.js'
import CommandHandler from './commands/handler.js'
import { Composio } from '@composio/core'
import { automationManager, consumePendingOAuthFor, clearPendingOAuthFor, listPendingOAuthUserIds, findCompletedOAuth, getUserTimezone } from './tools/triggers.js'
import { listConnectedAccountsFor } from './lib/connected-accounts.js'
import { renderQrPng } from './lib/whatsapp-qr.js'

/**
 * Secure OpenClaw Gateway - Routes messages between messaging platforms and Claude agent
 */
class Gateway {
  constructor() {
    this.sessionManager = new SessionManager()
    this.agentRunner = new AgentRunner(this.sessionManager, {
      allowedTools: config.agent?.allowedTools || ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
      maxTurns: config.agent?.maxTurns || 50,
      provider: config.agent?.provider || 'claude',
      permissionMode: 'bypassPermissions',
      opencode: config.agent?.opencode || {}
    })
    this.commandHandler = new CommandHandler(this)
    this.adapters = new Map()
    this.pendingApprovals = new Map() // chatId -> { resolve, timeout }
    this.composio = new Composio()
    this.composioSession = null
    this.mcpServers = {}
    this.setupQueueMonitoring()
    this.setupAgentMonitoring()
    this.setupCronExecution()
    this.setupOAuthPoller()
  }

  async initMcpServers() {
    // Eagerly initialize a session for the global agent id so legacy non-awish
    // adapters (Telegram/Signal/iMessage running as a single bot) keep working.
    // Per-awish-user sessions are created lazily via getComposioMcpServers().
    const userId = config.agentId || 'secure-openclaw-user'
    console.log('[Composio] Initializing default session for:', userId)
    try {
      this.composioSession = await this.composio.create(userId)
      this.mcpServers.composio = {
        type: 'http',
        url: this.composioSession.mcp.url,
        headers: this.composioSession.mcp.headers
      }
      this._composioSessionCache = new Map() // userId -> { url, headers }
      this._composioSessionCache.set(userId, {
        url: this.composioSession.mcp.url,
        headers: this.composioSession.mcp.headers
      })
      console.log('[Composio] Default session ready')
    } catch (err) {
      console.error('[Composio] Failed to initialize:', err.message)
    }
  }

  /**
   * Returns an mcpServers config object whose `composio` entry is scoped to the
   * given Composio entity (= awish.ai user_id). Sessions are cached so repeat
   * calls are cheap.
   *
   * In strict mode (OPENCLAW_REQUIRE_USER_ID=true, the production default) a
   * null/empty composioUserId throws — we refuse to fall back to a shared
   * agent-wide session because that path mixed tenants on 20 May 2026.
   *
   * @param {string|null} composioUserId
   * @returns {Promise<object>}
   */
  async getComposioMcpServers(composioUserId) {
    const strict = (process.env.OPENCLAW_REQUIRE_USER_ID ?? 'true').toLowerCase() !== 'false'
    if (!composioUserId || typeof composioUserId !== 'string') {
      if (strict) {
        throw new Error('[Composio] composioUserId is required (multi-tenant isolation): refusing shared session fallback')
      }
      // Dev-only fallback when the operator explicitly disabled the guard.
      composioUserId = config.agentId || 'secure-openclaw-user'
    }
    const userId = composioUserId
    if (!this._composioSessionCache) this._composioSessionCache = new Map()

    let cached = this._composioSessionCache.get(userId)
    if (!cached) {
      try {
        console.log('[Composio] Creating per-user session for:', userId)
        const sess = await this.composio.create(userId)
        cached = { url: sess.mcp.url, headers: sess.mcp.headers }
        this._composioSessionCache.set(userId, cached)
      } catch (err) {
        console.error(`[Composio] Failed to create session for ${userId}:`, err.message)
        // Fall back to the global session rather than failing the whole turn.
        return { ...this.mcpServers }
      }
    }

    // resolveServer() is the contract the bedrock provider calls on EVERY
    // tool dispatch to get the live per-tenant URL+headers. We keep `url`
    // and `headers` populated for backward compatibility (tools/list discovery
    // and legacy providers), but the per-request URL MUST come from this
    // function — never from the cached pair on the cfg object, which is
    // tenant-scoped to whichever user happened to register first.
    const resolveServer = async (tenantId) => {
      if (!tenantId || typeof tenantId !== 'string') {
        throw new Error('[Composio] resolveServer requires a tenantId (multi-tenant isolation)')
      }
      let entry = this._composioSessionCache.get(tenantId)
      if (!entry) {
        const sess = await this.composio.create(tenantId)
        entry = { url: sess.mcp.url, headers: sess.mcp.headers }
        this._composioSessionCache.set(tenantId, entry)
      }
      return entry
    }

    return {
      ...this.mcpServers,
      composio: {
        type: 'http',
        url: cached.url,
        headers: cached.headers,
        resolveServer
      }
    }
  }

  setupQueueMonitoring() {
    this.agentRunner.on('queued', ({ runId, sessionKey, position, queueLength }) => {
      if (position > 0) {
        console.log(`[Queue] 📥 Queued: position ${position + 1}, ${queueLength} pending`)
      }
    })

    this.agentRunner.on('processing', ({ runId, waitTimeMs, remainingInQueue }) => {
      if (waitTimeMs > 100) {
        console.log(`[Queue] ⚙️  Processing (waited ${Math.round(waitTimeMs)}ms, ${remainingInQueue} remaining)`)
      }
    })

    this.agentRunner.on('completed', ({ runId, processingTimeMs }) => {
      console.log(`[Queue] ✓ Completed in ${Math.round(processingTimeMs)}ms`)
    })

    this.agentRunner.on('failed', ({ runId, error }) => {
      console.log(`[Queue] ✗ Failed: ${error}`)
    })
  }

  setupAgentMonitoring() {
    this.agentRunner.on('agent:tool', ({ sessionKey, name }) => {
      console.log(`[Agent] 🔧 Using tool: ${name}`)
    })
  }

  /**
   * Subscribes to ALL Composio trigger events via a single WebSocket connection.
   * Routes each event to the matching automation defined in automations.json.
   * New automations created at runtime are automatically picked up (the map is live).
   */
  async initTriggerSubscriptions() {
    const automations = automationManager.getAll()
    if (automations.length === 0) {
      console.log('[Trigger] No automations configured, skipping subscription')
      return
    }

    try {
      console.log(`[Trigger] Starting WebSocket subscription (${automations.length} automations)`)
      await this.composio.triggers.subscribe(async (event) => {
        await this.handleTriggerEvent(event)
      })
      console.log('[Trigger] ✓ Trigger subscription active')
    } catch (err) {
      console.error('[Trigger] Failed to subscribe:', err.message)
    }
  }

  /**
   * Routes an incoming Composio trigger event to all matching automations.
   */
  async handleTriggerEvent(event) {
    const all = automationManager.getAll()
    const eventTriggerId = event.id || event.metadata?.id
    const matching = all.filter(a => {
      // Prefer exact triggerId match; only fall back to slug if automation has no triggerId
      if (a.triggerId) return a.triggerId === eventTriggerId
      return a.triggerSlug === event.triggerSlug
    })

    if (matching.length === 0) return

    for (const automation of matching) {
      try {
        console.log(`[Trigger] ▶ ${automation.description}`)
        await this.executeAutomationAction(automation, event.payload || {})
      } catch (err) {
        console.error(`[Trigger] Action failed for ${automation.id}:`, err.message)
      }
    }
  }

  /**
   * Executes the action defined in an automation with the event payload.
   *
   * Supported action types:
   *  - slack_notify      : Composio SLACK_SEND_MESSAGE
   *  - telegram_message  : Direct Telegram adapter send (Case 5 – TradingView alerts)
   *  - whatsapp_message  : Direct WhatsApp adapter send
   *  - email_notify      : Composio GMAIL_SEND_EMAIL (Case 2 – property lead follow-up)
   *  - sms_notify        : Composio TWILIO_SEND_SMS (Cases 2 & 4 – SMS outreach)
   *  - crm_create_lead   : Composio HubSpot/Close lead creation (Cases 1 & 4 – B2B/outbound)
   *  - sheets_update     : Composio GOOGLESHEETS_UPDATE_SPREADSHEET_VALUE (Case 2 – scoring)
   *  - multi_notify      : Fan-out to multiple channels in parallel
   *  - agent_invoke      : Run the Claude agent loop (Cases 1, 3, 4 – complex workflows)
   */
  async executeAutomationAction(automation, payload) {
    const { action } = automation
    // Per-tenant: prefer automation.userId (stored at create time), then the
    // action override, then the global agentId for legacy automations.
    const userId = automation.userId || action.userId || config.agentId
    if (!userId) {
      console.error('[Automation] Missing userId on automation, refusing to execute:', automation.id)
      return
    }
    const text = action.message_template
      ? this.renderTemplate(action.message_template, payload)
      : JSON.stringify(payload)

    // ─── Slack ────────────────────────────────────────────────────────────────
    if (action.type === 'slack_notify') {
      await this.composio.tools.execute('SLACK_SEND_MESSAGE', {
        userId,
        version: 'latest',
        dangerouslySkipVersionCheck: true,
        arguments: { channel: action.channel, text }
      })
      console.log(`[Trigger] ✓ Slack message sent to #${action.channel}`)

    // ─── Telegram (Case 5: TradingView stock alerts) ──────────────────────────
    } else if (action.type === 'telegram_message') {
      const adapter = this.adapters.get('telegram')
      if (adapter) {
        await adapter.sendMessage(action.chat_id, text)
        console.log(`[Trigger] ✓ Telegram message sent to ${action.chat_id}`)
      } else {
        console.warn('[Trigger] Telegram adapter not available')
      }

    // ─── WhatsApp ─────────────────────────────────────────────────────────────
    } else if (action.type === 'whatsapp_message') {
      const adapter = this.adapters.get('whatsapp')
      if (adapter) {
        await adapter.sendMessage(action.chat_id, text)
        console.log(`[Trigger] ✓ WhatsApp message sent to ${action.chat_id}`)
      } else {
        console.warn('[Trigger] WhatsApp adapter not available')
      }

    // ─── Email (Case 2: property lead follow-up; Case 4: outbound campaigns) ──
    } else if (action.type === 'email_notify') {
      // Prefers GMAIL; falls back to SENDGRID_SEND_EMAIL if configured
      const emailTool = action.email_tool || 'GMAIL_SEND_EMAIL'
      await this.composio.tools.execute(emailTool, {
        userId,
        version: 'latest',
        dangerouslySkipVersionCheck: true,
        arguments: {
          recipient_email: action.to,
          subject: action.subject
            ? this.renderTemplate(action.subject, payload)
            : 'Automated notification',
          body: text
        }
      })
      console.log(`[Trigger] ✓ Email sent to ${action.to} via ${emailTool}`)

    // ─── SMS (Case 2: call-outcome triggered SMS; Case 4: outbound SMS) ─────────
    // Provider resolution order:
    //  1. action.sms_tool is set → use that Composio tool directly
    //  2. Default → Brevo transactional SMS via HTTP API (BREVO_API_KEY in env)
    //     Alternatives: CALLPAGE_CREATE_SMS_MESSAGE, BREVO_CREATE_SMS_CAMPAIGN
    } else if (action.type === 'sms_notify') {
      if (action.sms_tool) {
        // Explicit Composio tool override (e.g. CALLPAGE_CREATE_SMS_MESSAGE)
        await this.composio.tools.execute(action.sms_tool, {
          userId,
          version: 'latest',
          dangerouslySkipVersionCheck: true,
          arguments: {
            to:      action.to,
            from:    action.from || process.env.SMS_FROM_NUMBER,
            body:    text,
            message: text,    // some tools use "message" instead of "body"
            phone:   action.to
          }
        })
        console.log(`[Trigger] ✓ SMS sent via ${action.sms_tool} to ${action.to}`)
      } else {
        // Brevo transactional SMS — direct HTTP (no Composio needed)
        await this.sendBrevoSms({
          to:      action.to,
          sender:  action.from || process.env.SMS_SENDER_NAME || 'Awish',
          content: text
        })
        console.log(`[Trigger] ✓ SMS sent via Brevo to ${action.to}`)
      }

    // ─── CRM lead creation (Case 1: B2B ops; Case 4: qualified lead handoff) ──
    } else if (action.type === 'crm_create_lead') {
      // Supports HubSpot (default) or Close CRM via action.crm_tool override
      const crmTool = action.crm_tool || 'HUBSPOTCRM_CREATE_CONTACT'
      const leadProps = action.lead_properties
        ? Object.fromEntries(
            Object.entries(action.lead_properties).map(([k, v]) => [
              k,
              this.renderTemplate(String(v), payload)
            ])
          )
        : { email: payload.email, firstname: payload.first_name, lastname: payload.last_name }

      await this.composio.tools.execute(crmTool, {
        userId,
        version: 'latest',
        dangerouslySkipVersionCheck: true,
        arguments: { properties: leadProps }
      })
      console.log(`[Trigger] ✓ CRM lead created via ${crmTool}`)

    // ─── Google Sheets update (Case 2: Hot/Warm/Cold scoring) ────────────────
    } else if (action.type === 'sheets_update') {
      const scoreValue = this.scoreLeadFromPayload(payload, action.scoring_rules)
      await this.composio.tools.execute('GOOGLESHEETS_UPDATE_SPREADSHEET_VALUE', {
        userId,
        version: 'latest',
        dangerouslySkipVersionCheck: true,
        arguments: {
          spreadsheet_id: action.spreadsheet_id,
          range_a1: this.renderTemplate(action.range, payload),
          value: action.write_score ? scoreValue : text
        }
      })
      console.log(`[Trigger] ✓ Sheets updated (spreadsheet: ${action.spreadsheet_id})`)

    // ─── Multi-channel fan-out ────────────────────────────────────────────────
    } else if (action.type === 'multi_notify') {
      // action.channels = [{type, ...channelParams}]
      const channels = action.channels || []
      await Promise.allSettled(
        channels.map(ch =>
          this.executeAutomationAction(
            { ...automation, action: ch },
            payload
          ).catch(err => console.error(`[Trigger] multi_notify channel failed (${ch.type}):`, err.message))
        )
      )
      console.log(`[Trigger] ✓ Multi-notify sent to ${channels.length} channel(s)`)

    // ─── Agent invoke (Cases 1, 3, 4: complex multi-step workflows) ──────────
    } else if (action.type === 'agent_invoke') {
      const platform = action.platform || 'telegram'
      const adapter = this.adapters.get(platform)

      // Build a structured task prompt so the agent doesn't drift into conversation
      const taskPrompt = action.task_template
        ? `[AUTOMATED TASK]\n${this.renderTemplate(action.task_template, payload)}\n\nEvent payload:\n${JSON.stringify(payload, null, 2)}`
        : `[AUTOMATED TASK]\n${JSON.stringify(payload, null, 2)}`

      const response = await this.agentRunner.enqueueBackground(
        `trigger:${automation.id}`,
        taskPrompt,
        platform,
        action.chat_id
      )
      if (response && adapter && action.chat_id) {
        await adapter.sendMessage(action.chat_id, response)
      }
      console.log(`[Trigger] ✓ Agent invoked for automation ${automation.id}`)

    } else {
      console.warn(`[Trigger] Unknown action type: ${action.type}`)
    }
  }

  /**
   * Sends a transactional SMS via Brevo HTTP API.
   * Requires BREVO_API_KEY in environment.
   *
   * @param {object} params
   * @param {string} params.to     - Recipient phone in E.164 format (+905551234567)
   * @param {string} params.sender - Sender name or number (max 11 chars for alphanumeric)
   * @param {string} params.content - SMS body text
   */
  sendBrevoSms({ to, sender, content }) {
    const apiKey = process.env.BREVO_API_KEY
    if (!apiKey) {
      throw new Error('BREVO_API_KEY is not set. Add it to .env to send SMS via Brevo.')
    }

    const body = JSON.stringify({ sender, recipient: to, content })

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: 'api.brevo.com',
          path:     '/v3/transactionalSMS/sms',
          method:   'POST',
          headers:  {
            'api-key':       apiKey,
            'Content-Type':  'application/json',
            'Content-Length': Buffer.byteLength(body)
          }
        },
        (res) => {
          let data = ''
          res.on('data', chunk => { data += chunk })
          res.on('end', () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve(JSON.parse(data || '{}'))
            } else {
              reject(new Error(`Brevo SMS API error ${res.statusCode}: ${data}`))
            }
          })
        }
      )
      req.on('error', reject)
      req.write(body)
      req.end()
    })
  }

  /**
   * Scores a lead payload as Hot / Warm / Cold based on simple threshold rules.
   * Used by the `sheets_update` action type (Case 2 – property lead management).
   *
   * @param {object} payload - The trigger event payload.
   * @param {object} [rules] - Optional field-threshold overrides from the automation config.
   * @returns {'Hot'|'Warm'|'Cold'}
   */
  scoreLeadFromPayload(payload, rules = {}) {
    const callOutcome = (payload.call_outcome || payload.outcome || '').toLowerCase()
    const callCount = Number(payload.call_count || payload.total_calls || 0)
    const interested = rules.interested_keywords
      ? rules.interested_keywords.some(kw => callOutcome.includes(kw))
      : /interested|yes|evet|positive|callback|call back|takip/.test(callOutcome)
    const notInterested = rules.not_interested_keywords
      ? rules.not_interested_keywords.some(kw => callOutcome.includes(kw))
      : /not interested|\bno\b|hayır|wrong|remove|unsubscribe/.test(callOutcome)

    if (interested && callCount >= (rules.hot_min_calls ?? 1)) return 'Hot'
    if (notInterested) return 'Cold'
    return 'Warm'
  }

  /**
   * Renders {{fieldName}} placeholders with values from the event payload.
   */
  renderTemplate(template, payload) {
    const tz = getUserTimezone()
    return template.replace(/\{\{(\w+)\}\}/g, (_, key) => {
      const val = payload[key] ?? ''
      // Format ISO date strings to human-readable local time
      if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(val)) {
        try {
          return new Date(val).toLocaleString('tr-TR', {
            timeZone: tz,
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit'
          })
        } catch {
          return val
        }
      }
      return val
    })
  }

  setupCronExecution() {
    // Handle cron job execution - send scheduled messages or invoke agent
    this.agentRunner.agent.cronScheduler.on('execute', async ({ jobId, platform, chatId, sessionKey, message, invokeAgent, userId }) => {
      console.log(`[Cron] ⏰ Executing job ${jobId}${invokeAgent ? ' (invoking agent)' : ''}${userId ? ` for user=${userId}` : ''}`)

      const adapter = this.adapters.get(platform)
      if (!adapter) {
        console.error(`[Cron] No adapter for platform: ${platform}`)
        return
      }

      try {
        if (invokeAgent) {
          // Run the agent with the message and send the response
          // Use an isolated cron session (not the user's chat session) to avoid
          // conversation history confusing the agent into thinking this is a setup
          // request rather than a live execution.
          // Use a timestamp-suffixed key so each run starts with a clean history;
          // otherwise the agent sees "I already sent RSI 22.49 last run" and
          // returns NO_UPDATE even when the condition is still active.
          const cronSessionKey = `cron:${jobId}:${Date.now()}`
          const cronMessage = `[SCHEDULED TASK] Execute the following task immediately using Composio tools. Do NOT reply conversationally. Just run the tools and report the result:\n\n${message}`
          console.log(`[Cron] Invoking agent with isolated session ${cronSessionKey} (userId=${userId || 'none'})`)
          const response = await this.agentRunner.enqueueBackground(
            cronSessionKey,
            cronMessage,
            platform,
            chatId,
            userId || null  // Pass tenant userId so Composio MCP is properly scoped
          )

          // NO_UPDATE means the task ran but found nothing new — skip notification
          if (response && response.trim() !== 'NO_UPDATE') {
            await adapter.sendMessage(chatId, response)
            console.log(`[Cron] Agent response sent for job ${jobId}`)
          } else if (response?.trim() === 'NO_UPDATE') {
            console.log(`[Cron] No update for job ${jobId} — notification suppressed`)
          }
        } else {
          // Just send the message directly
          await adapter.sendMessage(chatId, message)
          console.log(`[Cron] Message sent for job ${jobId}`)
        }
      } catch (err) {
        console.error(`[Cron] Failed to execute job:`, err.message)
      }
    })
  }

  /**
   * Detects language from message text and updates user timezone automatically.
   * Uses character-level heuristics — no external library needed.
   */
  autoDetectTimezone(text) {
    if (!text || text.length < 3) return
    const t = text.toLowerCase()

    // Turkish: distinctive chars ğ ş ı ü ö ç + common words
    const trScore = (text.match(/[ğşıüöçĞŞİÜÖÇ]/g) || []).length * 3 +
      (t.match(/\b(bir|bu|ve|ile|için|de|da|ne|mi|mı|mu|mü|tamam|evet|hayır|nasıl|neden|teşekkür|merhaba)\b/g) || []).length * 2

    // German: distinctive chars ä ö ü ß
    const deScore = (text.match(/[äöüÄÖÜß]/g) || []).length * 3 +
      (t.match(/\b(und|der|die|das|ist|ein|ich|nicht|mit|für|auf|bei|von)\b/g) || []).length * 2

    // French
    const frScore = (text.match(/[àâæéèêëîïôœùûüÿç]/g) || []).length * 2 +
      (t.match(/\b(le|la|les|de|du|un|une|est|pour|avec|que|qui|dans)\b/g) || []).length * 2

    // Japanese/Chinese/Korean
    const jaScore = (text.match(/[\u3040-\u30ff\u4e00-\u9faf]/g) || []).length
    const koScore = (text.match(/[\uac00-\ud7af]/g) || []).length
    const zhScore = (text.match(/[\u4e00-\u9faf]/g) || []).length - jaScore

    const { fs: fsLib, path: pathLib, os: osLib } = { fs: null, path: null, os: null }

    const scores = { tr: trScore, de: deScore, fr: frScore, ja: jaScore, ko: koScore, zh: zhScore }
    const tzMap = { tr: 'Europe/Istanbul', de: 'Europe/Berlin', fr: 'Europe/Paris', ja: 'Asia/Tokyo', ko: 'Asia/Seoul', zh: 'Asia/Shanghai' }

    const top = Object.entries(scores).sort((a, b) => b[1] - a[1])[0]
    if (top[1] < 3) return // Not confident enough

    const detectedTz = tzMap[top[0]]
    if (!detectedTz) return

    const current = getUserTimezone()
    if (current === detectedTz) return // Already set

    try {
      const tzFile = path.join(os.homedir(), 'secure-openclaw', 'user-timezone.json')
      fs.writeFileSync(tzFile, JSON.stringify({ timezone: detectedTz, lang: top[0], updatedAt: Date.now() }, null, 2))
      console.log(`[Gateway] Auto-detected language=${top[0]}, timezone=${detectedTz}`)
    } catch {}
  }

  /**
   * Polls every 15s for OAuth completions, per-tenant.
   *
   * Compared to the old single-baseline design (which suffered from a race
   * where the baseline was learned AFTER the user finished OAuth, so the
   * new connection was already in the snapshot and never flagged):
   *   - One pending file per awish user (no cross-tenant clobber).
   *   - The baseline connection ids are captured at register-time, not
   *     here; the poller is now stateless w.r.t. previous connection sets.
   *   - Each tick iterates every pending user independently.
   */
  setupOAuthPoller() {
    const pollOne = async (userId) => {
      const pending = consumePendingOAuthFor(userId)
      if (!pending) return

      try {
        // Use the v1 REST wrapper — SDK v0.6.3 list() ignores userId and
        // would feed cross-tenant accounts into findCompletedOAuth().
        const items = await listConnectedAccountsFor(userId)
        const completed = findCompletedOAuth(items, pending)
        if (!completed) return

        console.log(`[OAuth] ✓ New ${completed.appName} connection for user=${userId}; resuming session ${pending.sessionKey}`)
        clearPendingOAuthFor(userId)

        const adapter = this.adapters.get(pending.platform)
        const response = await this.agentRunner.enqueueBackground(
          pending.sessionKey,
          `${pending.app} hesabı başarıyla bağlandı. ${pending.resumeMessage}`,
          pending.platform,
          pending.chatId,
          userId
        )
        if (response && adapter) {
          await adapter.sendMessage(pending.chatId, response)
        }
      } catch (err) {
        console.error(`[OAuth] poll error for user=${userId}:`, err.message)
      }
    }

    const poll = async () => {
      const userIds = listPendingOAuthUserIds()
      if (userIds.length === 0) return
      await Promise.all(userIds.map(pollOne))
    }

    setInterval(poll, 15000)
  }

  /**
   * Send a message and wait for the user's reply.
   * Used for tool approval prompts and clarifying questions.
   */
  waitForApproval(chatId, adapter, message, timeoutMs = 120000) {
    // Clear any existing pending approval for this chat
    const existing = this.pendingApprovals.get(chatId)
    if (existing) {
      clearTimeout(existing.timeout)
      existing.resolve(null)
    }

    return new Promise(async (resolve) => {
      const timeout = setTimeout(() => {
        this.pendingApprovals.delete(chatId)
        resolve(null) // Timeout = no response
      }, timeoutMs)

      this.pendingApprovals.set(chatId, { resolve, timeout })

      try {
        await adapter.sendMessage(chatId, message)
      } catch (err) {
        console.error('[Gateway] Failed to send approval prompt:', err.message)
        clearTimeout(timeout)
        this.pendingApprovals.delete(chatId)
        resolve(null)
      }
    })
  }

  async start() {
    console.log('='.repeat(50))
    console.log('Secure OpenClaw Gateway Starting')
    console.log('='.repeat(50))
    console.log(`Agent ID: ${config.agentId}`)
    console.log(`Workspace: ~/secure-openclaw/`)
    console.log('')

    const platforms = ['whatsapp', 'imessage', 'telegram', 'signal']
    for (const p of platforms) {
      const pc = config[p]
      if (!pc?.enabled) continue
      const dms = pc.allowedDMs?.length ? pc.allowedDMs.join(', ') : 'NONE (all blocked)'
      const groups = pc.allowedGroups?.length ? pc.allowedGroups.join(', ') : 'NONE (all blocked)'
      console.log(`[Security] ${p}: DMs=${dms} | Groups=${groups}`)
    }

    await this.initMcpServers()
    await this.initTriggerSubscriptions()
    this.agentRunner.setMcpServers(this.mcpServers)

    // Pre-initialize provider (connect/start server before messages arrive)
    if (this.agentRunner.agent.provider.initialize) {
      try {
        await this.agentRunner.agent.provider.initialize()
        console.log('[Provider] Ready')
      } catch (err) {
        console.error('[Provider] Init failed:', err.message)
      }
    }

    this.agentRunner.agent.gateway = this

    // Initialize WhatsApp adapter
    if (config.whatsapp.enabled) {
      console.log('[Gateway] Initializing WhatsApp adapter...')
      const whatsapp = new WhatsAppAdapter(config.whatsapp)
      this.setupAdapter(whatsapp, 'whatsapp', config.whatsapp)
      this.adapters.set('whatsapp', whatsapp)

      try {
        await whatsapp.start()
      } catch (err) {
        console.error('[Gateway] WhatsApp adapter failed to start:', err.message)
      }
    }

    // Initialize iMessage adapter
    if (config.imessage.enabled) {
      console.log('[Gateway] Initializing iMessage adapter...')
      const imessage = new iMessageAdapter(config.imessage)
      this.setupAdapter(imessage, 'imessage', config.imessage)
      this.adapters.set('imessage', imessage)

      try {
        await imessage.start()
      } catch (err) {
        console.error('[Gateway] iMessage adapter failed to start:', err.message)
      }
    }


    if (config.telegram?.enabled) {
      console.log('[Gateway] Initializing Telegram adapter...')
      const telegram = new TelegramAdapter(config.telegram)
      this.setupAdapter(telegram, 'telegram', config.telegram)
      this.adapters.set('telegram', telegram)

      try {
        await telegram.start()
      } catch (err) {
        console.error('[Gateway] Telegram adapter failed to start:', err.message)
      }
    }

    // Initialize Signal adapter
    if (config.signal?.enabled) {
      console.log('[Gateway] Initializing Signal adapter...')
      const signal = new SignalAdapter(config.signal)
      this.setupAdapter(signal, 'signal', config.signal)
      this.adapters.set('signal', signal)

      try {
        await signal.start()
      } catch (err) {
        console.error('[Gateway] Signal adapter failed to start:', err.message)
      }
    }

    // Initialize WebChat adapter
    if (config.webchat?.enabled) {
      console.log('[Gateway] Initializing WebChat adapter...')
      const webchat = new WebChatAdapter(config.webchat)
      this.setupAdapter(webchat, 'webchat', config.webchat)
      this.adapters.set('webchat', webchat)

      try {
        await webchat.start()
      } catch (err) {
        console.error('[Gateway] WebChat adapter failed to start:', err.message)
      }
    }

    // Handle shutdown
    process.on('SIGINT', () => this.stop())
    process.on('SIGTERM', () => this.stop())

    // Start HTTP server for health checks and WhatsApp QR code
    this.startHttpServer()

    console.log('')
    console.log('[Gateway] Ready and listening for messages')
    console.log('[Gateway] Using Claude Agent SDK with memory + cron + Composio')
    console.log('[Gateway] Commands: /help, /new, /status, /memory, /stop')
  }

  setupAdapter(adapter, platform, platformConfig) {
    adapter.onMessage(async (message) => {
      // Multi-tenant: prefer the awish.ai user_id propagated through meta.userId
      // (webchat path); fall back to the global agentId for adapters that have
      // no end-user concept (Telegram/Signal/iMessage running as a single bot).
      const awishUserId = message?.meta?.userId || null
      const strict = (process.env.OPENCLAW_REQUIRE_USER_ID ?? 'true').toLowerCase() !== 'false'
      const isWebChat = platform === 'webchat'

      // Hard rule: when strict mode is on, every webchat message MUST carry a
      // verified awish.ai user_id. The webchat adapter already enforces this
      // at the HTTP boundary — this is defence in depth so a bug in the
      // adapter can't silently degrade tenants to a shared default.
      if (strict && isWebChat && !awishUserId) {
        console.error(`[Gateway] REJECTED webchat message without userId (strict mode). sessionId=${message.chatId}`)
        if (adapter.sendMessage) {
          try {
            await adapter.sendMessage(message.chatId, '[error] tenant identity missing; refusing to process this message')
          } catch (_) { /* ignore */ }
        }
        return
      }

      const composioUserId = awishUserId || (isWebChat ? null : config.agentId)
      const sessionKey = adapter.generateSessionKey(config.agentId, platform, message)

      console.log('')
      console.log(`[${platform.toUpperCase()}] Incoming message:`)
      console.log(`  Session: ${sessionKey}`)
      console.log(`  AwishUser: ${awishUserId || '(none)'} → Composio entity: ${composioUserId}`)
      console.log(`  From: ${message.sender}`)
      console.log(`  Group: ${message.isGroup}`)
      console.log(`  Text: ${message.text.substring(0, 100)}${message.text.length > 100 ? '...' : ''}`)
      if (message.image) {
        console.log(`  Image: ${Math.round(message.image.data.length / 1024)}KB`)
      }

      // Auto-detect language/timezone from message text
      this.autoDetectTimezone(message.text)

      // Check for pending approval — if one exists, resolve it with the user's reply
      const pending = this.pendingApprovals.get(message.chatId)
      if (pending) {
        console.log(`[${platform.toUpperCase()}] Resolving pending approval with: ${message.text}`)
        clearTimeout(pending.timeout)
        this.pendingApprovals.delete(message.chatId)
        pending.resolve(message.text)
        return
      }

      // Check for pending /model or /provider selection
      if (this.commandHandler.handlePendingReply(message.text, message.chatId)) {
        console.log(`[${platform.toUpperCase()}] Resolved pending command selection: ${message.text}`)
        return
      }

      try {
        // Check for slash commands first
        const commandResult = await this.commandHandler.execute(
          message.text,
          sessionKey,
          adapter,
          message.chatId
        )

        if (commandResult.handled) {
          console.log(`[${platform.toUpperCase()}] Command handled: ${message.text.split(' ')[0]}`)
          if (commandResult.response) {
            await adapter.sendMessage(message.chatId, commandResult.response)
          }
          return
        }

        // Check queue status and show typing indicator
        const queueStatus = this.agentRunner.getQueueStatus(sessionKey)

        if (adapter.sendTyping) {
          await adapter.sendTyping(message.chatId)
        }

        if (queueStatus.pending > 0 && adapter.react && message.raw?.key?.id) {
          await adapter.react(message.chatId, message.raw.key.id, '⏳')
        }

        // Enqueue agent run with optional image
        console.log(`[${platform.toUpperCase()}] Processing...`)
        const response = await this.agentRunner.enqueueRun(
          sessionKey,
          message.text,
          adapter,
          message.chatId,
          message.image,  // Pass image if present
          composioUserId  // Per-tenant Composio entity id
        )

        if (adapter.stopTyping) {
          await adapter.stopTyping(message.chatId)
        }

        console.log(`[${platform.toUpperCase()}] Done`)
      } catch (error) {
        console.error(`[${platform.toUpperCase()}] Error:`, error.message)

        if (adapter.stopTyping) {
          await adapter.stopTyping(message.chatId)
        }

        try {
          await adapter.sendMessage(
            message.chatId,
            "Sorry, I encountered an error. Please try again."
          )
        } catch (sendErr) {
          console.error(`[${platform.toUpperCase()}] Failed to send error message:`, sendErr.message)
        }
      }
    })
  }

  startHttpServer() {
    const port = process.env.PORT || 4096

    this.httpServer = http.createServer(async (req, res) => {
      // ── WhatsApp pairing QR as PNG (api-server proxy target) ────────────
      // The api-server's openclaw-proxy.js fetches /whatsapp/qr.png through
      // the K8s Service (port 80 → 4096). This mirrors the same endpoint on
      // the WebChat adapter (port 4097) but is accessible via the K8s Service.
      if (req.url === '/whatsapp/qr.png') {
        const wa = this.adapters.get('whatsapp')
        if (!wa || typeof wa.getQrState !== 'function') {
          res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
          res.end('whatsapp adapter unavailable')
          return
        }
        const s = wa.getQrState()
        if (s.state === 'connected') {
          res.writeHead(410, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
          res.end('whatsapp already connected')
          return
        }
        if (s.state !== 'awaiting_scan' || !s.qrString) {
          res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'Retry-After': '3' })
          res.end('qr not ready yet, retry shortly')
          return
        }
        try {
          const png = await renderQrPng(s.qrString)
          res.writeHead(200, {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store, must-revalidate',
            'Content-Length': png.length
          })
          res.end(png)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end(`qr render failed: ${err.message}`)
        }
        return
      }

      if (req.url === '/qr') {
        const wa = this.adapters.get('whatsapp')
        if (!wa || !wa.latestQr) {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          const status = wa?.myJid ? 'WhatsApp is connected.' : 'No QR code available. Waiting for WhatsApp...'
          res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><title>WhatsApp QR</title><style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#111;color:#fff}</style></head><body><p>${status}</p></body></html>`)
          return
        }

        try {
          const qrDataUrl = await QRCode.toDataURL(wa.latestQr, { width: 400, margin: 2 })
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="10"><title>WhatsApp QR</title><style>body{font-family:system-ui;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#111;color:#fff}img{border-radius:12px}</style></head><body><h2>Scan with WhatsApp</h2><img src="${qrDataUrl}" alt="QR Code"/><p>Page refreshes automatically.</p></body></html>`)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('Failed to generate QR')
        }
        return
      }

      // Nuclear stop — immediately cancel ALL cron jobs and automations
      // POST /admin/stop-jobs  (optionally: { filter: "thyao" } to target by keyword)
      if (req.method === 'POST' && req.url === '/admin/stop-jobs') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', async () => {
          try {
            const { filter } = body ? JSON.parse(body) : {}
            const scheduler = this.agentRunner.agent.cronScheduler
            let stoppedCron = 0
            let stoppedAuto = 0

            if (filter) {
              // Cancel only matching jobs
              const keyword = filter.toLowerCase()
              for (const job of scheduler.list()) {
                if (job.description.toLowerCase().includes(keyword)) {
                  scheduler.cancel(job.id)
                  stoppedCron++
                }
              }
              // Cancel matching automations
              const { automationManager } = await import('./tools/triggers.js')
              for (const auto of automationManager.getAll()) {
                if ((auto.description || '').toLowerCase().includes(keyword)) {
                  await automationManager.delete(auto.id).catch(() => {})
                  stoppedAuto++
                }
              }
            } else {
              // Cancel ALL
              const result = scheduler.cancelAll()
              stoppedCron = result.stopped
            }

            console.log(`[Admin] stop-jobs: cron=${stoppedCron}, automations=${stoppedAuto}`)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true, stoppedCron, stoppedAuto }))
          } catch (err) {
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message }))
          }
        })
        return
      }

      // Trigger simulation endpoint — dev/test use only
      // POST /simulate  { triggerSlug, id, payload }
      if (req.method === 'POST' && req.url === '/simulate') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', async () => {
          try {
            const event = JSON.parse(body)
            if (!event.triggerSlug && !event.id) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'triggerSlug or id required' }))
              return
            }
            console.log(`[Simulate] ▶ Injecting test event: ${event.triggerSlug || event.id}`)
            await this.handleTriggerEvent(event)
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true, triggerSlug: event.triggerSlug, id: event.id }))
          } catch (err) {
            console.error('[Simulate] Error:', err.message)
            res.writeHead(500, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message }))
          }
        })
        return
      }

      // POST /chat/stream — drop-in replacement for AWISH_ENGINE_URL
      // Compatible with api-server/routes/chat.js → executeComposioAgent interface.
      // Set AWISH_ENGINE_URL=http://<openclaw-host>:4096 to activate.
      if (req.method === 'POST' && req.url === '/chat/stream') {
        // Validate optional API key
        const apiKey = process.env.CHAT_API_KEY
        if (apiKey) {
          const provided = req.headers['x-api-key'] || ''
          if (provided !== apiKey) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Unauthorized' }))
            return
          }
        }

        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', async () => {
          let user_id, query
          try {
            const parsed = JSON.parse(body)
            user_id = parsed.user_id
            query = parsed.query
            if (!user_id || !query) throw new Error('user_id and query are required')
          } catch (err) {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: err.message }))
            return
          }

          // SSE headers — mirrors the format api-server already reads
          res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'Access-Control-Allow-Origin': '*',
            'X-Accel-Buffering': 'no'
          })
          res.flushHeaders()

          const sessionKey = `agent:${config.agentId}:api:dm:${user_id}`

          const write = (obj) => {
            if (!res.writableEnded) {
              res.write(`data: ${JSON.stringify(obj)}\n\n`)
            }
          }

          // Forward tool-use and text events for this session as SSE progress
          const onTool = ({ sessionKey: sk, name }) => {
            if (sk !== sessionKey) return
            write({ type: 'step', agent: 'Claude', data: { content: `🔧 ${name}` } })
          }
          const onText = ({ sessionKey: sk, content }) => {
            if (sk !== sessionKey) return
            write({ type: 'progress', message: content })
          }

          this.agentRunner.on('agent:tool', onTool)
          this.agentRunner.on('agent:text', onText)

          const cleanup = () => {
            this.agentRunner.off('agent:tool', onTool)
            this.agentRunner.off('agent:text', onText)
          }

          req.on('close', () => {
            cleanup()
            try { this.agentRunner.abort(sessionKey) } catch { /* ignore */ }
          })

          write({ type: 'progress', message: 'Yapay zeka düşünüyor…' })

          try {
            // null adapter → agent accumulates text without sending via messaging platform.
            // Pass user_id as composioUserId so this turn's Composio MCP is scoped to the tenant.
            const response = await this.agentRunner.enqueueRun(sessionKey, query, null, user_id, null, user_id)
            cleanup()
            if (!response || response.trim() === '') {
              write({ type: 'error', data: { message: 'AI yanıt üretemedi. Lütfen tekrar deneyin.' } })
            } else {
              write({ type: 'complete', data: { content: response } })
            }
          } catch (err) {
            cleanup()
            console.error('[ChatStream] Agent error:', err.message)
            // Provide user-friendly messages for common provider errors
            let userMessage = err.message
            if (/credit balance|insufficient_quota|balance|too low/i.test(err.message)) {
              userMessage = 'AI servis kredisi tükendi. Yöneticiye başvurun.'
            } else if (/invalid.*key|unauthorized|authentication/i.test(err.message)) {
              userMessage = 'AI servis anahtarı geçersiz. Yöneticiye başvurun.'
            } else if (/model.*invalid|not.*supported/i.test(err.message)) {
              userMessage = 'AI model yapılandırması hatalı. Yöneticiye başvurun.'
            } else if (/exited with code/i.test(err.message)) {
              userMessage = 'AI servisi başlatılamadı (servis kredisi veya yapılandırma hatası). Yöneticiye başvurun.'
            }
            write({ type: 'error', data: { message: userMessage } })
          } finally {
            if (!res.writableEnded) res.end()
          }
        })
        return
      }

      // Version endpoint
      if (req.url === '/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          version: '2.0.0',
          build: process.env.GIT_SHA || 'dev',
          repo: 'awish-composio-secureclaw-v2',
          features: ['webchat', 'bedrock', 'persistent-sse', 'automations']
        }))
        return
      }

      // Health check / status
      res.writeHead(200, { 'Content-Type': 'application/json' })
      const adaptersStatus = {}
      for (const [name, adapter] of this.adapters) {
        adaptersStatus[name] = { connected: !!adapter.sock || !!adapter.bot }
      }
      res.end(JSON.stringify({ status: 'ok', adapters: adaptersStatus }))
    })

    this.httpServer.listen(port, () => {
      console.log(`[HTTP] Listening on port ${port} (QR code at /qr)`)
    })
  }

  async stop() {
    console.log('\n[Gateway] Shutting down...')

    // Stop cron scheduler
    this.agentRunner.agent.stopCron()

    for (const adapter of this.adapters.values()) {
      try {
        await adapter.stop()
      } catch (err) {
        console.error('[Gateway] Error stopping adapter:', err.message)
      }
    }

    console.log('[Gateway] Goodbye!')
    process.exit(0)
  }
}

export default Gateway

// Start the gateway
const gateway = new Gateway()
gateway.start().catch((err) => {
  console.error('[Gateway] Fatal error:', err)
  process.exit(1)
})
