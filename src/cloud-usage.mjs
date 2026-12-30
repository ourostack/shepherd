import { execFileGroup } from './group-exec.mjs';

// gh returns one value per page. Never count partial stdout or assume an unlisted repository is accounted for.
function pages(gh, endpoint, timeout = 15000) {
  return new Promise((resolve) => {
    execFileGroup(gh, ['api', '--paginate', '--slurp', endpoint], { timeout, maxBuffer: 32 << 20 }, (err, out) => {
      if (err?.killed && err.code === null) return resolve({ timedOut: true });
      if (err) return resolve(null);
      try { resolve(JSON.parse(out)); } catch { resolve(null); }
    });
  });
}

const visibility = (value) => ['public', 'private', 'internal'].includes(value);
const identityChanges = new Set(['repo.rename', 'repo.transfer', 'repo.transfer_outgoing', 'repo.destroy']);
const DAY = 86400000;

function actionsGross(owner, actions, listed, audit, monthStart) {
  if (!Array.isArray(audit) || !audit.length || !audit.every(Array.isArray)) return { uncertain: 'could not read repository visibility history' };

  const history = audit.flat();
  if (history.some((e) => typeof e?.action !== 'string')) return { uncertain: 'repository visibility history is incomplete' };
  let total = 0;
  for (const [name, rows] of actions) {
    const repo = listed.get(name);
    const fullName = `${owner}/${name}`;
    if (!repo) return { uncertain: 'a billed repository is missing from the repository list' };
    if (!Number.isSafeInteger(repo.id) || !visibility(repo.visibility)) return { uncertain: 'repository visibility is unknown' };
    const events = [];
    for (const e of history) {
      if (e.action !== 'repo.access' && e.action !== 'repo.create' && !identityChanges.has(e.action)) continue;
      const id = e.repo_id ?? e.repository_id;
      const names = [e.repo, e.repository, e.old_name, e.repo_was, e.new_nwo].filter((v) => typeof v === 'string').map((v) => v.toLowerCase());
      if (!Number.isSafeInteger(id) && !names.length) return { uncertain: 'repository visibility history is incomplete' };
      if (id !== repo.id && !names.includes(fullName) && !names.includes(name)) continue;
      if (identityChanges.has(e.action) || id !== repo.id) return { uncertain: 'a billed repository changed identity during the month' };
      const at = e.created_at ?? e['@timestamp'];
      if (!Number.isSafeInteger(at) || at < monthStart || !visibility(e.visibility)
          || (e.action === 'repo.access' && !visibility(e.previous_visibility))) {
        return { uncertain: 'repository visibility history is incomplete' };
      }
      events.push({ action: e.action, at, visibility: e.visibility, previous: e.previous_visibility });
    }

    events.sort((a, b) => b.at - a.at);
    let current = repo.visibility;
    for (const [i, event] of events.entries()) {
      if (event.visibility !== current || event.at === events[i + 1]?.at || (event.action === 'repo.create' && i !== events.length - 1)) {
        return { uncertain: 'repository visibility history is inconsistent' };
      }
      current = event.previous;
    }
    for (const { midnight, gross } of rows) {
      // The bill has daily totals, so a change between public and nonpublic within a day cannot be split.
      let state = repo.visibility;
      for (const event of events) {
        if (event.action === 'repo.create') {
          if (event.at >= midnight + DAY) return { uncertain: 'billed usage predates its repository' };
          break;
        }
        if (event.at <= midnight) break;
        if (event.at < midnight + DAY && (state === 'public') !== (event.previous === 'public')) {
          return { uncertain: 'a billed day spans a repository visibility change' };
        }
        state = event.previous;
      }
      if (state !== 'public') total += gross;
    }
  }
  return { total };
}

export async function monthlyUsage(owner, now, gh = 'gh', readPages = pages) {
  const date = new Date(now);
  const month = date.toISOString().slice(0, 7);
  const bill = await readPages(gh, `organizations/${owner}/settings/billing/usage?year=${date.getUTCFullYear()}&month=${date.getUTCMonth() + 1}`, 60000);
  if (bill?.timedOut) return { timedOut: 'billing usage' };
  if (!Array.isArray(bill) || !bill.length) return null;
  let total = 0;
  const actions = new Map();
  for (const page of bill) {
    if (!Array.isArray(page?.usageItems)) return null;
    for (const item of page.usageItems) {
      if (typeof item?.product !== 'string' || !item.product || typeof item.organizationName !== 'string'
          || item.organizationName.toLowerCase() !== owner || typeof item.date !== 'string' || !item.date.startsWith(`${month}-`)) return null;
      const day = item.date.slice(0, 10);
      const midnight = Date.parse(`${day}T00:00:00Z`);
      const timestamp = Date.parse(item.date);
      if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d+)?Z)?$/.test(item.date)
          || !Number.isFinite(timestamp) || !Number.isFinite(midnight) || midnight > now || timestamp >= midnight + DAY
          || new Date(midnight).toISOString().slice(0, 10) !== day) return null;
      const product = item.product.toLowerCase();
      if (product !== 'actions' && product !== 'sandbox') continue;
      const gross = item.grossAmount;
      if (!Number.isFinite(gross) || gross < 0) return null;
      if (product === 'sandbox') total += gross;
      else if (gross) {
        const repo = typeof item.repositoryName === 'string' ? item.repositoryName.toLowerCase() : '';
        const name = repo.startsWith(`${owner}/`) ? repo.slice(owner.length + 1) : repo;
        if (!name || name.includes('/')) return null;
        if (!actions.has(name)) actions.set(name, []);
        actions.get(name).push({ midnight, gross });
      }
    }
  }
  if (actions.size) {
    const repos = await readPages(gh, `orgs/${owner}/repos?type=all&per_page=100`);
    if (repos?.timedOut) return { timedOut: 'repository list' };
    if (!Array.isArray(repos) || !repos.length || !repos.every(Array.isArray)) return null;
    const listed = new Map();
    for (const repo of repos.flat()) {
      if (typeof repo?.name !== 'string' || !repo.name || listed.has(repo.name.toLowerCase())) return null;
      listed.set(repo.name.toLowerCase(), repo);
    }
    const phrase = encodeURIComponent(`action:repo created:>=${month}-01`);
    const audit = await readPages(gh, `orgs/${owner}/audit-log?include=web&per_page=100&phrase=${phrase}`);
    if (audit?.timedOut) return { timedOut: 'repository visibility history' };
    const result = actionsGross(owner, actions, listed, audit, Date.parse(`${month}-01T00:00:00Z`));
    if (result.uncertain) return result;
    total += result.total;
  }
  // Usage can include fractions of a cent. Sum before converting to whole cents.
  const cents = Math.floor(total * 100 + 1e-7);
  return Number.isSafeInteger(cents) ? { usedCents: cents, complete: true } : null;
}
