import { EventEmitter } from 'events'
import MemoryManager from '../memory/manager.js'
import { createCronMcpServer, setContext as setCronContext, getScheduler, cronLocalInterface } from '../tools/cron.js'
import { createGatewayMcpServer, setGatewayContext, gatewayLocalInterface } from '../tools/gateway.js'
import { createAppleScriptMcpServer } from '../tools/applescript.js'
import config from '../config.js'
import { triggerLocalInterface } from '../tools/triggers.js'
import { getProvider } from '../providers/index.js'
import { buildSystemPrompt } from './persona.js'

export default class ClaudeAgent extends EventEmitter {
  constructor(config = {}) {
    super()
    this.memoryManager = new MemoryManager()
    this.cronMcpServer = createCronMcpServer()
    this.cronScheduler = getScheduler()
    this.gatewayMcpServer = createGatewayMcpServer()
    this.gateway = null // Set by gateway after construction
    this.sessions = new Map()
    this.abortControllers = new Map()

    // Provider setup
    this.providerName = config.provider || 'claude'
    const providerConfig = {
      allowedTools: config.allowedTools,
      maxTurns: config.maxTurns,
      permissionMode: config.permissionMode,
    }
    if (this.providerName === 'opencode') {
      Object.assign(providerConfig, config.opencode || {})
    }
    this.provider = getProvider(this.providerName, providerConfig)

    this.allowedTools = config.allowedTools || [
      'Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep',
      'TodoWrite', 'Skill', 'AskUserQuestion'
    ]

    // Add cron MCP tools to allowed list
    this.cronTools = [
      'mcp__cron__schedule_delayed',
      'mcp__cron__schedule_recurring',
      'mcp__cron__schedule_cron',
      'mcp__cron__list_scheduled',
      'mcp__cron__cancel_scheduled'
    ]

    // Add gateway MCP tools to allowed list
    this.gatewayTools = [
      'mcp__gateway__send_message',
      'mcp__gateway__list_platforms',
      'mcp__gateway__get_queue_status',
      'mcp__gateway__get_current_context',
      'mcp__gateway__list_sessions',
      'mcp__gateway__broadcast_message'
    ]

    // AppleScript tools (macOS only)
    this.applescriptMcpServer = createAppleScriptMcpServer()
    this.applescriptTools = this.applescriptMcpServer ? [
      'mcp__applescript__run_script',
      'mcp__applescript__list_apps',
      'mcp__applescript__activate_app',
      'mcp__applescript__display_notification'
    ] : []

    this.maxTurns = config.maxTurns || 50
    this.permissionMode = config.permissionMode || 'default'

    // Forward cron events
    this.cronScheduler.on('execute', (data) => this.emit('cron:execute', data))
  }

  getSession(sessionKey) {
    if (!this.sessions.has(sessionKey)) {
      this.sessions.set(sessionKey, {
        sdkSessionId: null,
        createdAt: Date.now(),
        lastActivity: Date.now(),
        messageCount: 0
      })
    }
    return this.sessions.get(sessionKey)
  }

  abort(sessionKey) {
    // Delegate abort to the provider
    return this.provider.abort(sessionKey)
  }

  getCronSummary() {
    const jobs = this.cronScheduler.list()
    if (jobs.length === 0) return null
    return jobs.map(j => `- ${j.id}: ${j.description} (${j.type})`).join('\n')
  }

  /**
   * Build prompt - supports images for vision
   */
  buildPrompt(message, image) {
    if (!image) return message

    return [
      {
        type: 'image',
        source: {
          type: 'base64',
          media_type: image.mediaType,
          data: image.data
        }
      },
      {
        type: 'text',
        text: message
      }
    ]
  }

  /**
   * Generate streaming messages for the SDK
   */
  async *generateMessages(message, image, history = []) {
    // Yield conversation history so the model remembers prior turns
    for (const entry of history) {
      yield { role: entry.role, content: entry.content }
    }
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: this.buildPrompt(message, image)
      }
    }
  }

  /**
   * Run the agent for a message
   */
  async *run(params) {
    const {
      message,
      sessionKey,
      platform = 'unknown',
      chatId = null,
      image = null,
      mcpServers = {},
      canUseTool,
      history = [],
      composioUserId = null
    } = params

    const session = this.getSession(sessionKey)
    session.lastActivity = Date.now()
    session.messageCount++

    // Per-tenant Composio scoping: if we have a composioUserId, ask the gateway
    // to give us an mcpServers config whose `composio` entry is bound to that
    // user's Composio entity. Falls back to the cached default.
    let effectiveMcpServers = mcpServers
    if (composioUserId && this.gateway?.getComposioMcpServers) {
      try {
        effectiveMcpServers = await this.gateway.getComposioMcpServers(composioUserId)
      } catch (err) {
        console.error('[ClaudeAgent] getComposioMcpServers failed:', err.message)
        effectiveMcpServers = mcpServers
      }
    }

    // Set cron context for scheduled messages — include userId so scheduled jobs
    // run under the correct tenant's Composio entity when invoke_agent=true fires.
    setCronContext({ platform, chatId, sessionKey, userId: composioUserId })

    // Set gateway context for non-tenant fields. The tenant (composioUserId)
    // is propagated through AsyncLocalStorage in agent/runner.js â€” do NOT
    // mirror it here, because gatewayContext is a shared mutable singleton
    // and concurrent runs would overwrite each other's tenant id mid-turn.
    setGatewayContext({
      gateway: this.gateway,
      currentPlatform: platform,
      currentChatId: chatId,
      currentSessionKey: sessionKey
    })

    // Build system prompt
    const memoryContext = this.memoryManager.getMemoryContext()
    const cronInfo = this.getCronSummary()
    const systemPrompt = buildSystemPrompt(memoryContext, { sessionKey, platform }, cronInfo, this.providerName, config.publicUrl || null)

    // Combine all allowed tools
    const allAllowedTools = [...this.allowedTools, ...this.cronTools, ...this.gatewayTools, ...this.applescriptTools]

    // For the Bedrock provider, in-process SDK MCP servers (cron, gateway) have no HTTP URL
    // and cannot be registered via the normal HTTP discovery path. Use local interfaces instead
    // so the Bedrock provider can call their tool handlers directly in-process.
    const isBedrock = this.providerName === 'bedrock'
    const allMcpServers = {
      cron: isBedrock ? cronLocalInterface : this.cronMcpServer,
      gateway: isBedrock ? gatewayLocalInterface : this.gatewayMcpServer,
      triggers: triggerLocalInterface,
      ...(this.applescriptMcpServer ? { applescript: this.applescriptMcpServer } : {}),
      ...effectiveMcpServers
    }

    if (image) console.log('[ClaudeAgent] With image attachment')

    this.emit('run:start', { sessionKey, message, hasImage: !!image })

    try {
      let fullText = ''
      let hasStreamedContent = false

      // Sanitize history: start with user, alternate roles, end with assistant
      let cleanHistory = (history)
        .filter(e => (e.role === 'user' || e.role === 'assistant') && e.content)
        .map(e => ({ role: e.role, content: String(e.content) }))
      const firstUserIdx = cleanHistory.findIndex(e => e.role === 'user')
      if (firstUserIdx > 0) cleanHistory = cleanHistory.slice(firstUserIdx)
      cleanHistory = cleanHistory.reduce((acc, entry) => {
        if (acc.length && acc[acc.length - 1].role === entry.role) acc[acc.length - 1] = entry
        else acc.push(entry)
        return acc
      }, [])
      // Must end with assistant so current user message follows cleanly
      if (cleanHistory.length && cleanHistory[cleanHistory.length - 1].role === 'user') {
        cleanHistory.pop()
      }

      // Delegate to provider - pass prompt and all options.
      // allowedTools is intentionally omitted so that all tools from every
      // registered MCP server (including dynamic Composio tools) are visible
      // to the model. permissionMode:'bypassPermissions' already handles
      // filesystem / system-level safety.
      const queryParams = {
        prompt: this.generateMessages(message, image, cleanHistory),
        chatId: sessionKey,
        mcpServers: allMcpServers,
        maxTurns: this.maxTurns,
        systemPrompt,
        permissionMode: this.permissionMode
      }
      if (canUseTool) {
        queryParams.canUseTool = canUseTool
      }
      for await (const chunk of this.provider.query(queryParams)) {
        console.log('[ClaudeAgent] raw chunk:', JSON.stringify(chunk)?.slice(0, 120))
        // Handle streaming partial messages (token-level streaming)
        if (chunk.type === 'stream_event' && chunk.event) {
          const event = chunk.event
          hasStreamedContent = true

          // Text delta - stream individual tokens
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            const text = event.delta.text
            if (text) {
              fullText += text
              yield { type: 'text', content: text, isReasoning: !!event.isReasoning }
              this.emit('run:text', { sessionKey, content: text })
            }
          }
          // Tool use start
          else if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
            yield {
              type: 'tool_use',
              name: event.content_block.name,
              input: event.content_block.input || {},
              id: event.content_block.id
            }
            this.emit('run:tool', { sessionKey, name: event.content_block.name })
          }
          continue
        }

        // Handle complete assistant messages (only if we haven't streamed content)
        if (chunk.type === 'assistant' && chunk.message?.content) {
          for (const block of chunk.message.content) {
            if (block.type === 'text' && block.text && !hasStreamedContent) {
              fullText += block.text
              yield { type: 'text', content: block.text }
              this.emit('run:text', { sessionKey, content: block.text })
            } else if (block.type === 'tool_use') {
              if (!hasStreamedContent) {
                yield { type: 'tool_use', name: block.name, input: block.input, id: block.id }
                this.emit('run:tool', { sessionKey, name: block.name })
              }
            }
          }
          continue
        }

        // Handle tool results
        if (chunk.type === 'tool_result' || chunk.type === 'result') {
          // Surface errors from result chunks (e.g. credit balance low)
          if (chunk.is_error && chunk.result) {
            yield { type: 'error', error: chunk.result }
            this.emit('run:error', { sessionKey, error: chunk.result })
            return
          }
          yield { type: 'tool_result', result: chunk.result || chunk.content }
          continue
        }

        // Handle done/aborted/error from provider
        if (chunk.type === 'done') {
          break
        }
        if (chunk.type === 'aborted') {
          // silently handle abort
          yield { type: 'aborted' }
          this.emit('run:aborted', { sessionKey })
          return
        }
        if (chunk.type === 'error') {
          yield { type: 'error', error: chunk.error }
          this.emit('run:error', { sessionKey, error: chunk.error })
          return
        }

        if (chunk.type !== 'system') {
          yield chunk
        }
      }

      yield { type: 'done', fullText }
      this.emit('run:complete', { sessionKey, response: fullText })

    } catch (error) {
      if (error.name === 'AbortError') {
        // silently handle abort
        yield { type: 'aborted' }
        this.emit('run:aborted', { sessionKey })
      } else {
        console.error('[ClaudeAgent] Error:', error)
        yield { type: 'error', error: error.message }
        this.emit('run:error', { sessionKey, error })
        throw error
      }
    }
  }

  /**
   * Run and collect full response
   */
  async runAndCollect(params) {
    let fullText = ''
    for await (const chunk of this.run(params)) {
      if (chunk.type === 'text') {
        fullText += chunk.content
      }
      if (chunk.type === 'done') {
        return chunk.fullText || fullText
      }
      if (chunk.type === 'error') {
        throw new Error(chunk.error)
      }
    }
    return fullText
  }

  stopCron() {
    this.cronScheduler.stop()
  }
}
