const parseList = (env) => env ? env.split(',').map(s => s.trim()).filter(Boolean) : []

export default {
  agentId: 'secure-openclaw',

  whatsapp: {
    enabled: true,
    allowedDMs: parseList(process.env.WHATSAPP_ALLOWED_DMS),       // phone numbers, or '*' for all
    allowedGroups: parseList(process.env.WHATSAPP_ALLOWED_GROUPS),  // group JIDs
    respondToMentionsOnly: true
  },

  imessage: {
    enabled: false,
    allowedDMs: parseList(process.env.IMESSAGE_ALLOWED_DMS),       // chat IDs, or '*' for all
    allowedGroups: parseList(process.env.IMESSAGE_ALLOWED_GROUPS),
    respondToMentionsOnly: true
  },

  telegram: {
    enabled: true,
    token: process.env.TELEGRAM_BOT_TOKEN || '',
    allowedDMs: parseList(process.env.TELEGRAM_ALLOWED_DMS),       // user IDs, or '*' for all
    allowedGroups: parseList(process.env.TELEGRAM_ALLOWED_GROUPS),
    respondToMentionsOnly: true
  },

  signal: {
    enabled: false,
    phoneNumber: process.env.SIGNAL_PHONE_NUMBER || '',
    signalCliPath: 'signal-cli',
    allowedDMs: parseList(process.env.SIGNAL_ALLOWED_DMS),         // phone numbers, or '*' for all
    allowedGroups: parseList(process.env.SIGNAL_ALLOWED_GROUPS),
    respondToMentionsOnly: true
  },

  webchat: {
    enabled: process.env.WEBCHAT_ENABLED === 'true',
    port: parseInt(process.env.WEBCHAT_PORT || '4097', 10),
    corsOrigin: process.env.WEBCHAT_CORS_ORIGIN || '*',            // e.g. 'https://yoursite.com'
    secret: process.env.WEBCHAT_SECRET || null                     // optional Bearer token guard
  },

  // Agent configuration
  agent: {
    workspace: '~/secure-openclaw',        // Agent workspace directory
    maxTurns: 100,                // Max tool-use turns per message
    allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'],
    provider: process.env.AGENT_PROVIDER || 'bedrock',  // 'claude', 'opencode' or 'bedrock'
    opencode: {
      model: process.env.OPENCODE_MODEL || 'opencode/big-pickle',
      hostname: '127.0.0.1',
      port: 4097
    }
  },

  // Public-facing URL of this gateway (used in webhook instructions given to users)
  // Set GATEWAY_PUBLIC_URL in env, e.g. https://claw.awish.ai
  publicUrl: process.env.GATEWAY_PUBLIC_URL || null
}
