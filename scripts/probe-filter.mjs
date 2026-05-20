import { Composio } from '@composio/core';
const c = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });

const userA = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5';

// Try various param shapes
const variants = [
  { name: 'userId', q: { userId: userA } },
  { name: 'entityId', q: { entityId: userA } },
  { name: 'user_id', q: { user_id: userA } },
  { name: 'entity_id', q: { entity_id: userA } },
  { name: 'user_ids[]', q: { user_ids: [userA] } },
  { name: 'entityIds[]', q: { entityIds: [userA] } },
  { name: 'query.userId', q: { query: { userId: userA } } },
];

for (const v of variants) {
  try {
    const res = await c.connectedAccounts.list(v.q);
    const ids = (res.items || []).slice(0,3).map(a => a.id + '/' + (a.toolkit?.slug||'?'));
    console.log(`${v.name.padEnd(20)} → count=${(res.items||[]).length}  first=${ids.join(' ')}`);
  } catch (e) {
    console.log(`${v.name.padEnd(20)} → ERR ${e.message}`);
  }
}
