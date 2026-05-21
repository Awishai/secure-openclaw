import QRCode from 'qrcode'

/**
 * Render a Baileys WhatsApp pairing string into a scannable PNG.
 *
 * The pairing string rotates every ~20 seconds, so callers should always
 * pull the latest one from the adapter and never cache the resulting PNG
 * past that window.
 *
 * @param {string} qrString  Raw pairing payload from Baileys `connection.update`.
 * @returns {Promise<Buffer>} PNG image as a Node Buffer.
 * @throws {Error} when qrString is not a non-empty string.
 */
export async function renderQrPng(qrString) {
  if (typeof qrString !== 'string' || qrString.length === 0) {
    throw new Error('renderQrPng: qr must be a non-empty string')
  }
  return QRCode.toBuffer(qrString, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 320
  })
}
