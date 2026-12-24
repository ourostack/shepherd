import './setup.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const ref = 'refs/tags/v1.2.3';

// Run the workflow's own job conditions (simple comparisons) and GitHub Script bodies.
async function run(job, event, needs, git, repos, env = {}) {
  const body = ci.split(`\n  ${job}:\n`)[1]?.split(/\n  \w+:\n/)[0];
  assert.ok(body, `CI is missing the ${job} job`);
  const condition = body.match(/^    if: (.+)$/m)[1];
  if (!runInNewContext(condition, { github: event, needs })) return;
  const script = body.match(/^          script: \|\n((?:            .*\n|\n)+)/m)[1];
  const outputs = {};
  await runInNewContext(`(async () => {${script}})()`, {
    Buffer, process: { env }, context: { repo: { owner: 'org', repo: 'tool' }, sha: event.sha },
    github: { rest: { git, repos } },
    core: { info() {}, setOutput(key, value) { outputs[key] = value; } },
  });
  return outputs;
}

async function release({ version = '1.2.3', refs = new Map(), event = {}, result = 'success', create, read } = {}) {
  const push = { event_name: 'push', ref: 'refs/heads/main', sha, event: { deleted: false }, ...event };
  const repos = {
    async getContent(request) {
      assert.equal(request.ref, push.sha);
      assert.equal(request.path, 'package.json');
      return { data: { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify({ version })).toString('base64') } };
    },
  };
  const git = {
    async getRef(request) {
      const name = `refs/${request.ref}`;
      if (read) return read(name);
      if (!refs.has(name)) throw Object.assign(new Error('missing'), { status: 404 });
      return { data: { ref: name, object: { sha: refs.get(name) } } };
    },
  };
  const outputs = await run('version', push, {}, git, repos);
  const needs = { test: { result }, version: { result: outputs ? 'success' : 'skipped', outputs: outputs ?? {} } };
  const createRef = create ?? (async (request) => {
    assert.equal(refs.has(request.ref), false, 'attempted to create an existing tag');
    refs.set(request.ref, request.sha);
  });
  return run('tag', push, needs, { ...git, createRef }, {}, { TAG: outputs?.tag });
}

test('a green main push adds the new version to the tags deploy sees, once and at the tested commit', async () => {
  assert.match(ci, /^  push:\n    branches: \[main\]$/m);
  const previous = ['refs/tags/v1.2.2', other];
  const refs = new Map([previous]);
  await release({ refs });
  assert.deepEqual([...refs], [previous, [ref, sha]]);
  await release({ refs });
  await release({ refs, event: { sha: other } });
  assert.deepEqual([...refs], [previous, [ref, sha]]);
});

test('a late run uses its own version and commit without touching the newer release', async () => {
  const newer = [`${ref}0`, other];
  const refs = new Map([newer]);
  await release({ refs });
  assert.deepEqual([...refs], [newer, [ref, sha]]);
});

test('only the isolated tag job can write, after the test and read-only version jobs', () => {
  const [checks, writer] = ci.split('\n  tag:\n');
  assert.match(checks, /^permissions:\n  contents: read$/m);
  assert.doesNotMatch(checks, /: write\b/);
  assert.match(checks, /tag: \${{ steps\.release\.outputs\.tag }}/);
  assert.match(checks, /id: release\b/);
  assert.match(writer, /needs: \[test, version\]/);
  assert.match(writer, /permissions:\n      contents: write/);
  assert.match(writer, /TAG: \${{ needs\.version\.outputs\.tag }}/);
  assert.doesNotMatch(writer, /checkout|run:|uses: (?!actions\/github-script@[a-f0-9]{40})/);
});

test('pull requests, other branches, deletions and unsuccessful tests never start the writer', async () => {
  for (const event of [{ event_name: 'pull_request' }, { ref: 'refs/heads/topic' }, { event: { deleted: true } }]) {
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

test('a concurrent create counts only when the exact remote tag confirms this commit', async () => {
  for (const [status, winner] of [[409, sha], [422, sha], [422, other]]) {
    const refs = new Map();
    const create = async () => {
      refs.set(ref, winner);
      throw Object.assign(new Error('conflict'), { status });
    };
    if (winner === sha) await release({ refs, create });
    else await assert.rejects(release({ refs, create }), /v1\.2\.3/);
    assert.equal(refs.get(ref), winner);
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
