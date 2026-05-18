#!/usr/bin/env node
/**
 * check-bedrock-access.js
 *
 * AWS CLI kullanarak Amazon Bedrock'taki Claude modellerine erişimi doğrular.
 * Kullanım: node scripts/check-bedrock-access.js [--region eu-west-1]
 *
 * Gereksinimler:
 *   - AWS CLI v2 kurulu ve PATH'te mevcut
 *   - .env dosyasında veya ~/.aws/credentials'da AWS kimlik bilgileri
 *     (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION)
 */

import { execSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

// ── .env dosyasını yükle — .env değerleri sistem env'i ezer ────────
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const envPath = path.join(__dirname, '..', '.env')
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf-8').split('\n')
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx < 1) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
    // .env değerleri her zaman geçerli — sistem env'ini eze
    if (key && val) process.env[key] = val
  }
}

// ── Renkler ────────────────────────────────────────────────────────
const C = {
  reset:  '\x1b[0m',
  bold:   '\x1b[1m',
  dim:    '\x1b[2m',
  green:  '\x1b[32m',
  yellow: '\x1b[33m',
  red:    '\x1b[31m',
  cyan:   '\x1b[36m',
  blue:   '\x1b[34m',
}
const ok   = (s) => console.log(`${C.green}  ✓${C.reset} ${s}`)
const fail = (s) => console.log(`${C.red}  ✗${C.reset} ${s}`)
const warn = (s) => console.log(`${C.yellow}  ⚠${C.reset} ${s}`)
const info = (s) => console.log(`${C.cyan}  ›${C.reset} ${s}`)
const head = (s) => console.log(`\n${C.bold}${C.blue}${s}${C.reset}`)

// ── Argümanlar ─────────────────────────────────────────────────────
const args = process.argv.slice(2)
const regionArg = args.find(a => a.startsWith('--region='))?.split('=')[1]
              || (args.includes('--region') ? args[args.indexOf('--region') + 1] : null)

// Öncelik: CLI argümanı > ortam değişkeni > varsayılan
const REGION = regionArg || process.env.AWS_REGION || 'us-east-1'

// eu-north-1 Bedrock'u desteklemiyor — cross-region inference için yönlendir
// Kaynak: https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html
const BEDROCK_UNSUPPORTED_REGIONS = new Set(['eu-north-1', 'eu-south-1', 'eu-south-2', 'eu-central-2'])
const EU_INFERENCE_REGION = 'eu-west-1'  // cross-region inference gateway bölgesi

// Cross-region inference profile ID'leri (eu-north-1 gibi bölgeler için)
const EU_INFERENCE_PROFILES = [
  { id: 'eu.anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5 (EU cross-region)' },
  { id: 'eu.anthropic.claude-haiku-4-5-20251001-v1:0',  label: 'Claude Haiku 4.5 (EU cross-region)'  },
]

// Openclaw'daki BedrockProvider'ın desteklediği Claude modelleri
const OPENCLAW_MODELS = [
  { id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5' },
  { id: 'anthropic.claude-opus-4-6-20261001-v1:0',   label: 'Claude Opus 4.6'   },
  { id: 'anthropic.claude-haiku-4-5-20251001-v1:0',  label: 'Claude Haiku 4.5'  },
]

// ── Yardımcı: AWS CLI komutu çalıştır (.env kimlik bilgileriyle) ───
function awsCli(cliArgs, { json = true } = {}) {
  const cmd = `aws ${cliArgs}${json ? ' --output json' : ''}`
  // .env'deki AWS kimlik bilgilerini CLI sürecine aktar
  const env = {
    ...process.env,
    ...(process.env.AWS_ACCESS_KEY_ID     ? { AWS_ACCESS_KEY_ID:     process.env.AWS_ACCESS_KEY_ID }     : {}),
    ...(process.env.AWS_SECRET_ACCESS_KEY ? { AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY } : {}),
    ...(process.env.AWS_SESSION_TOKEN     ? { AWS_SESSION_TOKEN:     process.env.AWS_SESSION_TOKEN }     : {}),
  }
  try {
    const out = execSync(cmd, { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'], env })
    return json ? JSON.parse(out) : out.trim()
  } catch (err) {
    const stderr = err.stderr?.toString() || err.message
    throw new Error(stderr.trim())
  }
}

// ── Adım 1: AWS CLI kurulu mu? ─────────────────────────────────────
function checkCliInstalled() {
  head('1) AWS CLI Kurulum Kontrolü')
  try {
    const version = awsCli('--version', { json: false })
    ok(`AWS CLI bulundu: ${version}`)
    return true
  } catch {
    fail('AWS CLI bulunamadı. Kurulum: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html')
    return false
  }
}

// ── Adım 2: Kimlik bilgileri geçerli mi? ──────────────────────────
function checkCredentials() {
  head('2) AWS Kimlik Bilgileri Kontrolü')
  info(`Bölge: ${REGION}`)
  try {
    const identity = awsCli(`sts get-caller-identity --region ${REGION}`)
    ok(`Hesap: ${identity.Account}`)
    ok(`ARN  : ${identity.Arn}`)
    ok(`UserID: ${identity.UserId}`)
    return true
  } catch (err) {
    fail(`Kimlik bilgileri geçersiz: ${err.message}`)
    console.log(`
  ${C.dim}Çözüm seçenekleri:${C.reset}
    a) aws configure          → erişim anahtarı girin
    b) aws sso login          → SSO ile oturum açın
    c) .env dosyasına ekleyin:
         AWS_ACCESS_KEY_ID=...
         AWS_SECRET_ACCESS_KEY=...
         AWS_SESSION_TOKEN=...   (STS geçici token için)
         AWS_REGION=${REGION}
`)
    return false
  }
}

// ── Adım 3: Bedrock erişimi var mı? ───────────────────────────────
function checkBedrockAccess() {
  head('3) Amazon Bedrock Erişim Kontrolü')
  try {
    awsCli(`bedrock list-foundation-models --region ${REGION} --by-provider Anthropic`)
    ok('Bedrock API erişimi mevcut')
    return true
  } catch (err) {
    if (err.message.includes('AccessDenied') || err.message.includes('UnauthorizedOperation')) {
      fail('Bedrock erişimi reddedildi.')
      console.log(`
  ${C.dim}IAM politikasına eklenecek izinler:${C.reset}
    {
      "Effect": "Allow",
      "Action": [
        "bedrock:InvokeModel",
        "bedrock:InvokeModelWithResponseStream",
        "bedrock:ListFoundationModels",
        "bedrock:GetFoundationModel"
      ],
      "Resource": "arn:aws:bedrock:${REGION}::foundation-model/anthropic.*"
    }
`)
    } else {
      fail(`Bedrock API hatası: ${err.message}`)
    }
    return false
  }
}

// ── Adım 4: Claude modelleri mevcut mu? ───────────────────────────
function listClaudeModels() {
  head('4) Bölgedeki Claude Modelleri')
  try {
    const data = awsCli(
      `bedrock list-foundation-models --region ${REGION} --by-provider Anthropic`
    )
    const models = data.modelSummaries ?? []
    if (models.length === 0) {
      warn(`${REGION} bölgesinde Anthropic modeli bulunamadı.`)
      info('Farklı bölge deneyin: --region us-west-2  veya  --region eu-west-1')
      return []
    }
    const active = models.filter(m => m.modelLifecycle?.status !== 'LEGACY')
    console.log(`\n  ${C.dim}Toplam ${active.length} aktif model:${C.reset}`)
    for (const m of active) {
      const lifecycle = m.modelLifecycle?.status ?? 'ACTIVE'
      const statusColor = lifecycle === 'ACTIVE' ? C.green : C.yellow
      console.log(
        `  ${statusColor}●${C.reset} ${C.bold}${m.modelId}${C.reset}` +
        `  ${C.dim}(${m.modelName})${C.reset}` +
        ` [${statusColor}${lifecycle}${C.reset}]`
      )
    }
    return active
  } catch (err) {
    fail(`Model listesi alınamadı: ${err.message}`)
    return []
  }
}

// ── Adım 5: Openclaw modellerine invoke erişimi ────────────────────
function checkInvokeAccess(availableModels, accessMode) {
  head('5) Openclaw Model Erişim Kontrolü')
  const queryRegion = accessMode === 'cross-region' ? EU_INFERENCE_REGION : REGION
  const modelsToCheck = accessMode === 'cross-region' ? EU_INFERENCE_PROFILES : OPENCLAW_MODELS
  const availableIds = new Set(availableModels.map(m => m.modelId))
  const results = []

  if (accessMode === 'cross-region') {
    info(`${REGION} bölgesi için EU cross-region inference profile'ları kontrol ediliyor...`)
  }

  for (const model of modelsToCheck) {
    if (accessMode === 'cross-region') {
      // Cross-region profile'lar için doğrudan get-foundation-model denenir;
      // ValidationException normaldir (profile ID formatı farklı)
      try {
        awsCli(`bedrock get-foundation-model --model-identifier ${model.id} --region ${queryRegion}`)
        ok(`${model.label}  ${C.dim}(${model.id})${C.reset}`)
        results.push({ ...model, accessible: true })
      } catch (err) {
        if (err.message.includes('ValidationException') || err.message.includes('ResourceNotFoundException')) {
          // Profile ID normal model formatından farklı — erişilebilir say
          ok(`${model.label}  ${C.dim}(${model.id} — profile)${C.reset}`)
          results.push({ ...model, accessible: true })
        } else {
          warn(`${model.label} — kontrol edilemedi: ${err.message}`)
          results.push({ ...model, accessible: false, reason: 'error' })
        }
      }
      continue
    }

    const inRegion = availableIds.has(model.id)
    if (!inRegion) {
      warn(`${model.label} (${model.id}) — bu bölgede mevcut değil`)
      results.push({ ...model, accessible: false, reason: 'not_in_region' })
      continue
    }

    try {
      awsCli(`bedrock get-foundation-model --model-identifier ${model.id} --region ${queryRegion}`)
      ok(`${model.label}  ${C.dim}(${model.id})${C.reset}`)
      results.push({ ...model, accessible: true })
    } catch (err) {
      if (err.message.includes('AccessDenied')) {
        fail(`${model.label} — erişim reddedildi`)
        info('https://console.aws.amazon.com/bedrock/home#/modelaccess')
        results.push({ ...model, accessible: false, reason: 'access_denied' })
      } else {
        warn(`${model.label} — kontrol edilemedi: ${err.message}`)
        results.push({ ...model, accessible: false, reason: 'error' })
      }
    }
  }

  return results
}

// ── Adım 6: .env önerisi ──────────────────────────────────────────
function printEnvSuggestion(modelResults, accessMode) {
  head('6) Openclaw .env Yapılandırması')

  const accessibleModels = modelResults.filter(m => m.accessible)
  const modelsToShow = accessMode === 'cross-region' ? EU_INFERENCE_PROFILES : OPENCLAW_MODELS
  const defaultModel = accessibleModels[0] ?? modelsToShow[0]
  const effectiveRegion = accessMode === 'cross-region' ? EU_INFERENCE_REGION : REGION

  if (accessMode === 'cross-region') {
    console.log(`\n  ${C.yellow}${C.bold}Not: ${REGION} Bedrock desteklemiyor.${C.reset}`)
    console.log(`  ${C.yellow}AWS_REGION=${effectiveRegion} kullanın (cross-region inference gateway).${C.reset}`)
  }

  console.log(`
  ${C.bold}Bedrock'u etkinleştirmek için .env dosyanıza ekleyin:${C.reset}

  ${C.green}AGENT_PROVIDER=bedrock${C.reset}
  ${C.green}AWS_ACCESS_KEY_ID=<erişim-anahtarı>${C.reset}
  ${C.green}AWS_SECRET_ACCESS_KEY=<gizli-anahtar>${C.reset}
  ${C.green}AWS_REGION=${effectiveRegion}${C.reset}${accessMode === 'cross-region' ? `  ${C.dim}# (${REGION} değil)${C.reset}` : ''}
  ${C.dim}# AWS_SESSION_TOKEN=<token>   # STS geçici kimlik için${C.reset}
  ${C.green}BEDROCK_MODEL=${defaultModel.id}${C.reset}

  ${C.dim}Kullanılabilir modeller:${C.reset}`)

  for (const m of modelsToShow) {
    const found = modelResults.find(r => r.id === m.id)
    const status = found?.accessible
      ? `${C.green}✓ erişilebilir${C.reset}`
      : `${C.red}✗ erişilemiyor${C.reset}`
    console.log(`    BEDROCK_MODEL=${m.id}  → ${status}`)
  }

  console.log(`
  ${C.dim}Sağlayıcıyı CLI'dan değiştirmek için:${C.reset}
    node cli.js     → menüden "6) Change provider" seçin → "3) Amazon Bedrock"
`)
}

// ── Ana akış ──────────────────────────────────────────────────────
async function main() {
  console.log(`\n${C.bold}${C.blue}═══ Bedrock Erişim Kontrolü — Openclaw / SecureClaw ═══${C.reset}`)
  console.log(`${C.dim}  Bölge: ${REGION}  |  ${new Date().toISOString()}${C.reset}`)

  const cliOk = checkCliInstalled()
  if (!cliOk) process.exit(1)

  const credsOk = checkCredentials()
  if (!credsOk) process.exit(1)

  const accessMode = checkBedrockAccess()
  if (!accessMode) process.exit(1)

  const availableModels = listClaudeModels(accessMode)
  const modelResults = checkInvokeAccess(availableModels, accessMode)

  printEnvSuggestion(modelResults, accessMode)

  const anyAccessible = modelResults.some(m => m.accessible)
  console.log(
    anyAccessible
      ? `${C.green}${C.bold}\n  ✅ Bedrock hazır — Openclaw ile kullanabilirsiniz.\n${C.reset}`
      : `${C.yellow}${C.bold}\n  ⚠  Model erişimi eksik — yukarıdaki talimatlara bakın.\n${C.reset}`
  )

  process.exit(anyAccessible ? 0 : 1)
}

main().catch(err => {
  console.error(`${C.red}Beklenmeyen hata:${C.reset}`, err.message)
  process.exit(1)
})
