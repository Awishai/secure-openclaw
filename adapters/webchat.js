import http from 'http'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import BaseAdapter from './base.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * WebChat adapter — serves an embeddable chat UI over HTTP.
 *
 * Architecture:
 *  - GET  /          → serves chat.html (the embeddable widget)
 *  - GET  /events    → SSE stream; pushes agent replies to browser
 *  - POST /message   → receives user messages from browser
 *  - OPTIONS *       → CORS preflight
 *
 * Each browser tab gets its own sessionId (= chatId), which is used as
 * the agent session key just like a Telegram chatId.
 *
 * Embed on any page with:
 *   <iframe src="http://localhost:4097" style="width:400px;height:600px;border:none"></iframe>
 *
 * Or open directly in a browser tab: http://localhost:4097
 */
export default class WebChatAdapter extends BaseAdapter {
  constructor(config) {
    super(config)
    /** @type {Map<string, import('http').ServerResponse>} sessionId → SSE response */
    this.sessions = new Map()
    /** @type {import('http').Server|null} */
    this.server = null
  }

  async start() {
    const port = this.config.port || 4097
    const corsOrigin = this.config.corsOrigin || '*'
    const secret = this.config.secret || null

    this.server = http.createServer((req, res) => {
      // ── CORS preflight ──────────────────────────────────────────────────────
      res.setHeader('Access-Control-Allow-Origin', corsOrigin)
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')

      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }

      const url = new URL(req.url, `http://localhost`)

      // ── Validate optional Bearer secret ────────────────────────────────────
      if (secret) {
        const authHeader = req.headers['authorization'] || ''
        const tokenParam = url.searchParams.get('secret') || ''
        const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : tokenParam
        if (provided !== secret) {
          res.writeHead(401, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'Unauthorized' }))
          return
        }
      }

      // ── Serve chat UI ───────────────────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/') {
        try {
          const html = readFileSync(join(__dirname, '..', 'assets', 'chat.html'), 'utf8')
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(html)
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'text/plain' })
          res.end('chat.html not found')
        }
        return
      }

      // ── SSE stream: agent → browser ─────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId')
        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'sessionId query param required' }))
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no' // disable nginx buffering if behind proxy
        })
        res.flushHeaders()

        this.sessions.set(sessionId, res)
        console.log(`[WebChat] Session opened: ${sessionId}`)

        // Keep-alive ping every 25 s to prevent proxy timeouts
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': ping\n\n')
          }
        }, 25_000)

        req.on('close', () => {
          clearInterval(keepAlive)
          this.sessions.delete(sessionId)
          console.log(`[WebChat] Session closed: ${sessionId}`)
        })

        return
      }

      // ── Receive user message: browser → agent ───────────────────────────────
      if (req.method === 'POST' && url.pathname === '/message') {
        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          try {
            const { sessionId, text } = JSON.parse(body)

            if (!sessionId || typeof sessionId !== 'string') {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'sessionId is required' }))
              return
            }
            if (!text || typeof text !== 'string' || text.trim().length === 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'text is required' }))
              return
            }
            if (text.length > 4000) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'Message too long (max 4000 chars)' }))
              return
            }

            this.emitMessage({
              chatId: sessionId,
              text: text.trim(),
              isGroup: false,
              sender: sessionId,
              mentions: [],
              raw: null
            })

            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: true }))
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Invalid JSON body' }))
          }
        })
        return
      }

      res.writeHead(404)
      res.end()
    })

    await new Promise((resolve, reject) => {
      this.server.listen(port, () => {
        console.log(`[WebChat] Chat UI → http://localhost:${port}`)
        console.log(`[WebChat] Embed:   <iframe src="http://localhost:${port}" style="width:420px;height:640px;border:none"></iframe>`)
        resolve()
      })
      this.server.on('error', reject)
    })
  }

  async stop() {
    for (const res of this.sessions.values()) {
      try { res.end() } catch { /* ignore */ }
    }
    this.sessions.clear()

    if (this.server) {
      await new Promise(resolve => this.server.close(resolve))
      this.server = null
    }
    console.log('[WebChat] Adapter stopped')
  }

  /**
   * Push a text message to the browser over SSE.
   * @param {string} chatId - The sessionId of the browser tab.
   * @param {string} text   - The message to send.
   */
  async sendMessage(chatId, text) {
    const res = this.sessions.get(chatId)
    if (!res || res.writableEnded) {
      console.warn(`[WebChat] No active SSE session for ${chatId}`)
      return
    }
    const payload = JSON.stringify({ text, timestamp: Date.now() })
    res.write(`event: message\ndata: ${payload}\n\n`)
  }

  /**
   * Signal that the agent turn is fully complete.
   * The ui-backend adapter waits for this event before resolving.
   * @param {string} chatId - The sessionId of the browser tab.
   */
  async sendDone(chatId) {
    const res = this.sessions.get(chatId)
    if (!res || res.writableEnded) return
    res.write(`event: done\ndata: {}\n\n`)
  }

  /**
   * Generate a session key scoped to the webchat adapter.
   * @param {string} agentId
   * @param {string} _platform
   * @param {{ chatId: string }} message
   */
  generateSessionKey(agentId, _platform, message) {
    return `agent:${agentId}:webchat:dm:${message.chatId}`
  }

  /**
   * WebChat messages always come from verified sessionIds — allow all.
   */
  shouldRespond() {
    return true
  }
}
