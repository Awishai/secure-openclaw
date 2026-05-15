import { Composio } from '@composio/core';

const c = new Composio();
const session = await c.create('secure-openclaw');
const url = session.mcp.url;
const headers = {
  'Content-Type': 'application/json',
  'Accept': 'application/json, text/event-stream',
  ...(session.mcp.headers || {})
};

console.log('MCP URL:', url);

const r = await fetch(url, {
  method: 'POST',
  headers,
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
});

console.log('Status:', r.status);
const contentType = r.headers.get('content-type');
console.log('Content-Type:', contentType);
const text = await r.text();

let tools = [];
if (contentType?.includes('text/event-stream')) {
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

console.log(`\nRegistered ${tools.length} tools`);
if (tools.length > 0) {
  console.log('First 5:', tools.slice(0, 5).map(t => t.name));
}
