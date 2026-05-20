import { Composio } from '@composio/core';
const c = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });

const userA = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5';
const userB = '6df22b6d-1ae9-4eac-b6ef-0b1ef1c4d5f0';

for (const u of [userA, userB]) {
  const res = await c.connectedAccounts.list({ userId: u });
  const items = res.items || [];
  console.log(`\nuserId=${u} → ${items.length} accounts`);
  for (const a of items.slice(0, 5)) {
    console.log('  ', a.id, '|', a.toolkit?.slug || a.appName, '|', a.status, '|', a.createdAt);
  }
}

// Also: no filter (all)
const all = await c.connectedAccounts.list({});
console.log(`\nNO filter → ${(all.items || []).length} accounts in first page`);
