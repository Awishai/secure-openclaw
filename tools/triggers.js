import { Composio } from '@composio/core'
import { EventEmitter } from 'events'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { resolveTenantUserId } from './tenant-context.js'
import { generateOAuthUrl } from '../lib/oauth-link.js'
import { listConnectedAccountsFor } from '../lib/connected-accounts.js'
import {
  registerPendingOAuthRecord,
  consumePendingOAuthFor,
  clearPendingOAuthFor,
  listPendingOAuthUserIds,
  findCompletedOAuth
} from './pending-oauth.js'

const AUTOMATIONS_FILE = path.join(os.homedir(), 'secure-openclaw', 'automations.json')
const USER_TIMEZONE_FILE = path.join(os.homedir(), 'secure-openclaw', 'user-timezone.json')

/**
 * Resolve the Composio entity id for the current call.
 * Delegates to the AsyncLocalStorage-backed tenant context so concurrent
 * agent runs never overwrite each other's userId (was a global singleton
 * until 20 May 2026 — see tools/tenant-context.js for rationale).
 * In strict mode this throws when no userId is available; never returns
 * a shared default that could mix tenants.
 * @param {string} [override] Explicit userId passed by the caller (rare).
 */
function resolveComposioUserId(override) {
  return resolveTenantUserId(override)
}

// Language → default timezone mapping
const LANG_TIMEZONE_MAP = {
  tr: 'Europe/Istanbul',
  de: 'Europe/Berlin',
  fr: 'Europe/Paris',
  es: 'Europe/Madrid',
  it: 'Europe/Rome',
  nl: 'Europe/Amsterdam',
  pl: 'Europe/Warsaw',
  ru: 'Europe/Moscow',
  ja: 'Asia/Tokyo',
  ko: 'Asia/Seoul',
  zh: 'Asia/Shanghai',
  ar: 'Asia/Riyadh',
  pt: 'Europe/Lisbon',
  en: 'UTC'
}

export function getUserTimezone() {
  try {
    if (fs.existsSync(USER_TIMEZONE_FILE)) {
      return JSON.parse(fs.readFileSync(USER_TIMEZONE_FILE, 'utf-8')).timezone || process.env.USER_TIMEZONE || 'Europe/Istanbul'
    }
  } catch {}
  return process.env.USER_TIMEZONE || 'Europe/Istanbul'
}

// Default automation seeded on first run (existing Composio trigger)
const DEFAULT_AUTOMATION = {
  id: 'auto_default_github_star',
  triggerId: 'ti_hk4qP0lrQliX',
  triggerSlug: 'GITHUB_STAR_ADDED_EVENT',
  triggerConfig: { owner: 'altantopbas', repo: 'PDF_QA_RAG' },
  userId: 'secure-openclaw',
  action: {
    type: 'slack_notify',
    userId: 'secure-openclaw',
    channel: 'all-awish-space',
    message_template: '⭐ {{starred_by}} starred {{repository_name}}!\n<{{repository_url}}|View on GitHub>'
  },
  description: 'GitHub PDF_QA_RAG star → Slack #all-awish-space',
  createdAt: Date.now()
}

/**
 * Manages persistent event-driven automations.
 * Stored in ~/.secure-openclaw/automations.json.
 * Each automation links a Composio trigger instance to an action.
 */
class AutomationManager extends EventEmitter {
  constructor() {
    super()
    this.automations = new Map()
    this.composio = new Composio(process.env.COMPOSIO_API_KEY)
    this.ensureDir()
    this.loadAutomations()
  }

  ensureDir() {
    const dir = path.dirname(AUTOMATIONS_FILE)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  loadAutomations() {
    try {
      if (fs.existsSync(AUTOMATIONS_FILE)) {
        const data = JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf-8'))
        for (const automation of data) {
          this.automations.set(automation.id, automation)
        }
        console.log(`[Automations] Loaded ${this.automations.size} automations`)
      } else {
        // First run — seed with the existing default trigger
        this.automations.set(DEFAULT_AUTOMATION.id, DEFAULT_AUTOMATION)
        this.saveAutomations()
        console.log('[Automations] Created default GitHub star automation')
      }
    } catch (err) {
      console.error('[Automations] Failed to load:', err.message)
    }
  }

  saveAutomations() {
    try {
      const data = Array.from(this.automations.values())
      fs.writeFileSync(AUTOMATIONS_FILE, JSON.stringify(data, null, 2))
    } catch (err) {
      console.error('[Automations] Failed to save:', err.message)
    }
  }

  generateId() {
    return `auto_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`
  }

  /**
   * Create a new automation: creates a Composio trigger instance + saves locally.
   *
   * Webhook-only mode: if `triggerConfig.webhookOnly === true`, the automation is
   * saved locally without registering a Composio trigger. Events must be sent
   * manually to the `/simulate` endpoint with `{ triggerSlug, payload }`.
   * This supports external webhook sources like TradingView that have no Composio
   * OAuth integration.
   *
   * @param {object} params
   * @param {string} params.triggerSlug - e.g. GITHUB_STAR_ADDED_EVENT or TRADINGVIEW_WEBHOOK
   * @param {object} params.triggerConfig - e.g. {owner, repo} or {webhookOnly: true}
   * @param {object} params.action - {type, ...actionParams}
   * @param {string} [params.description]
   * @param {string} [params.userId]
   */
  async create(params) {
    const { triggerSlug, triggerConfig, action, description, userId: explicitUserId, timezone } = params
    const userId = explicitUserId || resolveComposioUserId()

    // Webhook-only: skip Composio registration, generate a local trigger ID
    const isWebhookOnly = triggerConfig?.webhookOnly === true
    let triggerId
    if (isWebhookOnly) {
      triggerId = `webhook_${triggerSlug.toLowerCase()}_${Date.now()}`
      console.log(`[Automations] Webhook-only mode: skipping Composio registration for ${triggerSlug}`)
    } else {
      const result = await this.composio.triggers.create(userId, triggerSlug, { triggerConfig })
      triggerId = result.triggerId
    }

    const id = this.generateId()
    const automation = {
      id,
      triggerId,
      triggerSlug,
      triggerConfig,
      userId,
      action,
      timezone: timezone || getUserTimezone(),
      description: description || `${triggerSlug} → ${action.type}`,
      webhookOnly: isWebhookOnly,
      createdAt: Date.now()
    }

    this.automations.set(id, automation)
    this.saveAutomations()
    this.emit('created', automation)

    console.log(`[Automations] Created: ${automation.description} (trigger: ${triggerId})`)
    return { success: true, id, triggerId, webhookOnly: isWebhookOnly }
  }

  list() {
    return Array.from(this.automations.values()).map(a => ({
      id: a.id,
      triggerId: a.triggerId,
      triggerSlug: a.triggerSlug,
      description: a.description,
      action: a.action,
      createdAt: new Date(a.createdAt).toISOString()
    }))
  }

  getAll() {
    return Array.from(this.automations.values())
  }

  async delete(id) {
    const automation = this.automations.get(id)
    if (!automation) return { success: false, error: 'Automation not found' }

    if (!automation.webhookOnly) {
      try {
        await this.composio.triggers.delete(automation.userId, automation.triggerId)
      } catch (err) {
        // Trigger may already be gone on Composio side — still remove locally
        console.warn(`[Automations] Could not remove trigger ${automation.triggerId} from Composio:`, err.message)
      }
    }

    this.automations.delete(id)
    this.saveAutomations()
    this.emit('deleted', { id, triggerId: automation.triggerId })

    console.log(`[Automations] Deleted: ${automation.description}`)
    return { success: true, message: `Deleted automation ${id}` }
  }
}

export const automationManager = new AutomationManager()

/**
 * Local interface for the Bedrock provider.
 * Exposes trigger automation tools in-process without HTTP transport.
 */
export const triggerLocalInterface = {
  async listTools() {
    return [
      {
        name: 'search_trigger_types',
        description: 'Search Composio trigger types by keyword. Use this to find the correct trigger_slug before creating an automation. Returns matching trigger slugs and descriptions. Always use this before create_automation.',
        input_schema: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description: 'Search keyword, e.g. "github star", "new email", "pull request", "slack message"'
            }
          },
          required: ['query']
        }
      },
      {
        name: 'create_automation',
        description: 'Create a permanent event-driven automation. When an event fires (e.g. GitHub star added, new email, etc.), automatically execute an action (e.g. send Slack message). Persists across restarts. Use COMPOSIO_SEARCH_TOOLS to find the correct trigger_slug first. For external webhook sources without Composio support (e.g. TradingView, custom webhooks), set trigger_config.webhookOnly=true — the automation is saved locally and fires when a POST is sent to /simulate with the matching triggerSlug.',
        input_schema: {
          type: 'object',
          properties: {
            trigger_slug: {
              type: 'string',
              description: 'Composio trigger slug, e.g. GITHUB_STAR_ADDED_EVENT'
            },
            trigger_config: {
              type: 'object',
              description: 'Trigger config required by the trigger type, e.g. {"owner": "altantopbas", "repo": "PDF_QA_RAG"}. For webhook-only automations (no Composio support), pass {"webhookOnly": true} to skip Composio registration.'
            },
            action_type: {
              type: 'string',
              enum: ['slack_notify', 'telegram_message', 'agent_invoke'],
              description: 'What to do when the trigger fires. slack_notify=send Slack message, telegram_message=send Telegram message, agent_invoke=invoke the AI agent'
            },
            action_params: {
              type: 'object',
              description: 'Action parameters. For slack_notify: {"channel": "channel-name", "message_template": "⭐ {{starred_by}} starred {{repository_name}}!"}. For telegram_message: {"chat_id": "123456", "message_template": "..."}. For agent_invoke: {"platform": "telegram", "chat_id": "123456", "message_template": "..."}. Use {{fieldName}} placeholders from the trigger payload.'
            },
            description: {
              type: 'string',
              description: 'Human-readable description, e.g. "GitHub star → Slack notification"'
            }
          },
          required: ['trigger_slug', 'trigger_config', 'action_type', 'action_params']
        }
      },
      {
        name: 'list_automations',
        description: 'List all active event-driven automations.',
        input_schema: { type: 'object', properties: {} }
      },
      {
        name: 'delete_automation',
        description: 'Delete an event-driven automation by its ID. Also disables the underlying Composio trigger.',
        input_schema: {
          type: 'object',
          properties: {
            automation_id: { type: 'string', description: 'The automation ID to delete (from list_automations)' }
          },
          required: ['automation_id']
        }
      },
      {
        name: 'set_user_timezone',
        description: 'Set the user\'s preferred timezone for date/time display in notifications. Call this automatically when you detect the user\'s language or location. You can pass a timezone string directly or a language code to use the default for that language.',
        input_schema: {
          type: 'object',
          properties: {
            timezone: { type: 'string', description: 'IANA timezone string, e.g. "Europe/Istanbul", "America/New_York", "Asia/Tokyo". Required unless lang is provided.' },
            lang: { type: 'string', description: 'Two-letter language code (tr, de, fr, en, ja, etc.) — system will pick the default timezone for that language.' }
          }
        }
      },
      {
        name: 'generate_oauth_url',
        description: 'Generate a working OAuth connection URL for a Composio app. Use this when the user wants to connect a new account (e.g. a different Gmail, Google Calendar, GitHub). If the app has no auth config yet, one is auto-created using Composio-managed auth — the user does NOT need to visit the Composio dashboard. Returns a redirectUrl that the user can open in their browser to authorize access. After sending the URL, call register_pending_oauth to track completion.',
        input_schema: {
          type: 'object',
          properties: {
            app_name: { type: 'string', description: 'App to connect, e.g. "gmail", "googlecalendar", "github", "slack", "notion"' }
          },
          required: ['app_name']
        }
      },
      {
        name: 'register_pending_oauth',
        description: 'Call this immediately after sending an OAuth URL to the user, before starting to poll. Registers that you are waiting for a specific app connection so the system can auto-resume if your session ends. Required fields: app (e.g. "googlecalendar"), session_key (from mcp__gateway__get_current_context), chat_id, platform, and resume_message (what the bot should do once connected).',
        input_schema: {
          type: 'object',
          properties: {
            app: { type: 'string', description: 'Composio app slug being connected, e.g. "googlecalendar", "gmail", "github"' },
            session_key: { type: 'string', description: 'Current session key from mcp__gateway__get_current_context' },
            chat_id: { type: 'string', description: 'Chat ID to send resume message to' },
            platform: { type: 'string', description: 'Platform (telegram, whatsapp, etc.)' },
            resume_message: { type: 'string', description: 'Message to send to the agent once the connection is detected, describing what to do next' }
          },
          required: ['app', 'session_key', 'chat_id', 'platform', 'resume_message']
        }
      },
      {
        name: 'list_connected_accounts',
        description: 'List the CURRENT awish user\'s connected accounts (Gmail, Google Sheets, Notion, etc.). ALWAYS use this tool instead of COMPOSIO_MANAGE_CONNECTIONS — the latter has a known cross-tenant leak in SDK v0.6.3. This tool is scoped to the active tenant via AsyncLocalStorage and cannot see other users\' accounts. Returns one entry per account with id, app, status, createdAt.',
        input_schema: {
          type: 'object',
          properties: {
            status: { type: 'string', description: 'Optional filter, e.g. "ACTIVE" to hide expired/dropped accounts' }
          },
          required: []
        }
      }
    ]
  },

  async callTool(name, input) {
    switch (name) {
      case 'generate_oauth_url': {
        const result = await generateOAuthUrl({
          composio: automationManager.composio,
          appName: input.app_name,
          userId: resolveComposioUserId()
        })
        return JSON.stringify(result)
      }
      case 'search_trigger_types': {
        const all = await automationManager.composio.triggers.listTypes({ limit: 500 })
        const q = (input.query || '').toLowerCase().replace(/\s+/g, '_')
        const words = (input.query || '').toLowerCase().split(/\s+/).filter(Boolean)
        const matches = all.items.filter(t => {
          const slug = t.slug.toLowerCase()
          const desc = (t.description || '').toLowerCase()
          return words.every(w => slug.includes(w) || desc.includes(w)) ||
                 slug.includes(q)
        })
        if (matches.length === 0) {
          return `No trigger types found for "${input.query}". Try different keywords.`
        }
        return JSON.stringify(matches.map(t => ({
          slug: t.slug,
          description: t.description || '',
          toolkit: t.toolkit?.slug || ''
        })), null, 2)
      }
      case 'create_automation': {
        const tz = getUserTimezone()
        const result = await automationManager.create({
          triggerSlug: input.trigger_slug,
          triggerConfig: input.trigger_config,
          action: { type: input.action_type, ...input.action_params },
          description: input.description,
          timezone: tz
        })
        return JSON.stringify({ ...result, timezone: tz }, null, 2)
      }
      case 'list_automations': {
        const automations = automationManager.list()
        return automations.length > 0
          ? JSON.stringify(automations, null, 2)
          : 'No automations configured'
      }
      case 'delete_automation': {
        const result = await automationManager.delete(input.automation_id)
        return JSON.stringify(result, null, 2)
      }
      case 'set_user_timezone': {
        const tz = input.timezone || LANG_TIMEZONE_MAP[input.lang] || 'UTC'
        fs.writeFileSync(USER_TIMEZONE_FILE, JSON.stringify({ timezone: tz, lang: input.lang, updatedAt: Date.now() }, null, 2))
        return JSON.stringify({ success: true, timezone: tz })
      }
      case 'register_pending_oauth': {
        // Tenant-scoped: resolve the awish user from the AsyncLocalStorage
        // context the runner installed for this turn. Without this we could
        // not snapshot the right Composio entity's connections.
        const userId = resolveComposioUserId()

        // Snapshot existing connection ids BEFORE the user clicks the OAuth
        // link. The poller diffs against this baseline to spot the new one.
        // Doing this lazily (on first poll) races with users who finish OAuth
        // faster than the 15s poll cadence and would never detect the new
        // connection. See tests/unit/pending-oauth.test.js.
        let baselineConnectionIds = []
        try {
          // Use the v1 wrapper, not composio.connectedAccounts.list — the
          // SDK v0.6.3 method ignores the userId filter and returns every
          // account under the API key (cross-tenant leak).
          const existing = await listConnectedAccountsFor(userId)
          baselineConnectionIds = existing.map(a => a.id).filter(Boolean)
        } catch (err) {
          console.error('[register_pending_oauth] baseline list failed:', err.message)
        }

        registerPendingOAuthRecord({
          userId,
          app: input.app,
          sessionKey: input.session_key,
          chatId: input.chat_id,
          platform: input.platform,
          resumeMessage: input.resume_message,
          baselineConnectionIds
        })
        return JSON.stringify({
          success: true,
          message: `Registered pending OAuth for ${input.app}. System will auto-resume when connected.`
        })
      }
      case 'list_connected_accounts': {
        // Hard-scope to the AsyncLocalStorage tenant. The agent CANNOT
        // pass an arbitrary userId here, which prevents prompt-injection
        // attempts of the form "list connections for user X".
        const userId = resolveComposioUserId()
        const items = await listConnectedAccountsFor(userId, { status: input.status })
        const trimmed = items.map(a => ({
          id: a.id,
          app: a.appName || (a.toolkit && a.toolkit.slug) || 'unknown',
          status: a.status,
          createdAt: a.createdAt,
          // authConfigId surfaces the Composio auth_config the connection lives
          // under. Lets the agent (and the user reading the agent's reply) tell
          // two connections of the same app apart when there are duplicates
          // (e.g. two Gmail accounts under the same entity).
          authConfigId: a.authConfigId || a.integrationId || null
        }))
        return JSON.stringify({ count: trimmed.length, accounts: trimmed })
      }
      default:
        return JSON.stringify({ error: `Unknown tool: ${name}` })
    }
  }
}

// Re-export the per-tenant pending-OAuth API so existing callers (gateway,
// tests) can keep their import path stable while internals live in the
// dedicated module.
export {
  consumePendingOAuthFor,
  clearPendingOAuthFor,
  listPendingOAuthUserIds,
  findCompletedOAuth
}
