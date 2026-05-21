/**
 * WhatsApp QR PNG renderer — pure function.
 *
 * Why a separate module?
 * ──────────────────────
 * The WhatsApp adapter speaks the wire protocol; turning a pairing string
 * into a scannable PNG is an unrelated concern (different lib, different
 * test target, reusable from a webchat route AND from a future Telegram
 * /qr command). Keeping the helper isolated also lets the webchat route
 * unit-test rendering without bringing up the Baileys socket.
 */
import { describe, it, expect } from 'vitest'
import { renderQrPng } from '../../lib/whatsapp-qr.js'

describe('renderQrPng', () => {
  describe('when given a valid pairing string', () => {
    it('returns a Buffer whose first 8 bytes are the PNG magic header', async () => {
      const buf = await renderQrPng('1@abcdef,1234567890,abcd==,5678==')

      expect(Buffer.isBuffer(buf)).toBe(true)
      // PNG magic: 89 50 4E 47 0D 0A 1A 0A
      expect(buf.slice(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      expect(buf.length).toBeGreaterThan(200) // smallest non-trivial QR is ~200B
    })
  })

  describe('when given a long pairing string', () => {
    it('still produces a PNG without throwing', async () => {
      const long = 'x'.repeat(500)
      const buf = await renderQrPng(long)
      expect(Buffer.isBuffer(buf)).toBe(true)
      expect(buf.slice(0, 4).toString('hex')).toBe('89504e47')
    })
  })

  describe('when given empty or non-string input', () => {
    it('rejects with a clear error rather than producing a blank PNG', async () => {
      await expect(renderQrPng('')).rejects.toThrow(/qr.*string|empty/i)
      await expect(renderQrPng(null)).rejects.toThrow(/qr.*string|empty/i)
      await expect(renderQrPng(undefined)).rejects.toThrow(/qr.*string|empty/i)
    })
  })
})
