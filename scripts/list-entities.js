// Admin diagnostic — intentionally cross-tenant.
// composio-safety:allow-admin-list
const { Composio } = require('@composio/core');
const c = new Composio({ apiKey: process.env.COMPOSIO_API_KEY });
(async () => {
  try {
    let all = [];
    let cursor = null;
    do {
      // composio-safety:allow-admin-list
      const res = await c.connectedAccounts.list(cursor ? { cursor } : {});
      all = all.concat(res.items || []);
      cursor = res.nextCursor || null;
    } while (cursor && all.length < 1000);
    const byUser = {};
    for (const a of all) {
      const u = a.userId || a.entityId || 'UNKNOWN';
      if (!byUser[u]) byUser[u] = { active: 0, total: 0, apps: new Set() };
      byUser[u].total++;
      if (String(a.status).toUpperCase() === 'ACTIVE') byUser[u].active++;
      byUser[u].apps.add(a.appName || (a.toolkit && a.toolkit.slug) || '?');
    }
    console.log('TOTAL accounts:', all.length);
    console.log('DISTINCT entities (userIds):', Object.keys(byUser).length);
    console.log('---');
    for (const [u, v] of Object.entries(byUser)) {
      console.log(u, '| active=' + v.active, '| total=' + v.total, '| apps=' + [...v.apps].join(','));
    }
  } catch (e) { console.error('ERR', e.message); }
})();
