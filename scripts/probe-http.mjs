// Probe Composio's HTTP API for the correct per-user filter param.
const apiKey = process.env.COMPOSIO_API_KEY;
const userA = 'b6beaf2d-a8fb-46e5-9490-5f7ae61454e5';
const userB = '6df22b6d-1ae9-4eac-b6ef-0b1ef1c4d5f0';

const hosts = ['https://backend.composio.dev', 'https://api.composio.dev'];
const paths = [
  '/api/v3/connected_accounts',
  '/api/v3/connectedAccounts',
  '/api/v3/connected_accounts/list',
  '/api/v1/connectedAccounts',
];
const params = [
  `?user_id=${userA}`,
  `?userId=${userA}`,
  `?entity_id=${userA}`,
  `?entityId=${userA}`,
  `?user_ids=${userA}`,
];

for (const host of hosts) {
  for (const p of paths) {
    for (const q of [''].concat(params)) {
      const url = host + p + q;
      try {
        const r = await fetch(url, { headers: { 'x-api-key': apiKey, 'accept': 'application/json' } });
        if (!r.ok) {
          if (r.status !== 404 && r.status !== 401) console.log(`${r.status} ${url}`);
          continue;
        }
        const j = await r.json();
        const items = j.items || j.data || j;
        const count = Array.isArray(items) ? items.length : '?';
        const firstIds = Array.isArray(items) ? items.slice(0,3).map(x => x.id).join(',') : '';
        console.log(`200 ${url} count=${count} first=${firstIds}`);
      } catch (e) {
        // skip
      }
    }
  }
}
