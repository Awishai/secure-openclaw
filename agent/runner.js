import { EventEmitter } from 'events'
import ClaudeAgent from './claude-agent.js'
import { runWithTenantContext } from '../tools/tenant-context.js'

/**
 * Agent run coordinator with task queue
 * Uses Claude Agent SDK directly instead of HTTP server
 */
export default class AgentRunner extends EventEmitter {
  constructor(sessionManager, config = {}) {
    super()
    this.sessionManager = sessionManager
    this.agent = new ClaudeAgent(config)
    this.providerName = this.agent.providerName
    this.queues = new Map() // sessionKey -> { items: [], processing: boolean }
    this.globalStats = {
      totalQueued: 0,
      totalProcessed: 0,
      totalFailed: 0
    }

    // Forward agent events
    this.agent.on('run:start', (data) => this.emit('agent:start', data))
    this.agent.on('run:text', (data) => this.emit('agent:text', data))
    this.agent.on('run:tool', (data) => this.emit('agent:tool', data))
    this.agent.on('run:complete', (data) => this.emit('agent:complete', data))
    this.agent.on('run:error', (data) => this.emit('agent:error', data))
  }

  /**
   * Get queue status for a session
   */
  getQueueStatus(sessionKey) {
    const queue = this.queues.get(sessionKey)
    if (!queue) return { pending: 0, processing: false }
    return {
      pending: queue.items.length,
      processing: queue.processing
    }
  }

  /**
   * Get global queue stats
   */
  getGlobalStats() {
    let totalPending = 0
    let activeSessions = 0

    for (const [_, queue] of this.queues) {
      totalPending += queue.items.length
      if (queue.processing) activeSessions++
    }

    return {
      ...this.globalStats,
      totalPending,
      activeSessions,
      totalSessions: this.queues.size
    }
  }

  /**
   * Extract platform from session key
   */
  extractPlatform(sessionKey) {
    // Format: agent:<agentId>:<platform>:<type>:<id>
    const parts = sessionKey.split(':')
    return parts[2] || 'unknown'
  }

  /**
   * Set MCP servers config (called from gateway after Composio init)
   */
  setMcpServers(mcpServers) {
    this.mcpServers = mcpServers
  }

  /**
   * Enqueue a background agent run (for cron/trigger automations).
   * Uses the same per-session queue as enqueueRun so concurrent automations
   * with different sessionKeys run independently and don't block each other,
   * while duplicate events for the same automation queue up safely.
   * Returns the final text response (or null on failure).
   */
  async enqueueBackground(sessionKey, message, platform, chatId, composioUserId = null) {
    if (!this.queues.has(sessionKey)) {
      this.queues.set(sessionKey, { items: [], processing: false })
    }

    const queue = this.queues.get(sessionKey)

    // If there's already an item queued for this session, skip — avoid piling up
    // duplicate background runs (e.g. rapid trigger fires for the same automation)
    if (queue.items.length > 0) {
      console.log(`[Queue] Background run skipped — already queued for ${sessionKey}`)
      return null
    }

    return new Promise((resolve) => {
      const run = {
        id: `bg_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        sessionKey,
        message,
        adapter: null,  // no adapter — caller handles delivery
        chatId,
        image: null,
        mcpServers: this.mcpServers || {},
        composioUserId,
        resolve,
        reject: resolve.bind(null, null), // resolve null on error, don't throw
        queuedAt: Date.now(),
        background: true
      }

      queue.items.push(run)
      this.processQueue(sessionKey)
    })
  }

  /**
   * Enqueue a run for a session
   * @param {string} sessionKey
   * @param {string} message
   * @param {object|null} adapter
   * @param {string|number} chatId
   * @param {object|null} [image]
   * @param {string|null} [composioUserId] - Per-tenant Composio entity id (awish.ai user_id).
   *   Falls back to config.agentId when omitted (e.g. Telegram bot).
   */
  async enqueueRun(sessionKey, message, adapter, chatId, image = null, composioUserId = null) {
    if (!this.queues.has(sessionKey)) {
      this.queues.set(sessionKey, { items: [], processing: false })
    }

    const queue = this.queues.get(sessionKey)
    const position = queue.items.length + (queue.processing ? 1 : 0)

    return new Promise((resolve, reject) => {
      const run = {
        id: `run_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        sessionKey,
        message,
        adapter,
        chatId,
        image,
        mcpServers: this.mcpServers || {},
        composioUserId,
        resolve,
        reject,
        queuedAt: Date.now()
      }

      queue.items.push(run)
      this.globalStats.totalQueued++

      this.emit('queued', {
        runId: run.id,
        sessionKey,
        position,
        queueLength: queue.items.length
      })

      if (position > 0) {
        console.log(`[Queue] Message queued at position ${position} for ${sessionKey}`)
      }

      this.processQueue(sessionKey)
    })
  }

  /**
   * Process the queue for a session
   */
  async processQueue(sessionKey) {
    const queue = this.queues.get(sessionKey)
    if (!queue || queue.processing || queue.items.length === 0) {
      return
    }

    queue.processing = true

    while (queue.items.length > 0) {
      const run = queue.items.shift()
      const waitTime = Date.now() - run.queuedAt

      this.emit('processing', {
        runId: run.id,
        sessionKey,
        waitTimeMs: waitTime,
        remainingInQueue: queue.items.length
      })

      if (waitTime > 1000) {
        console.log(`[Queue] Processing after ${Math.round(waitTime / 1000)}s wait`)
      }

      try {
        const response = await this.executeRun(run)
        this.globalStats.totalProcessed++

        // Signal webchat adapter that the full agent turn is complete
        if (run.adapter?.sendDone) {
          await run.adapter.sendDone(run.chatId).catch(() => {})
        }

        this.emit('completed', {
          runId: run.id,
          sessionKey,
          processingTimeMs: Date.now() - run.queuedAt
        })

        run.resolve(response)
      } catch (error) {
        this.globalStats.totalFailed++

        this.emit('failed', {
          runId: run.id,
          sessionKey,
          error: error.message
        })

        run.reject(error)
      }
    }

    queue.processing = false

    // Clean up empty queues
    setTimeout(() => {
      const q = this.queues.get(sessionKey)
      if (q && q.items.length === 0 && !q.processing) {
        this.queues.delete(sessionKey)
      }
    }, 60000)
  }

  /**
   * Create a canUseTool callback for messaging platforms.
   * Sends approval prompts to the user via the adapter and parses their reply.
   */
  createMessagingCanUseTool(adapter, chatId) {
    const gateway = this.agent.gateway
    if (!gateway) return undefined

    return async (toolName, input, options) => {
      // Handle AskUserQuestion specially — format as numbered options
      if (toolName === 'AskUserQuestion') {
        const questions = input.questions || []
        let prompt = ''
        for (const q of questions) {
          prompt += `${q.question}\n\n`
          if (q.options) {
            q.options.forEach((opt, i) => {
              prompt += `${i + 1}) ${opt.label}`
              if (opt.description) prompt += ` — ${opt.description}`
              prompt += '\n'
            })
          }
          prompt += '\nReply with a number or type your answer.'
        }

        const reply = await gateway.waitForApproval(chatId, adapter, prompt.trim())
        if (!reply) {
          return { behavior: 'deny', message: 'No response received (timed out).' }
        }

        // Parse numbered selection or pass through as free text
        const num = parseInt(reply.trim())
        const firstQuestion = questions[0]
        if (firstQuestion?.options && num >= 1 && num <= firstQuestion.options.length) {
          const selected = firstQuestion.options[num - 1]
          return {
            behavior: 'allow',
            updatedInput: {
              ...input,
              questions: [{
                ...firstQuestion,
                answer: selected.label
              }]
            }
          }
        }

        return {
          behavior: 'allow',
          updatedInput: {
            ...input,
            questions: [{
              ...firstQuestion,
              answer: reply.trim()
            }]
          }
        }
      }

      // Standard tool approval
      const reason = options.decisionReason || ''
      let prompt = `Claude wants to use: ${toolName}`
      if (reason) prompt += `\n${reason}`

      // Show relevant input details
      const inputStr = JSON.stringify(input, null, 2)
      if (inputStr.length < 500) {
        prompt += `\n\n${inputStr}`
      }
      prompt += '\n\nReply Y to allow, N to deny.'

      const reply = await gateway.waitForApproval(chatId, adapter, prompt)
      if (!reply) {
        return { behavior: 'deny', message: 'No response received (timed out).', interrupt: true }
      }

      const answer = reply.trim().toLowerCase()
      if (answer === 'y' || answer === 'yes') {
        return { behavior: 'allow', updatedInput: input }
      }

      return { behavior: 'deny', message: reply.trim() || 'User denied the action.' }
    }
  }

  /**
   * Execute a single agent run with streaming messages
   */
  async executeRun(run) {
    const { sessionKey, message, adapter, chatId, image, mcpServers, background, composioUserId } = run
    const platform = this.extractPlatform(sessionKey)

    // Bind the tenant context for the entire async chain of this run so that
    // any tool call — even one that interleaves with another user's run —
    // resolves the correct composioUserId. See tools/tenant-context.js for
    // background on why this replaced the old global mutable singleton.
    return runWithTenantContext(
      { composioUserId, sessionKey, awishUserId: composioUserId },
      () => this._executeRunInner(run, platform)
    )
  }

  async _executeRunInner(run, platform) {
    const { sessionKey, message, adapter, chatId, image, mcpServers, background, composioUserId } = run

    // Load history BEFORE appending current message (last 30 = 15 turns)
    const history = this.sessionManager.getTranscript(sessionKey, 30)

    // Record user message in transcript
    this.sessionManager.appendTranscript(sessionKey, {
      role: 'user',
      content: message,
      hasImage: !!image
    })

    // Create canUseTool callback for messaging platforms (not for background runs)
    const canUseTool = background ? undefined : this.createMessagingCanUseTool(adapter, chatId)

    try {
      let currentText = ''
      let fullText = ''

      // Show typing indicator at start (only for interactive runs)
      if (adapter?.sendTyping) {
        adapter.sendTyping(chatId).catch(() => {})
      }

      // Keep typing indicator alive during long operations
      const typingInterval = adapter ? setInterval(() => {
        if (adapter.sendTyping) adapter.sendTyping(chatId).catch(() => {})
      }, 4000) : null

      try {
      // Per-line streaming for adapters that opt in (WebChat). Other adapters
      // (Telegram, WhatsApp, Signal, iMessage) keep the original tool-boundary
      // flush so we don't spam them with one frame per line.
      const adapterCtor = adapter ? adapter.constructor : null
      const streamPerLine = !!(adapter && adapterCtor && adapterCtor.supportsStreaming === true)

      const flushLines = async () => {
        if (!streamPerLine) return
        // Slice off every complete (newline-terminated) line and send each as
        // its own SSE frame; keep the trailing partial in currentText.
        let nl
        while ((nl = currentText.indexOf('\n')) !== -1) {
          const line = currentText.slice(0, nl)
          currentText = currentText.slice(nl + 1)
          if (line.length > 0) {
            // Cap a single flush at 4 KB to avoid pathological lines.
            await adapter.sendMessage(chatId, line.slice(0, 4096))
          }
        }
      }

      for await (const chunk of this.agent.run({
        message,
        sessionKey,
        platform,
        chatId,
        image,
        mcpServers,
        canUseTool,
        history,
        composioUserId
      })) {
        console.log(`[Runner] chunk type=${chunk.type}`, chunk.type === 'text' ? `len=${chunk.content?.length}` : chunk.type === 'error' ? `err=${JSON.stringify(chunk.error)}` : '')
        // Surface errors immediately rather than returning empty text
        if (chunk.type === 'error') {
          throw new Error(typeof chunk.error === 'string' ? chunk.error : JSON.stringify(chunk.error))
        }
        // Accumulate text
        if (chunk.type === 'text') {
          currentText += chunk.content
          fullText += chunk.content
          // Live per-line flush for streaming-capable adapters.
          if (streamPerLine) await flushLines()
        }

        // Tool called - send accumulated text first (only in interactive mode)
        if ((chunk.type === 'tool_use' || chunk.type === 'tool') && currentText.trim() && adapter) {
          await adapter.sendMessage(chatId, currentText.trim())
          currentText = ''
          // Resume typing indicator after sending
          if (adapter.sendTyping) adapter.sendTyping(chatId).catch(() => {})
        }

        // Done - send any remaining text (only in interactive mode)
        if (chunk.type === 'done' && currentText.trim() && adapter) {
          await adapter.sendMessage(chatId, currentText.trim())
        }
      }
      } finally {
        if (typingInterval) clearInterval(typingInterval)
      }

      // Record full response in transcript
      this.sessionManager.appendTranscript(sessionKey, {
        role: 'assistant',
        content: fullText
      })

      return fullText
    } catch (error) {
      console.error(`Agent run failed for ${sessionKey}:`, error)
      throw error
    }
  }

  /**
   * Abort a running query
   */
  abort(sessionKey) {
    return this.agent.abort(sessionKey)
  }
}
