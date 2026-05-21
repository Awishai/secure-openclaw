/**
 * gateway tool `get_whatsapp_qr` — the bridge that lets the chat agent
 * surface the WhatsApp pairing QR INSIDE a conversation instead of asking
 * the user to look at pod logs.
 *
 * Contract:
 *   input:    {} (no args; tenant context is implicit)
 *   output:   {
 *     success: true,
 *     state: 'connected' | 'awaiting_scan' | 'initializing' | 'unavailable',
 *     qr_url?: string,            // when awaiting_scan: relative URL to a PNG
 *     jid?: string,               // when connected: which account is bound
 *     instructions: string,       // human-friendly hint the agent can echo
 *     expires_in_seconds?: number // QR typically rotates every ~20s
 *   }
 *
 * The tool is read-only and idempotent — calling it never mutates state
 * (no adapter restart, no socket reset). A separate explicit tool or env
 * variable can later add a "restart" verb if needed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

let setGatewayContext
let gatewayLocalInterface

beforeEach(async () => {
  vi.resetModules()
  const mod = await import('../../tools/gateway.js')
  setGatewayContext = mod.setGatewayContext
  gatewayLocalInterface = mod.gatewayLocalInterface
})

afterEach(() => {
  // Clear gateway context so suites don't leak.
  setGatewayContext({ gateway: null, currentPlatform: null, currentChatId: null, currentSessionKey: null })
})

function makeFakeGateway(whatsappAdapter) {
  return {
    adapters: new Map(whatsappAdapter ? [['whatsapp', whatsappAdapter]] : []),
    agentRunner: { agent: { sessions: new Map() }, getQueueStatus: () => ({}), getGlobalStats: () => ({}) }
  }
}

describe('gateway tool get_whatsapp_qr', () => {
  describe('when no WhatsApp adapter is registered (disabled in this deployment)', () => {
    it('returns state=unavailable with a clear instruction, not an error', async () => {
      setGatewayContext({ gateway: makeFakeGateway(null) })
      const raw = await gatewayLocalInterface.callTool('get_whatsapp_qr', {})
      const parsed = JSON.parse(raw)
      expect(parsed.success).toBe(true)
      expect(parsed.state).toBe('unavailable')
      expect(parsed.instructions).toMatch(/whatsapp.*(disabled|not.*enabled|unavailable)/i)
    })
  })

  describe('when the adapter reports connected', () => {
    it('returns state=connected with the jid and no qr_url', async () => {
      const adapter = {
        getQrState: () => ({ state: 'connected', jid: '905551112233@s.whatsapp.net', lid: null, qrString: null })
      }
      setGatewayContext({ gateway: makeFakeGateway(adapter) })
      const parsed = JSON.parse(await gatewayLocalInterface.callTool('get_whatsapp_qr', {}))
      expect(parsed.success).toBe(true)
      expect(parsed.state).toBe('connected')
      expect(parsed.jid).toBe('905551112233@s.whatsapp.net')
      expect(parsed.qr_url).toBeUndefined()
      expect(parsed.instructions).toMatch(/already.*connected|bağlı/i)
    })
  })

  describe('when the adapter reports awaiting_scan', () => {
    it('returns state=awaiting_scan with a public qr_url and an instruction to embed it as a markdown image', async () => {
      const adapter = {
        getQrState: () => ({ state: 'awaiting_scan', qrString: '1@abc,123,xx==,yy==', jid: null, lid: null })
      }
      setGatewayContext({ gateway: makeFakeGateway(adapter) })
      const parsed = JSON.parse(await gatewayLocalInterface.callTool('get_whatsapp_qr', {}))
      expect(parsed.success).toBe(true)
      expect(parsed.state).toBe('awaiting_scan')
      // Default prefix targets the awish.ai api-server proxy so the chat
      // client (which is NOT the openclaw webchat) can fetch the PNG.
      expect(parsed.qr_url).toBe('/api/openclaw/whatsapp/qr.png')
      expect(typeof parsed.expires_in_seconds).toBe('number')
      expect(parsed.instructions).toMatch(/markdown image|!\[/i)
      expect(parsed.instructions).toMatch(/cache.?bust|\?t=/i)
    })

    it('honours WHATSAPP_QR_URL_PREFIX override so the standalone webchat can ship /whatsapp/qr.png directly', async () => {
      const prev = process.env.WHATSAPP_QR_URL_PREFIX
      process.env.WHATSAPP_QR_URL_PREFIX = ''
      try {
        const adapter = {
          getQrState: () => ({ state: 'awaiting_scan', qrString: 'x', jid: null, lid: null })
        }
        setGatewayContext({ gateway: makeFakeGateway(adapter) })
        const parsed = JSON.parse(await gatewayLocalInterface.callTool('get_whatsapp_qr', {}))
        expect(parsed.qr_url).toBe('/whatsapp/qr.png')
      } finally {
        if (prev === undefined) delete process.env.WHATSAPP_QR_URL_PREFIX
        else process.env.WHATSAPP_QR_URL_PREFIX = prev
      }
    })
  })

  describe('when the adapter is still initializing', () => {
    it('returns state=initializing with a retry hint', async () => {
      const adapter = {
        getQrState: () => ({ state: 'initializing', qrString: null, jid: null, lid: null })
      }
      setGatewayContext({ gateway: makeFakeGateway(adapter) })
      const parsed = JSON.parse(await gatewayLocalInterface.callTool('get_whatsapp_qr', {}))
      expect(parsed.success).toBe(true)
      expect(parsed.state).toBe('initializing')
      expect(parsed.instructions).toMatch(/wait|bekle|try.*again|tekrar/i)
    })
  })

  describe('tool discovery', () => {
    it('lists get_whatsapp_qr with a description that mentions WhatsApp QR', async () => {
      const tools = await gatewayLocalInterface.listTools()
      const t = tools.find(x => x.name === 'get_whatsapp_qr')
      expect(t).toBeDefined()
      expect(t.description.toLowerCase()).toMatch(/whatsapp/)
      expect(t.description.toLowerCase()).toMatch(/qr/)
    })
  })
})
