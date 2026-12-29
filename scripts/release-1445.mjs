import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const release = path.resolve(process.argv[2]);
const version = JSON.parse(fs.readFileSync(path.join(release, 'package.json'), 'utf8')).version;
assert.ok(['0.22.119', '0.22.120', '0.22.121'].includes(version));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-release-1445-'));
const cli = path.join(release, 'bin', 'shepherd.mjs');
const results = [];
const record = (job, observation) => {
  const row = { version, job, ...observation };
  results.push(row);
  console.log(JSON.stringify(row));
  if (process.env.PROBE_OUTPUT) fs.writeFileSync(process.env.PROBE_OUTPUT, JSON.stringify(results, null, 2));
};
const write = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
let serial = 0;
const fresh = name => path.join(root, `${++serial}-${name}`);
const envFor = home => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SHEPHERD_|COPILOT_|XDG_|GH_|GITHUB_)/.test(key))),
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_STATE_HOME: path.join(home, '.local', 'state'),
  SHEPHERD_HOME: home,
  SHEPHERD_PLACE_CONFIG: path.join(home, 'place.json'),
  GH_TOKEN: '',
  GITHUB_TOKEN: '',
});
const runNode = (args, env) => spawnSync(process.execPath, args, { env, encoding: 'utf8', timeout: 30000 });
let command = args => [process.execPath, [cli, ...args]];

try {
  if (process.platform !== 'win32') {
    const home = fresh('install');
    const bin = path.join(home, 'bin');
    const installed = runNode([cli, 'install', '--cli', '--bin-dir', bin, '--json'], envFor(home));
    assert.equal(installed.status, 0, 'release CLI installation');
    command = args => [path.join(bin, 'shepherd'), args];
  }
  const invoke = (home, args) => {
    const [exe, argv] = command(args);
    const result = spawnSync(exe, argv, { env: envFor(home), encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    return result;
  };
  const concurrentPlace = home => new Promise((resolve, reject) => {
    const [exe, argv] = command(['place', '--local', '--work-id', 'sample-work', '--json']);
    const child = spawn(exe, argv, { env: envFor(home), stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    let stdout = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', exit => {
      try { resolve({ exit, ...JSON.parse(stdout) }); } catch (error) { reject(error); }
    });
  });
  const printed = invoke(fresh('version'), ['--version']);
  assert.equal(printed.status, 0);
  assert.ok(printed.stdout.includes(version));
  record('installed-release', { printedVersion: printed.stdout.trim(), installedShim: process.platform !== 'win32' });
  const place = (home, flags = []) => {
    const result = invoke(home, ['place', ...flags, '--json']);
    assert.ok([0, 1, 2, 3].includes(result.status), 'placement must exit normally');
    return { exit: result.status, ...JSON.parse(result.stdout) };
  };
  const capacity = fresh('capacity');
  const heartbeat = path.join(capacity, 'heartbeat.json');
  const marker = path.join(capacity, 'executed');
  const inert = path.join(capacity, 'owner-command.mjs');
  fs.mkdirSync(capacity, { recursive: true });
  fs.writeFileSync(inert, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected execution');`);
  const config = {
    hosts: [{ id: 'spare', heartbeat, local: true, start: [process.execPath, inert] }],
    provision: { command: [process.execPath, inert, '{workId}'], idempotent: true, local: true },
  };
  const configure = value => write(path.join(capacity, 'place.json'), value);
  const beat = value => write(heartbeat, { at: new Date().toISOString(), available: value });
  configure(config);
  beat(true);
  const free = place(capacity, ['--local']);
  assert.equal(free.place, version === '0.22.119' ? 'wait' : 'host');
  record('free-configured-host', { place: free.place, exit: free.exit });
  beat(false);
  const repeated = [place(capacity, ['--local', '--work-id', 'sample-work']), place(capacity, ['--local', '--work-id', 'sample-work'])];
  for (const result of repeated) {
    assert.equal(result.place, version === '0.22.119' ? undefined : 'provision');
    if (version !== '0.22.119') {
      assert.equal(result.workId, 'sample-work');
      assert.deepEqual(result.provision.command, [process.execPath, inert, 'sample-work']);
    } else assert.equal(result.exit, 2);
  }
  assert.deepEqual(repeated[0].provision, repeated[1].provision);
  record('full-hosts-repeated-work-id', { places: repeated.map(x => x.place ?? 'unsupported-flag'), exits: repeated.map(x => x.exit), sameCommand: version !== '0.22.119' });
  const concurrent = await Promise.all([concurrentPlace(capacity), concurrentPlace(capacity)]);
  assert.deepEqual(concurrent.map(x => x.exit), version === '0.22.119' ? [2, 2] : [0, 0]);
  if (version !== '0.22.119') {
    for (const result of concurrent) assert.deepEqual(result.provision, repeated[0].provision);
  }
  record('full-hosts-concurrent-work-id', { exits: concurrent.map(x => x.exit), sameCommand: version !== '0.22.119' });
  const missingId = place(capacity, ['--local']);
  if (version !== '0.22.119') assert.equal(missingId.capacityReason, 'work-id-required');
  record('missing-work-id', { place: missingId.place, reason: missingId.capacityReason ?? null });
  configure({ hosts: config.hosts });
  const noProvision = place(capacity, ['--local']);
  assert.equal(noProvision.place, 'wait');
  assert.equal(noProvision.exit, 3);
  if (version !== '0.22.119') assert.equal(noProvision.capacityReason, 'provisioning-unconfigured');
  record('full-hosts-no-provisioner', { place: noProvision.place, reason: noProvision.capacityReason ?? null });
  write(heartbeat, { at: new Date(Date.now() - 180000).toISOString(), available: true });
  const stale = place(capacity, ['--local']);
  assert.equal(stale.place, 'wait');
  fs.writeFileSync(heartbeat, 'not json');
  const damaged = place(capacity, ['--local']);
  assert.equal(damaged.place, 'wait');
  beat(true);
  configure({ hosts: [{ ...config.hosts[0], local: false }] });
  assert.equal(place(capacity, ['--local']).place, 'wait');
  configure(config);
  assert.equal(place(capacity, ['--mini-only']).place, 'wait');
  assert.equal(fs.existsSync(marker), false);
  record('capacity-safety', { stale: stale.place, damaged: damaged.place, localRestriction: true, miniOnlyRestriction: true, suggestedCommandsExecuted: false });

  if (version !== '0.22.119') {
    const wording = [
      ['exact', 'All 500 included compute minutes are used up', true],
      ['case-and-count', 'ALL 1500 INCLUDED COMPUTE MINUTES ARE USED UP', true],
      ['partial', '250 of 500 included compute minutes used', false],
      ['count-only', '500 included compute minutes', false],
      ['server-error', 'HTTP 503: All 500 included compute minutes are used up', false],
      ['cancelled', 'Cancelled: All 500 included compute minutes are used up', false],
    ];
    for (const [name, text, spent] of wording) {
      const home = fresh(`spent-${name}`);
      const events = path.join(home, '.copilot', 'session-state', '00000000-0000-4000-8000-000000000001', 'events.jsonl');
      fs.mkdirSync(path.dirname(events), { recursive: true });
      const at = new Date().toISOString();
      fs.writeFileSync(events, [
        { type: 'session.start', timestamp: at, data: { context: { repository: 'sample-owner/project' } } },
        { type: 'tool.execution_start', timestamp: at, data: { toolName: 'create_session', toolCallId: 'sample-start', arguments: { execution_location: 'cloud' } } },
        { type: 'tool.execution_complete', timestamp: at, data: { toolCallId: 'sample-start', success: false, error: { message: text } } },
      ].map(x => JSON.stringify(x)).join('\n') + '\n');
      const sameOwner = place(home, ['--repo', 'sample-owner/another']);
      const otherOwner = place(home, ['--repo', 'different-owner/project']);
      const expected = spent && version === '0.22.121';
      assert.equal(sameOwner.cloud.blocked, expected, `${name}: spent detection`);
      assert.equal(otherOwner.place, 'cloud', `${name}: owner isolation`);
      if (expected) {
        const now = new Date(at);
        assert.equal(sameOwner.cloud.reason, 'spent');
        assert.equal(sameOwner.cloud.until, Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        assert.equal(JSON.stringify(sameOwner).includes(text), false);
        const containsText = dir => fs.readdirSync(dir, { withFileTypes: true }).some(entry => {
          const file = path.join(dir, entry.name);
          if (file === events) return false;
          return entry.isDirectory() ? containsText(file) : fs.readFileSync(file, 'utf8').includes(text);
        });
        assert.equal(containsText(home), false, 'failure words must not be persisted outside the synthetic history');
      }
      record(`spent-${name}`, { blocked: sameOwner.cloud.blocked, reason: sameOwner.cloud.reason ?? null, until: sameOwner.cloud.until ? new Date(sameOwner.cloud.until).toISOString() : null, otherOwner: otherOwner.place });
    }

    const { pollInbox, place: libraryPlace } = await import(pathToFileURL(path.join(release, 'src', 'index.mjs')));
    let clock = Date.UTC(2026, 11, 31, 23, 59, 59);
    const resetState = fresh('monthly-reset');
    const at = clock;
    const deps = { state: resetState, now: () => clock };
    const probes = {
      mini: () => ({ open: false, why: 'synthetic full' }),
      laptop: async () => null,
      starts: () => [{ session: 'sample', call: 'sample-start', owner: 'sample-owner', at, done: { at, failed: true, text: 'All 500 included compute minutes are used up' } }],
    };
    const beforeReset = await libraryPlace(deps, { repo: 'sample-owner/project' }, probes);
    clock += 1000;
    const afterReset = await libraryPlace(deps, { repo: 'sample-owner/project' }, probes);
    assert.equal(beforeReset.cloud.blocked, version === '0.22.121');
    assert.equal(afterReset.cloud.blocked, false);
    record('spent-utc-reset-boundary', { blockedBeforeReset: beforeReset.cloud.blocked, blockedAtReset: afterReset.cloud.blocked });
    const acct = { account: 'sample-owner', bots: [], keepLabels: ['ready', 'done'] };
    const start = Date.UTC(2026, 11, 29, 0, 0);
    const notification = (id, reason = 'assign') => ({
      id: String(id), reason, updated_at: new Date(start - 1000).toISOString(),
      repository: { full_name: 'sample-owner/project' },
      subject: { type: reason === 'ci_activity' ? 'CheckSuite' : 'Issue', title: `Sample ${id}`, url: `https://api.github.com/repos/sample-owner/project/issues/${id}` },
    });
    const fixture = items => {
      let now = start;
      const state = fresh('inbox');
      let requests = [];
      let conditional = false;
      let quotaOnSubject = false;
      let quotaPage;
      const api = {
        rate: { remaining: 5000, reset: (start + 3600000) / 1000 },
        async json(url) {
          requests.push({ kind: 'json', url });
          if (url === '/user') return { login: acct.account };
          assert.match(url, /^https:\/\/api\.github\.com\/repos\/sample-owner\/project\/issues\/\d+$/);
          if (quotaOnSubject) { api.rate.remaining = 499; quotaOnSubject = false; }
          return { number: Number(url.split('/').at(-1)), user: { login: 'another-person' }, labels: [] };
        },
        async request(url, init = {}) {
          const parsed = new URL(url, 'https://api.github.com');
          assert.equal(parsed.origin, 'https://api.github.com');
          assert.equal(parsed.pathname, '/notifications');
          const page = Number(parsed.searchParams.get('page') ?? 1);
          const etag = init.headers?.['if-none-match'];
          requests.push({ kind: 'listing', page, conditional: !!etag, since: parsed.searchParams.get('since') });
          if (page === quotaPage) { api.rate.remaining = 499; quotaPage = undefined; }
          if (conditional && etag) return new Response(null, { status: 304, headers: { 'x-poll-interval': '60' } });
          const since = parsed.searchParams.get('since');
          const listed = since ? items.filter(n => n.updated_at >= since) : items;
          const end = page * 50;
          const next = new URL(parsed);
          next.searchParams.set('page', String(page + 1));
          const headers = { etag: '"sample-etag"', date: new Date(now).toUTCString(), 'x-poll-interval': '60' };
          if (end < listed.length) headers.link = `<${next}>; rel="next"`;
          return new Response(JSON.stringify(listed.slice(end - 50, end)), { status: 200, headers });
        },
        async done(id) { requests.push({ kind: 'done', id }); return true; },
        async readRepo() { requests.push({ kind: 'bulk' }); return true; },
      };
      return {
        api, state,
        calls: () => requests,
        clear: () => { requests = []; },
        conditional: () => { conditional = true; },
        quotaOnSubject: () => { quotaOnSubject = true; },
        quotaOnPage: page => { quotaPage = page; },
        async poll() { return pollInbox({ state, now: () => now }, acct, { api, apply: true }); },
        due() {
          const saved = JSON.parse(fs.readFileSync(path.join(state, 'inbox.json'), 'utf8'));
          now = Math.max(now + 60000, saved.nextAt);
          api.rate = { remaining: 5000, reset: (now + 3600000) / 1000 };
        },
        now: () => now,
      };
    };
    const inbox = fixture(Array.from({ length: 550 }, (_, i) => notification(i + 1)));
    await inbox.poll();
    assert.equal(inbox.calls().some(x => x.page === 11), false);
    assert.equal((await inbox.poll()).skipped, true, 'honor ordinary interval');
    inbox.clear();
    inbox.due();
    const second = await inbox.poll();
    const page11 = inbox.calls().some(x => x.page === 11);
    assert.equal(page11, version === '0.22.121');
    assert.equal(second.kept.some(x => x.id === '550'), version === '0.22.121');
    record('inbox-eleventh-page', { nextDuePollReachedPage11: page11, tailObserved: second.kept.some(x => x.id === '550') });
    if (version === '0.22.121') {
      inbox.conditional();
      let steady = false;
      for (let i = 0; i < 5; i++) {
        inbox.due();
        inbox.clear();
        const result = await inbox.poll();
        if (result.notModified) {
          assert.equal(inbox.calls().length, 1);
          assert.equal(inbox.calls()[0].conditional, true);
          steady = true;
          break;
        }
      }
      assert.equal(steady, true);
      record('inbox-conditional-catch-up', { requests: 1, threadLookups: 0 });
    }

    const changingItems = Array.from({ length: 550 }, (_, i) => notification(i + 1));
    const changing = fixture(changingItems);
    await changing.poll();
    changingItems.splice(0, 20);
    changingItems[0] = { ...changingItems[0], reason: 'mention', updated_at: new Date(changing.now() + 1000).toISOString() };
    changingItems.unshift({ ...notification('new'), updated_at: new Date(changing.now() + 1000).toISOString() });
    const seen = new Set();
    for (let i = 0; i < 5; i++) {
      changing.due();
      const result = await changing.poll();
      for (const n of result.kept ?? []) seen.add(`${n.id}:${n.reason}`);
    }
    const caughtChanges = seen.has('new:assign') && seen.has('21:mention') && seen.has('550:assign');
    assert.equal(caughtChanges, version === '0.22.121');
    record('inbox-changing-pages', { caughtNewChangedAndTail: caughtChanges, pollsAfterChange: 5 });

    const quotaItems = Array.from({ length: 4 }, (_, i) => notification(i + 1, 'state_change'));
    const quota = fixture(quotaItems);
    await quota.poll();
    quotaItems[0] = { ...quotaItems[0], updated_at: new Date(start + 1000).toISOString() };
    quota.due();
    quota.quotaOnSubject();
    quota.clear();
    await quota.poll();
    const saved = JSON.parse(fs.readFileSync(path.join(quota.state, 'inbox.json'), 'utf8'));
    const preserved = Object.keys(saved.kept).some(key => key.startsWith('4:'));
    assert.equal(preserved, version === '0.22.121');
    assert.equal(quota.calls().some(x => x.kind === 'done' || x.kind === 'bulk'), false);
    const quotaBeforeReset = await quota.poll();
    assert.equal(quotaBeforeReset.skipped, true);
    quota.due();
    quota.clear();
    await quota.poll();
    record('inbox-mid-classification-quota', { preservedUnprocessedDecision: preserved, markedUnreadWork: false, skippedBeforeReset: quotaBeforeReset.skipped, unchangedThreadLookupsAfterReset: quota.calls().filter(x => x.kind === 'json' && /issues\/[234]$/.test(x.url)).length });

    const bulk = fixture(Array.from({ length: 550 }, (_, i) => notification(i + 1, 'ci_activity')));
    await bulk.poll();
    assert.equal(bulk.calls().some(x => x.kind === 'bulk'), false);
    record('inbox-incomplete-bulk-safety', { bulkRequests: 0 });
    const listingQuota = fixture(Array.from({ length: 550 }, (_, i) => notification(i + 1, 'ci_activity')));
    listingQuota.quotaOnPage(3);
    await listingQuota.poll();
    assert.equal(listingQuota.calls().some(x => x.kind === 'done' || x.kind === 'bulk'), false);
    assert.equal((await listingQuota.poll()).skipped, true);
    record('inbox-mid-listing-quota', { pagesBeforePause: listingQuota.calls().filter(x => x.kind === 'listing').length, markedUnreadWork: false, skippedBeforeReset: true });
    const mismatch = fixture([notification(1)]);
    mismatch.api.json = async () => ({ login: 'different-owner' });
    await assert.rejects(mismatch.poll(), error => error.code === 'inbox-account');
    assert.equal(mismatch.calls().some(x => x.kind === 'listing'), false);
    record('inbox-account-and-interval-guards', { wrongAccountRefused: true, earlyPollSkipped: true });
  }
  if (process.env.PROBE_OUTPUT) write(process.env.PROBE_OUTPUT, results);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
