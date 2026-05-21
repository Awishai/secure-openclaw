import AnthropicBedrock from '@anthropic-ai/bedrock-sdk';
import { BaseProvider } from './base-provider.js';
import fs from 'fs';
import path from 'path';
import { execSync } from 'child_process';
import os from 'os';
import { resolveTenantUserId } from '../tools/tenant-context.js';

const DEFAULT_MODEL = process.env.BEDROCK_MODEL || 'anthropic.claude-sonnet-4-6';

/**
 * Amazon Bedrock provider — uses @anthropic-ai/sdk AnthropicBedrock client.
 * Requires AWS credentials via environment variables:
 *   AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION
 */
export class BedrockProvider extends BaseProvider {
  constructor(config = {}) {
    super(config);
    this.defaultMaxTurns = config.maxTurns || 50;
    this.abortControllers = new Map();
    this.client = null;
    // MCP tool registry: name -> { description, input_schema, handler }
    this._mcpTools = new Map();
    // Tracks whether HTTP-based MCP registration has run (separate from in-process tools)
    this._mcpHttpRegistered = false;
  }

  get name() {
    return 'bedrock';
  }

  getAvailableModels() {
    return [
      { id: 'anthropic.claude-sonnet-4-6',               label: 'Claude Sonnet 4.6 (Bedrock)' },
      { id: 'anthropic.claude-sonnet-4-5-20250929-v1:0', label: 'Claude Sonnet 4.5 (Bedrock)' },
      { id: 'anthropic.claude-opus-4-7',                 label: 'Claude Opus 4.7 (Bedrock)'   },
      { id: 'anthropic.claude-opus-4-5-20251101-v1:0',   label: 'Claude Opus 4.5 (Bedrock)'   },
      { id: 'anthropic.claude-haiku-4-5-20251001-v1:0',  label: 'Claude Haiku 4.5 (Bedrock)'  },
    ];
  }

  async initialize() {
    if (this.client) return;

    const region = process.env.AWS_REGION || 'us-east-1';
    const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
    const sessionToken = process.env.AWS_SESSION_TOKEN; // optional

    // Bearer token takes priority (AWS Bedrock long-term API key)
    const bearerToken = process.env.AWS_BEARER_TOKEN_BEDROCK;
    const hasRealBearer = bearerToken && bearerToken.length > 20 &&
      !bearerToken.includes('REPLACE') && bearerToken !== 'placeholder';

    // Real AWS access keys start with "AKIA" or "ASIA". If the env var contains
    // a placeholder (e.g. "<REPLACE_ME>", "placeholder") fall back to the
    // default AWS credential chain (EC2 instance profile / IRSA / ECS task role).
    const hasRealCreds = accessKeyId && secretAccessKey &&
      (accessKeyId.startsWith('AKIA') || accessKeyId.startsWith('ASIA'));

    if (hasRealBearer) {
      this.client = new AnthropicBedrock({
        awsBearerToken: bearerToken,
        awsRegion: region,
      });
      console.log(`[Bedrock] Initialized with Bearer token — region: ${region}`);
    } else if (hasRealCreds) {
      this.client = new AnthropicBedrock({
        awsAccessKey: accessKeyId,
        awsSecretKey: secretAccessKey,
        ...(sessionToken ? { awsSessionToken: sessionToken } : {}),
        awsRegion: region,
      });
      console.log(`[Bedrock] Initialized with explicit credentials — region: ${region}`);
    } else {
      // Use default credential chain (IAM role, IRSA, instance profile, etc.)
      this.client = new AnthropicBedrock({ awsRegion: region });
      console.log(`[Bedrock] Initialized via default credential chain — region: ${region}`);
    }
  }

  abort(chatId) {
    const controller = this.abortControllers.get(chatId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(chatId);
      return true;
    }
    return false;
  }

  /**
   * Register MCP server tool definitions so the agent can call them.
   * The Bedrock Messages API doesn't natively support MCP, so we proxy
   * tool definitions + execute them via the MCP HTTP endpoint ourselves.
   *
   * Servers that expose a `listTools()` function are treated as in-process
   * (local) servers and are called directly without HTTP.
   */
  async _registerMcpTools(mcpServers) {
    if (this._mcpHttpRegistered) return; // already registered HTTP tools
    this._mcpHttpRegistered = true;

    for (const [serverName, cfg] of Object.entries(mcpServers)) {
      // ── In-process server: has a listTools() method ──────────────────────
      // Tools are advertised to the model under `mcp__<serverName>__<toolName>`
      // to match how the Claude Agent SDK exposes in-process MCP servers — the
      // persona (agent/persona.js) hard-codes that spelling, so any drift here
      // produces "Unknown MCP tool" failures the agent paraphrases as
      // "Gateway sistemi aktif değil" (incident 21 May 2026, awish.ai/chat).
      if (typeof cfg.listTools === 'function') {
        try {
          const tools = await cfg.listTools()
          for (const tool of tools) {
            const prefixedName = `mcp__${serverName}__${tool.name}`
            this._mcpTools.set(prefixedName, {
              ...tool,
              name: prefixedName,
              _localInterface: cfg,
              _originalName: tool.name
            })
          }
          console.log(`[Bedrock] Registered ${tools.length} in-process tools from "${serverName}" (prefixed mcp__${serverName}__*)`)
        } catch (err) {
          console.warn(`[Bedrock] Could not list in-process tools from "${serverName}": ${err.message}`)
        }
        continue
      }

      // ── HTTP MCP server ───────────────────────────────────────────────────
      if (!cfg.url) continue; // SDK server object without HTTP — skip

      try {
        const baseUrl = cfg.url;
        // Composio MCP uses SSE-based JSON-RPC — must accept both content types
        const headers = {
          'Content-Type': 'application/json',
          'Accept': 'application/json, text/event-stream',
          ...(cfg.headers || {})
        };

        const rpcRes = await fetch(baseUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
        });

        let tools = [];
        if (rpcRes.ok) {
          const contentType = rpcRes.headers.get('content-type') || '';
          const text = await rpcRes.text();

          if (contentType.includes('text/event-stream')) {
            // SSE response — parse data: lines
            for (const line of text.split('\n')) {
              if (line.startsWith('data: ')) {
                try {
                  const data = JSON.parse(line.slice(6));
                  const found = data?.result?.tools ?? data?.tools;
                  if (found) { tools = found; break; }
                } catch {}
              }
            }
          } else {
            const data = JSON.parse(text);
            tools = data?.result?.tools ?? data?.tools ?? [];
          }
        }

        // Per-tenant MCP servers (e.g. Composio) expose a resolveServer(tenantId)
        // function. Every dispatch must call it to obtain the live URL+headers
        // for the active tenant; reusing the cached baseUrl across tenants is
        // exactly the bug that leaked accounts across users on 20 May 2026.
        const resolveServer = typeof cfg.resolveServer === 'function' ? cfg.resolveServer : null;

        for (const tool of tools) {
          this._mcpTools.set(tool.name, {
            ...tool,
            _serverUrl: baseUrl,
            _serverHeaders: cfg.headers || {},
            _resolveServer: resolveServer
          });
        }
        console.log(`[Bedrock] Registered ${tools.length} tools from MCP server "${serverName}"${resolveServer ? ' (per-tenant)' : ''}`);
      } catch (err) {
        console.warn(`[Bedrock] Could not fetch tools from "${serverName}": ${err.message}`);
      }
    }
  }

  /**
   * Execute a single MCP tool call against the MCP HTTP server or in-process interface.
   */
  async _executeMcpTool(toolName, toolInput) {
    const tool = this._mcpTools.get(toolName);

    // ── Built-in Claude Code tools implemented locally for Bedrock ────────
    // Bedrock uses the raw Messages API — it has no Claude Code SDK, so
    // Read / Write / Edit / Bash / Glob / Grep must be handled here.
    if (!tool || toolName === 'Read' || toolName === 'Write' || toolName === 'Edit' ||
        toolName === 'Bash' || toolName === 'Glob' || toolName === 'Grep') {
      return this._executeBuiltinTool(toolName, toolInput)
    }

    // ── In-process tool — call handler directly ───────────────────────────
    // Local interfaces (e.g. gatewayLocalInterface.callTool) only know the
    // ORIGINAL tool name. Strip the `mcp__<serverName>__` prefix before
    // dispatching so the handler's switch/case still matches.
    if (tool._localInterface) {
      const callName = tool._originalName || toolName
      const result = await tool._localInterface.callTool(callName, toolInput)
      return typeof result === 'string' ? result : JSON.stringify(result)
    }

    // ── HTTP MCP tool ─────────────────────────────────────────────────────
    // For per-tenant servers (Composio), re-resolve URL+headers from the
    // active AsyncLocalStorage tenant context on EVERY call. resolveTenantUserId
    // throws in strict mode when no context is bound — a hard fail is correct
    // here because dispatching to a cached cross-tenant URL is a data leak.
    let serverUrl = tool._serverUrl;
    let serverHeaders = tool._serverHeaders || {};
    if (typeof tool._resolveServer === 'function') {
      const tenantId = resolveTenantUserId();
      const fresh = await tool._resolveServer(tenantId);
      if (!fresh || !fresh.url) {
        throw new Error(`[Bedrock] resolveServer() returned no URL for tenant ${tenantId} (tool ${toolName})`);
      }
      serverUrl = fresh.url;
      serverHeaders = fresh.headers || {};
    }

    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      ...serverHeaders
    };

    const res = await fetch(serverUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: toolName, arguments: toolInput } })
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`[Bedrock] MCP tool "${toolName}" failed (${res.status}): ${text.slice(0, 200)}`);
    }

    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();

    if (contentType.includes('text/event-stream')) {
      // Parse SSE lines
      for (const line of text.split('\n')) {
        if (line.startsWith('data: ')) {
          try {
            const data = JSON.parse(line.slice(6));
            const content = data?.result?.content ?? data?.content;
            if (content) {
              if (Array.isArray(content)) return content.map(c => c.text ?? JSON.stringify(c)).join('\n');
              return JSON.stringify(content);
            }
          } catch {}
        }
      }
      return text;
    }

    const data = JSON.parse(text);
    const content = data?.result?.content ?? data?.content ?? data;
    if (Array.isArray(content)) return content.map(c => c.text ?? JSON.stringify(c)).join('\n');
    return JSON.stringify(content);
  }

  /**
   * Execute Claude Code built-in tools (Read, Write, Edit, Bash, Glob, Grep)
   * natively using Node.js, since Bedrock has no Claude Code SDK layer.
   */
  _executeBuiltinTool(toolName, input) {
    const resolvePath = (p) => {
      if (!p) return null
      return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : path.resolve(p)
    }

    switch (toolName) {
      case 'Read': {
        const filePath = resolvePath(input.file_path || input.path)
        if (!filePath) return 'Error: no file_path provided'
        try {
          const content = fs.readFileSync(filePath, 'utf-8')
          const offset = input.offset || 0
          const limit = input.limit
          const lines = content.split('\n')
          const sliced = limit ? lines.slice(offset, offset + limit) : lines.slice(offset)
          return sliced.join('\n')
        } catch (e) { return `Error reading ${filePath}: ${e.message}` }
      }

      case 'Write': {
        const filePath = resolvePath(input.file_path || input.path)
        const content = input.content ?? ''
        if (!filePath) return 'Error: no file_path provided'
        try {
          fs.mkdirSync(path.dirname(filePath), { recursive: true })
          fs.writeFileSync(filePath, content, 'utf-8')
          return `Successfully wrote ${content.length} bytes to ${filePath}`
        } catch (e) { return `Error writing ${filePath}: ${e.message}` }
      }

      case 'Edit': {
        const filePath = resolvePath(input.file_path || input.path)
        if (!filePath) return 'Error: no file_path provided'
        try {
          let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : ''
          if (input.old_string !== undefined) {
            if (!content.includes(input.old_string)) return `Error: old_string not found in ${filePath}`
            content = content.replace(input.old_string, input.new_string ?? '')
          } else if (input.content !== undefined) {
            content = input.content
          }
          fs.mkdirSync(path.dirname(filePath), { recursive: true })
          fs.writeFileSync(filePath, content, 'utf-8')
          return `Successfully edited ${filePath}`
        } catch (e) { return `Error editing ${filePath}: ${e.message}` }
      }

      case 'Bash': {
        const cmd = input.command || input.cmd || ''
        if (!cmd) return 'Error: no command provided'
        try {
          const result = execSync(cmd, { encoding: 'utf-8', timeout: 300000, stdio: ['pipe', 'pipe', 'pipe'] })
          return result || '(no output)'
        } catch (e) { return `Exit ${e.status ?? 1}: ${e.stderr || e.message}` }
      }

      case 'Glob': {
        const pattern = input.pattern || '*'
        const cwd = resolvePath(input.path || '.') || process.cwd()
        try {
          const result = execSync(`find ${cwd} -name "${pattern}" 2>/dev/null | head -100`, { encoding: 'utf-8', timeout: 10000 })
          return result.trim() || '(no matches)'
        } catch (e) { return `Error: ${e.message}` }
      }

      case 'Grep': {
        const pattern = input.pattern || ''
        const searchPath = resolvePath(input.path || '.') || process.cwd()
        const include = input.include ? `--include="${input.include}"` : ''
        try {
          const result = execSync(`grep -r ${include} -n "${pattern}" "${searchPath}" 2>/dev/null | head -100`, { encoding: 'utf-8', timeout: 10000 })
          return result.trim() || '(no matches)'
        } catch (e) { return e.status === 1 ? '(no matches)' : `Error: ${e.message}` }
      }

      default:
        throw new Error(`[Bedrock] Unknown MCP tool: ${toolName}`)
    }
  }

  /**
   * Query the Bedrock Messages API with agentic tool-use loop.
   *
   * @param {Object} params
   * @param {string|AsyncGenerator} params.prompt
   * @param {string} params.chatId
   * @param {Object} params.mcpServers
   * @param {number} [params.maxTurns]
   * @param {string} [params.systemPrompt]
   * @yields {Object} Normalized response chunks
   */
  async *query(params) {
    const {
      prompt,
      chatId,
      mcpServers = {},
      maxTurns = this.defaultMaxTurns,
      systemPrompt = null,
    } = params;

    await this.initialize();

    if (Object.keys(mcpServers).length > 0) {
      await this._registerMcpTools(mcpServers);
    }

    // Resolve prompt — build messages array for the Bedrock Messages API
    // Handles: plain string, claude-agent.js generateMessages() async generator, raw object
    let messages = [];

    if (typeof prompt === 'string') {
      messages = [{ role: 'user', content: prompt }];
    } else if (prompt && typeof prompt[Symbol.asyncIterator] === 'function') {
      for await (const chunk of prompt) {
        if (typeof chunk === 'string') {
          // Plain string chunk
          messages.push({ role: 'user', content: chunk });
        } else if (chunk?.type === 'user' && chunk?.message) {
          // claude-agent.js generateMessages format:
          // { type: 'user', message: { role: 'user', content: string | ContentBlock[] } }
          messages.push(chunk.message);
        } else if (chunk?.role && chunk?.content !== undefined) {
          // Already a { role, content } message object
          messages.push({ role: chunk.role, content: chunk.content });
        } else if (chunk?.content) {
          messages.push({ role: 'user', content: chunk.content });
        }
      }
    } else if (prompt && typeof prompt === 'object') {
      const content = prompt.content ?? JSON.stringify(prompt);
      messages = [{ role: 'user', content }];
    }

    console.log(`[Bedrock] query() messages.length=${messages.length}, first=`, JSON.stringify(messages[0])?.slice(0, 200));

    if (messages.length === 0) {
      yield { type: 'error', error: '[Bedrock] Empty prompt — nothing to send.' };
      return;
    }

    const model = this.currentModel || DEFAULT_MODEL;
    console.log(`[Bedrock] Calling model=${model}`);

    // Built-in Claude Code tools that Bedrock implements natively
    const builtinTools = [
      { name: 'Read',  description: 'Read a file from the filesystem.', input_schema: { type: 'object', properties: { file_path: { type: 'string', description: 'Absolute path to the file' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['file_path'] } },
      { name: 'Write', description: 'Write content to a file (creates if not exists).', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } },
      { name: 'Edit',  description: 'Edit a file by replacing old_string with new_string.', input_schema: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'] } },
      { name: 'Bash',  description: 'Run a shell command and return stdout/stderr.', input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
      { name: 'Glob',  description: 'Find files matching a glob pattern.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern'] } },
      { name: 'Grep',  description: 'Search file contents with a regex pattern.', input_schema: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, include: { type: 'string' } }, required: ['pattern'] } },
    ]

    // Build tool definitions from registered MCP tools + built-ins
    const mcpToolDefs = [...this._mcpTools.values()].map(t => ({
      name: t.name,
      description: t.description ?? '',
      input_schema: t.inputSchema ?? t.input_schema ?? { type: 'object', properties: {} }
    }))
    const tools = [...builtinTools, ...mcpToolDefs];

    const abortController = new AbortController();
    if (chatId) this.abortControllers.set(chatId, abortController);

    let turns = 0;

    try {
      while (turns < maxTurns) {
        turns++;

        const requestParams = {
          model,
          max_tokens: 8192,
          messages,
          ...(systemPrompt ? { system: systemPrompt } : {}),
          ...(tools ? { tools } : {}),
        };

        const response = await this.client.messages.create(requestParams);
        console.log(`[Bedrock] Response stop_reason=${response.stop_reason}, blocks=${response.content.length}, preview:`, JSON.stringify(response.content[0])?.slice(0, 100));

        let assistantText = '';
        const toolUseBlocks = [];

        for (const block of response.content) {
          if (block.type === 'text') {
            assistantText += block.text;
            console.log(`[Bedrock] Yielding text (${block.text?.length} chars):`, block.text?.slice(0, 80));
            yield { type: 'text', content: block.text };
          } else if (block.type === 'tool_use') {
            toolUseBlocks.push(block);
            yield { type: 'tool', name: block.name, input: block.input };
          }
        }

        // Add assistant turn to history
        messages.push({ role: 'assistant', content: response.content });

        // If no tool calls, conversation is complete
        if (response.stop_reason !== 'tool_use' || toolUseBlocks.length === 0) {
          break;
        }

        // Execute tool calls and collect results
        const toolResults = [];
        for (const toolBlock of toolUseBlocks) {
          try {
            const result = await this._executeMcpTool(toolBlock.name, toolBlock.input);
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolBlock.id,
              content: result
            });
            yield { type: 'tool_result', name: toolBlock.name, content: result };
          } catch (err) {
            const errorMsg = `TOOL_FAILED[${toolBlock.name}]: ${err.message}. Do NOT proceed as if this succeeded. Tell the user the tool failed.`
            toolResults.push({
              type: 'tool_result',
              tool_use_id: toolBlock.id,
              content: errorMsg,
              is_error: true
            });
            yield { type: 'tool_result', name: toolBlock.name, content: errorMsg, error: true };
          }
        }

        messages.push({ role: 'user', content: toolResults });
      }

      yield { type: 'done' };
    } catch (err) {
      if (err.name === 'AbortError') {
        yield { type: 'aborted' };
      } else {
        console.error('[Bedrock] API Error:', err.message, err.status, JSON.stringify(err.error || err.body || '').slice(0, 300));
        yield { type: 'error', error: err.message };
        throw err;
      }
    } finally {
      if (chatId) this.abortControllers.delete(chatId);
    }
  }
}
