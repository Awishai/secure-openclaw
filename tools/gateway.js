import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'

/**
 * Gateway context - set by gateway before agent runs
 */
let gatewayContext = {
  gateway: null,
  currentPlatform: null,
  currentChatId: null,
  currentSessionKey: null
}

export function setGatewayContext(ctx) {
  gatewayContext = { ...gatewayContext, ...ctx }
}

export function getGatewayContext() {
  return gatewayContext
}

/**
 * Create Gateway MCP server with tools for interacting with the gateway
 */
export function createGatewayMcpServer() {
  return createSdkMcpServer({
    name: 'gateway',
    version: '1.0.0',
    tools: [
      tool(
        'send_message',
        'Send a message to a specific chat on any connected platform. Use this to proactively message users or send to different chats.',
        {
          platform: z.enum(['whatsapp', 'imessage', 'telegram', 'signal']).describe('The messaging platform'),
          chat_id: z.string().describe('The chat ID to send to (e.g., phone@s.whatsapp.net for WhatsApp)'),
          message: z.string().describe('The message text to send')
        },
        async ({ platform, chat_id, message }) => {
          const { gateway } = gatewayContext
          if (!gateway) {
            return { success: false, error: 'Gateway not available' }
          }

          const adapter = gateway.adapters.get(platform)
          if (!adapter) {
            return { success: false, error: `Platform ${platform} not connected` }
          }

          try {
            await adapter.sendMessage(chat_id, message)
            return { success: true, platform, chat_id, message_length: message.length }
          } catch (err) {
            return { success: false, error: err.message }
          }
        }
      ),

      tool(
        'list_platforms',
        'List all connected messaging platforms and their status',
        {},
        async () => {
          const { gateway } = gatewayContext
          if (!gateway) {
            return { success: false, error: 'Gateway not available' }
          }

          const platforms = []
          for (const [name, adapter] of gateway.adapters) {
            platforms.push({
              name,
              connected: !!adapter.sock || !!adapter.bot || !!adapter.process
            })
          }

          return { success: true, platforms }
        }
      ),

      tool(
        'get_queue_status',
        'Get the current queue status for all sessions or a specific session',
        {
          session_key: z.string().optional().describe('Optional session key to check specific session')
        },
        async ({ session_key }) => {
          const { gateway } = gatewayContext
          if (!gateway) {
            return { success: false, error: 'Gateway not available' }
          }

          if (session_key) {
            const status = gateway.agentRunner.getQueueStatus(session_key)
            return { success: true, session: session_key, ...status }
          }

          const globalStats = gateway.agentRunner.getGlobalStats()
          return { success: true, ...globalStats }
        }
      ),

      tool(
        'get_current_context',
        'Get information about the current conversation context (platform, chat, session)',
        {},
        async () => {
          const { currentPlatform, currentChatId, currentSessionKey } = gatewayContext
          return {
            success: true,
            platform: currentPlatform,
            chat_id: currentChatId,
            session_key: currentSessionKey
          }
        }
      ),

      tool(
        'list_sessions',
        'List all active sessions with their last activity time',
        {},
        async () => {
          const { gateway } = gatewayContext
          if (!gateway) {
            return { success: false, error: 'Gateway not available' }
          }

          const sessions = []
          for (const [key, data] of gateway.agentRunner.agent.sessions) {
            sessions.push({
              key,
              message_count: data.messageCount,
              last_activity: new Date(data.lastActivity).toISOString(),
              created: new Date(data.createdAt).toISOString()
            })
          }

          return { success: true, sessions, count: sessions.length }
        }
      ),

      tool(
        'broadcast_message',
        'Send a message to multiple chats across platforms. Use with caution.',
        {
          targets: z.array(z.object({
            platform: z.enum(['whatsapp', 'imessage', 'telegram', 'signal']),
            chat_id: z.string()
          })).describe('Array of targets to send to'),
          message: z.string().describe('The message to broadcast')
        },
        async ({ targets, message }) => {
          const { gateway } = gatewayContext
          if (!gateway) {
            return { success: false, error: 'Gateway not available' }
          }

          const results = []
          for (const target of targets) {
            const adapter = gateway.adapters.get(target.platform)
            if (!adapter) {
              results.push({ ...target, success: false, error: 'Platform not connected' })
              continue
            }

            try {
              await adapter.sendMessage(target.chat_id, message)
              results.push({ ...target, success: true })
            } catch (err) {
              results.push({ ...target, success: false, error: err.message })
            }
          }

          const successful = results.filter(r => r.success).length
          return { success: true, sent: successful, failed: results.length - successful, results }
        }
      )
    ]
  })
}

/**
 * Local interface for the Bedrock provider (which cannot call in-process SDK servers via HTTP).
 * Exposes listTools() and callTool() so the Bedrock provider can register and invoke
 * gateway tools without going through any HTTP transport.
 */
export const gatewayLocalInterface = {
  async listTools() {
    return [
      {
        name: 'send_message',
        description: 'Send a message to a specific chat on any connected platform. Use this to proactively message users or send to different chats.',
        input_schema: {
          type: 'object',
          properties: {
            platform: { type: 'string', enum: ['whatsapp', 'imessage', 'telegram', 'signal'], description: 'The messaging platform' },
            chat_id: { type: 'string', description: 'The chat ID to send to' },
            message: { type: 'string', description: 'The message text to send' }
          },
          required: ['platform', 'chat_id', 'message']
        }
      },
      {
        name: 'list_platforms',
        description: 'List all connected messaging platforms and their status',
        input_schema: { type: 'object', properties: {} }
      },
      {
        name: 'get_queue_status',
        description: 'Get the current queue status for all sessions or a specific session',
        input_schema: {
          type: 'object',
          properties: {
            session_key: { type: 'string', description: 'Optional session key to check specific session' }
          }
        }
      },
      {
        name: 'get_current_context',
        description: 'Get information about the current conversation context (platform, chat, session)',
        input_schema: { type: 'object', properties: {} }
      },
      {
        name: 'list_sessions',
        description: 'List all active sessions with their last activity time',
        input_schema: { type: 'object', properties: {} }
      },
      {
        name: 'broadcast_message',
        description: 'Send a message to multiple chats across platforms. Use with caution.',
        input_schema: {
          type: 'object',
          properties: {
            targets: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  platform: { type: 'string', enum: ['whatsapp', 'imessage', 'telegram', 'signal'] },
                  chat_id: { type: 'string' }
                }
              },
              description: 'Array of targets to send to'
            },
            message: { type: 'string', description: 'The message to broadcast' }
          },
          required: ['targets', 'message']
        }
      }
    ]
  },

  async callTool(name, input) {
    switch (name) {
      case 'send_message': {
        const { gateway } = gatewayContext
        if (!gateway) return JSON.stringify({ success: false, error: 'Gateway not available' })
        const adapter = gateway.adapters.get(input.platform)
        if (!adapter) return JSON.stringify({ success: false, error: `Platform ${input.platform} not connected` })
        try {
          await adapter.sendMessage(input.chat_id, input.message)
          return JSON.stringify({ success: true, platform: input.platform, chat_id: input.chat_id, message_length: input.message.length })
        } catch (err) {
          return JSON.stringify({ success: false, error: err.message })
        }
      }
      case 'list_platforms': {
        const { gateway } = gatewayContext
        if (!gateway) return JSON.stringify({ success: false, error: 'Gateway not available' })
        const platforms = []
        for (const [name, adapter] of gateway.adapters) {
          platforms.push({ name, connected: !!adapter.sock || !!adapter.bot || !!adapter.process })
        }
        return JSON.stringify({ success: true, platforms })
      }
      case 'get_queue_status': {
        const { gateway } = gatewayContext
        if (!gateway) return JSON.stringify({ success: false, error: 'Gateway not available' })
        if (input.session_key) {
          const status = gateway.agentRunner.getQueueStatus(input.session_key)
          return JSON.stringify({ success: true, session: input.session_key, ...status })
        }
        return JSON.stringify({ success: true, ...gateway.agentRunner.getGlobalStats() })
      }
      case 'get_current_context': {
        const { currentPlatform, currentChatId, currentSessionKey } = gatewayContext
        return JSON.stringify({ success: true, platform: currentPlatform, chat_id: currentChatId, session_key: currentSessionKey })
      }
      case 'list_sessions': {
        const { gateway } = gatewayContext
        if (!gateway) return JSON.stringify({ success: false, error: 'Gateway not available' })
        const sessions = []
        for (const [key, data] of gateway.agentRunner.agent.sessions) {
          sessions.push({ key, message_count: data.messageCount, last_activity: new Date(data.lastActivity).toISOString(), created: new Date(data.createdAt).toISOString() })
        }
        return JSON.stringify({ success: true, sessions, count: sessions.length })
      }
      case 'broadcast_message': {
        const { gateway } = gatewayContext
        if (!gateway) return JSON.stringify({ success: false, error: 'Gateway not available' })
        const results = []
        for (const target of (input.targets || [])) {
          const adapter = gateway.adapters.get(target.platform)
          if (!adapter) { results.push({ ...target, success: false, error: 'Platform not connected' }); continue }
          try {
            await adapter.sendMessage(target.chat_id, input.message)
            results.push({ ...target, success: true })
          } catch (err) {
            results.push({ ...target, success: false, error: err.message })
          }
        }
        const successful = results.filter(r => r.success).length
        return JSON.stringify({ success: true, sent: successful, failed: results.length - successful, results })
      }
      default:
        throw new Error(`Unknown gateway tool: ${name}`)
    }
  }
}