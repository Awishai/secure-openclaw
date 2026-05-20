const apiKey = process.env.COMPOSIO_API_KEY;
const userA = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5';
const userB = '6df22b6d-1ae9-4eac-b6ef-0b1ef1c4d5f0';

async function listFor(entityId) {
  const url = `https://backend.composio.dev/api/v1/connectedAccounts?entityId=${entityId}&pageSize=200`;
  const r = await fetch(url, { headers: { 'x-api-key': apiKey, 'accept': 'application/json' } });
  const j = await r.json();
  return j.items || [];
}

for (const u of [userA, userB]) {
  const items = await listFor(u);
  console.log(`\nentityId=${u}: count=${items.length}`);
  const active = items.filter(a => String(a.status).toUpperCase() === 'ACTIVE');
  console.log(`  ACTIVE=${active.length}`);
  for (const a of active.slice(0, 8)) {
    console.log(`    ${a.id} | ${a.appName || a.appUniqueId || '?'} | ${a.status} | createdAt=${a.createdAt}`);
  }
}
