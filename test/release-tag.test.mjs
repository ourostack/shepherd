import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const base = 'c'.repeat(40);
const baseTree = 'd'.repeat(40);
const testedTree = 'e'.repeat(40);
const pr = {
  event_name: 'pull_request', ref: 'refs/pull/1/merge',
  event: { pull_request: { base: { sha: base }, head: { sha: 'f'.repeat(40) } } },
};
const ref = 'refs/tags/v1.2.3';

function jobBody(job) {
  const body = ci.split(`\n  ${job}:\n`)[1]?.split(/\n  \w+:\n/)[0];
  assert.ok(body, `CI is missing the ${job} job`);
  return body;
}

// Exercise the workflow's actual conditions and first step, before any checkout.
async function run(job, event, needs, git, repos, env = {}, calls = []) {
  const body = jobBody(job);
  const step = body.split('\n      - ')[1];
  const condition = body.match(/^    if: (.+)$/m)?.[1] ?? step.match(/^        if: (.+)$/m)?.[1];
  if (condition && !runInNewContext(condition, { github: event, needs })) return;
  assert.match(step, /^        uses: actions\/github-script@[a-f0-9]{40}\b/m);
  const script = step.split('          script: |\n')[1];
  assert.ok(script, `${job} must run the release check before checkout`);
  const outputs = {};
  await runInNewContext(`(async () => {${script}})()`, {
    Buffer, process: { env },
    setTimeout(resolve, ms) { calls.push(ms); resolve(); },
    context: { repo: { owner: 'org', repo: 'tool' }, sha: event.sha, eventName: event.event_name, payload: event.event },
    github: { rest: { git, repos } },
    core: { info() {}, setOutput(key, value) { outputs[key] = value; } },
  });
  return outputs;
}

async function release({ version = '1.2.3', refs = new Map(), event = {}, result = 'success', create, read, changed, getTree, getTag, calls } = {}) {
  const trigger = { event_name: 'push', ref: 'refs/heads/main', sha, event: { deleted: false, before: base }, ...event };
  const repos = {
    async getContent(request) {
      assert.equal(request.ref, trigger.sha);
      assert.equal(request.path, 'package.json');
      return { data: { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify({ version })).toString('base64') } };
    },
  };
  const git = {
    getTag,
    async getRef(request) {
      const name = `refs/${request.ref}`;
      if (read) return read(name);
      if (!refs.has(name)) throw Object.assign(new Error('missing'), { status: 404 });
      const target = refs.get(name);
      return { data: { ref: name, object: typeof target === 'string' ? { type: 'commit', sha: target } : target } };
    },
    async getCommit({ commit_sha }) {
      assert.ok([base, trigger.sha].includes(commit_sha), 'compare the event base with the tested commit');
      return { data: { sha: commit_sha, tree: { sha: commit_sha === base ? baseTree : testedTree } } };
    },
    getTree: getTree ?? (async ({ tree_sha }) => {
      assert.ok([baseTree, testedTree].includes(tree_sha));
      const tree = ['bin', 'src', 'lib', 'upstream-sources.lock.json'].map((path, i) => ({
        path, sha: (path === changed && tree_sha === testedTree ? '9' : String(i + 1)).repeat(40),
      }));
      return { data: { sha: tree_sha, truncated: false, tree } };
    }),
  };
  const outputs = await run('test', trigger, {}, git, repos);
  const needs = { test: { result, outputs: outputs ?? {} } };
  const createRef = create ?? (async (request) => {
    assert.equal(refs.has(request.ref), false, 'attempted to create an existing tag');
    refs.set(request.ref, request.sha);
  });
  return run('tag', trigger, needs, { ...git, createRef }, {}, { TAG: outputs?.tag }, calls);
}

test('the required test job runs the guard itself and cannot skip or ignore a failure', async () => {
  const required = jobBody('test');
  assert.match(ci, /^  pull_request:$/m);
  assert.doesNotMatch(required, /^    (?:name|needs|if):|^ +continue-on-error:/m);
  const repos = { async getContent() { throw new Error('cannot read package.json'); } };
  await assert.rejects(run('test', { ...pr, sha }, {}, {}, repos), /cannot read package\.json/);
});

for (const [name, event] of [['pull request', pr], ['main push', {}]]) {
  test(`${name}: shipped changes need a bump when the version is already tagged`, async () => {
    const refs = new Map([[ref, other]]);
    for (const changed of ['src', 'bin', 'lib']) {
      await assert.rejects(release({ refs, event, changed }), /v1\.2\.3.*bump.*package\.json/i);
    }
    await release({ refs, event, changed: 'upstream-sources.lock.json' });
    assert.deepEqual([...refs], [[ref, other]]);
  });
}

test('a fresh version passes on the pull request but another merge can take its tag before the push', async () => {
  const refs = new Map();
  await release({ refs, event: pr, changed: 'src' });
  assert.equal(refs.size, 0);
  refs.set(ref, other);
  await assert.rejects(release({ refs, changed: 'src' }), /v1\.2\.3.*bump.*package\.json/i);
  assert.equal(refs.get(ref), other);
});

test('incomplete change evidence cannot turn a tagged version green', async () => {
  const refs = new Map([[ref, other]]);
  const getTree = async ({ tree_sha }) => ({ data: { sha: tree_sha, truncated: true, tree: [] } });
  await assert.rejects(release({ refs, getTree }), /tree/i);
  const missing = () => { throw Object.assign(new Error('missing tree'), { status: 404 }); };
  await assert.rejects(release({ refs, event: pr, getTree: missing }), /missing tree/);
  await assert.rejects(release({ refs, event: { event: { before: '0'.repeat(40) } } }), /base|before/i);
});

test('a rerun can keep an annotated tag only at the same tested commit when code changed', async () => {
  const read = async () => ({ data: { ref, object: { type: 'tag', sha: other } } });
  const getTag = async ({ tag_sha }) => {
    assert.equal(tag_sha, other);
    return { data: { object: { type: 'commit', sha } } };
  };
  await release({ read, getTag, changed: 'src' });
  await assert.rejects(release({ read, getTag, event: { sha: other }, changed: 'src' }), /bump/i);
});

test('a green main push adds the new version to the tags deploy sees, once and at the tested commit', async () => {
  assert.match(ci, /^  push:\n    branches: \[main\]$/m);
  const previous = ['refs/tags/v1.2.2', other];
  const refs = new Map([previous]);
  await release({ refs, changed: 'src' });
  assert.deepEqual([...refs], [previous, [ref, sha]]);
  await release({ refs, changed: 'src' });
  await release({ refs, event: { sha: other } });
  assert.deepEqual([...refs], [previous, [ref, sha]]);
});

test('a late run uses its own version and commit without touching the newer release', async () => {
  const newer = [`${ref}0`, other];
  const refs = new Map([newer]);
  await release({ refs });
  assert.deepEqual([...refs], [newer, [ref, sha]]);
});

test('only the isolated tag job can write, after the required test job passes', () => {
  const [checks, writer] = ci.split('\n  tag:\n');
  assert.match(checks, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(checks, /: write\b/);
  assert.match(checks, /tag: \${{ steps\.release\.outputs\.tag }}/);
  assert.match(checks, /id: release\b/);
  assert.match(writer, /^    needs: test$/m);
  assert.match(writer, /permissions:\n      contents: write/);
  assert.match(writer, /TAG: \${{ needs\.test\.outputs\.tag }}/);
  assert.doesNotMatch(writer, /checkout|run:|uses: (?!actions\/github-script@[a-f0-9]{40})/);
});

test('pull requests, other branches, deletions and unsuccessful tests never start the writer', async () => {
  for (const event of [pr, { ref: 'refs/heads/topic' }, { event: { deleted: true } }]) {
    assert.equal(await release({ event }), undefined);
  }
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(await release({ result }), undefined);
  }
});

test('only stable, canonical, numeric package versions can become deployable', async () => {
  for (const version of [null, 123, ['1.2.3'], 'v1.2.3', '1.2', '1.02.3', '1.2.3-rc.1', '1.2.3+build', '1.2.3\n', '1.2.9007199254740992']) {
    await assert.rejects(release({ version }), /package\.json/);
  }
});

test('a concurrent create counts only when the remote tag resolves to this commit', async () => {
  for (const [status, winner, annotated] of [[409, sha], [422, sha], [422, other], [409, sha, true], [422, other, true]]) {
    const refs = new Map();
    const target = annotated ? { type: 'tag', sha: base } : winner;
    const create = async () => {
      refs.set(ref, target);
      throw Object.assign(new Error('conflict'), { status });
    };
    const getTag = async ({ tag_sha }) => {
      assert.equal(tag_sha, base);
      return { data: { object: { type: 'commit', sha: winner } } };
    };
    if (winner === sha) await release({ refs, create, getTag });
    else await assert.rejects(release({ refs, create, getTag }), /v1\.2\.3.*bump.*package\.json/i);
    assert.equal(refs.get(ref), target);
  }
});

test('an unreadable ref, denied create or missing tag after a write fails CI', async () => {
  const denied = () => { throw Object.assign(new Error('denied'), { status: 403 }); };
  await assert.rejects(release({ read: denied }), /denied/);
  await assert.rejects(release({ create: denied }), /denied/);
  await assert.rejects(release({ create: async () => {} }), /v1\.2\.3.*missing/);
  const refused = () => { throw Object.assign(new Error('validation failed'), { status: 422 }); };
  await assert.rejects(release({ create: refused }), /validation failed.*missing/);
});

function verifyAfterCreate(responses, conflict) {
  const calls = [];
  const reads = [404, ...responses]; // The release guard sees an available version.
  const result = release({
    calls,
    async create() {
      calls.push('create');
      if (conflict) throw Object.assign(new Error('conflict'), { status: conflict });
    },
    read(name) {
      assert.equal(name, ref);
      calls.push('read');
      const response = reads.shift();
      if (typeof response === 'number') throw Object.assign(new Error(`HTTP ${response}`), { status: response });
      return { data: { ref, object: { type: 'commit', sha: response } } };
    },
  });
  return { result, calls };
}

test('a new tag missing on the first verification read can become visible without another write', async () => {
  const { result, calls } = verifyAfterCreate([404, sha]);
  await result;
  assert.deepEqual(calls, ['read', 'create', 'read', 1000, 'read']);
});

test('a new tag still missing after four retries fails verification', async () => {
  const { result, calls } = verifyAfterCreate([404, 404, 404, 404, 404]);
  await assert.rejects(result, /Could not verify tags\/v1\.2\.3.*HTTP 404/);
  assert.deepEqual(calls, ['read', 'create', 'read', 1000, 'read', 2000, 'read', 4000, 'read', 8000, 'read']);
});

test('verification stops immediately on a wrong commit, a denied read or a missing ref after a conflict', async () => {
  for (const [response, error, conflict] of [
    [other, /bump/i], [403, /HTTP 403/], [404, /409.*HTTP 404/, 409], [404, /422.*HTTP 404/, 422],
  ]) {
    const { result, calls } = verifyAfterCreate([response, sha], conflict);
    await assert.rejects(result, error);
    assert.deepEqual(calls, ['read', 'create', 'read']);
  }
});
