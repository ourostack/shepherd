import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { sandbox } from './setup.mjs';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
const pr = { event_name: 'pull_request', ref: 'refs/pull/1/merge' };
const error = status => Object.assign(new Error(`HTTP ${status}`), { status });

function jobBody(job) {
  const body = ci.split(`\n  ${job}:\n`)[1]?.split(/\n  \w+:\n/)[0];
  assert.ok(body, `CI is missing the ${job} job`);
  return body;
}

// Exercise the actual job conditions and github-script steps, including the read-only preflight.
async function run(job, event, needs, github, log) {
  const body = jobBody(job);
  const step = body.split('\n      - ')[1];
  const condition = body.match(/^    if: (.+)$/m)?.[1] ?? step.match(/^        if: (.+)$/m)?.[1];
  if (condition && !runInNewContext(condition, { github: event, needs })) return;
  assert.match(step, /^        uses: actions\/github-script@[a-f0-9]{40}\b/m);
  const script = step.split('          script: |\n')[1];
  assert.ok(script, `${job} must run the release check before checkout`);
  const outputs = {};
  await runInNewContext(`(async () => {${script}})()`, {
    Buffer, github,
    setTimeout(resolve, ms) { log.push(ms); resolve(); },
    context: { repo: { owner: 'org', repo: 'tool' }, sha: event.sha, eventName: event.event_name, payload: event.event },
    core: { info(message) { log.push(message); }, setOutput(key, value) { outputs[key] = String(value); } },
  });
  return outputs;
}

// A linear main, immutable Git objects, and create-only refs. No allocation logic in the fake.
function fixture() {
  let id = 0;
  const oid = () => (++id).toString(16).padStart(40, '0');
  const refs = new Map(), commits = new Map(), trees = new Map(), blobs = new Map(), tags = new Map();
  const log = [];
  function blob(path, content) {
    const sha = oid();
    blobs.set(sha, content);
    return { path, sha, type: 'blob', mode: '100644' };
  }
  function tree(entries) {
    const sha = oid();
    trees.set(sha, { sha, tree: entries, truncated: false });
    return sha;
  }
  function commit(root, parent, message) {
    const sha = oid();
    commits.set(sha, { sha, tree: { sha: root }, parents: parent ? [{ sha: parent }] : [], message });
    return sha;
  }
  const files = sha => trees.get(commits.get(sha).tree.sha).tree;
  const content = (sha, path) => blobs.get(files(sha).find(entry => entry.path === path).sha);
  const dir = path => ({ path, sha: oid(), type: 'tree', mode: '040000' });
  const json = value => JSON.stringify(value, null, 2) + '\n';
  function manifests(version, lockVersion = version) {
    return [
      blob('package.json', json({ ...pkg, version })),
      blob('package-lock.json', json({ version, packages: { '': { version: lockVersion }, dep: { version: '1.2.9' } } })),
    ];
  }
  let main;
  function merge(...changes) {
    const prior = main ? files(main) : [];
    const updated = new Map([...prior, ...changes].map(entry => [entry.path, entry]));
    main = commit(tree([...updated.values()]), main, 'Merge change');
    return main;
  }
  const base = merge(dir('bin'), dir('src'), dir('lib'), ...manifests('1.2.9'));
  refs.set('v1.2.9', base);
  function annotate(name, sha) {
    const tag = oid();
    tags.set(tag, { sha: tag, tag: name, object: { type: 'commit', sha } });
    refs.set(name, tag);
  }
  function ancestors(sha) {
    const result = [];
    for (; sha; sha = commits.get(sha).parents[0]?.sha) result.push(sha);
    return result;
  }
  const repos = {
    async compareCommitsWithBasehead({ basehead }) {
      const [base, head] = basehead.split('...');
      const left = ancestors(base), right = ancestors(head === 'main' ? main : head);
      const common = left.find(sha => right.includes(sha));
      const status = left[0] === right[0] ? 'identical' : common === left[0] ? 'ahead' : common === right[0] ? 'behind' : 'diverged';
      return { data: { status, base_commit: { sha: base }, merge_base_commit: { sha: common } } };
    },
  };
  const git = {
    async getCommit({ commit_sha }) { return { data: commits.get(commit_sha) }; },
    async getTree({ tree_sha }) { return { data: trees.get(tree_sha) }; },
    async getBlob({ file_sha }) {
      const bytes = Buffer.from(blobs.get(file_sha));
      return { data: { sha: file_sha, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') } };
    },
    async createTree({ base_tree, tree: edits }) {
      const byPath = new Map(trees.get(base_tree).tree.map(entry => [entry.path, entry]));
      for (const { path, content, mode, type } of edits) byPath.set(path, { ...blob(path, content), mode, type });
      return { data: trees.get(tree([...byPath.values()])) };
    },
    async createCommit({ tree, parents, message }) {
      assert.equal(parents.length, 1);
      return { data: commits.get(commit(tree, parents[0], message)) };
    },
    async getTag({ tag_sha }) { return { data: tags.get(tag_sha) }; },
    async getRef({ ref }) {
      const sha = refs.get(ref.slice('tags/'.length));
      if (!sha) throw error(404);
      return { data: { ref: `refs/${ref}`, object: { type: tags.has(sha) ? 'tag' : 'commit', sha } } };
    },
    async createRef({ ref, sha }) {
      assert.match(ref, /^refs\/tags\/v/);
      const name = ref.slice('refs/tags/'.length);
      if (refs.has(name)) throw error(422);
      refs.set(name, sha);
      return { data: { ref, object: { type: 'commit', sha } } };
    },
  };
  const github = {
    rest: { git, repos },
    async graphql(query, { after }) {
      const all = [...refs].map(([name, oid]) => {
        const tag = tags.get(oid);
        const messageHeadline = commits.get(tag?.object.sha ?? oid)?.message;
        return { name, target: tag ? { oid, target: { messageHeadline } } : { oid, messageHeadline } };
      });
      const start = Number(after ?? 0), nodes = all.slice(start, start + 2);
      const pageInfo = { hasNextPage: start + 2 < all.length, endCursor: String(start + 2) };
      return { repository: { refs: { nodes, pageInfo, totalCount: all.length } } };
    },
  };
  async function release(sha, event = {}, result = 'success') {
    const before = commits.get(sha).parents[0]?.sha;
    const trigger = { event_name: 'push', ref: 'refs/heads/main', sha,
      event: { deleted: false, before, pull_request: { base: { sha: before } } }, ...event };
    const outputs = await run('test', trigger, {}, github, log);
    return run('tag', trigger, { test: { result, outputs: outputs ?? {} } }, github, log);
  }
  return { base, refs, git, github, log, commits, merge, dir, blob, manifests, files, content, annotate, release };
}

test('two PRs can ship back to back without reserving a version', async () => {
  const f = fixture();
  const first = f.merge(f.dir('src')), second = f.merge(f.dir('lib'));
  await f.release(first, pr);
  await f.release(second, pr);
  assert.deepEqual([...f.refs], [['v1.2.9', f.base]]);
  for (const [tested, version] of [[first, '1.2.10'], [second, '1.2.11']]) {
    await f.release(tested);
    const tagged = f.refs.get(`v${version}`);
    assert.deepEqual(f.commits.get(tagged).parents, [{ sha: tested }]);
    assert.deepEqual(f.files(tagged).filter(e => e.type === 'tree'), f.files(tested).filter(e => e.type === 'tree'));
    assert.deepEqual(JSON.parse(f.content(tagged, 'package.json')), { ...pkg, version });
    assert.deepEqual(JSON.parse(f.content(tagged, 'package-lock.json')), {
      version, packages: { '': { version }, dep: { version: '1.2.9' } },
    });
    assert.equal(JSON.parse(f.content(tested, 'package.json')).version, '1.2.9');
  }
  const published = [...f.refs];
  await f.release(first);
  await f.release(second);
  assert.deepEqual([...f.refs], published);
  for (const dir of ['bin', 'src', 'lib']) cpSync(new URL(`../${dir}`, import.meta.url), `${sandbox}/${dir}`, { recursive: true });
  writeFileSync(`${sandbox}/package.json`, f.content(f.refs.get('v1.2.11'), 'package.json'));
  const cli = spawnSync(process.execPath, ['bin/shepherd.mjs', '--version'], { cwd: sandbox, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), '1.2.11');
});

test('a late run reports the verified newer release that already covers it', async () => {
  const f = fixture();
  const first = f.merge(f.dir('src')), second = f.merge(f.dir('bin'));
  await f.release(second);
  f.annotate('v1.2.10', f.refs.get('v1.2.10'));
  const published = [...f.refs];
  await f.release(first);
  assert.deepEqual([...f.refs], published);
  assert.match(f.log.at(-1), /v1\.2\.10.*covers/i);
});

test('a legacy bump cannot reserve a patch, skip a release or fill a lower hole', async () => {
  const f = fixture();
  f.refs.set('v9.0.0-rc.1', f.base);
  const legacy = f.merge(f.dir('lib'), ...f.manifests('1.2.15'));
  f.annotate('v1.2.15', legacy);
  await f.release(legacy);
  const next = f.merge(f.dir('src'), ...f.manifests('1.2.10'));
  await f.release(next);
  assert.deepEqual([...f.refs.keys()], ['v1.2.9', 'v9.0.0-rc.1', 'v1.2.15', 'v1.2.16']);
  assert.equal(f.commits.get(f.refs.get('v1.2.16')).parents[0].sha, next);
});

test('a real ref race publishes each tested source at most once, in source order', async () => {
  for (const order of ['older first', 'newer first', 'same source']) {
    const f = fixture();
    const first = f.merge(f.dir('src')), second = f.merge(f.dir('bin'));
    const create = f.git.createRef;
    f.git.createRef = async request => {
      f.git.createRef = create;
      await f.release(order === 'older first' ? first : second);
      return create(request);
    };
    await f.release(order === 'newer first' ? first : second);
    const parents = [...f.refs.values()].slice(1).map(sha => f.commits.get(sha).parents[0].sha);
    assert.deepEqual(parents, order === 'older first' ? [first, second] : [second], order);
  }
});

test('a concurrent legacy tag is immutable, and its successor still ships', async () => {
  const f = fixture();
  const legacy = f.merge(f.dir('src'), ...f.manifests('1.2.10'));
  const next = f.merge(f.dir('bin'));
  const create = f.git.createRef;
  f.git.createRef = async () => {
    f.git.createRef = create;
    f.annotate('v1.2.10', legacy);
    throw error(409);
  };
  await f.release(next);
  assert.deepEqual([...f.refs.keys()], ['v1.2.9', 'v1.2.10', 'v1.2.11']);
  assert.equal(f.commits.get(f.refs.get('v1.2.11')).parents[0].sha, next);
});

test('a merge between pages and a stale page after creation restart the inventory without another write', async () => {
  const f = fixture();
  f.refs.set('v1.1.1', f.base);
  f.refs.set('notes', f.base);
  const first = f.merge(f.dir('lib')), second = f.merge(f.dir('bin'));
  const list = f.github.graphql;
  let stale, publishing = false;
  f.github.graphql = async (query, variables) => {
    if (!publishing && variables.after) {
      publishing = true;
      await f.release(first);
      stale = await list(query, variables);
    } else if (stale && f.refs.has('v1.2.11') && variables.after) {
      const old = stale;
      stale = null;
      return old;
    }
    return list(query, variables);
  };
  await f.release(second);
  assert.deepEqual([...f.refs.keys()].slice(-2), ['v1.2.10', 'v1.2.11']);
  assert.equal(f.commits.get(f.refs.get('v1.2.11')).parents[0].sha, second);
  assert.deepEqual(f.log.filter(value => typeof value === 'number'), [1000, 1000]);
});

test('inventory retries are bounded and never retry an API denial or rate limit', async () => {
  for (const status of [403, 429, null]) {
    const f = fixture(), sha = f.merge(f.dir('src'));
    const list = f.github.graphql;
    f.github.graphql = async (...args) => {
      if (status) throw error(status);
      const page = await list(...args);
      page.repository.refs.totalCount++;
      return page;
    };
    await assert.rejects(f.release(sha), /HTTP|tag/i);
    assert.deepEqual(f.log.filter(value => typeof value === 'number'), status ? [] : [1000, 2000, 4000]);
    assert.equal(f.refs.size, 1);
  }
});

test('a confirmed create waits for a complete but stale inventory to include the tag', async () => {
  const f = fixture(), sha = f.merge(f.dir('src'));
  const list = f.github.graphql;
  let cached;
  f.github.graphql = async (...args) => {
    if (!cached) return cached = await list(...args);
    f.github.graphql = list;
    return cached;
  };
  await f.release(sha);
  assert.deepEqual(f.log.filter(value => typeof value === 'number'), [1000]);
  assert.deepEqual([...f.refs.keys()], ['v1.2.9', 'v1.2.10']);
});

test('a stale count with another page after creation restarts the inventory', async () => {
  const f = fixture(), sha = f.merge(f.dir('src'));
  f.refs.set('notes', f.base);
  const list = f.github.graphql;
  f.github.graphql = async (...args) => {
    const page = await list(...args);
    if (f.refs.has('v1.2.10')) {
      page.repository.refs.totalCount = 2;
      f.github.graphql = list;
    }
    return page;
  };
  await f.release(sha);
  assert.deepEqual(f.log.filter(value => typeof value === 'number'), [1000]);
  assert.deepEqual([...f.refs.keys()], ['v1.2.9', 'notes', 'v1.2.10']);
});

test('a delayed higher legacy tag cannot hide a newer release or duplicate it on a rerun', async () => {
  const f = fixture();
  const older = f.merge(f.dir('bin'), ...f.manifests('1.2.15'));
  const middle = f.merge(f.dir('lib')), newest = f.merge(f.dir('src'));
  await f.release(newest);
  f.annotate('v1.2.10', f.refs.get('v1.2.10'));
  f.refs.set('v1.2.15', older);
  const published = [...f.refs];
  for (const title of ['Merge change', 'Release v1.2.15']) {
    f.commits.get(older).message = title;
    for (const source of [middle, newest]) {
      await assert.rejects(f.release(source), /v1\.2\.15.*v1\.2\.10/);
      assert.deepEqual([...f.refs], published);
    }
  }
});

test('preflight rejects escaped root versions that the release writer cannot edit', async () => {
  for (const [path, body] of [
    ['package.json', '{"version":"1.2.\\u0039"}'],
    ['package-lock.json', '{"version":"1.2.9","packages":{"":{"version":"1.\\u0032.9"}}}'],
    ['package-lock.json', '{"version":"1.2.\\u0039","packages":{"":{"version":"1.2.9"}}}'],
  ]) {
    const f = fixture();
    const sha = f.merge(f.dir('src'), f.blob(path, body));
    await assert.rejects(f.release(sha, pr), /unescaped|plain/i);
    assert.equal(f.refs.size, 1);
  }
});

test('package exports and dependency pins ship without source edits, preserving non-version bytes', async () => {
  const f = fixture();
  const exported = '{"exports": {"./new": "./src/new.mjs"}, "version" : "1.2.9", "metadata": 9007199254740993}\n';
  const first = f.merge(f.blob('package.json', exported));
  await f.release(first);
  assert.equal(f.content(f.refs.get('v1.2.10'), 'package.json'), exported.replace('1.2.9', '1.2.10'));
  const pinned = '{"packages":{"dep":{"version":"1.2.9","pin":"new"},"":{"version":"1.2.9"}},"version":"1.2.9"}';
  await f.release(f.merge(f.blob('package-lock.json', pinned)));
  assert.equal(f.content(f.refs.get('v1.2.11'), 'package-lock.json'),
    '{"packages":{"dep":{"version":"1.2.9","pin":"new"},"":{"version":"1.2.11"}},"version":"1.2.11"}');
});

test('a version-only child must not round an unrelated integer in the tested source', async () => {
  const f = fixture();
  const source = '{\n  "version": "1.2.9",\n  "metadata": 9007199254740993\n}\n';
  await f.release(f.merge(f.dir('src'), f.blob('package.json', source)));
  assert.equal(f.content(f.refs.get('v1.2.10'), 'package.json'), source.replace('1.2.9', '1.2.10'));
});

test('a conflict with the wrong version fails without moving the winner or skipping ahead', async () => {
  const f = fixture(), sha = f.merge(f.dir('lib'));
  f.git.createRef = async () => {
    f.refs.set('v1.2.10', f.base);
    throw error(422);
  };
  await assert.rejects(f.release(sha), /v1\.2\.10/);
  assert.deepEqual([...f.refs], [['v1.2.9', f.base], ['v1.2.10', f.base]]);
});

test('a patch at the safe integer limit cannot roll over', async () => {
  const f = fixture(), last = f.merge(...f.manifests('1.2.9007199254740991'));
  f.refs.set('v1.2.9007199254740991', last);
  await assert.rejects(f.release(f.merge(f.dir('src'))), /overflow/);
  assert.equal(f.refs.size, 2);
});

test('docs, upstream pins and version-only edits do not publish', async () => {
  const f = fixture();
  for (const path of ['README.md', 'upstream-sources.lock.json']) {
    assert.equal(await f.release(f.merge(f.blob(path, 'changed'))), undefined);
  }
  assert.equal(await f.release(f.merge(...f.manifests('1.2.10'))), undefined);
  assert.deepEqual([...f.refs], [['v1.2.9', f.base]]);
});

test('the required test job runs the guard and only the isolated tag job can write', () => {
  assert.match(ci, /^  pull_request:$/m);
  assert.match(ci, /^  push:\n    branches: \[main\]$/m);
  assert.doesNotMatch(ci, /concurrency:/);
  assert.doesNotMatch(jobBody('test'), /^    (?:name|needs|if):|^ +continue-on-error:/m);
  const [checks, writer] = ci.split('\n  tag:\n');
  assert.match(checks, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(checks, /: write\b/);
  assert.match(checks, /shipped: \${{ steps\.release\.outputs\.shipped }}/);
  assert.match(checks, /id: release\b/);
  assert.match(writer, /^    needs: test$/m);
  assert.match(writer, /permissions:\n      contents: write/);
  assert.doesNotMatch(writer, /checkout|run:|uses: (?!actions\/github-script@[a-f0-9]{40})/);
});

test('pull requests, other branches, deletions and unsuccessful tests never start the writer', async () => {
  const f = fixture(), sha = f.merge(f.dir('src'));
  for (const event of [pr, { ref: 'refs/heads/topic' }, { event: { deleted: true } }]) {
    assert.equal(await f.release(sha, event), undefined);
  }
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(await f.release(sha, {}, result), undefined);
  assert.deepEqual([...f.refs], [['v1.2.9', f.base]]);
});

test('preflight rejects malformed versions, mismatched lockfiles and incomplete change evidence', async () => {
  const f = fixture();
  for (const version of [null, 123, ['1.2.3'], 'v1.2.3', '1.2', '1.02.3', '1.2.3-rc.1', '1.2.3+build', '1.2.3\n', '1.2.9007199254740992']) {
    await assert.rejects(f.release(f.merge(...f.manifests(version)), pr), /package\.json/);
  }
  await assert.rejects(f.release(f.merge(...f.manifests('1.2.9', '1.2.8')), pr), /package-lock/);
  const sha = f.merge(f.dir('lib'), ...f.manifests('1.2.9'));
  await assert.rejects(f.release(sha, { event: { before: '0'.repeat(40) } }), /base|before/i);
  f.git.getTree = async ({ tree_sha }) => ({ data: { sha: tree_sha, truncated: true, tree: [] } });
  await assert.rejects(f.release(sha), /tree/i);
  f.git.getTree = async () => { throw error(404); };
  await assert.rejects(f.release(sha, pr), /HTTP 404/);
});

test('partial tag pages, invalid refs, unverified trees and denied writes fail closed', async () => {
  for (const corrupt of [
    f => { f.github.graphql = async () => ({ repository: { refs: {
      nodes: [{ name: 'v1.2.9', target: { oid: f.base } }], totalCount: 2, pageInfo: { hasNextPage: false },
    } } }); },
    f => { f.git.getRef = async () => ({ data: { ref: 'refs/tags/v1.2.9', object: { type: 'commit' } } }); },
    f => { f.refs.set('v1.2.10', f.base); },
    f => { f.refs.set('v1.2.9007199254740992', f.base); },
    f => { f.github.rest.repos.compareCommitsWithBasehead = async () => ({ data: { base_commit: { sha: f.base }, merge_base_commit: { sha: f.base } } }); },
    f => { f.git.getRef = async () => { throw error(403); }; },
    f => { f.git.createRef = async () => { throw error(403); }; },
    f => { f.git.createRef = async () => { throw error(422); }; },
    f => { f.git.createTree = async () => ({ data: { sha: f.commits.get(f.base).tree.sha } }); },
  ]) {
    const f = fixture(), sha = f.merge(f.dir('src'));
    corrupt(f);
    const before = [...f.refs];
    await assert.rejects(f.release(sha), /tag|version|tree|commit|HTTP|v1\.2|ancestry/i);
    assert.deepEqual([...f.refs], before);
  }
});

test('a purported release with edits beyond the versions cannot stand in for tested code', async () => {
  const f = fixture();
  const first = f.merge(f.dir('src')), second = f.merge(f.dir('lib'));
  await f.release(second);
  const tagged = f.refs.get('v1.2.10');
  f.files(tagged).push(f.blob('extra', 'unverified'));
  await assert.rejects(f.release(first), /release|tree|commit/i);
  assert.equal(f.refs.get('v1.2.10'), tagged);
});

test('only a missing ref after creation retries verification, without another write', async () => {
  for (const [responses, delays, failure] of [
    [[404], [1000]], [[404, 404, 404, 404, 404], [1000, 2000, 4000, 8000], /404/],
    [[403], [], /403/], [['wrong'], [], /v1\.2\.10/],
  ]) {
    const f = fixture(), sha = f.merge(f.dir('src'));
    const get = f.git.getRef;
    f.git.getRef = async request => {
      if (request.ref !== 'tags/v1.2.10' || !responses.length) return get(request);
      const status = responses.shift();
      if (status === 'wrong') return { data: { ref: `refs/${request.ref}`, object: { type: 'commit', sha: f.base } } };
      throw error(status);
    };
    if (failure) await assert.rejects(f.release(sha), failure);
    else await f.release(sha);
    assert.deepEqual(f.log.filter(value => typeof value === 'number'), delays);
    assert.equal(f.refs.size, 2);
  }
});
