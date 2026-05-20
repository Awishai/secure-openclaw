import { Composio } from '@composio/core';
const c = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
// Inspect raw shape of first item
const res = await c.connectedAccounts.list({});
const first = (res.items || [])[0];
console.log('FIRST item keys:', first ? Object.keys(first) : null);
console.log('FIRST item:', JSON.stringify(first, null, 2));
console.log('Total items in first page:', (res.items || []).length);
