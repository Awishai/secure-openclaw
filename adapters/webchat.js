import http from 'http'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import BaseAdapter from './base.js'
import { verifyIdentityToken } from '../lib/identity.js'
import { renderQrPng } from '../lib/whatsapp-qr.js'
import { getGatewayContext } from '../tools/gateway.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * Hard kill-switch for multi-tenant isolation.
 * When OPENCLAW_REQUIRE_USER_ID=true (default in production) the webchat
 * adapter rejects /message and /events requests that do not carry a userId.
 * Set to 'false' only for local development.
 */
const REQUIRE_USER_ID = (process.env.OPENCLAW_REQUIRE_USER_ID ?? 'true').toLowerCase() !== 'false'

/**
 * When OPENCLAW_IDENTITY_JWT_SECRET is set, every /events and /message call
 * MUST carry `Authorization: Bearer <token>` signed by the awish.ai api-server
 * with audience='openclaw'. The token's `sub` claim becomes the authoritative
 * userId — any userId in URL/body is ignored.
 *
 * If the env var is unset, identity enforcement is OFF (dev/standalone mode).
 * In production the api-server populates this secret via the deployment.
 */
const IDENTITY_SECRET = process.env.OPENCLAW_IDENTITY_JWT_SECRET || null

/** Validates the awish.ai user_id format: short, opaque, URL-safe. */
const VALID_USER_ID = /^[a-zA-Z0-9_-]{1,128}$/

/**
 * Pull the bearer token out of an Authorization header.
 * @param {string|undefined} authHeader
 * @returns {string|null}
 */
function extractBearer(authHeader) {
  if (!authHeader || typeof authHeader !== 'string') return null
  if (!authHeader.startsWith('Bearer ')) return null
  const token = authHeader.slice(7).trim()
  return token.length > 0 ? token : null
}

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
  static supportsStreaming = true

  constructor(config) {
    super(config)
    /** @type {Map<string, {res: import('http').ServerResponse, userId: string|null}>} sessionId → SSE session record */
    this.sessions = new Map()
    /** @type {import('http').Server|null} */
    this.server = null
  }

  async start() {
    const port = this.config.port || 4097
    const corsOrigin = this.config.corsOrigin || '*'
    const secret = this.config.secret || null

    this.server = http.createServer(async (req, res) => {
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

      // ── WhatsApp pairing QR (PNG) ───────────────────────────────────────────
      // Mirrors the auth posture of /events and /message: WEBCHAT_SECRET (above)
      // already gates everything; on top of that we require the identity bearer
      // when configured, so a leaked URL alone cannot hijack pairing.
      if (req.method === 'GET' && url.pathname === '/whatsapp/qr.png') {
        if (IDENTITY_SECRET) {
          const token = extractBearer(req.headers['authorization'])
          if (!token) {
            res.writeHead(401, { 'Content-Type': 'text/plain' })
            res.end('identity bearer required')
            return
          }
          try {
            verifyIdentityToken(token, { audience: 'openclaw', secret: IDENTITY_SECRET })
          } catch (err) {
            res.writeHead(401, { 'Content-Type': 'text/plain' })
            res.end(`invalid identity token: ${err.message}`)
            return
          }
        }
        const gw = getGatewayContext().gateway
        const wa = gw && gw.adapters ? gw.adapters.get('whatsapp') : null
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

      // ── SSE stream: agent → browser ─────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/events') {
        const sessionId = url.searchParams.get('sessionId')
        let userIdParam = url.searchParams.get('userId') || null

        // Identity bearer is authoritative when configured.
        if (IDENTITY_SECRET) {
          const token = extractBearer(req.headers['authorization'])
          if (!token) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Identity bearer token required' }))
            return
          }
          try {
            const claims = verifyIdentityToken(token, { audience: 'openclaw', secret: IDENTITY_SECRET })
            // sub from the token overrides whatever the client put in the URL.
            userIdParam = claims.sub
          } catch (err) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: `Invalid identity token: ${err.message}` }))
            return
          }
        }

        if (!sessionId) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'sessionId query param required' }))
          return
        }
        if (REQUIRE_USER_ID && !userIdParam) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'userId query param required (multi-tenant)' }))
          return
        }
        if (userIdParam && !VALID_USER_ID.test(userIdParam)) {
          res.writeHead(400, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ error: 'userId is malformed' }))
          return
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no' // disable nginx buffering if behind proxy
        })
        res.flushHeaders()

        // If another backend replica already has an SSE open for this session,
        // close it gracefully before replacing. This prevents the old replica
        // from receiving responses meant for this new connection.
        const existingSess = this.sessions.get(sessionId)
        if (existingSess && !existingSess.res.writableEnded) {
          try { existingSess.res.end() } catch { /* ignore */ }
        }

        this.sessions.set(sessionId, { res, userId: userIdParam })
        console.log(`[WebChat] Session opened: ${sessionId} (user=${userIdParam || 'anon'})`)

        // Keep-alive ping every 25 s to prevent proxy timeouts
        const keepAlive = setInterval(() => {
          if (!res.writableEnded) {
            res.write(': ping\n\n')
          }
        }, 25_000)

        req.on('close', () => {
          clearInterval(keepAlive)
          // Only delete if this connection is still the active one for this session.
          // A newer SSE connection from another backend replica may have replaced this one;
          // deleting it would orphan that replica and cause its responses to be lost.
          const current = this.sessions.get(sessionId)
          if (current && current.res === res) {
            this.sessions.delete(sessionId)
          }
          console.log(`[WebChat] Session closed: ${sessionId}`)
        })

        return
      }

      // ── Receive user message: browser → agent ───────────────────────────────
      if (req.method === 'POST' && url.pathname === '/message') {
        // Identity bearer check happens BEFORE we read the body so a bad
        // request is rejected cheaply.
        let verifiedUserId = null
        if (IDENTITY_SECRET) {
          const token = extractBearer(req.headers['authorization'])
          if (!token) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: 'Identity bearer token required' }))
            return
          }
          try {
            const claims = verifyIdentityToken(token, { audience: 'openclaw', secret: IDENTITY_SECRET })
            verifiedUserId = claims.sub
          } catch (err) {
            res.writeHead(401, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: `Invalid identity token: ${err.message}` }))
            return
          }
        }

        let body = ''
        req.on('data', chunk => { body += chunk })
        req.on('end', () => {
          try {
            const { sessionId, text, userId: bodyUserId } = JSON.parse(body)
            // Token sub wins over body when present.
            const userId = verifiedUserId || bodyUserId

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
            // Multi-tenant guard: in production every request must carry the awish.ai user_id.
            if (REQUIRE_USER_ID && (!userId || typeof userId !== 'string')) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'userId is required (multi-tenant isolation)' }))
              return
            }
            if (userId && (typeof userId !== 'string' || !VALID_USER_ID.test(userId))) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: 'userId is malformed' }))
              return
            }

            this.emitMessage({
              chatId: sessionId,
              text: text.trim(),
              isGroup: false,
              sender: sessionId,
              mentions: [],
              raw: null,
              meta: { userId: userId || null }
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
    for (const sess of this.sessions.values()) {
      try { sess.res.end() } catch { /* ignore */ }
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
    const sess = this.sessions.get(chatId)
    if (!sess || sess.res.writableEnded) {
      console.warn(`[WebChat] No active SSE session for ${chatId}`)
      return
    }
    // Per-line SSE framing: emit one `event: message` frame per newline-bounded
    // segment so consumers (api-server adapter → browser) can render a growing
    // assistant bubble in real time instead of a single final blob.
    const lines = String(text).split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      if (line.length === 0 && i < lines.length - 1) continue // skip blank intra-line
      const isLast = i === lines.length - 1
      const lineEnd = !isLast // every line except possibly the trailing partial ends with \n
      const payload = JSON.stringify({ text: line, lineEnd, timestamp: Date.now() })
      sess.res.write(`event: message\ndata: ${payload}\n\n`)
    }
  }

  /**
   * Signal that the agent turn is fully complete.
   * The ui-backend adapter waits for this event before resolving.
   * @param {string} chatId - The sessionId of the browser tab.
   */
  async sendDone(chatId) {
    const sess = this.sessions.get(chatId)
    if (!sess || sess.res.writableEnded) return
    sess.res.write(`event: done\ndata: {}\n\n`)
  }

  /**
   * Generate a session key scoped to the webchat adapter AND the awish.ai user.
   * Embedding the user id in the session key gives us per-tenant transcript
   * files, per-tenant memory namespacing, and a hard isolation boundary inside
   * the agent runner's queue map.
   * @param {string} agentId
   * @param {string} _platform
   * @param {{ chatId: string, meta?: { userId?: string } }} message
   */
  generateSessionKey(agentId, _platform, message) {
    const userId = message?.meta?.userId || 'anon'
    return `agent:${agentId}:webchat:user:${userId}:dm:${message.chatId}`
  }

  /**
   * WebChat messages always come from verified sessionIds — allow all.
   */
  shouldRespond() {
    return true
  }
}
