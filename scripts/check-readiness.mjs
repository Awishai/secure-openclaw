import 'dotenv/config'
import { Composio } from '@composio/core'
const c = new Composio(process.env.COMPOSIO_API_KEY)
const entityId = process.env.COMPOSIO_ENTITY_ID || 'secure-openclaw'
const res = await c.connectedAccounts.list({ userId: entityId })
const items = res.items || []
if (items.length === 0) {
  console.log('Bağlı uygulama yok. Telegram botu üzerinden bağlayabilirsin.')
} else {
  console.log(`\n${entityId} için bağlı uygulamalar (${items.length}):\n`)
  items.forEach(a => console.log(`  ✓ ${(a.appName || a.app || JSON.stringify(a)).toString().padEnd(20)} [${a.status}]`))
}
console.log('\nCase Hazırlık Durumu:')
const connected = items.map(a => a.appName.toLowerCase())
const check = (label, apps) => {
  const met = apps.every(a => connected.some(c => c.includes(a)))
  console.log(`  ${met ? '✅' : '❌'} ${label} — gereken: ${apps.join(', ')}`)
}
check('Case 1 (B2B Lead)', ['hubspot', 'linkedin'])
check('Case 2 (Emlak)',    ['googlesheets', 'twilio', 'gmail'])
check('Case 3 (Video)',    ['googledrive'])
check('Case 4 (Outbound)', ['twilio', 'hubspot'])
check('Case 5 (TradingView)', [])
console.log('  ✅ Case 5 (TradingView) — sadece Telegram token yeterli')
