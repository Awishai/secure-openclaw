import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { EventEmitter } from 'events'

const JOBS_FILE = path.join(os.homedir(), 'secure-openclaw', 'cron-jobs.json')

/**
 * Cron scheduler state management
 */
class CronScheduler extends EventEmitter {
  constructor() {
    super()
    this.jobs = new Map()
    this.timers = new Map()
    this.ensureDir()
    this.loadJobs()
  }

  ensureDir() {
    const dir = path.dirname(JOBS_FILE)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
  }

  loadJobs() {
    try {
      if (fs.existsSync(JOBS_FILE)) {
        const data = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf-8'))
        for (const job of data) {
          this.jobs.set(job.id, job)
          this.scheduleJob(job)
        }
        console.log(`[Cron] Loaded ${this.jobs.size} jobs`)
      }
    } catch (err) {
      console.error('[Cron] Failed to load jobs:', err.message)
    }
  }

  saveJobs() {
    try {
      const data = Array.from(this.jobs.values())
      fs.writeFileSync(JOBS_FILE, JSON.stringify(data, null, 2))
    } catch (err) {
      console.error('[Cron] Failed to save jobs:', err.message)
    }
  }

  generateId() {
    return `cron_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`
  }

  scheduleDelayed(params) {
    const { platform, chatId, message, delaySeconds, description, sessionKey, invokeAgent, userId } = params
    const id = this.generateId()
    const executeAt = Date.now() + (delaySeconds * 1000)

    const job = {
      id, type: 'delayed', platform, chatId, sessionKey, message, executeAt,
      description: description || `Send in ${delaySeconds}s`,
      invokeAgent: invokeAgent || false,
      userId: userId || null,
      createdAt: Date.now()
    }

    this.jobs.set(id, job)
    this.saveJobs()
    this.scheduleJob(job)

    return { success: true, jobId: id, executeAt: new Date(executeAt).toISOString() }
  }

  scheduleRecurring(params) {
    const { platform, chatId, message, intervalSeconds, description, sessionKey, invokeAgent, userId } = params
    const id = this.generateId()

    const job = {
      id, type: 'recurring', platform, chatId, sessionKey, message,
      intervalMs: intervalSeconds * 1000,
      description: description || `Every ${intervalSeconds}s`,
      invokeAgent: invokeAgent || false,
      userId: userId || null,
      createdAt: Date.now(), lastRun: null, runCount: 0
    }

    this.jobs.set(id, job)
    this.saveJobs()
    this.scheduleJob(job)

    return { success: true, jobId: id, intervalSeconds }
  }

  scheduleCron(params) {
    const { platform, chatId, message, cron, description, sessionKey, invokeAgent, userId } = params
    const id = this.generateId()

    const job = {
      id, type: 'cron', platform, chatId, sessionKey, message, cron,
      description: description || `Cron: ${cron}`,
      invokeAgent: invokeAgent || false,
      userId: userId || null,
      createdAt: Date.now(), lastRun: null, runCount: 0
    }

    this.jobs.set(id, job)
    this.saveJobs()
    this.scheduleJob(job)

    return { success: true, jobId: id, cron, nextRun: this.getNextCronRun(cron)?.toISOString() }
  }

  list() {
    return Array.from(this.jobs.values()).map(job => ({
      id: job.id, type: job.type, platform: job.platform,
      description: job.description,
      createdAt: new Date(job.createdAt).toISOString(),
      lastRun: job.lastRun ? new Date(job.lastRun).toISOString() : null,
      runCount: job.runCount || 0,
      ...(job.type === 'delayed' && { executeAt: new Date(job.executeAt).toISOString() }),
      ...(job.type === 'recurring' && { intervalSeconds: job.intervalMs / 1000 }),
      ...(job.type === 'cron' && { cron: job.cron })
    }))
  }

  cancel(jobId) {
    const job = this.jobs.get(jobId)
    if (!job) return { success: false, error: 'Job not found' }

    if (this.timers.has(jobId)) {
      clearTimeout(this.timers.get(jobId))
      clearInterval(this.timers.get(jobId))
      this.timers.delete(jobId)
    }

    this.jobs.delete(jobId)
    this.saveJobs()
    return { success: true, message: `Cancelled job ${jobId}` }
  }

  /**
   * Cancel ALL active jobs immediately — clears both timers and the jobs Map.
   * Also wipes cron-jobs.json so nothing reloads on restart.
   */
  cancelAll() {
    const count = this.jobs.size
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
      clearInterval(timer)
    }
    this.timers.clear()
    this.jobs.clear()
    this.saveJobs() // writes empty array
    console.log(`[Cron] ⚠️  cancelAll: stopped ${count} job(s)`)
    return { success: true, stopped: count }
  }

  scheduleJob(job) {
    if (this.timers.has(job.id)) {
      clearTimeout(this.timers.get(job.id))
      clearInterval(this.timers.get(job.id))
    }

    if (job.type === 'delayed') {
      const delay = job.executeAt - Date.now()
      if (delay > 0) {
        this.timers.set(job.id, setTimeout(() => this.executeJob(job), delay))
      } else {
        this.executeJob(job)
      }
    } else if (job.type === 'recurring') {
      // On startup, account for time already elapsed since the last run.
      // If lastRun is recorded, calculate how long until the NEXT tick should fire.
      // This prevents a full interval delay after a restart.
      const startDelay = job.lastRun
        ? Math.max(0, job.lastRun + job.intervalMs - Date.now())
        : job.intervalMs

      const tick = () => {
        // Guard: job may have been cancelled between the setTimeout firing and now
        if (!this.jobs.has(job.id)) return
        this.executeJob(job)
        // After the first (potentially shortened) tick, switch to the regular interval
        this.timers.set(job.id, setInterval(() => {
          if (!this.jobs.has(job.id)) {
            clearInterval(this.timers.get(job.id))
            this.timers.delete(job.id)
            return
          }
          this.executeJob(job)
        }, job.intervalMs))
      }

      if (startDelay === 0) {
        tick()
      } else {
        this.timers.set(job.id, setTimeout(tick, startDelay))
      }
    } else if (job.type === 'cron') {
      this.scheduleCronRun(job)
    }
  }

  scheduleCronRun(job) {
    // Guard: don't re-schedule if the job was cancelled
    if (!this.jobs.has(job.id)) return

    const nextRun = this.getNextCronRun(job.cron)
    if (!nextRun) return

    const delay = nextRun.getTime() - Date.now()
    if (delay > 0) {
      this.timers.set(job.id, setTimeout(() => {
        this.executeJob(job)
        this.scheduleCronRun(job)
      }, delay))
    }
  }

  getNextCronRun(cronExpr) {
    try {
      const parts = cronExpr.trim().split(/\s+/)
      if (parts.length !== 5) return null

      const [minuteExpr, hourExpr, , , dowExpr] = parts

      const targetMinute = minuteExpr === '*' ? null : parseInt(minuteExpr)
      const targetHour   = hourExpr   === '*' ? null : parseInt(hourExpr)
      const targetDow    = dowExpr    === '*' ? null : parseInt(dowExpr)   // 0=Sun … 6=Sat

      if (targetMinute !== null && isNaN(targetMinute)) return null
      if (targetHour   !== null && isNaN(targetHour))   return null
      if (targetDow    !== null && isNaN(targetDow))     return null

      // Candidate: start from next minute boundary, always strictly after now
      const candidate = new Date()
      candidate.setSeconds(0)
      candidate.setMilliseconds(0)
      candidate.setMinutes(candidate.getMinutes() + 1)

      // Try up to 8 days so we always find the correct weekday
      for (let attempt = 0; attempt < 8 * 24 * 60; attempt++) {
        const min = candidate.getMinutes()
        const hr  = candidate.getHours()
        const dow = candidate.getDay()   // 0=Sun … 6=Sat

        const minuteOk = targetMinute === null || min === targetMinute
        const hourOk   = targetHour   === null || hr  === targetHour
        const dowOk    = targetDow    === null || dow === targetDow

        if (minuteOk && hourOk && dowOk) return candidate

        // Advance by one minute
        candidate.setMinutes(candidate.getMinutes() + 1)
      }

      return null
    } catch {
      return null
    }
  }

  executeJob(job) {
    // Guard: if the job was cancelled between when the timer was set and when it fires, skip.
    if (!this.jobs.has(job.id)) {
      console.log(`[Cron] Skipping cancelled job ${job.id}`)
      return
    }

    console.log(`[Cron] Executing job ${job.id}: ${job.description}`)
    job.lastRun = Date.now()
    job.runCount = (job.runCount || 0) + 1
    this.saveJobs()

    this.emit('execute', {
      jobId: job.id,
      platform: job.platform,
      chatId: job.chatId,
      sessionKey: job.sessionKey,
      message: job.message,
      invokeAgent: job.invokeAgent || false,
      userId: job.userId || null
    })

    if (job.type === 'delayed') this.cancel(job.id)
  }

  stop() {
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
      clearInterval(timer)
    }
    this.timers.clear()
  }
}

// Global scheduler instance
const scheduler = new CronScheduler()

// Context holder for current session info
let currentContext = { platform: 'unknown', chatId: null, sessionKey: null, userId: null }

/**
 * Set the current context for tool calls
 */
export function setContext(ctx) {
  currentContext = { ...currentContext, ...ctx }
}

/**
 * Get the scheduler instance (for event subscription)
 */
export function getScheduler() {
  return scheduler
}

/**
 * Create the Cron MCP Server with tools
 */
export function createCronMcpServer() {
  return createSdkMcpServer({
    name: 'cron',
    version: '1.0.0',
    tools: [
      tool(
        'schedule_delayed',
        'Schedule a one-time task after a delay. Use for reminders like "remind me in 30 minutes". Set invoke_agent=true to have the agent process the message and respond.',
        {
          message: z.string().describe('Message to send, or task for the agent if invoke_agent is true'),
          delay_seconds: z.number().positive().describe('Delay in seconds before sending'),
          description: z.string().optional().describe('Human-readable description of the reminder'),
          invoke_agent: z.boolean().optional().describe('If true, the agent will process this message and respond. If false (default), just sends the message.')
        },
        async (args) => {
          const result = scheduler.scheduleDelayed({
            platform: currentContext.platform,
            chatId: currentContext.chatId,
            sessionKey: currentContext.sessionKey,
            message: args.message,
            delaySeconds: args.delay_seconds,
            description: args.description,
            invokeAgent: args.invoke_agent,
            userId: currentContext.userId
          })

          return {
            content: [{
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }]
          }
        }
      ),

      tool(
        'schedule_recurring',
        'Schedule a recurring task at regular intervals. Set invoke_agent=true to have the agent process and respond each time.',
        {
          message: z.string().describe('Message to send, or task for the agent if invoke_agent is true'),
          interval_seconds: z.number().positive().describe('Interval in seconds between executions'),
          description: z.string().optional().describe('Human-readable description'),
          invoke_agent: z.boolean().optional().describe('If true, the agent will process this message and respond each time.')
        },
        async (args) => {
          const result = scheduler.scheduleRecurring({
            platform: currentContext.platform,
            chatId: currentContext.chatId,
            sessionKey: currentContext.sessionKey,
            message: args.message,
            intervalSeconds: args.interval_seconds,
            description: args.description,
            invokeAgent: args.invoke_agent,
            userId: currentContext.userId
          })

          return {
            content: [{
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }]
          }
        }
      ),

      tool(
        'schedule_cron',
        'Schedule a task using cron expression. Format: "minute hour day month weekday". Examples: "0 9 * * *" for 9am daily. Set invoke_agent=true to have the agent process and respond.',
        {
          message: z.string().describe('Message to send, or task for the agent if invoke_agent is true'),
          cron: z.string().describe('Cron expression: "minute hour day month weekday"'),
          description: z.string().optional().describe('Human-readable description'),
          invoke_agent: z.boolean().optional().describe('If true, the agent will process this message and respond each time.')
        },
        async (args) => {
          const result = scheduler.scheduleCron({
            platform: currentContext.platform,
            chatId: currentContext.chatId,
            sessionKey: currentContext.sessionKey,
            message: args.message,
            cron: args.cron,
            description: args.description,
            invokeAgent: args.invoke_agent,
            userId: currentContext.userId
          })

          return {
            content: [{
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }]
          }
        }
      ),

      tool(
        'list_scheduled',
        'List all scheduled jobs (reminders, recurring messages, cron jobs).',
        {},
        async () => {
          const jobs = scheduler.list()
          return {
            content: [{
              type: 'text',
              text: jobs.length > 0
                ? `Scheduled jobs:\n${JSON.stringify(jobs, null, 2)}`
                : 'No scheduled jobs'
            }]
          }
        }
      ),

      tool(
        'cancel_scheduled',
        'Cancel a scheduled job by its ID.',
        {
          job_id: z.string().describe('The job ID to cancel')
        },
        async (args) => {
          const result = scheduler.cancel(args.job_id)
          return {
            content: [{
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }]
          }
        }
      )
    ]
  })
}

/**
 * Local interface for the Bedrock provider (which cannot call in-process SDK servers via HTTP).
 * Exposes listTools() and callTool() so the Bedrock provider can register and invoke
 * cron tools without going through any HTTP transport.
 */
export const cronLocalInterface = {
  async listTools() {
    return [
      {
        name: 'schedule_delayed',
        description: 'Schedule a one-time task after a delay. Use for reminders like "remind me in 30 minutes". Set invoke_agent=true to have the agent process the message and respond.',
        input_schema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Message to send, or task for the agent if invoke_agent is true' },
            delay_seconds: { type: 'number', description: 'Delay in seconds before sending' },
            description: { type: 'string', description: 'Human-readable description of the reminder' },
            invoke_agent: { type: 'boolean', description: 'If true, the agent will process this message and respond. If false (default), just sends the message.' }
          },
          required: ['message', 'delay_seconds']
        }
      },
      {
        name: 'schedule_recurring',
        description: 'Schedule a recurring task at regular intervals. Set invoke_agent=true to have the agent process and respond each time.',
        input_schema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Message to send, or task for the agent if invoke_agent is true' },
            interval_seconds: { type: 'number', description: 'Interval in seconds between executions' },
            description: { type: 'string', description: 'Human-readable description' },
            invoke_agent: { type: 'boolean', description: 'If true, the agent will process this message and respond each time.' }
          },
          required: ['message', 'interval_seconds']
        }
      },
      {
        name: 'schedule_cron',
        description: 'Schedule a task using cron expression. Format: "minute hour day month weekday". Examples: "0 9 * * *" for 9am daily. Set invoke_agent=true to have the agent process and respond.',
        input_schema: {
          type: 'object',
          properties: {
            message: { type: 'string', description: 'Message to send, or task for the agent if invoke_agent is true' },
            cron: { type: 'string', description: 'Cron expression: "minute hour day month weekday"' },
            description: { type: 'string', description: 'Human-readable description' },
            invoke_agent: { type: 'boolean', description: 'If true, the agent will process this message and respond each time.' }
          },
          required: ['message', 'cron']
        }
      },
      {
        name: 'list_scheduled',
        description: 'List all scheduled jobs (reminders, recurring messages, cron jobs).',
        input_schema: { type: 'object', properties: {} }
      },
      {
        name: 'cancel_scheduled',
        description: 'Cancel a scheduled job by its ID.',
        input_schema: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'The job ID to cancel' }
          },
          required: ['job_id']
        }
      },
      {
        name: 'update_cron',
        description: 'Update an existing cron job schedule or message without deleting and recreating it. Use this instead of cancel+create when user asks to change time. All fields are optional — only provide what needs to change.',
        input_schema: {
          type: 'object',
          properties: {
            job_id: { type: 'string', description: 'The job ID to update (from list_scheduled)' },
            cron: { type: 'string', description: 'New cron expression, e.g. "35 9 * * 0" for Sunday 09:35 UTC' },
            message: { type: 'string', description: 'New message/task text (optional)' },
            description: { type: 'string', description: 'New human-readable description (optional)' }
          },
          required: ['job_id']
        }
      }
    ]
  },

  async callTool(name, input) {
    switch (name) {
      case 'schedule_delayed': {
        const result = scheduler.scheduleDelayed({
          platform: currentContext.platform,
          chatId: currentContext.chatId,
          sessionKey: currentContext.sessionKey,
          message: input.message,
          delaySeconds: input.delay_seconds,
          description: input.description,
          invokeAgent: input.invoke_agent,
          userId: currentContext.userId
        })
        return JSON.stringify(result, null, 2)
      }
      case 'schedule_recurring': {
        const result = scheduler.scheduleRecurring({
          platform: currentContext.platform,
          chatId: currentContext.chatId,
          sessionKey: currentContext.sessionKey,
          message: input.message,
          intervalSeconds: input.interval_seconds,
          description: input.description,
          invokeAgent: input.invoke_agent,
          userId: currentContext.userId
        })
        return JSON.stringify(result, null, 2)
      }
      case 'schedule_cron': {
        const result = scheduler.scheduleCron({
          platform: currentContext.platform,
          chatId: currentContext.chatId,
          sessionKey: currentContext.sessionKey,
          message: input.message,
          cron: input.cron,
          description: input.description,
          invokeAgent: input.invoke_agent,
          userId: currentContext.userId
        })
        return JSON.stringify(result, null, 2)
      }
      case 'list_scheduled': {
        const jobs = scheduler.list()
        return jobs.length > 0
          ? `Scheduled jobs:\n${JSON.stringify(jobs, null, 2)}`
          : 'No scheduled jobs'
      }
      case 'cancel_scheduled': {
        const result = scheduler.cancel(input.job_id)
        return JSON.stringify(result, null, 2)
      }
      case 'update_cron': {
        const job = scheduler.jobs.get(input.job_id)
        if (!job) return JSON.stringify({ success: false, error: `Job not found: ${input.job_id}` })
        if (input.cron) {
          // Cancel existing timer
          const existing = scheduler.timers.get(input.job_id)
          if (existing) { clearTimeout(existing); scheduler.timers.delete(input.job_id) }
          job.cron = input.cron
          // Reschedule with new cron
          scheduler.scheduleCronRun(job)
        }
        if (input.message) job.message = input.message
        if (input.description) job.description = input.description
        scheduler.saveJobs()
        return JSON.stringify({ success: true, job: { id: job.id, cron: job.cron, description: job.description } })
      }
      default:
        throw new Error(`Unknown cron tool: ${name}`)
    }
  }
}

export default { createCronMcpServer, setContext, getScheduler }
