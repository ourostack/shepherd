import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { stateDir } from '../src/index.mjs';
import { startFakeApp } from './fake-app.mjs';
import { activityReply, nativeRetirementDb, retirementDb } from './fake-retire.mjs';
import { sessionHistory } from './fake-sidebar.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'shepherd.mjs');
const run = (args, env = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
const runAsync = (args, env = {}) => new Promise((resolve) => execFile(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...process.env, ...env } }, (err, stdout, stderr) => resolve({ status: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr })));

test('shepherd help prints the two verbs and exits 0; an unknown verb or flag is a usage error with the fix', () => {
  const help = run(['help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /status {12}each local session/);
  const verb = run(['sweep']);
  assert.equal(verb.status, 2);
  assert.match(verb.stderr, /shepherd: sweep: there is no command "sweep".*Fix: shepherd --help\./);
  assert.equal(run(['status', '--send']).status, 2);
  assert.equal(run(['restore-history']).status, 2);
  assert.match(run(['restore-history']).stderr, /restore-history: needs <id>\. Fix: shepherd restore-history <id>\./);
});

test('shepherd status with no app database says where it looked and exits 1', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-cli-'));
  try {
    const r = run(['status', '--json', '--copilot-home', home]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^shepherd: no-database: there is no GitHub Copilot app database at .*data\.db\. Fix: point copilotHome/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

const haveSqlite = spawnSync('/usr/bin/sqlite3', ['-version']).status === 0;

test('shepherd status --json reads a pretend app database and history: busy, idle and the size of each', { skip: !haveSqlite && 'needs /usr/bin/sqlite3' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-status-'));
  try {
    const now = Date.now();
    const ev = (type, data = {}) => JSON.stringify({ type, data, timestamp: new Date(now).toISOString() });
    const sql = [
      'CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, mode TEXT, is_running INTEGER, was_interrupted INTEGER, execution_location TEXT, archived_at TEXT);',
      'CREATE TABLE workspaces (id TEXT, session_id TEXT, archived_at TEXT);',
      "INSERT INTO sessions VALUES ('aaaaaaaa-1', 'busy one', 'autopilot', 0, 0, 'local', NULL);",
      "INSERT INTO sessions VALUES ('bbbbbbbb-2', 'idle two', NULL, 0, 0, 'local', NULL);",
      "INSERT INTO sessions VALUES ('cccccccc-3', 'archived', NULL, 0, 0, 'local', '2026-11-01');",
    ].join('\n');
    spawnSync('/usr/bin/sqlite3', [path.join(home, 'data.db')], { input: sql });
    fs.mkdirSync(path.join(home, 'session-state', 'aaaaaaaa-1'), { recursive: true });
    fs.writeFileSync(path.join(home, 'session-state', 'aaaaaaaa-1', 'events.jsonl'), `${ev('user.message')}\n${ev('assistant.turn_start')}\n`);
    fs.mkdirSync(path.join(home, 'session-state', 'bbbbbbbb-2'), { recursive: true });
    fs.writeFileSync(path.join(home, 'session-state', 'bbbbbbbb-2', 'events.jsonl'), `${ev('assistant.turn_end')}\n`);
    const r = run(['status', '--json', '--copilot-home', home]);
    assert.equal(r.status, 0, r.stderr);
    const { sessions } = JSON.parse(r.stdout);
    assert.deepEqual(sessions.map((s) => [s.id, s.state]), [['aaaaaaaa-1', 'busy'], ['bbbbbbbb-2', 'idle']], 'the archived session is left out');
    assert.equal(sessions[0].why, 'mid-turn (last assistant.turn_start)');
    const text = run(['status', '--copilot-home', home]);
    assert.match(text.stdout, /^aaaaaaaa  busy one  busy \(mid-turn \(last assistant\.turn_start\)\)  0\.0 MB$/m);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd restore-history puts a compressed history back and says so', { skip: !fs.existsSync('/usr/bin/gzip') && 'needs /usr/bin/gzip' }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-restore-'));
  try {
    const id = 'aaaaaaaa-1';
    const file = path.join(home, 'session-state', id, 'events.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.gz`, zlib.gzipSync('{"type":"user.message"}\n'));
    const r = run(['restore-history', id, '--copilot-home', home]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^restored aaaaaaaa-1$/m);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"type":"user.message"}\n');
    const again = run(['restore-history', id, '--json', '--copilot-home', home]);
    assert.equal(again.status, 0);
    assert.equal(JSON.parse(again.stdout).restored, false, 'a second restore has nothing to do');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd watch with nothing to follow says so and exits 0; watch --status reads its state; flags a verb does not take are usage errors', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-watchcli-'));
  try {
    const env = { HOME: home };
    const w = run(['watch'], env);
    assert.equal(w.status, 0, w.stderr);
    assert.equal(w.stdout, 'health watch: nothing to follow yet\n');
    assert.equal(run(['watch', '--quiet'], env).stdout, '');
    assert.deepEqual(JSON.parse(run(['watch', '--status', '--json'], env).stdout), { watch: null, last_pass: null, counts: null });
    assert.equal(run(['status', '--quiet']).status, 2);
    assert.equal(run(['install', '--json']).status, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd watch --status --json surfaces overdue undelivered morning sign-ins in counts.broken and clears when sent', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-watch-signin-'));
  try {
    const state = stateDir(home);
    fs.mkdirSync(state, { recursive: true });
    const now = Date.now();
    const dueAt = new Date(now - 3 * 3600000).toISOString();
    const conf = path.join(home, 'signin.json');
    fs.writeFileSync(conf, JSON.stringify({ session: 'aaaaaaaa-0000-4000-8000-0000000000a1', hour: 8 }));
    fs.writeFileSync(path.join(state, 'signin-queue.json'), JSON.stringify({
      items: [{
        id: 'deadbeef',
        what: 'publish token',
        why: 'release blocked',
        resume: 'node release.mjs --resume',
        tool: 'release',
        evidence: { command: 'npm whoami', output: 'ENEEDAUTH: login required', at: dueAt },
        at: dueAt,
        doneAt: null,
      }],
      dropped: [],
      sentSig: {},
      sentIds: {},
      deliveryFailures: {
        work: { dueAt, firstAt: dueAt, lastAt: new Date(now - 60000).toISOString(), attempts: 18, error: 'socket_error', ids: ['deadbeef'] },
      },
      lastSent: null,
      lastSentPersonal: null,
      personalRetryAt: null,
    }));
    const env = { HOME: home, SHEPHERD_SIGNIN_CONFIG: conf };
    const j = run(['watch', '--status', '--json'], env);
    assert.equal(j.status, 0, j.stderr);
    const data = JSON.parse(j.stdout);
    assert.equal(data.counts.broken, 1);
    assert.equal(data.signin.broken, true);
    assert.equal(data.signin.lastError, 'socket_error');
    assert.ok(data.signin.undeliveredMs >= 3 * 3600000 - 1000);
    const text = run(['watch', '--status'], env);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /broken morning sign-ins: 1 item\(s\) undelivered for 3h.*last error: socket_error/);
    // After a successful send clears deliveryFailures, watch --status --json returns clean.
    const qFile = path.join(state, 'signin-queue.json');
    const q = JSON.parse(fs.readFileSync(qFile, 'utf8'));
    q.deliveryFailures = {};
    q.sentIds = { work: ['deadbeef'] };
    q.items[0].sentAt = new Date(now).toISOString();
    fs.writeFileSync(qFile, JSON.stringify(q));
    assert.deepEqual(JSON.parse(run(['watch', '--status', '--json'], env).stdout), { watch: null, last_pass: null, counts: null });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd sidebar: a bad sub-command is a usage error; apply with the config off says how to turn it on', () => {
  assert.equal(run(['sidebar', 'sweep']).status, 2);
  assert.match(run(['sidebar', 'sweep']).stderr, /shepherd: sidebar: it takes plan or apply, not "sweep"\. Fix: shepherd sidebar plan\./);
  const r = run(['sidebar', 'apply'], { SHEPHERD_SIDEBAR_CONFIG: path.join(os.tmpdir(), 'shepherd-no-sidebar-config.json') });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^shepherd: sidebar-off: the sidebar tidy is off: .* does not say "enabled": true\. Fix: set "enabled": true and "homes" in .*, then run shepherd sidebar apply\.$/m);
});

test('shepherd install --dry-run prints the launch agent and writes nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-installcli-'));
  try {
    const r = run(['install', '--dry-run'], { HOME: home });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /<key>Label<\/key><string>bot\.ouro\.shepherd<\/string>/);
    assert.match(r.stdout, /<string>watch<\/string>\s*<string>--every<\/string>\s*<string>60<\/string>\s*<string>--quiet<\/string>/);
    assert.deepEqual(fs.readdirSync(home), []);
    assert.equal(run(['install', '--bin-dir', home], { HOME: home }).status, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd install --cli writes an executable shim, supports --dry-run and --json, warns when off PATH, and refuses to clobber', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-install-bin-'));
  try {
    const binDir = path.join(root, 'bin');
    const env = { HOME: root, SHEPHERD_HOME: root, PATH: '/usr/bin:/bin' };

    const dry = run(['install', '--cli', '--bin-dir', binDir, '--dry-run', '--json'], env);
    assert.equal(dry.status, 0, dry.stderr);
    const dryData = JSON.parse(dry.stdout);
    assert.equal(dryData.ok, true);
    assert.equal(dryData.dry_run, true);
    assert.equal(dryData.on_path, false);
    assert.equal(fs.existsSync(binDir), false);

    const live = run(['install', '--cli', '--bin-dir', binDir], env);
    assert.equal(live.status, 0, live.stderr);
    assert.match(live.stdout, /installed shepherd CLI at /);
    assert.match(live.stdout, /not on PATH/);
    assert.match(live.stdout, /export PATH=/);

    const shim = path.join(binDir, 'shepherd');
    const placed = spawnSync(shim, ['place', '--repo', 'example/project', '--json'], { encoding: 'utf8', env });
    assert.equal(placed.status, 0, placed.stderr);
    assert.equal(JSON.parse(placed.stdout).place, 'cloud');

    const blockedDir = path.join(root, 'blocked');
    fs.mkdirSync(blockedDir, { recursive: true });
    fs.writeFileSync(path.join(blockedDir, 'shepherd'), '#!/bin/sh\necho keep\n', { mode: 0o755 });
    const refused = run(['install', '--cli', '--bin-dir', blockedDir, '--json'], env);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /shepherd: install: .*already exists and was not installed by shepherd\. Fix: /);
    assert.equal(JSON.parse(refused.stdout).error.code, 'exists');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shepherd quota and watch --every: bad arguments are usage errors; quota status says when no tick has run', () => {
  assert.equal(run(['quota', 'sweep']).status, 2);
  assert.match(run(['quota', 'sweep']).stderr, /shepherd: quota: it takes read, plan or status, not "sweep"\. Fix: shepherd quota read\./);
  assert.equal(run(['watch', '--every', '0']).status, 2);
  assert.equal(run(['watch', '--every', '60', '--status']).status, 2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-quota-cli-'));
  try {
    const r = run(['quota', 'status'], { SHEPHERD_QUOTA_STATE: path.join(dir, 'none.json') });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), 'no quota tick has run yet');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a tagged checkout reports its exact release version, even when newer tags exist', () => {
  const tags = spawnSync('git', ['tag', '--list', '--points-at', 'HEAD', 'v*'], { encoding: 'utf8', cwd: path.dirname(bin) });
  assert.equal(tags.status, 0, tags.stderr);
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const tag of tags.stdout.split('\n')) {
    if (/^v\d+\.\d+\.\d+$/.test(tag)) assert.equal(version, tag.slice(1));
  }
});

test('shepherd version and --version print the package version; --json prints it as JSON', () => {
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const v of ['version', '--version']) { const r = run([v]); assert.equal(r.status, 0); assert.equal(r.stdout.trim(), version); }
  assert.deepEqual(JSON.parse(run(['version', '--json']).stdout), { version });
});

test('shepherd retire: a bad subcommand is a usage error, and a missing inventory stops both actions', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-retire-cli-'));
  try {
    assert.equal(run(['retire', 'sweep']).status, 2);
    for (const action of ['plan', 'apply']) {
      const r = run(['retire', action, '--copilot-home', home]);
      assert.equal(r.status, 1, action);
      assert.match(r.stdout, /error: .*data\.db/, action);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('retire plan and apply check candidates individually when the app never returns a session list', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-cli-'));
  const db = retirementDb(t, path.join(home, 'data.db'));
  const old = Date.now() - 2 * 86400_000;
  const stamp = new Date(old).toISOString();
  db.prepare("INSERT INTO sessions(id, archived_at) VALUES ('former', ?)").run(stamp);
  for (const id of ['finished', 'busy', 'silent', 'unowned']) {
    db.prepare('INSERT INTO sessions(id, updated_at, parent_session_id) VALUES (?, ?, ?)').run(id, stamp, id === 'unowned' ? null : 'former');
    sessionHistory(home, id, 'Do the work.', { turned: true, at: old });
  }
  const app = await startFakeApp(home, { reply(m) {
    if (m.type === 'archive_session') {
      db.prepare('UPDATE sessions SET archived_at = ? WHERE id = ?').run(stamp, m.session_id);
      fs.renameSync(path.join(home, 'session-state', m.session_id), path.join(home, `archived-${m.session_id}`));
      return null;
    }
    if (m.session_id === 'silent' && m.type === 'probe_session_liveness') return [];
    return activityReply(m, { is_running: m.session_id === 'busy' });
  } });
  t.after(() => app.close());
  for (const action of ['plan', 'apply']) {
    const res = await runAsync(['retire', action, '--json', '--copilot-home', home], { HOME: home });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const { retire } = JSON.parse(res.stdout);
    assert.deepEqual(retire.filter((e) => e.what === 'archive').map((e) => [e.id, e.reason, e.done]), [['finished', 'finished', action === 'apply']]);
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('archive_')).map((m) => m.session_id), action === 'plan' ? [] : ['finished']);
    assert.equal(fs.existsSync(stateDir(home)), action === 'apply');
  }
  assert.deepEqual(app.received.filter((m) => m.type.startsWith('list_') || m.session_id === 'unowned'), []);
});

test('retire plan and apply read the app schema with separate chat links and flat PR metadata', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-links-'));
  const db = nativeRetirementDb(t, path.join(home, 'data.db'));
  const old = Date.now() - 2 * 86400_000, stamp = new Date(old).toISOString();
  const add = db.prepare(`INSERT INTO sessions(id,title,session_type,is_running,was_interrupted,execution_location,updated_at,archived_at,lifecycle_generation)
    VALUES (?, ?, ?, 0, 0, 'local', ?, ?, 1)`);
  const workspace = db.prepare(`INSERT INTO workspaces(id,project_id,worktree_id,workspace_type,branch,name,host_id,updated_at,
      creator_session_id,coordinating_creator_session_id,agent_merge_enabled,session_id,archived_at,lifecycle_generation,coordination_generation)
    VALUES (?, 'project', 'tree', 'worktree', 'work', ?, 'local', ?, 'former', ?, 0, ?, ?, 1, 1)`);
  const folder = path.join(home, 'checkout');
  fs.mkdirSync(folder);
  db.prepare("INSERT INTO worktrees(id,path) VALUES ('tree',?)").run(folder);
  add.run('former', 'Former', 'project', stamp, stamp);
  workspace.run('w-former', 'Former', stamp, null, 'former', stamp);
  for (const id of ['ready-chat', 'parent-only', 'side-chat', 'running', 'timer']) {
    add.run(id, id, 'general_chat', stamp, null);
    if (id !== 'side-chat') db.prepare(`INSERT INTO chat_parent_links(session_id,parent_session_id,coordinating_creator_session_id,coordination_generation)
      VALUES (?, 'former', ?, 1)`).run(id, id === 'parent-only' ? null : 'former');
    sessionHistory(home, id, 'Review notes.', { turned: true, at: old });
  }
  db.exec(`INSERT INTO session_side_chats(session_id,parent_session_id) VALUES ('side-chat','former');
    INSERT INTO session_automations(id,session_id,prompt,interval,every_minutes,execution,updated_at)
      VALUES ('schedule','timer','Review notes','minutes',30,'session','2026-01-01T00:00:00Z')`);
  for (const id of ['ready-work', 'tree-parent', 'workspace-pr', 'context-pr', 'incomplete-pr']) {
    add.run(id, id, 'project', stamp, null);
    workspace.run(`w-${id}`, id, stamp, id === 'tree-parent' ? null : 'former', id, null);
    db.prepare(`INSERT INTO workspace_parent_links(child_workspace_id,parent_workspace_id,creator_session_id)
      VALUES (?, 'w-former', 'former')`).run(`w-${id}`);
    db.prepare(`INSERT INTO workspace_repo_contexts(workspace_id,repo_full_name) VALUES (?, 'example/one')`).run(`w-${id}`);
    sessionHistory(home, id, 'Check changes.', { turned: true, at: old });
  }
  db.exec(`UPDATE workspaces SET source_pr_number=7,source_pr_state='OPEN' WHERE session_id='workspace-pr';
    UPDATE workspaces SET created_pr_id=8 WHERE session_id='incomplete-pr';
    INSERT INTO workspace_repo_contexts(workspace_id,repo_full_name,created_pr_number,created_pr_state)
      VALUES ('w-context-pr','example/two',9,'open')`);
  // Only the fixture tools can answer checkout and repository queries.
  const bin = path.join(home, 'tools');
  fs.mkdirSync(bin);
  const sha = 'a'.repeat(40);
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case "$1 $2" in
  "rev-parse --is-inside-work-tree") echo true ;;
  "remote get-url") echo https://github.com/example/one.git ;;
  "symbolic-ref --short") echo work ;;
  "rev-parse HEAD") echo ${sha} ;;
  "status --porcelain"|"stash list") exit 0 ;;
  "ls-remote --symref") printf 'ref: refs/heads/main\\tHEAD\\n${sha}\\tHEAD\\n${sha}\\trefs/heads/work\\n' ;;
  "rev-list --count") echo 0 ;;
  *) exit 1 ;;
esac\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\ntest "$1 $2" = 'pr list' || exit 1\necho '[]'\n`, { mode: 0o755 });
  const app = await startFakeApp(home, { reply(m) {
    if (m.type === 'archive_session' || m.type === 'archive_workspace') {
      const id = m.session_id ?? m.workspace_id.slice(2);
      db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(stamp, id);
      db.prepare('UPDATE workspaces SET archived_at=? WHERE session_id=?').run(stamp, id);
      fs.renameSync(path.join(home, 'session-state', id), path.join(home, `archived-${id}`));
      return null;
    }
    return activityReply(m, { is_running: m.session_id === 'running' });
  } });
  t.after(() => app.close());
  for (const action of ['plan', 'apply']) {
    const result = await runAsync(['retire', action, '--json', '--copilot-home', home], { HOME: home, PATH: bin });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    const { retire, errors } = JSON.parse(result.stdout);
    assert.deepEqual(errors, []);
    assert.deepEqual(retire.filter((e) => e.what === 'archive').map((e) => [e.id, e.reason, e.done]).sort(),
      ['ready-chat', 'ready-work'].map((id) => [id, 'finished', action === 'apply']));
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('archive_')).map((m) => m.workspace_id ?? m.session_id).sort(),
      action === 'apply' ? ['ready-chat', 'w-ready-work'] : []);
    assert.deepEqual(app.received.filter((m) => m.type.startsWith('list_')), []);
  }
  assert.equal(app.received.find((m) => m.type === 'archive_workspace').delete_worktree, false);
});

test('retire isolates duplicate session rows and colliding aliases without losing a verified chat', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-identity-'));
  const db = nativeRetirementDb(t, path.join(home, 'data.db'));
  const old = Date.now() - 2 * 86400_000, stamp = new Date(old).toISOString();
  db.prepare("INSERT INTO sessions(id,archived_at) VALUES ('former',?)").run(stamp);
  for (const id of ['twice', 'project', 'chat', 'dependent', 'ready']) {
    const chat = !['twice', 'project'].includes(id);
    db.prepare(`INSERT INTO sessions(id,title,session_type,is_running,was_interrupted,execution_location,updated_at,lifecycle_generation)
      VALUES (?, 'Private title', ?, 0, 0, 'local', ?, 1)`).run(id, chat ? 'general_chat' : 'project', stamp);
    if (chat) db.prepare(`INSERT INTO chat_parent_links(session_id,coordinating_creator_session_id,coordination_generation)
      VALUES (?, ?, 1)`).run(id, id === 'dependent' ? 'first' : 'former');
    sessionHistory(home, id, 'Private prompt', { turned: true, at: old });
  }
  for (const [id, session] of [['first', 'twice'], ['second', 'twice'], ['third', 'project']]) {
    db.prepare(`INSERT INTO workspaces(id,session_id,name,workspace_type,updated_at,agent_merge_enabled)
      VALUES (?, ?, 'Private workspace', 'worktree', ?, 0)`).run(id, session, stamp);
  }
  db.exec("INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES ('chat','third')");
  const app = await startFakeApp(home, { reply(m) {
    if (m.type !== 'archive_session') return activityReply(m);
    db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(stamp, m.session_id);
    fs.renameSync(path.join(home, 'session-state', m.session_id), path.join(home, `archived-${m.session_id}`));
    return null;
  } });
  t.after(() => app.close());
  for (const args of [['plan'], ['plan', '--json'], ['apply', '--json']]) {
    const result = await runAsync(['retire', ...args, '--copilot-home', home], { HOME: home });
    assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
    if (args.length === 1) {
      assert.match(result.stdout, /hold twice .*ambiguous-identity.*2 distinct.*first.*second/);
      assert.match(result.stdout, /hold chat .*sessions\.id.*workspace_session_aliases\.session_id/);
      assert.match(result.stdout, /archive ready/);
      assert.match(result.stdout, /3 workspaces: 0 eligible, 3 held/);
      assert.match(result.stdout, /older than 3 days/i);
      continue;
    }
    const { retire, errors, report } = JSON.parse(result.stdout);
    assert.deepEqual(errors, []);
    if (args[0] === 'plan') {
      assert.deepEqual(report.workspaces.map((r) => r.workspaceId).sort(), ['first', 'second', 'third']);
      assert.deepEqual(report.counts.all.byReason, { 'ambiguous-identity': 3 });
      assert.equal(report.counts.chats.eligible, 1);
      assert.equal(report.counts.chats.held, 2);
      assert.equal(report.collisions.length, 2);
      assert.doesNotMatch(JSON.stringify(report), /Private/);
    } else assert.equal(report, undefined);
    const held = retire.filter((entry) => entry.what === 'hold');
    assert.deepEqual(held.map((entry) => entry.id).sort(), ['chat', 'dependent', 'project', 'twice']);
    assert.ok(held.every((entry) => !entry.done && entry.reason === 'ambiguous-identity'));
    assert.doesNotMatch(JSON.stringify(held), /Private/);
    const duplicate = held.find((entry) => entry.id === 'twice').identity;
    assert.equal(duplicate.rowCount, 2);
    assert.deepEqual(duplicate.sources.map((s) => [s.sessionId, s.workspaceId]), [['twice', 'first'], ['twice', 'second']]);
    const alias = held.find((entry) => entry.id === 'chat').identity;
    assert.deepEqual(alias.keys, ['chat']);
    assert.deepEqual(alias.sources.map((s) => [s.kind, s.matches.chat]), [['chat', ['sessions.id']], ['workspace', ['workspace_session_aliases.session_id']]]);
    assert.deepEqual(retire.filter((entry) => entry.what === 'archive').map((entry) => [entry.id, entry.done]), [['ready', args[0] === 'apply']]);
  }
  assert.deepEqual(app.received.filter((m) => m.type.startsWith('archive_')).map((m) => m.session_id), ['ready']);
  assert.ok(app.received.every((m) => !m.type.startsWith('list_') && m.session_id === 'ready'));
});

test('plan describes an unbound project as a session and tolerates a non-text alias time', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-alias-'));
  const db = nativeRetirementDb(t, path.join(home, 'data.db'));
  const stamp = new Date(Date.now() - 2 * 86400_000).toISOString();
  for (const id of ['current', 'prior']) {
    db.prepare(`INSERT INTO sessions(id,session_type,is_running,was_interrupted,execution_location,updated_at)
      VALUES (?,'project',0,0,'local',?)`).run(id, stamp);
  }
  db.prepare(`INSERT INTO workspaces(id,session_id,workspace_type,agent_merge_enabled,updated_at)
    VALUES ('workspace','current','worktree',0,?)`).run(stamp);
  db.prepare("INSERT INTO workspace_session_aliases(session_id,workspace_id,created_at) VALUES ('prior','workspace',?)").run(stamp);
  const plan = (...args) => runAsync(['retire', 'plan', '--copilot-home', home, ...args], { HOME: home });
  const original = JSON.parse((await plan('--json')).stdout);
  await t.test('timestamp storage class', async () => {
    db.exec("UPDATE workspace_session_aliases SET created_at=X'FF00'");
    const result = await plan('--json');
    assert.equal(result.status, 0, result.stdout);
    const changed = JSON.parse(result.stdout);
    assert.deepEqual(changed.retire, original.retire);
    assert.deepEqual(changed.errors, []);
    assert.equal(changed.report.collisions[0].reason, 'missing-alias-time');
    assert.equal(changed.report.counts.all.held, 1);
  });
  await t.test('text uses the session type, not the absence of a workspace', async () => {
    db.exec('UPDATE workspace_session_aliases SET created_at=NULL');
    const result = await plan();
    assert.equal(result.status, 0);
    assert.match(result.stdout, /0 chats/);
    assert.match(result.stdout, /unbound session prior/);
    assert.doesNotMatch(result.stdout, /chat prior/);
    assert.deepEqual(JSON.parse((await plan('--json')).stdout).retire, original.retire);
  });
});

test('retire plan --coordinator previews only explicitly owned idle work and cannot be used to act', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'retire-preview-'));
  const db = nativeRetirementDb(t, path.join(home, 'data.db'));
  const owner = 'aaaaaaaa-0000-4000-8000-000000000001', other = 'bbbbbbbb-0000-4000-8000-000000000002';
  const stamp = Date.now() - 5 * 86400_000;
  const add = (id, title, coordinator = null, parent = null) => {
    db.prepare(`INSERT INTO sessions(id,title,session_type,is_running,was_interrupted,execution_location,updated_at,lifecycle_generation)
      VALUES (?,?,'general_chat',0,0,'local',?,1)`).run(id, title, new Date(stamp).toISOString());
    if (parent || coordinator) db.prepare(`INSERT INTO chat_parent_links(session_id,parent_session_id,coordinating_creator_session_id,coordination_generation)
      VALUES (?,?,?,1)`).run(id, parent, coordinator);
    sessionHistory(home, id, 'Do not include prompt text.', { turned: true, at: stamp });
  };
  add(owner, 'Owner');
  add(other, 'Other owner');
  add('child', 'Review\nnotes', owner, owner);
  add('protected', 'Scheduled job', owner);
  add('unreadable', 'Private missing history', owner);
  fs.unlinkSync(path.join(home, 'session-state', 'unreadable', 'events.jsonl'));
  const prior = 'dddddddd-0000-4000-8000-000000000004';
  db.prepare("INSERT INTO sessions(id,session_type,execution_location) VALUES (?,'project','local')").run(prior);
  db.prepare('INSERT INTO workspaces(id,session_id,archived_at) VALUES (?,?,?)').run(prior, prior, new Date(stamp).toISOString());
  db.prepare('INSERT INTO workspace_session_aliases(session_id,workspace_id) VALUES (?,?)').run(prior, prior);
  add('successor', 'Private successor');
  sessionHistory(home, 'successor', `Succeeds: ${prior}`, { turned: true, at: stamp });
  add('large', 'Private large history', owner);
  fs.writeFileSync(path.join(home, 'session-state', 'large', 'events.jsonl'), 'Private invalid first event\n'.padEnd(65537, 'x'));
  add('dependent', 'Private descendant', 'large');
  add('nested', 'Other private title', null, owner);
  add('other-child', 'Other private title', other);
  add('conflict', 'Other private title', owner, other);
  db.exec("INSERT INTO session_automations(id,session_id,prompt) VALUES ('timer','protected','Private job')");
  const app = await startFakeApp(home, { reply: (m) => activityReply(m) });
  t.after(() => app.close());
  const runPreview = (args) => runAsync(['retire', ...args, '--copilot-home', home], { HOME: home });
  const args = ['plan', '--coordinator', owner];
  for (const flags of [[], ['--json'], ['--json']]) {
    const result = await runPreview([...args, ...flags]);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private|Do not include|other-child|nested|events\.jsonl/i);
    if (flags.length) {
      const { preview } = JSON.parse(result.stdout);
      assert.equal(preview.coordinatorId, owner);
      assert.deepEqual(preview.digest.map((item) => [item.sessionId, item.status, item.reason]).sort(),
        [['child', 'review', 'idle'], ['protected', 'protected', 'automation']]);
      assert.equal(preview.digest.find((item) => item.sessionId === 'child').idleSince, new Date(stamp + 3000).toISOString());
      assert.deepEqual(preview.unknownActivity, []);
      assert.deepEqual(preview.heldChildren, [
        { sessionId: 'large', reason: 'parse-error' },
        { sessionId: 'unreadable', reason: 'no-log-local-missing' },
      ]);
      assert.deepEqual(preview.handoffUnverified, [
        { sessionId: prior, reason: 'handoff-unverified', cause: 'archived' },
        { sessionId: 'large', reason: 'handoff-unverified', cause: 'parse-error' },
        { sessionId: 'unreadable', reason: 'handoff-unverified', cause: 'no-log-local-missing' },
      ]);
      assert.deepEqual(preview.handoffDependents, [{ sessionId: 'dependent', reason: 'handoff-unverified' }]);
      assert.deepEqual(preview.counts, {
        direct: 4, directHeld: 2, idle: 2, review: 1, protected: 1, unknownActivity: 0, recentOrRunning: 0,
        notLocal: 0, unverifiedOwnership: 1, noCoordinator: 0, remote: 0, unverifiedLocation: 0,
        handoffUnverified: 3, handoffUnverifiedByCause: { archived: 1, 'parse-error': 1, 'no-log-local-missing': 1, 'no-log-remote-cloud': 0 },
        handoffDependents: 1, handoffDependentsReleased: 1, handoffLogsUnchecked: { remoteCloud: 0, unverifiedLocation: 0 },
      });
    } else {
      assert.match(result.stdout, /Review notes.*child.*idle/i);
      assert.match(result.stdout, /Scheduled job.*automation/i);
      assert.match(result.stdout, /preview.*nothing sent or archived/i);
      assert.match(result.stdout, /3 unverified first messages overall:\nCauses: archived 1, no-log-local-missing 1, no-log-remote-cloud 0, parse-error 1\./);
      assert.ok(result.stdout.includes(`${prior} — handoff-unverified (archived)`));
      assert.match(result.stdout, /Held direct children:\nlarge — parse-error\nunreadable — no-log-local-missing/);
      assert.match(result.stdout, /1 dependent session held overall:\ndependent — handoff-unverified/);
      assert.match(result.stdout, /1 dependent hold released/);
      assert.equal(result.stdout.match(/handoff-unverified/g)?.length, 2);
      assert.equal(result.stdout.match(/^(large|unreadable) — /gm)?.length, 2);
    }
    assert.equal(fs.existsSync(stateDir(home)), false);
  }
  const invalid = [
    ['apply', '--coordinator', owner], ['supersede', 'child', '--to', other, '--why', 'moved', '--coordinator', owner],
    ['clear-supersede', 'child', '--coordinator', owner], ['plan', '--coordinator', owner.slice(0, 8)],
    ['plan', '--coordinator', 'not-an-id'], ['plan', '--coordinator', 'cccccccc-0000-4000-8000-000000000003'],
  ];
  const before = app.received.length;
  for (const argv of invalid) {
    const result = await runPreview(argv);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /coordinator/i);
  }
  db.prepare('UPDATE sessions SET archived_at=? WHERE id=?').run(new Date().toISOString(), owner);
  assert.notEqual((await runPreview(args)).status, 0);
  assert.equal(app.received.length, before);
  assert.ok(before > 0);
  assert.ok(app.received.every((m) => ['probe_session_liveness', 'get_session_queue'].includes(m.type) && ['child', 'protected'].includes(m.session_id)));
  assert.equal(fs.existsSync(stateDir(home)), false);
});

test('shepherd retire supersede, plan --json, and clear-supersede gate automated hand-offs end to end', { skip: !haveSqlite }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-retire-sup-cli-'));
  const appHome = path.join(home, '.copilot');
  fs.mkdirSync(appHome, { recursive: true });
  const P = 'aaaaaaaa-0000-4000-8000-000000000011';
  const S = 'bbbbbbbb-0000-4000-8000-000000000012';
  const oldIso = new Date(Date.now() - 10 * 60_000).toISOString();
  const nowIso = new Date(Date.now() - 1000).toISOString();
  const writeHist = (id, events) => {
    const dir = path.join(appHome, 'session-state', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'events.jsonl'), `${events.map((e) => JSON.stringify(e)).join('\n')}\n`);
  };
  writeHist(P, [
    { type: 'user.message', data: { content: 'Original.' }, timestamp: oldIso },
    { type: 'assistant.turn_start', data: {}, timestamp: oldIso },
    { type: 'assistant.message', data: { content: 'Done.' }, timestamp: oldIso },
    { type: 'assistant.turn_end', data: {}, timestamp: oldIso },
  ]);
  writeHist(S, [
    { type: 'user.message', data: { content: `Succeeds: ${P}\n\nTake over.` }, timestamp: nowIso },
    { type: 'assistant.turn_start', data: {}, timestamp: nowIso },
    { type: 'assistant.message', data: { content: 'On it.' }, timestamp: nowIso },
    { type: 'assistant.turn_end', data: {}, timestamp: nowIso },
  ]);
  const db = retirementDb(t, path.join(appHome, 'data.db'));
  db.prepare('INSERT INTO sessions (id, updated_at, is_running) VALUES (?, ?, 0), (?, ?, 1)').run(P, oldIso, S, nowIso);
  db.prepare("INSERT INTO session_automations (id, session_id) VALUES ('a1', ?)").run(P);
  const app = await startFakeApp(appHome, { reply: (m) => activityReply(m, { is_running: m.session_id === S }) });
  t.after(async () => {
    await app.close();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HOME: home };

  // Usage checks.
  assert.equal((await runAsync(['retire', 'supersede', '--copilot-home', appHome], env)).status, 2);
  assert.equal((await runAsync(['retire', 'supersede', P, '--copilot-home', appHome], env)).status, 2);
  assert.equal((await runAsync(['retire', 'supersede', P, '--to', S, '--copilot-home', appHome], env)).status, 2);
  assert.equal((await runAsync(['retire', 'supersede', P, '--to', P, '--why', 'same', '--copilot-home', appHome], env)).status, 2);
  assert.equal((await runAsync(['retire', 'clear-supersede', '--copilot-home', appHome], env)).status, 2);
  assert.equal((await runAsync(['retire', 'plan', '--to', S, '--copilot-home', appHome], env)).status, 2);

  // Plan holds the automated handed-off parent before supersession.
  const held = await runAsync(['retire', 'plan', '--json', '--copilot-home', appHome], env);
  assert.equal(held.status, 0, `${held.stderr}\n${held.stdout}`);
  const heldData = JSON.parse(held.stdout);
  assert.deepEqual(heldData.retire.map((e) => [e.what, e.id, e.reason, e.done]), [['hold', P, 'automation', false]]);

  // Record explicit supersession.
  const sup = await runAsync(['retire', 'supersede', P, '--to', S, '--why', 'schedule moved to successor', '--json', '--copilot-home', appHome], env);
  assert.equal(sup.status, 0, sup.stderr);
  const supData = JSON.parse(sup.stdout);
  assert.equal(supData.predecessor, P);
  assert.equal(supData.successor, S);
  assert.equal(supData.why, 'schedule moved to successor');

  // Plan now shows archive (read-only) with the supersession rationale.
  const planned = await runAsync(['retire', 'plan', '--json', '--copilot-home', appHome], env);
  assert.equal(planned.status, 0, planned.stderr);
  const plannedData = JSON.parse(planned.stdout);
  assert.deepEqual(plannedData.retire.map((e) => [e.what, e.id, e.reason, e.done]), [['archive', P, 'handed-off', false]]);
  assert.match(plannedData.retire[0].why, /automation superseded \(schedule moved to successor\)/);

  // Clear supersession returns cleared: true, then false on repeat, and plan holds again.
  const cleared = await runAsync(['retire', 'clear-supersede', P, '--json', '--copilot-home', appHome], env);
  assert.equal(cleared.status, 0, cleared.stderr);
  assert.deepEqual(JSON.parse(cleared.stdout), { predecessor: P, cleared: true });
  const clearedAgain = await runAsync(['retire', 'clear-supersede', P, '--json', '--copilot-home', appHome], env);
  assert.equal(clearedAgain.status, 0, clearedAgain.stderr);
  assert.deepEqual(JSON.parse(clearedAgain.stdout), { predecessor: P, cleared: false });

  const heldAgain = await runAsync(['retire', 'plan', '--json', '--copilot-home', appHome], env);
  assert.equal(heldAgain.status, 0, heldAgain.stderr);
  assert.deepEqual(JSON.parse(heldAgain.stdout).retire.map((e) => [e.what, e.id, e.reason]), [['hold', P, 'automation']]);
});

test('shepherd wakes shows recent decisions from wake-decisions.jsonl in text and --json, and plans role targets when off', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-wakes-cli-'));
  try {
    const configFile = path.join(home, 'wakes.json');
    fs.writeFileSync(configFile, JSON.stringify({
      enabled: false,
      runners: [{
        name: 'red-main',
        command: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ wakes: [{ role: "widget issue drain", fallbackRole: "owner", repo: "example/widget", seenAt: "2026-11-22T06:15:34Z", message: "Red main" }], decisions: [{ repo: "example/other", decision: "infra", reason: "runner timeout" }] }))'],
      }],
    }));
    const stateFolder = stateDir(home);
    fs.mkdirSync(stateFolder, { recursive: true });
    fs.writeFileSync(path.join(stateFolder, 'wake-decisions.jsonl'), `${JSON.stringify({
      at: '2026-11-22T06:21:00.000Z',
      runner: 'red-main',
      decision: 'fallback',
      repo: 'example/widget',
      fallbackFrom: 'widget issue drain',
      resolvedSession: '99999999-0000-4000-8000-000000000009',
      resolvedName: 'Owner',
      seenAt: '2026-11-22T06:15:34Z',
      sentAt: '2026-11-22T06:21:00.000Z',
      delaySeconds: 326,
      reason: 'no live session matches role "widget issue drain"',
    })}\n`);
    const env = { HOME: home, SHEPHERD_WAKES_CONFIG: configFile };
    const status = run(['wakes', '--copilot-home', home], env);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /decision \[red-main\] fallback {2}example\/widget {2}widget issue drain -> "Owner" \(99999999\)/);
    assert.match(status.stdout, /delay 5m/);

    const statusJson = run(['wakes', '--json', '--copilot-home', home], env);
    assert.equal(statusJson.status, 0, statusJson.stderr);
    const parsed = JSON.parse(statusJson.stdout);
    assert.equal(parsed.decisions.length, 1);
    assert.equal(parsed.decisions[0].decision, 'fallback');
    assert.equal(parsed.decisions[0].delaySeconds, 326);

    const poll = run(['wakes', 'poll', '--copilot-home', home], env);
    assert.equal(poll.status, 0, poll.stderr);
    assert.match(poll.stdout, /role:widget issue drain: Red main/);

    const mixed = { wakes: [{ message: 'ordinary' }], pickups: [null], status: ['Desk status'] };
    fs.writeFileSync(configFile, JSON.stringify({
      enabled: false, runners: [{ name: 'issues', command: [process.execPath, '-e', 'console.log(process.argv[1])', JSON.stringify(mixed)] }],
    }));
    const preview = run(['wakes', 'poll', '--copilot-home', home], env);
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /wake runner issues: .*pickup/);
    assert.match(preview.stdout, /wake runner issues: would send 1 wake/);
    assert.match(preview.stdout, /Desk status/);
    assert.match(preview.stdout, /no session: ordinary/);
    const previewJson = run(['wakes', 'poll', '--json', '--copilot-home', home], env);
    assert.equal(previewJson.status, 0, previewJson.stderr);
    const [plan] = JSON.parse(previewJson.stdout).plans;
    assert.match(plan.error, /shared pickup.*drains status/);
    assert.deepEqual(plan.status, mixed.status);
    assert.deepEqual(plan.wakes.map((wake) => wake.message), ['ordinary']);
    const after = JSON.parse(run(['wakes', 'status', '--json', '--copilot-home', home], env).stdout);
    assert.equal(after.runners[0].state, null);
    assert.deepEqual(after.decisions, parsed.decisions);

    // Confirmed cutover shows in `shepherd wakes poll` plan output when wakes are off.
    fs.writeFileSync(configFile, JSON.stringify({
      enabled: false,
      runners: [{
        name: 'schedules',
        command: [process.execPath, '-e', 'process.stdout.write(JSON.stringify({ wakes: [{ name: "epoch watchdog", session: "10000000-0000-4000-8000-000000000001", message: "Watchdog tick" }] }))'],
        cutovers: [{ schedule: 'epoch watchdog', from: '10000000-0000-4000-8000-000000000001', to: '20000000-0000-4000-8000-000000000002', confirmedAt: '2026-11-22T06:15:34Z' }],
      }],
    }));
    const cutoverPoll = run(['wakes', 'poll', '--copilot-home', home], env);
    assert.equal(cutoverPoll.status, 0, cutoverPoll.stderr);
    assert.match(cutoverPoll.stdout, /10000000-0000-4000-8000-000000000001 -> cutover 20000000: Watchdog tick/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('shepherd wakes poll while off previews claims beyond the message excerpt and does not deliver or acknowledge them', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'shepherd-claims-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, 'wakes.json');
  const repo = 'example/widgets', commit = 'a'.repeat(40);
  const message = `New or changed issues in ${repo}: Carry on first: #17 ${'a long title '.repeat(5)}, #18.`;
  const event = { title: 'Issue', seenAt: '2026-11-16T16:00:00Z', why: 'carry on' };
  const carryOn = { id: 31, at: '2026-11-16T14:00:00Z' };
  const done = [process.execPath, '-e', 'require("node:fs").writeFileSync(process.argv[1], "ack")', path.join(home, 'ack')];
  const output = { wakes: [{ message: 'ordinary' }, { message, repo, done, events: [
    { ...event, number: 17, carryOn },
    { ...event, number: 18, why: 'reply', carryOn: { ...carryOn, commit, handoff: 'b'.repeat(64) } },
    { ...event, number: 19, carryOn: { ...carryOn, commit: 'unsafe' } },
  ] }] };
  const configure = () => {
    const command = [process.execPath, '-e', 'console.log(process.argv[1])', JSON.stringify(output)];
    fs.writeFileSync(file, JSON.stringify({ enabled: false, runners: [{ name: 'issues', session: 'drain', command }] }));
  };
  configure();
  const env = { HOME: home, SHEPHERD_WAKES_CONFIG: file };
  const args = ['wakes', 'poll', '--copilot-home', home];
  const help = run(['wakes', '--help'], env);
  assert.match(help.stdout, /one-time\s+offer/);
  assert.match(help.stdout, /quietSeconds/);
  const text = run(args, env);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /nothing was sent/);
  assert.match(text.stdout, /would send 2 wake/);
  assert.match(text.stdout, /drain: ordinary/);
  assert.match(text.stdout, /example\/widgets#17.*check claim.*quiet 2h.*https:\/\/github\.com\/example\/widgets\/issues\/17#issuecomment-31/);
  assert.match(text.stdout, /example\/widgets#18.*handoff ready for review.*quiet 2h.*https:\/\/github\.com\/example\/widgets\/commit\/a{40}/);
  assert.match(text.stdout, /1 invalid claim/);
  assert.match(text.stdout, /does not mean the worker stopped/);
  const json = run([...args, '--json'], env);
  assert.equal(json.status, 0, json.stderr);
  const [, wake] = JSON.parse(json.stdout).plans[0].wakes;
  assert.equal(wake.message, message);
  assert.deepEqual(wake.claims.map((claim) => claim.number), [17, 18]);
  assert.equal(wake.invalidClaims, 1);
  assert.doesNotMatch(text.stdout + json.stdout, /unsafe|b{64}|carryOn|writeFileSync/);

  output.wakes.push({ repo: null, message: 'bad repository', events: [{ ...event, number: 20, carryOn }] });
  configure();
  const blocked = run(args, env);
  assert.match(blocked.stdout, /delivery blocked.*wakes\[2\]\.repo is not a repository name/);
  assert.doesNotMatch(blocked.stdout, /would send/);
  assert.match(blocked.stdout, /example\/widgets#18.*handoff ready for review/);
  const [plan] = JSON.parse(run([...args, '--json'], env).stdout).plans;
  assert.match(plan.error, /wakes\[2\]\.repo is not a repository name/);
  assert.equal(plan.deliveryBlocked, true);
  assert.deepEqual(plan.wakes[1].claims, wake.claims);
  assert.deepEqual(fs.readdirSync(home), ['wakes.json']);
});

test('responsiveness status: a cached success beside an unavailable listing is not known, and a timeout is over target, in JSON and text', () => {
  const file = path.join(stateDir(), 'responsiveness.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = Date.now();
  const green = { load1: 5, swapPct: 50, pressure: 1, swapInsPerSec: 0, gitMs: [30], appMs: 10 };
  const write = (...lists) => fs.writeFileSync(file, lists.map((l, i) => JSON.stringify({ at: now - 1000 * (lists.length - i), ...green, ...l })).join('\n') + '\n');
  const home = path.join(stateDir(), 'no-app');
  try {
    write({ list: 'completed', listMs: 900 }, { list: 'unavailable' });
    const json = JSON.parse(run(['responsiveness', 'status', '--json', '--copilot-home', home]).stdout);
    assert.deepEqual([json.ok, json.misses, json.unknowns, json.lists, json.targets.listMs],
      [false, [], ['1 of 2 listings were unavailable: the app gave no usable answer'], { completed: 1, timedOut: 0, unavailable: 1, sampled: 2 }, 30000]);
    assert.match(run(['responsiveness', 'status', '--copilot-home', home]).stdout, /^responsiveness: NOT KNOWN \(2 readings, p95; listings: 1 completed, 0 timed out, 1 unavailable\)/);

    write({ list: 'completed', listMs: 30000 }, { list: 'timed_out' });
    const over = JSON.parse(run(['responsiveness', 'status', '--json', '--copilot-home', home]).stdout);
    assert.deepEqual([over.ok, over.listP95Ms, over.listsLate, over.misses],
      [false, 30000, 1, ['completed listings took 30000 ms at p95, not under 30000 ms', '1 of 2 listings timed out after 30000 ms']]);
    const text = run(['responsiveness', 'status', '--copilot-home', home]).stdout;
    assert.match(text, /^responsiveness: OVER TARGET/);
    assert.match(text, /app lists {4}30000 ms {2}\(p95 of completed listings; target under 30000 ms, the wait a send allows; one every 10 min\)\n {2}timed out {4}1 of 2 listings {2}\(each one is a miss\)/);
  } finally { fs.rmSync(file, { force: true }); }
});
