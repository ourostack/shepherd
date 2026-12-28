import { execFileGroup } from './group-exec.mjs';

// gh returns one value per page. Never count a partial stdout or assume an unlisted repository is public.
function pages(gh, endpoint) {
  return new Promise((resolve) => {
    execFileGroup(gh, ['api', '--paginate', '--slurp', endpoint], { timeout: 15000, maxBuffer: 32 << 20 }, (err, out) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(out)); } catch { resolve(null); }
    });
  });
}

export async function monthlyUsage(owner, now, gh = 'gh') {
  const date = new Date(now);
  const month = date.toISOString().slice(0, 7);
  const bill = await pages(gh, `organizations/${owner}/settings/billing/usage?year=${date.getUTCFullYear()}&month=${date.getUTCMonth() + 1}`);
  if (!Array.isArray(bill) || !bill.length || !bill.every((p) => Array.isArray(p?.usageItems))) return null;
  let total = 0;
  const actions = new Map();
  for (const page of bill) {
    for (const item of page.usageItems) {
      if (typeof item?.product !== 'string' || !item.product || typeof item.organizationName !== 'string'
          || item.organizationName.toLowerCase() !== owner || typeof item.date !== 'string' || !item.date.startsWith(`${month}-`)) return null;
      const product = item.product.toLowerCase();
      if (product !== 'actions' && product !== 'sandbox') continue;
      const gross = item.grossAmount;
      if (!Number.isFinite(gross) || gross < 0) return null;
      if (product === 'sandbox') total += gross;
      else if (gross) {
        if (typeof item.repositoryName !== 'string') return null;
        const repo = item.repositoryName.toLowerCase();
        const name = repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo;
        if (!name || name.includes('/')) return null;
        actions.set(name, (actions.get(name) ?? 0) + gross);
      }
    }
  }
  if (actions.size) {
    const repos = await pages(gh, `orgs/${owner}/repos?type=all&per_page=100`);
    if (!Array.isArray(repos) || !repos.every(Array.isArray)) return null;
    for (const repo of repos.flat()) {
      if (typeof repo?.name !== 'string' || typeof repo.private !== 'boolean') return null;
      const name = repo.name.toLowerCase();
      if (repo.private) total += actions.get(name) ?? 0;
      actions.delete(name);
    }
    if (actions.size) return null;
  }
  // Usage can include fractions of a cent. Sum before converting to whole cents.
  const cents = Math.floor(total * 100 + 1e-7);
  return Number.isSafeInteger(cents) ? cents : null;
}
