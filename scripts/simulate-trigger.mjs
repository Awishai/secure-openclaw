#!/usr/bin/env node
/**
 * simulate-trigger.mjs
 * ─────────────────────────────────────────────────────────────────────────────
 * Simulates a Composio trigger event against a RUNNING gateway to manually
 * test each of the 5 automation cases end-to-end.
 *
 * Prerequisites:
 *   1. Gateway must be running:  npm start
 *   2. Create the automation you want to test either via the chat ("yeni
 *      otomasyon kur…") or by directly editing
 *      ~/secure-openclaw/automations.json using the examples in
 *      docs/automation-examples.md.
 *   3. Copy .env.example → .env and fill in your real credentials.
 *
 * Usage:
 *   node scripts/simulate-trigger.mjs --case 5 --chat-id YOUR_TELEGRAM_CHAT_ID
 *   node scripts/simulate-trigger.mjs --case 2 --row 42 --outcome "interested"
 *   node scripts/simulate-trigger.mjs --list          # show available cases
 *
 * The script fires the trigger event directly into your automations.json
 * pipeline via the gateway's internal /simulate endpoint (added below).
 * ─────────────────────────────────────────────────────────────────────────────
 */

import 'dotenv/config'
import http  from 'http'
import https from 'https'
import fs    from 'fs'
import path  from 'path'
import os    from 'os'

// ── CLI args ─────────────────────────────────────────────────────────────────
const args = process.argv.slice(2)
const get  = (flag, def = null) => {
  const i = args.indexOf(flag)
  return i !== -1 ? args[i + 1] ?? true : def
}

const caseNum = Number(get('--case', 0))
const chatId  = get('--chat-id', process.env.TEST_CHAT_ID || '')
const rowNum  = get('--row',     '5')
const outcome = get('--outcome', 'interested')
const dryRun  = args.includes('--dry-run')
const list    = args.includes('--list')
const port    = Number(get('--port', process.env.PORT || 4096))

// ── Case definitions ─────────────────────────────────────────────────────────
const CASES = {
  1: {
    name:        'Case 1 — B2B Lead Pipeline (LinkedIn → CRM)',
    triggerSlug: 'LINKEDIN_CONNECTION_ADDED_EVENT',
    payload: {
      full_name: 'Alper Demirci',
      company:   'Startup A.Ş.',
      title:     'Head of Sales',
      email:     'alper@startup.com.tr',
      industry:  'SaaS',
      phone:     '+905321234567'
    }
  },
  2: {
    name:        'Case 2 — Property Lead Scoring + SMS/Email (Google Sheets)',
    triggerSlug: 'GOOGLESHEETS_ROW_UPDATED_EVENT',
    payload: {
      spreadsheet_id:   'YOUR_SPREADSHEET_ID',
      row_number:       rowNum,
      call_outcome:     outcome,
      call_count:       '2',
      first_name:       'Mehmet',
      last_name:        'Yıldız',
      phone:            '+905550000001',
      email:            'mehmet@example.com',
      property_address: 'Bahçelievler Mah. No:12'
    }
  },
  3: {
    name:        'Case 3 — AI Video Generation (prompt → final video)',
    triggerSlug: 'WEBHOOK_TRIGGER',
    payload: {
      video_idea: 'Yapay zeka ile 2025 yılında iş dünyasının dönüşümü — 60 saniyelik motivasyon videosu, Türkçe, modern çerçeveler ve infografiklerle.'
    }
  },
  4: {
    name:        'Case 4 — Outbound SMS Conversation (Twilio incoming reply)',
    triggerSlug: 'TWILIO_INCOMING_SMS_EVENT',
    payload: {
      from:          '+905550000002',
      body:          'Evet, daha fazla bilgi almak istiyorum, fiyatlar nedir?',
      to:            process.env.TWILIO_FROM_NUMBER || '+1XXXXXXXXXX',
      message_sid:   'SM_test_' + Date.now()
    }
  },
  5: {
    name:        'Case 5 — TradingView Stock Alert → Telegram',
    triggerSlug: 'WEBHOOK_TRIGGER',
    payload: {
      ticker:    'BIST:THYAO',
      condition: 'RSI < 30 — oversold signal',
      close:     '285.40',
      exchange:  'BIST',
      time:      new Date().toISOString(),
      interval:  '1H'
    }
  }
}

// ── --list ────────────────────────────────────────────────────────────────────
if (list) {
  console.log('\nAvailable test cases:\n')
  for (const [n, c] of Object.entries(CASES)) {
    console.log(`  --case ${n}  →  ${c.name}`)
  }
  console.log('\nExample:')
  console.log('  node scripts/simulate-trigger.mjs --case 5 --chat-id 123456789\n')
  process.exit(0)
}

if (!caseNum || !CASES[caseNum]) {
  console.error('\n❌  Please specify a valid --case (1-5). Run --list to see options.\n')
  process.exit(1)
}

if (!chatId) {
  console.warn('⚠️  --chat-id not set. Actions that need a chat ID will use the automation config value.')
}

// ── Simulation payload ────────────────────────────────────────────────────────
const testCase = CASES[caseNum]
const event    = {
  triggerSlug: testCase.triggerSlug,
  id:          `sim_${Date.now()}`,
  payload:     { ...testCase.payload, ...(chatId ? { chat_id: chatId } : {}) }
}

console.log(`\n🚀  Simulating: ${testCase.name}`)
console.log('─'.repeat(60))
console.log('Trigger slug :', event.triggerSlug)
console.log('Event ID     :', event.id)
console.log('Payload:\n', JSON.stringify(event.payload, null, 2))

if (dryRun) {
  console.log('\n✔  Dry-run mode — payload printed, nothing sent.')
  process.exit(0)
}

// ── Load automations.json to find matching automation ────────────────────────
const AUTOMATIONS_FILE = path.join(os.homedir(), 'secure-openclaw', 'automations.json')
if (!fs.existsSync(AUTOMATIONS_FILE)) {
  console.error(`\n❌  No automations file found at ${AUTOMATIONS_FILE}`)
  console.error('    Start the gateway once to create it, or add an automation via chat.\n')
  process.exit(1)
}

const automations = JSON.parse(fs.readFileSync(AUTOMATIONS_FILE, 'utf-8'))
const matching    = automations.filter(a =>
  a.triggerSlug === event.triggerSlug || a.triggerId === event.id
)

if (matching.length === 0) {
  console.warn(`\n⚠️  No automations in ${AUTOMATIONS_FILE} match triggerSlug "${event.triggerSlug}"`)
  console.warn('    Hint: add an automation for this case using the examples in docs/automation-examples.md\n')
} else {
  console.log(`\n✔  Found ${matching.length} matching automation(s):`)
  matching.forEach(a => console.log(`    • ${a.id}  —  ${a.description}`))
}

// ── POST event to the gateway's /simulate endpoint ───────────────────────────
console.log(`\n📡  Sending to gateway at http://localhost:${port}/simulate …\n`)

const body = JSON.stringify(event)
const req  = http.request(
  { hostname: '127.0.0.1', port, path: '/simulate', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
  (res) => {
    let data = ''
    res.on('data', chunk => { data += chunk })
    res.on('end',  () => {
      if (res.statusCode === 200) {
        console.log('✔  Gateway accepted the event. Check your Telegram / WhatsApp / Slack for the result.')
        try { console.log('   Response:', JSON.stringify(JSON.parse(data), null, 2)) } catch { console.log('   Response:', data) }
      } else if (res.statusCode === 404) {
        console.error('❌  /simulate endpoint not found.')
        console.error('    Make sure you are running the latest version of gateway.js (with /simulate support).')
        printDirectInstructions()
      } else {
        console.error(`❌  Gateway returned ${res.statusCode}: ${data}`)
      }
    })
  }
)

req.on('error', (err) => {
  if (err.code === 'ECONNREFUSED') {
    console.error(`\n❌  Could not connect to gateway on port ${port}.`)
    console.error('    Start the gateway first with:  npm start\n')
    printDirectInstructions()
  } else {
    console.error('❌  Request error:', err.message)
  }
})

req.write(body)
req.end()

function printDirectInstructions () {
  console.log('\n── Alternative: test without a running gateway ──────────────')
  console.log('Run the unit tests (no credentials needed):')
  console.log('  npm test\n')
  console.log('Or run a specific test case:')
  console.log('  npm test -- --reporter=verbose\n')
}
