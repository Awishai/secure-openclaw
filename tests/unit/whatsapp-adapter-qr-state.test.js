/**
 * WhatsAppAdapter.getQrState() — the surface the chat agent uses to
 * discover whether a fresh QR is available, whether the bot is already
 * connected, or whether the socket hasn't published a QR yet.
 *
 * Three states we MUST report unambiguously:
 *   - connected      : socket is bound, scanning is pointless
 *   - awaiting_scan  : Baileys has emitted a QR, we have the raw string
 *   - initializing   : socket exists but no QR yet (startup race)
 *
 * The previous behaviour was: dump the QR to STDOUT via qrcode-terminal
 * and hope the operator looked at the pod logs. That obviously cannot
 * surface in a chat reply.
 */
import { describe, it, expect } from 'vitest'
import WhatsAppAdapter from '../../adapters/whatsapp.js'

function makeAdapter() {
  return new WhatsAppAdapter({ allowedDMs: [], allowedGroups: [] })
}

describe('WhatsAppAdapter.getQrState', () => {
  describe('when the socket is connected (myJid is set)', () => {
    it('reports state=connected and exposes the jid', () => {
      const a = makeAdapter()
      a.sock = { user: { id: '905551112233:5@s.whatsapp.net' } }
      a.myJid = '905551112233:5@s.whatsapp.net'
      a.myLid = '987654321@lid'

      const state = a.getQrState()
      expect(state.state).toBe('connected')
      expect(state.jid).toBe('905551112233:5@s.whatsapp.net')
      expect(state.lid).toBe('987654321@lid')
      expect(state.qrString).toBeNull()
    })
  })

  describe('when Baileys has emitted a pairing QR', () => {
    it('reports state=awaiting_scan and returns the raw pairing string', () => {
      const a = makeAdapter()
      a.sock = {} // socket exists but not yet bound
      a.myJid = null
      a.latestQr = '1@abcdef,1234567890,abcd==,5678=='

      const state = a.getQrState()
      expect(state.state).toBe('awaiting_scan')
      expect(state.qrString).toBe('1@abcdef,1234567890,abcd==,5678==')
      expect(state.jid).toBeNull()
    })
  })

  describe('when the adapter is starting up and no QR yet', () => {
    it('reports state=initializing', () => {
      const a = makeAdapter()
      a.sock = null
      a.myJid = null
      a.latestQr = null

      const state = a.getQrState()
      expect(state.state).toBe('initializing')
      expect(state.qrString).toBeNull()
      expect(state.jid).toBeNull()
    })
  })
})
