// The inbox duty against a fake GitHub: each rule, and that a person's words are never marked done.
import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inboxConfig, judge, pollInbox, pollInboxes, resolveToken, classify } from '../src/inbox.mjs';

const ME = 'arimendelow';
const cfg = { account: ME, bots: ['an-updater'], keepLabels: ['ready', 'done'] };
const user = (login, type = 'User') => ({ login, type });

let nextId = 1;
// A notification and the pull request / comment behind it.
function thread({ reason, type = 'PullRequest', author = user(ME), closedBy, comment, bodyLatest, labels = [], lastRead, repo = 'o/r', title = 'a change' }) {
  const id = String(nextId++);
  const n = { id, reason, updated_at: '2026-11-18T08:00:00Z', last_read_at: lastRead ?? null, repository: { full_name: repo }, subject: { type, title, url: `https://api.github.com/repos/${repo}/pulls/${id}`, latest_comment_url: bodyLatest ? `https://api.github.com/repos/${repo}/pulls/${id}` : comment ? `https://api.github.com/repos/${repo}/issues/comments/${id}` : null } };
  const objects = { [n.subject.url]: { number: Number(id), user: author, labels: labels.map((name) => ({ name })), merged_by: closedBy ?? null } };
  if (comment) objects[n.subject.latest_comment_url] = { user: comment.user, created_at: comment.at ?? '2026-11-18T07:00:00Z' };
  return { n, objects };
}

// GitHub's notifications: `since` lists the threads updated after it, 50 a page with a Link to the next, the ETag names the
// page's threads, and a matching If-None-Match answers 304. Its Last-Modified is the request's own time, as GitHub's was on a
// busy account. A thread marked done leaves the inbox.
function fakeGithub(threads, { login = ME, date = 'Wed, 18 Nov 2026 08:30:00 GMT' } = {}) {
  const calls = { done: [], list: [], json: [] };
  const api = {
    calls,
    date,
    async json(url) { calls.json.push(url); return Object.assign({ '/user': { login } }, ...threads.map((t) => t.objects))[url] ?? null; },
    async request(url, init = {}) {
      const u = new URL(url, 'https://api.github.com');
      const since = u.searchParams.get('since') ?? undefined;
      const page = Number(u.searchParams.get('page') ?? 1);
      calls.list.push({ url, since, page, etag: init.headers?.['if-none-match'] });
      const all = threads.map((t) => t.n).filter((n) => !since || Date.parse(n.updated_at) > Date.parse(since));
      const items = all.slice((page - 1) * 50, page * 50);
      const etag = `"${items.map((n) => `${n.id}@${n.updated_at}`).join(',')}"`;
      const next = page * 50 < all.length ? `<https://api.github.com/notifications?per_page=50${since ? `&since=${encodeURIComponent(since)}` : ''}&page=${page + 1}>; rel="next"` : null;
      const headers = new Map([['x-poll-interval', '60'], ['last-modified', api.date], ['date', api.date], ['etag', etag], ...(next ? [['link', next]] : [])]);
      const res = { headers: { get: (k) => headers.get(k) ?? null } };
      if (init.headers?.['if-none-match'] === etag) return { ...res, status: 304, ok: false };
      return { ...res, status: 200, ok: true, json: async () => items };
    },
    async done(id) {
      calls.done.push(id);
      const i = threads.findIndex((t) => t.n.id === id);
      if (i >= 0) threads.splice(i, 1);
      return true;
    },
  };
  return api;
}

const dirs = [];
function deps0(now = Date.parse('2026-11-18T08:30:00Z')) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-'));
  dirs.push(state);
  return { state, now: () => now };
}
process.on('exit', () => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

const run = async (threads, opts = {}) => {
  const d = deps0();
  const api = fakeGithub(threads, opts);
  const r = await pollInbox(d, cfg, { api, ...opts });
  return { r, api, d };
};

test('a state change on a pull request an agent opened as the owner is marked done, with its reason', async () => {
  const t = thread({ reason: 'state_change', closedBy: user('github-actions[bot]', 'Bot') });
  const { r, api, d } = await run([t]);
  assert.deepEqual(api.calls.done, [t.n.id]);
  assert.equal(r.done[0].rule, 'state_change-by-bot');
  assert.match(r.done[0].why, /github-actions\[bot\]/);
  const log = fs.readFileSync(path.join(d.state, 'inbox-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(log.length, 1);
  assert.equal(log[0].reason, 'state_change');
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.state, 'inbox-counts.json'), 'utf8')).days['2026-11-18'].markedDone, 1);
});

test('author, subscribed and ci_activity on an agent or bot pull request are marked done', async () => {
  const ts = [
    thread({ reason: 'author', author: user('ouro-current[bot]', 'Bot'), comment: { user: user('ouro-current[bot]', 'Bot') } }),
    thread({ reason: 'subscribed', author: user('an-updater') }),
    thread({ reason: 'ci_activity', comment: { user: user(ME) } }),
    thread({ reason: 'subscribed', type: 'Issue', author: user(ME), closedBy: user(ME) }),
  ];
  const { r } = await run(ts);
  assert.equal(r.done.length, 4);
  assert.deepEqual(r.kept, []);
});

test('a human\'s mention is never marked done', async () => {
  const ts = [
    thread({ reason: 'mention', comment: { user: user('somebody') } }),
    thread({ reason: 'team_mention', comment: { user: user('somebody') } }),
    thread({ reason: 'comment', comment: { user: user('somebody') } }),
    thread({ reason: 'assign', author: user('somebody') }),
  ];
  const { r, api } = await run(ts);
  assert.deepEqual(api.calls.done, []);
  assert.equal(r.kept.length, 4);
  assert.deepEqual(r.kept.map((k) => k.rule).sort(), ['human-comment', 'human-comment', 'reason', 'reason']);
});

test('a comment or mention by a bot or the owner on their own thread is marked done; a person\'s thread or a lost comment stays', async () => {
  const ts = [
    thread({ reason: 'comment', type: 'Issue', author: user('github-actions[bot]', 'Bot'), comment: { user: user('github-actions[bot]', 'Bot') } }),
    thread({ reason: 'mention', author: user(ME), comment: { user: user(ME) } }),
    thread({ reason: 'comment', author: user('aurokin'), comment: { user: user('github-actions[bot]', 'Bot') } }),
    thread({ reason: 'comment', author: user(ME) }),
    thread({ reason: 'comment', type: 'Issue', author: user('github-actions[bot]', 'Bot'), bodyLatest: true }),
    thread({ reason: 'comment', type: 'Issue', author: user('somebody'), bodyLatest: true }),
  ];
  const { r } = await run(ts);
  assert.equal(r.done.length, 3);
  assert.deepEqual(r.kept.map((k) => k.rule).sort(), ['human-author', 'human-author', 'unknown']);
});

test('a person\'s comment, merge, close or pull request keeps an otherwise automatic thread', async () => {
  const ts = [
    thread({ reason: 'subscribed', comment: { user: user('somebody') } }),
    thread({ reason: 'state_change', closedBy: user('somebody') }),
    thread({ reason: 'author', author: user('somebody') }),
    thread({ reason: 'review_requested', author: user('somebody') }),
    thread({ reason: 'subscribed', author: user('an-updater'), comment: { user: user('somebody') } }),
  ];
  const { r, api } = await run(ts);
  assert.deepEqual(api.calls.done, []);
  assert.deepEqual(r.kept.map((k) => k.rule), ['human-comment', 'human-closed', 'human-author', 'review-by-person', 'human-comment']);
});

test('a human comment the owner already read does not keep it, an unread one does', async () => {
  const read = thread({ reason: 'subscribed', comment: { user: user('somebody'), at: '2026-11-18T06:00:00Z' }, lastRead: '2026-11-18T07:00:00Z' });
  const unread = thread({ reason: 'subscribed', comment: { user: user('somebody'), at: '2026-11-18T07:30:00Z' }, lastRead: '2026-11-18T07:00:00Z' });
  const { r } = await run([read, unread]);
  assert.deepEqual(r.done.map((x) => x.id), [read.n.id]);
  assert.deepEqual(r.kept.map((x) => x.id), [unread.n.id]);
});

test('a review request on a bot\'s update pull request is marked done; on the owner\'s own or a person\'s it is not', async () => {
  const bot = thread({ reason: 'review_requested', author: user('ouro-current[bot]', 'Bot'), title: 'Update to Ouro UI v1.3.276' });
  const mine = thread({ reason: 'review_requested', author: user(ME) });
  const { r } = await run([bot, mine]);
  assert.deepEqual(r.done.map((x) => x.rule), ['review-requested-on-bot-pr']);
  assert.equal(r.kept[0].rule, 'review-by-person');
});

test('something marked ready or done for the owner stays: by label or by the keep list', async () => {
  const labelled = thread({ reason: 'state_change', closedBy: user('github-actions[bot]', 'Bot'), labels: ['Ready'] });
  const listed = thread({ reason: 'subscribed', repo: 'o/keep' });
  const d = deps0();
  fs.writeFileSync(path.join(d.state, 'inbox-keep.json'), JSON.stringify([`o/keep#${listed.objects[listed.n.subject.url].number}`]));
  const r = await pollInbox(d, cfg, { api: fakeGithub([labelled, listed]) });
  assert.deepEqual(r.kept.map((k) => k.rule), ['keep-label', 'keep-list']);
  assert.deepEqual(r.done, []);
});

test('anything it cannot read is kept, and another kind of subject is left alone', async () => {
  const broken = thread({ reason: 'state_change' });
  delete broken.objects[broken.n.subject.url];
  const release = thread({ reason: 'subscribed', type: 'Release' });
  const { r, api } = await run([broken, release]);
  assert.deepEqual(api.calls.done, []);
  assert.deepEqual(r.kept.map((k) => k.rule), ['unknown', 'subject']);
});

test('a failed workflow run (ci_activity on a CheckSuite) is marked done and logged; a mention on one is not', async () => {
  const suite = thread({ reason: 'ci_activity', type: 'CheckSuite', title: 'ci workflow run failed for main branch' });
  const run2 = thread({ reason: 'ci_activity', type: 'WorkflowRun' });
  const mention = thread({ reason: 'mention', type: 'CheckSuite' });
  const { r, api, d } = await run([suite, run2, mention]);
  assert.deepEqual(api.calls.done, [suite.n.id, run2.n.id]);
  assert.equal(r.done[0].rule, 'ci-run');
  assert.match(r.done[0].why, /red-main/);
  assert.equal(r.kept[0].rule, 'subject');
  assert.equal(fs.readFileSync(path.join(d.state, 'inbox-log.jsonl'), 'utf8').trim().split('\n').length, 2);
});

test('a token for a different account is refused, in a plan too, and the match is exact', async () => {
  const t = thread({ reason: 'state_change', closedBy: user('github-actions[bot]', 'Bot') });
  for (const login of ['arimendelow_microsoft', 'arimendelo']) {
    for (const apply of [true, false]) {
      const api = fakeGithub([t], { login });
      await assert.rejects(pollInbox(deps0(), cfg, { api, apply }), /not arimendelow's/);
      assert.deepEqual(api.calls.list, [], 'nothing was read');
    }
  }
});

test('the account\'s own token is chosen ahead of the shell\'s GH_TOKEN', () => {
  const asked = [];
  const run = (a) => { asked.push(a); return `gh-token-of-${a}\n`; };
  const env = { GH_TOKEN: 'the-shells-token' };
  assert.equal(resolveToken({ account: 'arimendelow' }, env, run), 'gh-token-of-arimendelow');
  assert.equal(resolveToken({ account: 'arimendelow_microsoft' }, { ...env, SHEPHERD_INBOX_TOKEN_ARIMENDELOW_MICROSOFT: 'pinned' }, run), 'pinned');
  assert.equal(resolveToken({ account: 'x' }, env, () => { throw new Error('no'); }), 'the-shells-token');
  assert.throws(() => resolveToken({ account: 'x' }, {}, () => ''), /no GitHub token for x/);
});

test('every configured account is read with its own token and its own state, and one failing does not stop the other', async () => {
  const d = deps0();
  const mine = thread({ reason: 'state_change', closedBy: user('github-actions[bot]', 'Bot') });
  const work = thread({ reason: 'ci_activity', type: 'CheckSuite', repo: 'gim-home/x' });
  const ledger = path.join(d.state, 'ledger.json');
  const c = { enabled: true, ledger, accounts: [{ ...cfg, account: 'arimendelow_microsoft' }, cfg] };
  const apis = { arimendelow_microsoft: fakeGithub([work], { login: 'arimendelow_microsoft' }), [ME]: fakeGithub([mine]) };
  const r = await pollInboxes(d, c, { apis });
  assert.deepEqual(r.map((x) => [x.account, x.done.length]), [['arimendelow_microsoft', 1], [ME, 1]]);
  assert.deepEqual(apis.arimendelow_microsoft.calls.done, [work.n.id]);
  const out = JSON.parse(fs.readFileSync(ledger, 'utf8'));
  assert.equal(out.accounts[ME].days['2026-11-18'].markedDone, 1);
  assert.equal(out.accounts.arimendelow_microsoft.days['2026-11-18'].markedDone, 1);

  const bad = { arimendelow_microsoft: fakeGithub([], { login: 'someone' }), [ME]: fakeGithub([]) };
  const r2 = await pollInboxes(deps0(), c, { apis: bad });
  assert.match(r2[0].error, /someone/);
  assert.equal(r2[1].listed, 0);
});

test('plan marks nothing and writes nothing', async () => {
  const t = thread({ reason: 'state_change', closedBy: user('github-actions[bot]', 'Bot') });
  const { r, api, d } = await run([t], { apply: false });
  assert.equal(r.done.length, 1);
  assert.deepEqual(api.calls.done, []);
  assert.deepEqual(fs.readdirSync(d.state), []);
});

test('a token that is not the account\'s is refused', async () => {
  const d = deps0();
  await assert.rejects(pollInbox(d, cfg, { api: fakeGithub([], { login: 'someone-else' }) }), /someone-else/);
});

test('polls are conditional on the listing\'s ETag and wait for X-Poll-Interval', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  const t = thread({ reason: 'mention', author: user('someone') });
  const api = fakeGithub([t]);
  assert.equal((await pollInbox(d, cfg, { api })).kept.length, 1);
  const again = await pollInbox(d, cfg, { api });
  assert.equal(again.skipped, true, 'not due for 60 s');
  d.now = () => Date.parse('2026-11-18T08:31:30Z');
  api.date = 'Wed, 18 Nov 2026 08:31:30 GMT';
  const since = await pollInbox(d, cfg, { api });
  assert.equal(since.full, false, 'after the full listing, the since listing: a new URL, so its first answer is read');
  d.now = () => Date.parse('2026-11-18T08:33:00Z');
  const third = await pollInbox(d, cfg, { api });
  assert.equal(third.notModified, true, 'an unchanged inbox is then a free 304, whatever its Last-Modified says');
  assert.equal(api.calls.list.at(-1).etag, '""', 'If-None-Match carries the since listing\'s ETag');
});

test('between full listings a changed inbox is listed since the last full one; what was kept stays kept, and every 30 minutes it is listed in full again', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  const person = thread({ reason: 'mention', author: user('someone'), repo: 'o/a' });
  const ts = [person];
  const api = fakeGithub(ts);
  const first = await pollInbox(d, cfg, { api });
  assert.equal(first.full, true);
  assert.equal(api.calls.list.at(-1).since, undefined, 'the first poll lists everything');
  // A new thread, updated after the full listing: the next poll lists only what changed since it (less the overlap).
  const fresh = thread({ reason: 'subscribed', repo: 'o/b' });
  fresh.n.updated_at = '2026-11-18T08:31:00Z';
  ts.push(fresh);
  d.now = () => Date.parse('2026-11-18T08:31:30Z');
  const second = await pollInbox(d, cfg, { api });
  assert.equal(second.full, false);
  assert.equal(api.calls.list.at(-1).since, '2026-11-18T08:28:00.000Z', 'since the full listing\'s own time on GitHub, less two minutes');
  assert.deepEqual(second.done.map((x) => x.id), [fresh.n.id]);
  assert.equal(second.kept.length, 0, 'the person\'s thread wasn\'t listed again');
  const state = JSON.parse(fs.readFileSync(path.join(d.state, 'inbox.json'), 'utf8'));
  assert.deepEqual(Object.keys(state.kept), [`${person.n.id}:${person.n.updated_at}`], 'and stays kept');
  assert.equal(state.sinceAt, '2026-11-18T08:28:00.000Z', 'since moves only with a full listing');
  d.now = () => Date.parse('2026-11-18T08:33:00Z');
  assert.equal((await pollInbox(d, cfg, { api })).listed, 0, 'the thread marked done left it: read once more');
  d.now = () => Date.parse('2026-11-18T08:34:30Z');
  assert.equal((await pollInbox(d, cfg, { api })).notModified, true, 'then unchanged: a 304');
  d.now = () => Date.parse('2026-11-18T09:00:00Z');
  const refresh = await pollInbox(d, cfg, { api });
  assert.equal(refresh.full, true, 'listed in full 30 minutes after the last full listing');
  assert.deepEqual(refresh.kept.map((x) => x.id), [person.n.id], 'which counts what is kept again');
  assert.equal(api.calls.list.at(-1).since, undefined);
  assert.equal(api.calls.list.at(-1).etag, undefined, 'the refresh reads: no ETag, its own or the since listing\'s');
});

test('the 30-minute refresh reads even when its first page is the since listing\'s, so what a failed lookup kept is judged again', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  const ts = [];
  const api = fakeGithub(ts);
  await pollInbox(d, cfg, { api });
  // A thread whose lookup fails: kept as unknown.
  const later = thread({ reason: 'subscribed', repo: 'o/b' });
  later.n.updated_at = '2026-11-18T08:31:00Z';
  const objects = later.objects;
  later.objects = {};
  ts.push(later);
  d.now = () => Date.parse('2026-11-18T08:31:30Z');
  assert.equal((await pollInbox(d, cfg, { api })).kept[0]?.rule, 'unknown');
  d.now = () => Date.parse('2026-11-18T08:33:00Z');
  assert.equal((await pollInbox(d, cfg, { api })).notModified, true);
  later.objects = objects;
  d.now = () => Date.parse('2026-11-18T09:01:00Z');
  const refresh = await pollInbox(d, cfg, { api });
  assert.equal(refresh.full, true);
  assert.deepEqual(refresh.done.map((x) => x.id), [later.n.id], 'judged again, and marked done');
});

test('a since listing\'s first poll of a new day keeps the last full listing\'s count of what is kept', async () => {
  const d = deps0(Date.parse('2026-11-18T23:50:00Z'));
  const ts = [thread({ reason: 'mention', author: user('someone') })];
  ts[0].n.updated_at = '2026-11-18T23:40:00Z';
  const api = fakeGithub(ts, { date: 'Wed, 18 Nov 2026 23:50:00 GMT' });
  await pollInbox(d, cfg, { api });
  const fresh = thread({ reason: 'subscribed' });
  fresh.n.updated_at = '2026-11-19T00:01:00Z';
  ts.push(fresh);
  d.now = () => Date.parse('2026-11-19T00:01:30Z');
  assert.equal((await pollInbox(d, cfg, { api })).full, false);
  const counts = JSON.parse(fs.readFileSync(path.join(d.state, 'inbox-counts.json'), 'utf8'));
  assert.equal(counts.days['2026-11-19'].keptNow, 1);
  assert.equal(counts.days['2026-11-19'].markedDone, 1);
});

test('a resumed full listing clears no repository in one call, even on its final page', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  // The runs on the first page; a person's thread in the same repository past the tenth.
  const ts = [1, 2, 3].map(() => thread({ reason: 'ci_activity', type: 'CheckSuite', repo: 'o/clean' }));
  ts.push(...Array.from({ length: 500 }, () => thread({ reason: 'mention', author: user('someone') })));
  const person = thread({ reason: 'mention', author: user('someone'), repo: 'o/clean' });
  ts.push(person);
  ts.push(...[1, 2, 3].map(() => thread({ reason: 'ci_activity', type: 'CheckSuite', repo: 'o/tail' })));
  const api = fakeGithub(ts);
  const reads = [];
  api.readRepo = async (repo) => { reads.push(repo); return true; };
  const first = await pollInbox(d, cfg, { api });
  assert.equal(first.listed, 500, 'ten pages');
  assert.deepEqual(reads, [], 'a cut listing doesn\'t show every thread of a repository');
  assert.equal(api.calls.done.length, 3, 'its runs are marked done one by one');
  d.now = () => Date.parse('2026-11-18T08:31:30Z');
  const second = await pollInbox(d, cfg, { api });
  assert.ok(second.kept.some((n) => n.id === person.n.id), 'the next ordinary poll reaches the last page');
  assert.deepEqual(reads, [], 'a resumed listing is not a whole snapshot either');
  assert.equal(api.calls.done.length, 6, 'the tail repository is also cleared one thread at a time');
  assert.equal(api.calls.list.at(-1).since, undefined);
  assert.equal(api.calls.list.filter((c) => c.page === 1).at(-1).etag, undefined, 'unconditionally: a 304 on page 1 says nothing of page 11');
  assert.ok(ts.includes(person));
});

const syntheticCfg = { account: 'inbox-owner', bots: [], keepLabels: ['ready', 'done'] };
const savedInbox = (d) => JSON.parse(fs.readFileSync(path.join(d.state, 'inbox.json'), 'utf8'));
function nextPoll(d, api) {
  const now = savedInbox(d).nextAt;
  d.now = () => now;
  api.date = new Date(now).toUTCString();
}

test('a stable eleven-page inbox reaches page eleven on the next due poll, then returns to one conditional request', async () => {
  const d = deps0();
  const ts = Array.from({ length: 550 }, () => thread({ reason: 'assign', author: user('reader') }));
  const api = fakeGithub(ts, { login: syntheticCfg.account });
  await pollInbox(d, syntheticCfg, { api });
  assert.deepEqual(api.calls.list.map((c) => c.page), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal((await pollInbox(d, syntheticCfg, { api })).skipped, true);
  const before = api.calls.list.length;
  nextPoll(d, api);
  const second = await pollInbox(d, syntheticCfg, { api });
  assert.ok(api.calls.list.slice(before).some((c) => c.page === 11));
  assert.ok(second.kept.some((n) => n.id === ts[549].n.id));
  assert.equal(Object.keys(savedInbox(d).kept).length, 550);
  assert.equal(savedInbox(d).scan, undefined);
  nextPoll(d, api);
  await pollInbox(d, syntheticCfg, { api }); // Establish the since URL's validator.
  nextPoll(d, api);
  const lists = api.calls.list.length;
  const reads = api.calls.json.length;
  assert.equal((await pollInbox(d, syntheticCfg, { api })).notModified, true);
  assert.equal(api.calls.list.length - lists, 1);
  assert.ok(api.calls.list.at(-1).etag);
  assert.equal(api.calls.json.length, reads, 'cached login and no thread lookups');
});

test('catch-up finds new and changed head entries and old entries shifted behind a vanished overlap', async () => {
  const d = deps0();
  const ts = Array.from({ length: 550 }, () => thread({ reason: 'subscribed', author: user('reader') }));
  const tail = ts.slice(500);
  const changed = ts[200];
  const api = fakeGithub(ts, { login: syntheticCfg.account });
  const reads = [];
  api.readRepo = async (repo) => { reads.push(repo); return true; };
  await pollInbox(d, syntheticCfg, { api });
  // Both the overlap page and a large earlier prefix disappear between ordinary polls.
  ts.splice(450, 50);
  ts.splice(0, 140);
  ts.splice(ts.indexOf(changed), 1);
  changed.n.updated_at = '2026-11-18T08:30:30Z';
  changed.objects[changed.n.subject.url].user = user(syntheticCfg.account);
  const fresh = thread({ reason: 'subscribed', author: user(syntheticCfg.account) });
  fresh.n.updated_at = '2026-11-18T08:30:45Z';
  ts.unshift(fresh, changed);
  const visited = new Set();
  let caughtUp = false;
  for (let poll = 0; poll < 8; poll++) {
    nextPoll(d, api);
    const before = api.calls.list.length;
    const result = await pollInbox(d, syntheticCfg, { api });
    assert.ok(api.calls.list.length - before <= 10, 'the page budget is unchanged');
    for (const n of result.kept ?? []) visited.add(n.id);
    if (result.notModified) { caughtUp = true; break; }
  }
  assert.equal(caughtUp, true);
  assert.ok(tail.every((t) => visited.has(t.n.id)), 'no old, unchanged thread fell through an offset gap');
  assert.deepEqual(new Set(api.calls.done), new Set([fresh.n.id, changed.n.id]));
  assert.deepEqual(reads, []);
  assert.equal(api.calls.json.filter((u) => u === '/user').length, 1);
});

test('a failed later page resumes unconditionally, and a plan neither consumes nor changes the saved continuation', async () => {
  const d = deps0();
  const ts = Array.from({ length: 550 }, () => thread({ reason: 'assign', author: user('reader') }));
  const api = fakeGithub(ts, { login: syntheticCfg.account });
  const request = api.request;
  let fail = true;
  api.request = async (url, init) => {
    const response = await request(url, init);
    if (fail && new URL(url, 'https://api.github.com').searchParams.get('page') === '4') {
      fail = false;
      return { ...response, ok: false, status: 503 };
    }
    return response;
  };
  assert.equal((await pollInbox(d, syntheticCfg, { api })).listed, 150);
  nextPoll(d, api);
  const before = fs.readFileSync(path.join(d.state, 'inbox.json'), 'utf8');
  const plan = await pollInbox(d, syntheticCfg, { api, apply: false });
  assert.equal(plan.listed, 500, 'a plan starts from the head, not the saved page');
  assert.equal(fs.readFileSync(path.join(d.state, 'inbox.json'), 'utf8'), before);
  const start = api.calls.list.length;
  const resumed = await pollInbox(d, syntheticCfg, { api });
  assert.ok(resumed.kept.some((n) => n.id === ts[549].n.id));
  assert.equal(api.calls.list[start].page, 3);
  assert.equal(api.calls.list[start].etag, undefined);
  assert.equal(savedInbox(d).scan, undefined);
  assert.equal(Object.keys(savedInbox(d).kept).length, 550);
});

test('a refused continuation preserves its cursor and respects the polling interval and quota reset', async () => {
  for (const exhausted of [false, true]) {
    const d = deps0();
    const ts = Array.from({ length: 550 }, () => thread({ reason: 'assign' }));
    const api = fakeGithub(ts, { login: syntheticCfg.account });
    await pollInbox(d, syntheticCfg, { api });
    nextPoll(d, api);
    const before = savedInbox(d);
    const now = d.now();
    const reset = now + 3600000;
    let requests = 0;
    api.request = async () => {
      requests++;
      if (exhausted) api.rate = { remaining: 0, reset: reset / 1000 };
      return { status: 403, ok: false, headers: { get: (name) => name === 'x-poll-interval' ? '120' : null } };
    };
    await assert.rejects(pollInbox(d, syntheticCfg, { api }), /GitHub answered 403/);
    const after = savedInbox(d);
    assert.deepEqual(after.scan, before.scan);
    assert.deepEqual(after.kept, before.kept);
    assert.equal(after.nextAt, exhausted ? reset : now + 120000);
    d.now = () => now + 1000;
    assert.equal((await pollInbox(d, syntheticCfg, { api })).skipped, true);
    assert.equal(requests, 1);
  }
});

test('a rewind reaching the head recounts only the surviving unread notifications', async () => {
  const d = deps0();
  const ts = Array.from({ length: 550 }, () => thread({ reason: 'assign' }));
  const api = fakeGithub(ts, { login: syntheticCfg.account });
  await pollInbox(d, syntheticCfg, { api });
  ts.splice(0, 500);
  nextPoll(d, api);
  await pollInbox(d, syntheticCfg, { api });
  assert.equal(savedInbox(d).scan, undefined);
  assert.deepEqual(new Set(Object.keys(savedInbox(d).kept)), new Set(ts.map((t) => `${t.n.id}:${t.n.updated_at}`)));
  const counts = JSON.parse(fs.readFileSync(path.join(d.state, 'inbox-counts.json'), 'utf8'));
  assert.equal(counts.days['2026-11-18'].keptNow, 50);
});

test('pending pages remain isolated between accounts across due polls', async () => {
  const d = deps0();
  const other = { ...syntheticCfg, account: 'another-owner' };
  const a = Array.from({ length: 550 }, () => thread({ reason: 'assign' }));
  const b = [thread({ reason: 'assign' })];
  const apis = {
    [syntheticCfg.account]: fakeGithub(a, { login: syntheticCfg.account }),
    [other.account]: fakeGithub(b, { login: other.account }),
  };
  const config = { accounts: [syntheticCfg, other] };
  await pollInboxes(d, config, { apis });
  const stateA = { ...d, state: path.join(d.state, 'inbox', syntheticCfg.account) };
  const stateB = { ...d, state: path.join(d.state, 'inbox', other.account) };
  assert.ok(savedInbox(stateA).scan);
  assert.equal(savedInbox(stateB).scan, undefined);
  const now = savedInbox(stateA).nextAt;
  d.now = () => now;
  const results = await pollInboxes(d, config, { apis });
  assert.ok(results[0].kept.some((n) => n.id === a[549].n.id));
  assert.equal(results[1].listed, 0);
  assert.ok(apis[other.account].calls.list.every((c) => c.page === 1));
  assert.equal(Object.keys(savedInbox(stateB).kept).length, 1);
});

test('a quota stop preserves prior unchanged decisions and leaves the rest unread in full and since scans', async () => {
  for (const full of [false, true]) {
    const d = deps0();
    const prior = thread({ reason: 'subscribed', author: user('reader') });
    prior.n.updated_at = '2026-11-18T08:29:00Z';
    const ts = [prior];
    const api = fakeGithub(ts, { login: syntheticCfg.account });
    await pollInbox(d, syntheticCfg, { api });
    const key = `${prior.n.id}:${prior.n.updated_at}`;
    const decision = savedInbox(d).kept[key];
    const first = thread({ reason: 'subscribed', author: user(syntheticCfg.account) });
    const pending = thread({ reason: 'subscribed', author: user(syntheticCfg.account) });
    first.n.updated_at = pending.n.updated_at = '2026-11-18T08:30:30Z';
    ts.unshift(first, pending);
    const done = api.done;
    api.done = async (id) => {
      api.rate = { remaining: 499, reset: Date.parse('2026-11-18T09:10:00Z') / 1000 };
      return done(id);
    };
    d.now = () => Date.parse(full ? '2026-11-18T09:01:00Z' : '2026-11-18T08:31:00Z');
    api.date = new Date(d.now()).toUTCString();
    const result = await pollInbox(d, syntheticCfg, { api });
    assert.equal(result.full, full);
    assert.deepEqual(api.calls.done, [first.n.id]);
    assert.deepEqual(savedInbox(d).kept[key], decision);
    assert.ok(ts.includes(pending));
    assert.ok(ts.includes(prior));
    assert.equal(savedInbox(d).nextAt, Date.parse('2026-11-18T09:10:00Z'));
    assert.equal((await pollInbox(d, syntheticCfg, { api })).skipped, true);
    api.rate = null;
    api.done = done;
    nextPoll(d, api);
    await pollInbox(d, syntheticCfg, { api });
    assert.deepEqual(api.calls.done, [first.n.id, pending.n.id]);
    assert.deepEqual(savedInbox(d).kept[key], decision);
  }
});

test('state from before since listings (a Last-Modified, verdicts with no repository) starts with a full listing', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  const t = thread({ reason: 'mention', author: user('someone') });
  fs.writeFileSync(path.join(d.state, 'inbox.json'), JSON.stringify({ login: ME, loginAt: Date.parse('2026-11-18T08:00:00Z'), lastModified: 'Wed, 18 Nov 2026 08:00:00 GMT', nextAt: 0, kept: { [`${t.n.id}:${t.n.updated_at}`]: { done: false, rule: 'mention-by-person', why: 'old' } } }));
  const api = fakeGithub([t]);
  const r = await pollInbox(d, cfg, { api });
  assert.equal(r.full, true);
  assert.deepEqual(r.kept.map((x) => x.why), ['old'], 'its kept verdicts still serve');
  assert.equal(api.calls.list.at(-1).etag, undefined);
});

test('only a whole full listing clears a repository in one call, and only up to that repository\'s own newest thread', async () => {
  const d = deps0(Date.parse('2026-11-18T08:30:00Z'));
  const person = thread({ reason: 'mention', author: user('someone'), repo: 'o/mixed' });
  const ts = [person];
  const api = fakeGithub(ts);
  const reads = [];
  api.readRepo = async (repo, at) => { reads.push([repo, at]); for (const t of [...ts]) if (t.n.repository.full_name === repo && Date.parse(t.n.updated_at) <= Date.parse(at)) ts.splice(ts.indexOf(t), 1); return true; };
  await pollInbox(d, cfg, { api });
  const runs = (repo, at) => [1, 2, 3].map(() => { const t = thread({ reason: 'ci_activity', type: 'CheckSuite', repo, title: 'ci workflow run failed for main branch' }); t.n.updated_at = at; return t; });
  ts.push(...runs('o/mixed', '2026-11-18T08:31:00Z'), ...runs('o/clean', '2026-11-18T08:31:00Z'));
  d.now = () => Date.parse('2026-11-18T08:31:30Z');
  const r = await pollInbox(d, cfg, { api });
  assert.equal(r.full, false);
  assert.deepEqual(reads, [], 'a since listing doesn\'t show the person\'s thread in o/mixed, so it clears no repository');
  assert.equal(api.calls.done.length, 6, 'the runs are marked done one by one');
  assert.ok(ts.includes(person), 'the person\'s thread is still unread');
  // A full listing: o/clean is cleared up to its own newest run, not another repository's newer thread.
  ts.push(...runs('o/clean', '2026-11-18T08:40:00Z'), thread({ reason: 'mention', author: user('someone'), repo: 'o/other' }));
  ts.at(-1).n.updated_at = '2026-11-18T08:55:00Z';
  d.now = () => Date.parse('2026-11-18T09:01:00Z');
  assert.equal((await pollInbox(d, cfg, { api })).full, true);
  assert.deepEqual(reads, [['o/clean', '2026-11-18T08:40:00.000Z']]);
  assert.ok(ts.includes(person));
});

test('classify and config', () => {
  assert.equal(classify(user('ARIMendelow'), cfg), 'owner');
  assert.equal(classify(user('app/ouro-current'), cfg), 'bot');
  assert.equal(classify(user('someone'), cfg), 'human');
  assert.equal(classify(null, cfg), 'unknown');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-cfg-'));
  try {
    assert.equal(inboxConfig(path.join(dir, 'none.json')).enabled, false);
    fs.writeFileSync(path.join(dir, 'c.json'), JSON.stringify({ enabled: true, bots: ['X'], ledger: '/tmp/l.json' }));
    const c = inboxConfig(path.join(dir, 'c.json'));
    assert.deepEqual([c.enabled, c.accounts.map((a) => a.account), c.accounts[0].bots, c.ledger], [true, ['arimendelow'], ['x'], '/tmp/l.json']);
    fs.writeFileSync(path.join(dir, 'm.json'), JSON.stringify({ enabled: true, bots: ['x'], accounts: ['a', { account: 'B', bots: ['y'] }, 'A', 7] }));
    const m = inboxConfig(path.join(dir, 'm.json'));
    assert.deepEqual(m.accounts.map((a) => [a.account, a.bots]), [['a', ['x']], ['B', ['y']]]);
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    assert.throws(() => inboxConfig(path.join(dir, 'bad.json')), /not valid JSON/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('judge keeps a thread with no facts', () => {
  assert.equal(judge({ reason: 'subscribed', subject: { type: 'PullRequest' } }, null, cfg).done, false);
});

test('under the quota floor the poll leaves the inbox alone until the reset, and the login is not re-read every poll', async () => {
  const d = deps0();
  const ts = [thread({ reason: 'subscribed' }), thread({ reason: 'subscribed' })];
  const api = fakeGithub(ts);
  let users = 0;
  const json = api.json;
  api.json = async (u) => { if (u === '/user') users++; return json(u); };
  const done = api.done;
  api.done = async (id) => { api.rate = { remaining: 100, reset: Date.parse('2026-11-18T09:02:00Z') / 1000 }; return done(id); };
  const first = await pollInbox(d, cfg, { api });
  assert.equal(first.done.length, 1, 'stops after the call that took it under the floor');
  assert.equal((await pollInbox(d, cfg, { api, force: false })).skipped, true);
  d.now = () => Date.parse('2026-11-18T08:45:00Z');
  assert.equal((await pollInbox(d, cfg, { api })).skipped, true, 'still before the reset');
  api.rate = null;
  d.now = () => Date.parse('2026-11-18T09:03:00Z');
  await pollInbox(d, cfg, { api });
  assert.equal(users, 1, 'the login was checked once');
});

test('a repository of only workflow-run results is cleared with one call; one with a person\'s thread is not', async () => {
  const runs = (repo) => [1, 2, 3].map(() => thread({ reason: 'ci_activity', type: 'CheckSuite', repo, title: 'ci workflow run failed for main branch' }));
  const d = deps0();
  const a = runs('o/clean');
  const mixed = [...runs('o/mixed'), thread({ reason: 'mention', repo: 'o/mixed', author: user('someone') })];
  const api = fakeGithub([...a, ...mixed]);
  const reads = [];
  api.readRepo = async (repo) => { reads.push(repo); return true; };
  const r = await pollInbox(d, cfg, { api });
  assert.deepEqual(reads, ['o/clean']);
  assert.ok(a.every((t) => !api.calls.done.includes(t.n.id)), 'no per-thread call for the cleared repository');
  assert.equal(r.done.filter((x) => x.rule === 'ci-run-bulk').length, 3);
  assert.ok(mixed.slice(0, 3).every((t) => api.calls.done.includes(t.n.id)), 'the mixed repository falls back to one call per thread');
  assert.ok(r.kept.some((x) => x.reason === 'mention'), 'the person\'s thread is kept');
});

test('a work account\'s token is read through the gh-work shim when it is installed', async () => {
  const { tokenCommand } = await import('../src/quota.mjs');
  const yes = () => true;
  assert.equal(tokenCommand('github.com', 'someone_microsoft', '/bin/gh-work', yes), '/bin/gh-work');
  assert.equal(tokenCommand('github.com', 'someone', '/bin/gh-work', yes), 'gh');
  assert.equal(tokenCommand('github.com', 'someone_microsoft', '/bin/gh-work', () => false), 'gh');
  const { cachedDirect } = await import('../src/quota.mjs');
  let n = 0;
  const cache = new Map();
  const fetchDirect = async () => ({ n: ++n });
  const a = { login: 'x_microsoft', host: 'github.com' };
  await cachedDirect(fetchDirect, a, 0, cache);
  await cachedDirect(fetchDirect, a, 4 * 60000, cache);
  assert.equal(n, 1, 'reused inside five minutes');
  await cachedDirect(fetchDirect, a, 6 * 60000, cache);
  assert.equal(n, 2);
});
