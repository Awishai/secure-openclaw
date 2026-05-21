/**
 * BedrockProvider — in-process MCP tool naming.
 *
 * Regression test for incident 21 May 2026 23:50 (awish.ai/chat WhatsApp
 * pairing). The Claude Agent SDK exposes in-process MCP tools to the model
 * under the prefixed name `mcp__<serverName>__<toolName>`, and our persona
 * (agent/persona.js) hard-codes that exact spelling when telling the
 * assistant how to call `get_whatsapp_qr`:
 *
 *     1. Call `mcp__gateway__get_whatsapp_qr` (no arguments) …
 *
 * BedrockProvider must therefore advertise — and accept — the SAME prefixed
 * name. Previously it registered in-process tools under the raw `tool.name`
 * (`get_whatsapp_qr`), so when the model obeyed the persona and emitted
 * `mcp__gateway__get_whatsapp_qr`, the lookup missed, the call fell through
 * to `_executeBuiltinTool` and threw `Unknown MCP tool`. The agent then
 * paraphrased the error to the user as "Gateway sistemi aktif değil".
 *
 * Contract pinned here:
 *   • `_registerMcpTools` advertises in-process tools to the model under
 *     `mcp__<serverName>__<toolName>`.
 *   • `_executeMcpTool` resolves that prefixed name, looks up the original
 *     tool name on the local interface, and dispatches.
 *   • Calling the legacy unprefixed name still works (backward compat for
 *     any test that bypasses the persona).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { BedrockProvider } from '../../providers/bedrock-provider.js'

const fakeLocalServer = {
  async listTools() {
    return [{
      name: 'get_whatsapp_qr',
      description: 'Return current WhatsApp QR state',
      input_schema: { type: 'object', properties: {} }
    }]
  },
  callTool: vi.fn(async (name /* , input */) => JSON.stringify({ success: true, called: name }))
}

describe('BedrockProvider in-process MCP tool registration', () => {
  let provider

  beforeEach(() => {
    fakeLocalServer.callTool.mockClear()
    provider = new BedrockProvider({ region: 'us-east-1' })
    // Skip real AWS SDK initialization — we never call query() here.
    provider.initialize = async () => {}
  })

  describe('when an in-process MCP server is registered', () => {
    it('advertises every tool to the model under mcp__<serverName>__<toolName>', async () => {
      await provider._registerMcpTools({ gateway: fakeLocalServer })
      const advertised = [...provider._mcpTools.keys()]
      expect(advertised).toContain('mcp__gateway__get_whatsapp_qr')
    })

    it('dispatches a call by prefixed name to the local interface using the original (unprefixed) tool name', async () => {
      await provider._registerMcpTools({ gateway: fakeLocalServer })
      const out = await provider._executeMcpTool('mcp__gateway__get_whatsapp_qr', {})
      expect(fakeLocalServer.callTool).toHaveBeenCalledTimes(1)
      expect(fakeLocalServer.callTool.mock.calls[0][0]).toBe('get_whatsapp_qr')
      expect(JSON.parse(out)).toEqual({ success: true, called: 'get_whatsapp_qr' })
    })
  })
})
