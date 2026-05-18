/**
 * Unit tests for Gateway.executeAutomationAction and Gateway.scoreLeadFromPayload
 * Covers all 5 automation cases defined in docs/automation-examples.md
 *
 * All external dependencies (Composio, adapters, AgentRunner, HTTP) are mocked
 * so these tests run without any API credentials or running services.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

// ── Mocks are hoisted by Vitest before any import ────────────────────────────

vi.mock('../../config.js', () => ({
  default: {
    agentId: 'test-agent',
    agent: { allowedTools: [], maxTurns: 5, provider: 'claude', opencode: {} },
    whatsapp: { enabled: false, allowedDMs: [], allowedGroups: [] },
    imessage: { enabled: false, allowedDMs: [], allowedGroups: [] },
    telegram: { enabled: false, token: '', allowedDMs: ['*'], allowedGroups: [] },
    signal:   { enabled: false, phoneNumber: '', allowedDMs: [], allowedGroups: [] }
  }
}))

vi.mock('@composio/core', () => ({
  Composio: vi.fn().mockImplementation(() => ({
    create: vi.fn().mockResolvedValue({ mcp: { url: 'http://mock', headers: {} } }),
    triggers: {
      subscribe: vi.fn().mockResolvedValue(undefined),
      create:    vi.fn().mockResolvedValue({ id: 'mock-trigger-id' })
    },
    tools:             { execute: vi.fn().mockResolvedValue({ data: 'ok' }) },
    connectedAccounts: { list: vi.fn().mockResolvedValue({ items: [] }) }
  }))
}))

vi.mock('../../sessions/manager.js', () => ({
  default: vi.fn().mockImplementation(() => ({}))
}))

vi.mock('../../agent/runner.js', () => ({
  // Class-based mock so EventEmitter methods (on/off/emit) are always present
  // and are not wiped by clearMocks between test runs.
  default: class MockAgentRunner {
    constructor () {
      this.agent = {
        cronScheduler: { on () { return this } },
        provider:       {},
        stopCron:       vi.fn(),
        gateway:        null
      }
      this.setMcpServers     = vi.fn()
      this.enqueueRun        = vi.fn(async () => 'runner response')
      this.enqueueBackground = vi.fn(async () => 'background response')
      this.getQueueStatus    = vi.fn(() => ({ pending: 0 }))
    }
    on  () { return this }
    off () { return this }
    emit () { return false }
  }
}))

vi.mock('../../commands/handler.js', () => ({
  default: vi.fn().mockImplementation(() => ({
    execute:           vi.fn().mockResolvedValue({ handled: false }),
    handlePendingReply: vi.fn().mockReturnValue(false)
  }))
}))

vi.mock('../../tools/triggers.js', () => ({
  automationManager: {
    getAll:  vi.fn().mockReturnValue([]),
    create:  vi.fn()
  },
  consumePendingOAuth: vi.fn().mockReturnValue(null),
  clearPendingOAuth:   vi.fn(),
  getUserTimezone:     vi.fn().mockReturnValue('Europe/Istanbul')
}))

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn().mockResolvedValue('data:image/png;base64,mock') }
}))

// Prevent the HTTP server from actually binding to a port
vi.mock('http', () => ({
  default: {
    createServer: vi.fn().mockReturnValue({
      listen: vi.fn(),
      close:  vi.fn()
    })
  }
}))

// Import AFTER mocks are registered (vi.mock hoisting guarantees this ordering)
import Gateway from '../../gateway.js'

// ── Shared test helpers ──────────────────────────────────────────────────────

/**
 * Creates a fresh Gateway instance with its Composio and AgentRunner
 * replaced by controllable vi.fn() mocks.
 */
function makeGateway () {
  const gw = new Gateway()
  gw.composio = {
    tools: { execute: vi.fn().mockResolvedValue({ data: 'ok' }) }
  }
  gw.agentRunner.enqueueBackground = vi.fn().mockResolvedValue('agent response')
  return gw
}

/** Builds a minimal automation object for a given action config. */
function auto (actionOverrides) {
  return { id: 'test-auto-001', action: actionOverrides }
}

// ─────────────────────────────────────────────────────────────────────────────
// scoreLeadFromPayload
// Case 2 — Hot/Warm/Cold scoring for property lead management
// ─────────────────────────────────────────────────────────────────────────────
describe('scoreLeadFromPayload', () => {
  let gw
  beforeEach(() => { gw = makeGateway() })

  describe('when using default scoring rules', () => {
    it('should return Hot when call_outcome contains "interested"', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'interested in property', call_count: 1 })).toBe('Hot')
    })

    it('should return Hot when call_outcome contains "callback"', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'wants callback tomorrow', call_count: 1 })).toBe('Hot')
    })

    it('should return Hot when Turkish keyword "takip" is present', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'takip edilecek', call_count: 1 })).toBe('Hot')
    })

    it('should return Hot when Turkish keyword "evet" is present', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'evet ilgileniyor', call_count: 1 })).toBe('Hot')
    })

    it('should return Cold when call_outcome contains "not interested"', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'not interested, remove me' })).toBe('Cold')
    })

    it('should return Cold when Turkish keyword "hayır" is present', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'hayır teşekkürler', call_count: 0 })).toBe('Cold')
    })

    it('should return Warm for a neutral outcome like "voicemail"', () => {
      expect(gw.scoreLeadFromPayload({ call_outcome: 'voicemail', call_count: 0 })).toBe('Warm')
    })

    it('should return Warm when payload is empty', () => {
      expect(gw.scoreLeadFromPayload({})).toBe('Warm')
    })
  })

  describe('when using custom scoring rules', () => {
    it('should use custom interested_keywords', () => {
      const rules = { interested_keywords: ['merak', 'belki'] }
      expect(gw.scoreLeadFromPayload({ call_outcome: 'biraz merak ettim', call_count: 1 }, rules)).toBe('Hot')
    })

    it('should use custom not_interested_keywords', () => {
      const rules = { not_interested_keywords: ['vazgeçtim'] }
      expect(gw.scoreLeadFromPayload({ call_outcome: 'vazgeçtim artık' }, rules)).toBe('Cold')
    })

    it('should respect hot_min_calls threshold — below threshold stays Warm', () => {
      const rules = { interested_keywords: ['evet'], hot_min_calls: 3 }
      expect(gw.scoreLeadFromPayload({ call_outcome: 'evet ilgili', call_count: 2 }, rules)).toBe('Warm')
    })

    it('should respect hot_min_calls threshold — at threshold becomes Hot', () => {
      const rules = { interested_keywords: ['evet'], hot_min_calls: 3 }
      expect(gw.scoreLeadFromPayload({ call_outcome: 'evet ilgili', call_count: 3 }, rules)).toBe('Hot')
    })
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — slack_notify (default / Case 1 B2B reporting)
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — slack_notify', () => {
  let gw
  beforeEach(() => { gw = makeGateway() })

  it('should call Composio SLACK_SEND_MESSAGE with rendered message and channel', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'slack_notify', channel: 'alerts', message_template: '⭐ {{user}} tetikledi' }),
      { user: 'altan' }
    )

    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'SLACK_SEND_MESSAGE',
      expect.objectContaining({
        arguments: expect.objectContaining({
          channel: 'alerts',
          text:    '⭐ altan tetikledi'
        })
      })
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — telegram_message
// Case 5 — TradingView stock alert → instant Telegram notification
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — telegram_message (Case 5: TradingView)', () => {
  let gw, mockTelegram
  beforeEach(() => {
    gw = makeGateway()
    mockTelegram = { sendMessage: vi.fn().mockResolvedValue(undefined) }
    gw.adapters.set('telegram', mockTelegram)
  })

  it('should send a rendered alert message to the configured chat_id', async () => {
    await gw.executeAutomationAction(
      auto({
        type:             'telegram_message',
        chat_id:          '123456789',
        message_template: '📈 *{{ticker}}* — {{condition}}, Fiyat: {{close}}'
      }),
      { ticker: 'AAPL', condition: 'RSI oversold', close: '174.50' }
    )

    expect(mockTelegram.sendMessage).toHaveBeenCalledWith(
      '123456789',
      '📈 *AAPL* — RSI oversold, Fiyat: 174.50'
    )
  })

  it('should log a warning when the telegram adapter has not been initialised', async () => {
    gw.adapters.delete('telegram')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await gw.executeAutomationAction(auto({ type: 'telegram_message', chat_id: '1' }), {})
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Telegram adapter not available'))
    warnSpy.mockRestore()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — email_notify
// Case 2 — Property lead follow-up email after call outcome update
// Case 4 — Outbound cold-email via SendGrid
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — email_notify (Cases 2 & 4)', () => {
  let gw
  beforeEach(() => { gw = makeGateway() })

  it('should call GMAIL_SEND_EMAIL with rendered subject and body', async () => {
    await gw.executeAutomationAction(
      auto({
        type:             'email_notify',
        to:               'lead@example.com',
        subject:          '{{property_address}} — Fırsatlar',
        message_template: 'Merhaba {{first_name}}, yeni tekliflerimiz var.'
      }),
      { property_address: 'Bahçelievler No:5', first_name: 'Ahmet' }
    )

    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'GMAIL_SEND_EMAIL',
      expect.objectContaining({
        arguments: expect.objectContaining({
          recipient_email: 'lead@example.com',
          subject:         'Bahçelievler No:5 — Fırsatlar',
          body:            'Merhaba Ahmet, yeni tekliflerimiz var.'
        })
      })
    )
  })

  it('should use the custom email_tool when specified (e.g. SendGrid)', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'email_notify', email_tool: 'SENDGRID_SEND_EMAIL', to: 'x@y.com', subject: 'Hi', message_template: 'Test' }),
      {}
    )
    expect(gw.composio.tools.execute).toHaveBeenCalledWith('SENDGRID_SEND_EMAIL', expect.anything())
  })

  it('should use a default subject when none is provided', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'email_notify', to: 'x@y.com', message_template: 'Body' }),
      {}
    )
    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'GMAIL_SEND_EMAIL',
      expect.objectContaining({
        arguments: expect.objectContaining({ subject: 'Automated notification' })
      })
    )
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — sms_notify
// Case 2 — Auto-SMS after call outcome update (Google Sheets trigger)
// Case 4 — Outbound SMS outreach (Brevo transactional / Composio override)
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — sms_notify (Cases 2 & 4)', () => {
  let gw
  beforeEach(() => {
    gw = makeGateway()
    process.env.BREVO_API_KEY = 'test-brevo-key'
    process.env.SMS_SENDER_NAME = 'Awish'
    // Stub the internal Brevo HTTP helper so we don't make real network calls
    gw.sendBrevoSms = vi.fn().mockResolvedValue({ messageId: 'mock-id' })
  })

  it('should send via Brevo transactional HTTP when no sms_tool is set', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sms_notify', to: '+905551234567', message_template: 'Merhaba {{first_name}}, aramanız için teşekkürler!' }),
      { first_name: 'Mehmet' }
    )

    expect(gw.sendBrevoSms).toHaveBeenCalledWith(
      expect.objectContaining({
        to:      '+905551234567',
        content: 'Merhaba Mehmet, aramanız için teşekkürler!'
      })
    )
    expect(gw.composio.tools.execute).not.toHaveBeenCalled()
  })

  it('should use sender from action.from when provided', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sms_notify', to: '+905550000001', from: 'MyCo', message_template: 'Hi' }),
      {}
    )
    expect(gw.sendBrevoSms).toHaveBeenCalledWith(
      expect.objectContaining({ sender: 'MyCo' })
    )
  })

  it('should call a Composio tool when action.sms_tool is set (e.g. CallPage)', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sms_notify', sms_tool: 'CALLPAGE_CREATE_SMS_MESSAGE', to: '+905550000002', message_template: 'Test' }),
      {}
    )
    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'CALLPAGE_CREATE_SMS_MESSAGE',
      expect.objectContaining({
        arguments: expect.objectContaining({ to: '+905550000002' })
      })
    )
    expect(gw.sendBrevoSms).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — crm_create_lead
// Case 1 — B2B lead ops: LinkedIn → Apollo enrichment → Close/HubSpot
// Case 4 — Qualified lead handoff to CRM after SMS conversation
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — crm_create_lead (Cases 1 & 4)', () => {
  let gw
  beforeEach(() => { gw = makeGateway() })

  it('should call HUBSPOTCRM_CREATE_CONTACT with default lead properties', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'crm_create_lead' }),
      { email: 'ali@startup.io', first_name: 'Ali', last_name: 'Yılmaz' }
    )

    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'HUBSPOTCRM_CREATE_CONTACT',
      expect.objectContaining({
        arguments: expect.objectContaining({
          properties: expect.objectContaining({
            email:     'ali@startup.io',
            firstname: 'Ali',
            lastname:  'Yılmaz'
          })
        })
      })
    )
  })

  it('should use the custom crm_tool (e.g. Close CRM) when specified', async () => {
    await gw.executeAutomationAction(
      auto({
        type:     'crm_create_lead',
        crm_tool: 'CLOSE_CREATE_LEAD',
        lead_properties: { email: '{{email}}', name: '{{full_name}}' }
      }),
      { email: 'ali@startup.io', full_name: 'Ali Yılmaz' }
    )
    expect(gw.composio.tools.execute).toHaveBeenCalledWith('CLOSE_CREATE_LEAD', expect.anything())
  })

  it('should render template placeholders inside lead_properties', async () => {
    await gw.executeAutomationAction(
      auto({
        type:     'crm_create_lead',
        lead_properties: { email: '{{email}}', lifecyclestage: 'lead' }
      }),
      { email: 'zeynep@company.com' }
    )

    const call = gw.composio.tools.execute.mock.calls[0]
    expect(call[1].arguments.properties.email).toBe('zeynep@company.com')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — sheets_update
// Case 2 — Write Hot/Warm/Cold score back to Google Sheets
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — sheets_update (Case 2: lead scoring)', () => {
  let gw
  beforeEach(() => { gw = makeGateway() })

  it('should write Hot to the scored range when lead is interested', async () => {
    await gw.executeAutomationAction(
      auto({
        type:           'sheets_update',
        spreadsheet_id: 'sheet-abc-123',
        range:          'H{{row_number}}',
        write_score:    true,
        scoring_rules:  {}
      }),
      { row_number: '42', call_outcome: 'interested', call_count: '1' }
    )

    expect(gw.composio.tools.execute).toHaveBeenCalledWith(
      'GOOGLESHEETS_UPDATE_SPREADSHEET_VALUE',
      expect.objectContaining({
        arguments: expect.objectContaining({
          spreadsheet_id: 'sheet-abc-123',
          range_a1:       'H42',
          value:          'Hot'
        })
      })
    )
  })

  it('should write Cold when the call outcome is negative', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sheets_update', spreadsheet_id: 'S1', range: 'H{{row_number}}', write_score: true, scoring_rules: {} }),
      { row_number: '10', call_outcome: 'not interested', call_count: '0' }
    )
    const args = gw.composio.tools.execute.mock.calls[0][1].arguments
    expect(args.value).toBe('Cold')
  })

  it('should write Warm for a neutral outcome', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sheets_update', spreadsheet_id: 'S1', range: 'H{{row_number}}', write_score: true, scoring_rules: {} }),
      { row_number: '7', call_outcome: 'voicemail', call_count: '0' }
    )
    const args = gw.composio.tools.execute.mock.calls[0][1].arguments
    expect(args.value).toBe('Warm')
  })

  it('should write the rendered template text when write_score is false', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'sheets_update', spreadsheet_id: 'S1', range: 'I{{row_number}}', write_score: false, message_template: '{{note}}' }),
      { row_number: '5', note: 'Geri aranacak' }
    )
    const args = gw.composio.tools.execute.mock.calls[0][1].arguments
    expect(args.value).toBe('Geri aranacak')
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — multi_notify
// Case 4 — Webflow form → SMS + CRM creation in parallel
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — multi_notify (Case 4: outbound fan-out)', () => {
  let gw, mockWa
  beforeEach(() => {
    gw = makeGateway()
    mockWa = { sendMessage: vi.fn().mockResolvedValue(undefined) }
    gw.adapters.set('whatsapp', mockWa)
    // Stub Brevo so multi_notify's sms_notify channel doesn't hit the network
    gw.sendBrevoSms = vi.fn().mockResolvedValue({ messageId: 'mock' })
  })

  it('should dispatch to all channels concurrently and complete without error', async () => {
    await gw.executeAutomationAction(
      auto({
        type: 'multi_notify',
        channels: [
          { type: 'sms_notify',       to: '+905550000001', message_template: 'SMS for {{first_name}}' },
          { type: 'whatsapp_message', chat_id: '905550000001@s.whatsapp.net', message_template: 'WA for {{first_name}}' }
        ]
      }),
      { first_name: 'Zeynep' }
    )

    expect(gw.sendBrevoSms).toHaveBeenCalledWith(
      expect.objectContaining({ to: '+905550000001', content: 'SMS for Zeynep' })
    )
    expect(mockWa.sendMessage).toHaveBeenCalledWith(
      '905550000001@s.whatsapp.net',
      'WA for Zeynep'
    )
  })

  it('should still succeed when one channel fails', async () => {
    gw.adapters.delete('whatsapp')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(
      gw.executeAutomationAction(
        auto({
          type: 'multi_notify',
          channels: [
            { type: 'sms_notify', to: '+1', message_template: 'Hi' },
            { type: 'whatsapp_message', chat_id: 'missing', message_template: 'Hi' }
          ]
        }),
        {}
      )
    ).resolves.not.toThrow()

    warnSpy.mockRestore()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — agent_invoke
// Case 1 — B2B pipeline (enrich + segment + CRM write)
// Case 3 — Video generation (prompt → script → render)
// Case 4 — SMS reply analysis → qualify → CRM
// Case 5b — TradingView signal with enriched analysis
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — agent_invoke (Cases 1, 3, 4, 5b)', () => {
  let gw, mockTelegram
  beforeEach(() => {
    gw = makeGateway()
    mockTelegram = { sendMessage: vi.fn().mockResolvedValue(undefined) }
    gw.adapters.set('telegram', mockTelegram)
  })

  it('should enqueue the agent with the rendered task_template and send the response', async () => {
    await gw.executeAutomationAction(
      auto({
        type:          'agent_invoke',
        platform:      'telegram',
        chat_id:       '999',
        task_template: 'Yeni lead: {{full_name}} — zenginleştir ve CRM\'e yaz.'
      }),
      { full_name: 'Alper Bey' }
    )

    expect(gw.agentRunner.enqueueBackground).toHaveBeenCalledWith(
      'trigger:test-auto-001',
      expect.stringContaining("Yeni lead: Alper Bey — zenginleştir ve CRM'e yaz."),
      'telegram',
      '999'
    )
    expect(mockTelegram.sendMessage).toHaveBeenCalledWith('999', 'agent response')
  })

  it('should prepend [AUTOMATED TASK] header so the agent does not treat it as conversation', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'agent_invoke', platform: 'telegram', chat_id: '1', task_template: 'Do {{thing}}' }),
      { thing: 'lead enrichment' }
    )

    const [, prompt] = gw.agentRunner.enqueueBackground.mock.calls[0]
    expect(prompt).toMatch(/^\[AUTOMATED TASK\]/)
    expect(prompt).toContain('Do lead enrichment')
  })

  it('should include the full event payload in the prompt as JSON context', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'agent_invoke', platform: 'telegram', chat_id: '1', task_template: 'Analiz et' }),
      { ticker: 'NVDA', price: 890, condition: 'breakout' }
    )

    const [, prompt] = gw.agentRunner.enqueueBackground.mock.calls[0]
    expect(prompt).toContain('"ticker": "NVDA"')
  })

  it('should fall back to raw payload JSON when no task_template is given', async () => {
    await gw.executeAutomationAction(
      auto({ type: 'agent_invoke', platform: 'telegram', chat_id: '1' }),
      { ticker: 'TSLA', signal: 'buy' }
    )

    const [, prompt] = gw.agentRunner.enqueueBackground.mock.calls[0]
    expect(prompt).toContain('"ticker": "TSLA"')
  })

  it('should not call sendMessage when agent returns a falsy response', async () => {
    gw.agentRunner.enqueueBackground = vi.fn().mockResolvedValue(null)

    await gw.executeAutomationAction(
      auto({ type: 'agent_invoke', platform: 'telegram', chat_id: '1', task_template: 'x' }),
      {}
    )
    expect(mockTelegram.sendMessage).not.toHaveBeenCalled()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// executeAutomationAction — unknown type
// ─────────────────────────────────────────────────────────────────────────────
describe('executeAutomationAction — unknown type', () => {
  it('should log a warning and not throw', async () => {
    const gw = makeGateway()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await expect(gw.executeAutomationAction(auto({ type: 'fax_notify' }), {})).resolves.not.toThrow()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Unknown action type: fax_notify'))

    warnSpy.mockRestore()
  })
})
