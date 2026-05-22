import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  downloadMediaMessage
} from '@whiskeysockets/baileys'
import qrcode from 'qrcode-terminal'
import pino from 'pino'
import path from 'path'
import { fileURLToPath } from 'url'
import BaseAdapter from './base.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const AUTH_DIR = path.join(__dirname, '..', 'auth_whatsapp')

/**
 * WhatsApp adapter using Baileys
 * Supports text and image messages
 */
export default class WhatsAppAdapter extends BaseAdapter {
  constructor(config) {
    super(config)
    this.sock = null
    this.myJid = null
    this.myLid = null
    this.jidMap = new Map()
    this.latestQr = null
    this.sentMessageIds = new Set()
    // LID↔phone bidirectional maps (populated from contacts events)
    this.lidToPhone = new Map()
    this.phoneToLid = new Map()
    // Auto-reconnect tracking for QR expiry
    this._reconnectAttempts = 0
    this._maxReconnectAttempts = 10
    this._reconnectTimer = null
    // Normalize allowedDMs: accept bare numbers, add @s.whatsapp.net if missing
    this.config.allowedDMs = this.config.allowedDMs.map(entry => {
      if (entry === '*') return entry
      if (entry.includes('@')) return entry
      return `${entry}@s.whatsapp.net`
    })
  }

  async start() {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR)
    const { version } = await fetchLatestBaileysVersion()

    const logger = pino({ level: 'silent' })

    this.sock = makeWASocket({
      version,
      auth: state,
      logger,
      printQRInTerminal: false,
      generateHighQualityLinkPreview: false
    })

    this.sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update

      if (qr) {
        this.latestQr = qr
        this._reconnectAttempts = 0 // reset backoff on fresh QR
        console.log('\n[WhatsApp] Scan QR code to connect:')
        qrcode.generate(qr, { small: true })
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode
        console.log(`[WhatsApp] Connection closed. Status: ${statusCode}`)

        // Clear stale QR immediately so getQrState() returns 'initializing'
        // (not 'awaiting_scan') until a fresh QR arrives.
        this.latestQr = null

        if (statusCode === DisconnectReason.loggedOut) {
          console.log('[WhatsApp] Logged out. Please delete auth folder and restart.')
        } else if (this.myJid) {
          // Established session disconnected — reconnect immediately.
          console.log('[WhatsApp] Session lost. Reconnecting...')
          this.myJid = null
          this._scheduleReconnect(2000)
        } else {
          // QR was never scanned — reconnect with backoff to generate a new QR.
          if (this._reconnectAttempts < this._maxReconnectAttempts) {
            const delay = Math.min(5000 * Math.pow(2, this._reconnectAttempts), 60000)
            this._reconnectAttempts++
            console.log(`[WhatsApp] QR expired. Reconnecting in ${delay / 1000}s (attempt ${this._reconnectAttempts}/${this._maxReconnectAttempts})...`)
            this._scheduleReconnect(delay)
          } else {
            console.log('[WhatsApp] Max reconnect attempts reached. Will not retry automatically.')
          }
        }
      }

      if (connection === 'open') {
        this.latestQr = null
        this.myJid = this.sock.user?.id
        this.myLid = this.sock.user?.lid || null
        console.log(`[WhatsApp] Connected as ${this.myJid} (LID: ${this.myLid})`)

        // Always allow messaging yourself (self-DM) — add both phone JID and LID formats
        if (!this.config.allowedDMs.includes('*')) {
          if (this.myJid) {
            const selfJid = this.myJid.replace(/:.*@/, '@')
            if (!this.config.allowedDMs.includes(selfJid)) {
              this.config.allowedDMs.push(selfJid)
              console.log(`[WhatsApp] Auto-allowed self-DM (phone): ${selfJid}`)
            }
          }
          if (this.myLid) {
            const selfLid = this.myLid.replace(/:.*@/, '@')
            if (!this.config.allowedDMs.includes(selfLid)) {
              this.config.allowedDMs.push(selfLid)
              console.log(`[WhatsApp] Auto-allowed self-DM (LID): ${selfLid}`)
            }
          }
        }

        // Seed own LID↔phone mapping
        if (this.myJid && this.myLid) {
          this._mapContact(this.myJid, this.myLid)
        }

        // Resolve allowlisted phone numbers to LIDs
        this._resolveAllowlist()
      }
    })

    this.sock.ev.on('creds.update', saveCreds)

    // Learn LID↔phone mappings from all contact-related events
    const learnContacts = (contacts) => {
      let learned = 0
      for (const c of contacts) {
        if (c.id && c.lid) { this._mapContact(c.id, c.lid); learned++ }
      }
      if (learned) console.log(`[WhatsApp] Learned ${learned} contacts (total map: ${this.lidToPhone.size})`)
    }
    this.sock.ev.on('contacts.upsert', learnContacts)
    this.sock.ev.on('contacts.update', learnContacts)
    // History sync (fires on first connect, has contacts with both id+lid)
    this.sock.ev.on('messaging-history.set', ({ contacts }) => {
      if (contacts?.length) learnContacts(contacts)
    })

    this.sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return

      for (const msg of messages) {
        await this.handleMessage(msg)
      }
    })

    console.log('[WhatsApp] Adapter starting...')
  }

  _scheduleReconnect(delayMs) {
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer)
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null
      this.start().catch(err => console.error('[WhatsApp] Reconnect failed:', err.message))
    }, delayMs)
  }

  async stop() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
    if (this.sock) {
      this.sock.end()
      this.sock = null
    }
    console.log('[WhatsApp] Adapter stopped')
  }

  /**
   * Report the current pairing state in a shape the chat agent can hand
   * straight back to the user. Three states, never overlapping:
   *   - connected     : socket bound, myJid set; no scan needed.
   *   - awaiting_scan : Baileys emitted a QR string, ready to render.
   *   - initializing  : socket not yet open and no QR emitted.
   *
   * Pure read; never mutates adapter state.
   *
   * @returns {{state: 'connected'|'awaiting_scan'|'initializing', qrString: string|null, jid: string|null, lid: string|null}}
   */
  getQrState() {
    if (this.sock && this.myJid) {
      return { state: 'connected', qrString: null, jid: this.myJid, lid: this.myLid || null }
    }
    if (this.latestQr) {
      return { state: 'awaiting_scan', qrString: this.latestQr, jid: null, lid: null }
    }
    return { state: 'initializing', qrString: null, jid: null, lid: null }
  }

  async sendMessage(chatId, text) {
    if (!this.sock) {
      throw new Error('WhatsApp not connected')
    }

    const targetJid = this.jidMap?.get(chatId) || chatId
    const sentMsg = await this.sock.sendMessage(targetJid, { text })

    // Track sent message ID so we can filter out our own echoes in self-DMs
    if (sentMsg?.key?.id) {
      this.sentMessageIds.add(sentMsg.key.id)
      setTimeout(() => this.sentMessageIds.delete(sentMsg.key.id), 10000)
    }
  }

  async sendTyping(chatId) {
    if (!this.sock) return
    try {
      await this.sock.sendPresenceUpdate('composing', chatId)
    } catch (err) {
      // Ignore
    }
  }

  async stopTyping(chatId) {
    if (!this.sock) return
    try {
      await this.sock.sendPresenceUpdate('paused', chatId)
    } catch (err) {
      // Ignore
    }
  }

  async react(chatId, messageId, emoji) {
    if (!this.sock) return
    try {
      await this.sock.sendMessage(chatId, {
        react: { text: emoji, key: { remoteJid: chatId, id: messageId } }
      })
    } catch (err) {
      // Ignore
    }
  }

  /**
   * Download image from message
   */
  async downloadImage(msg) {
    try {
      const buffer = await downloadMediaMessage(
        msg,
        'buffer',
        {},
        {
          logger: pino({ level: 'silent' }),
          reuploadRequest: this.sock.updateMediaMessage
        }
      )
      return buffer
    } catch (err) {
      console.error('[WhatsApp] Failed to download image:', err.message)
      return null
    }
  }

  /**
   * At connection time, resolve allowlisted phone numbers to their LIDs
   * so we can match incoming LID-based messages against the phone allowlist.
   */
  async _resolveAllowlist() {
    const phoneEntries = this.config.allowedDMs.filter(e => e.endsWith('@s.whatsapp.net'))
    if (!phoneEntries.length || this.config.allowedDMs.includes('*')) return

    console.log(`[WhatsApp] Resolving ${phoneEntries.length} allowlisted numbers...`)
    for (const phoneJid of phoneEntries) {
      // Skip if already mapped
      if (this.phoneToLid.has(phoneJid)) continue
      const num = phoneJid.replace('@s.whatsapp.net', '')
      try {
        const [result] = await this.sock.onWhatsApp(num)
        if (result) {
          if (result.lid) {
            const lid = result.lid.replace(/:.*@/, '@')
            this._mapContact(phoneJid, lid)
            // Also add the LID to the allowlist directly
            if (!this.config.allowedDMs.includes(lid)) {
              this.config.allowedDMs.push(lid)
            }
            console.log(`[WhatsApp] Resolved ${num} → LID ${lid}`)
          }
        }
      } catch (err) {
        console.log(`[WhatsApp] Could not resolve ${num}: ${err.message}`)
      }
    }
    console.log(`[WhatsApp] Allowlist resolved (${this.lidToPhone.size} LID↔phone pairs)`)
  }

  /**
   * Store a LID↔phone mapping (strips :device suffixes)
   */
  _mapContact(phoneJid, lidJid) {
    const phone = phoneJid.replace(/:.*@/, '@')
    const lid = lidJid.replace(/:.*@/, '@')
    this.lidToPhone.set(lid, phone)
    this.phoneToLid.set(phone, lid)
  }

  /**
   * Check if a chatId is in the allowedDMs list.
   * Handles LID↔phone translation so users can just put phone numbers in the env var.
   */
  _isAllowedDM(chatId, allowedDMs) {
    if (allowedDMs.includes('*')) return true
    // Direct match (e.g. chatId is phone JID and allowlist has phone JID)
    if (allowedDMs.includes(chatId)) return true
    // Translate via map: chatId is LID → look up phone, or vice versa
    const alt = this.lidToPhone.get(chatId) || this.phoneToLid.get(chatId)
    if (alt && allowedDMs.includes(alt)) return true
    return false
  }

  async handleMessage(msg) {
    if (msg.key.fromMe) {
      if (this.sentMessageIds.has(msg.key.id)) {
        this.sentMessageIds.delete(msg.key.id)
        return // This is our own bot reply echoing back
      }
      // Otherwise this is the user messaging themselves — allow it through
    }

    const jid = msg.key.remoteJid
    const isGroup = jid?.endsWith('@g.us')
    const sender = isGroup ? msg.key.participant : jid

    // Early bail-out for DMs: check allowlist before any heavy work
    if (!isGroup) {
      if (!this._isAllowedDM(jid, this.config.allowedDMs)) {
        return
      }
    } else {
      // Early bail-out for groups: check group allowlist (mention check comes later)
      if (this.config.allowedGroups.length === 0) return
      if (!this.config.allowedGroups.includes('*') && !this.config.allowedGroups.includes(jid)) return
    }

    // Extract text
    let text = msg.message?.conversation ||
      msg.message?.extendedTextMessage?.text ||
      msg.message?.imageMessage?.caption ||
      msg.message?.videoMessage?.caption ||
      ''

    // Extract mentions (needed for group mention-gating)
    const mentions = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || []
    const myNumber = this.myJid?.split('@')[0]?.split(':')[0]
    const myLidNumber = this.myLid?.split('@')[0]?.split(':')[0]
    const isMentioned = mentions.some(m => {
      const mBase = m.split('@')[0]?.split(':')[0]
      return (myNumber && mBase === myNumber) || (myLidNumber && mBase === myLidNumber)
    })

    // Group mention-only gating — bail before downloading images
    if (isGroup && this.config.respondToMentionsOnly && !isMentioned) {
      return
    }

    // Check for image (only after passing security checks)
    let image = null
    if (msg.message?.imageMessage) {
      console.log('[WhatsApp] Downloading image...')
      const buffer = await this.downloadImage(msg)
      if (buffer) {
        image = {
          data: buffer.toString('base64'),
          mediaType: 'image/jpeg'
        }
        console.log('[WhatsApp] Image downloaded, size:', buffer.length)
      }
      if (!text) {
        text = '[Image]'
      }
    }

    if (!text && !image) return

    this.emitMessage({
      chatId: jid,
      text,
      isGroup,
      sender,
      mentions: isMentioned ? ['self'] : mentions,
      image,
      raw: msg
    })
  }
}
