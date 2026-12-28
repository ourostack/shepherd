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
  if (!Array.isArray(bill) || !bill.length) return null;
  let total = 0, complete = true;
  const actions = new Map();
  for (const page of bill) {
    if (!Array.isArray(page?.usageItems)) { complete = false; continue; }
    for (const item of page.usageItems) {
      if (typeof item?.product !== 'string' || !item.product || typeof item.organizationName !== 'string'
          || item.organizationName.toLowerCase() !== owner || typeof item.date !== 'string' || !item.date.startsWith(`${month}-`)) {
        complete = false;
        continue;
      }
      const product = item.product.toLowerCase();
      if (product !== 'actions' && product !== 'sandbox') continue;
      const gross = item.grossAmount;
      if (!Number.isFinite(gross) || gross < 0) { complete = false; continue; }
      if (product === 'sandbox') total += gross;
      else if (gross) {
        const repo = typeof item.repositoryName === 'string' ? item.repositoryName.toLowerCase() : '';
        const name = repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo;
        if (!name || name.includes('/')) { complete = false; continue; }
        actions.set(name, (actions.get(name) ?? 0) + gross);
      }
    }
  }
  if (actions.size) {
    const repos = await pages(gh, `orgs/${owner}/repos?type=all&per_page=100`);
    for (const repo of Array.isArray(repos) ? repos.flat() : []) {
      if (typeof repo?.name !== 'string' || typeof repo.private !== 'boolean') { complete = false; continue; }
      const name = repo.name.toLowerCase();
      if (repo.private) total += actions.get(name) ?? 0;
      actions.delete(name);
    }
    if (actions.size) complete = false;
  }
  // Usage can include fractions of a cent. Sum before converting to whole cents.
  const cents = Math.floor(total * 100 + 1e-7);
  return Number.isSafeInteger(cents) ? { usedCents: cents, complete } : null;
}
