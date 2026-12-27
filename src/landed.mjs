// Is a session's work on main? Retirement archives a session only when nothing in its working folder is lost by it. For a
// workspace session this inspects its folder: uncommitted changes, commits not pushed, and a branch with no merged pull request.
//
//   clean   nothing to lose: no changes, nothing unpushed, no stash on it, and the branch is merged (or adds nothing to main)
//   hold    anything else, or anything that cannot be read: not archived, and the reason says what to do
//
// It only reads. Shepherd never commits, pushes or opens a pull request for a session: unlanded work is held for its owner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileGroup as execFile } from './group-exec.mjs';

const run = (file, argv, cwd) => new Promise((res) => {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' };
  execFile(file, argv, { cwd, env, timeout: 120000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

// The app makes git use its own credential helper, which signs in as the personal account; a work organization's repository
// then answers "not found". `gh-work` (put on the PATH by the work overlay) runs git or gh as the work account. A repository
// is the work account's when its owner is a work organization or a work (EMU) user.
export const WORK_OWNER = /^(gim-home|teams-microsoft|shared-internal-tools)$|_microsoft$/i;
export const accountFor = (remoteUrl) => {
  const owner = /github\.com[:/]+(?:[^/@]*@)?([^/]+)\//i.exec(remoteUrl || '')?.[1] ?? /^https?:\/\/(?:[^/@]*@)?[^/]+\/([^/]+)\//i.exec(remoteUrl || '')?.[1];
  return owner && WORK_OWNER.test(owner) ? 'work' : 'personal';
};
const workShim = path.join(os.homedir(), '.local', 'bin', 'gh-work');
const as = (tool, account) => (account === 'work' && fs.existsSync(workShim) ? [workShim, tool === 'git' ? ['git'] : []] : [tool, []]);
export const landDeps = () => ({
  git: (cwd, args, account) => { const [bin, pre] = as('git', account); return run(bin, [...pre, ...args], cwd); },
  gh: (cwd, args, account) => { const [bin, pre] = as('gh', account); return run(bin, [...pre, ...args], cwd); },
  exists: (p) => fs.existsSync(p),
});

const folderOf = (row) => (row.path ? row.path.replace(/^~(?=\/|$)/, os.homedir()) : null);
const out = (r) => r.stdout.trim();
const hold = (why) => ({ outcome: 'hold', why });
const oid = (value) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);

async function checkout(row, cwd, ld) {
  const head = await ld.git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = out(head);
  if (head.code !== 0 || !branch || branch !== row.branch) return hold('git could not confirm the recorded branch is checked out');
  const commit = await ld.git(cwd, ['rev-parse', 'HEAD']);
  const sha = out(commit);
  if (commit.code !== 0 || !oid(sha)) return hold('git could not identify the commit in its working folder');
  const status = await ld.git(cwd, ['status', '--porcelain', '--untracked-files=all']);
  if (status.code !== 0) return hold('git could not check for uncommitted changes');
  const dirty = out(status).length > 0;
  // Stashes are shared by every worktree of a repository; one made on this branch, or on a detached HEAD, may be this work.
  const stashes = await ld.git(cwd, ['stash', 'list', '--format=%gs']);
  if (stashes.code !== 0) return hold('git could not list its stashes');
  const stashedOn = out(stashes).split('\n').filter(Boolean).map((l) => /^(?:WIP on|On) ([^:]+):/.exec(l)?.[1]);
  if (stashedOn.some((b) => b === undefined || b === branch || b === '(no branch)')) return hold(`a stash may hold its work: apply or drop it, then retire`);
  return { branch, sha, dirty };
}

export async function checkLanded(row, d) {
  const raw = d.landDeps ?? landDeps();
  if (row.kind === 'chat') return { outcome: 'clean', why: 'a chat has no working folder' };
  const cwd = folderOf(row);
  if (!cwd) return hold('no working folder is recorded for it, so its work cannot be checked');
  if (!raw.exists(cwd)) return hold(`its working folder ${cwd} is gone, so its work cannot be checked`);
  const inside = await raw.git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0 || out(inside) !== 'true') return hold(`${cwd} is not a git working folder`);
  const origin = await raw.git(cwd, ['remote', 'get-url', 'origin']);
  if (origin.code !== 0 || !out(origin)) return hold('git could not identify origin');
  const account = accountFor(out(origin));
  const ld = { git: (c, a) => raw.git(c, a, account), gh: (c, a) => raw.gh(c, a, account) };
  const initial = await checkout(row, cwd, ld);
  if (initial.outcome === 'hold') return initial;
  const { branch, sha, dirty } = initial;
  // Read the advertised tips without updating FETCH_HEAD, the index or any
  // tracking ref. Missing local objects mean we cannot prove ancestry.
  const advertised = await ld.git(cwd, ['ls-remote', '--symref', 'origin', 'HEAD', `refs/heads/${branch}`]);
  const lines = out(advertised).split('\n');
  const def = /^ref: refs\/heads\/([^\s]+)\tHEAD$/m.exec(out(advertised))?.[1];
  const tip = (ref) => lines.find((line) => line.endsWith(`\t${ref}`) && !line.startsWith('ref: '))?.split('\t')[0];
  const baseTip = tip('HEAD');
  const branchTip = tip(`refs/heads/${branch}`);
  if (advertised.code !== 0 || !def || !oid(baseTip) || (branchTip && !oid(branchTip))) return hold('git could not confirm the current branches on origin');
  const count = async (range) => {
    const r = await ld.git(cwd, ['rev-list', '--count', range]);
    return r.code === 0 && /^\d+$/.test(out(r)) ? Number(out(r)) : null;
  };
  const ahead = await count(`${baseTip}..${sha}`);
  if (ahead === null && branchTip) return hold(`origin/${def} is not known in its working folder`);
  const unpushed = branchTip ? await count(`${branchTip}..${sha}`) : ahead;
  if (branchTip && unpushed === null) return hold('git could not count its unpushed commits');
  const base = { cwd, branch, sha, def, dirty, unpushed, ahead, account };
  if (branch === def && (dirty || ahead > 0)) return { ...base, ...hold(`it has ${dirty ? 'uncommitted changes' : ''}${dirty && ahead > 0 ? ' and ' : ''}${ahead > 0 ? `${ahead} unpushed commit(s)` : ''} on ${def} itself, which cannot be landed by a pull request`), onDefault: true };
  const listed = await ld.gh(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,url,headRefOid,baseRefName']);
  let prs;
  try { prs = JSON.parse(out(listed)); } catch { prs = null; }
  if (listed.code !== 0 || !Array.isArray(prs) || prs.some((p) => !['OPEN', 'MERGED', 'CLOSED'].includes(p?.state))) return { ...base, ...hold('GitHub did not say whether the branch has a merged pull request') };
  const open = prs.find((p) => p.state === 'OPEN');
  if (open) return { ...base, ...hold(`pull request #${open.number} is open and has not merged yet (${open.url})`), pr: open.url };
  // A squash merge can delete the branch and leave its commits outside the
  // default branch's ancestry. Only a merge of this exact head proves it landed.
  const merged = prs.some((p) => p.state === 'MERGED' && p.headRefOid === sha && p.baseRefName === def);
  if (!dirty && (unpushed === 0 || (!branchTip && merged))) {
    if (ahead === 0 || merged) {
      const currentOrigin = await raw.git(cwd, ['remote', 'get-url', 'origin']);
      const current = await checkout(row, cwd, ld);
      if (current.outcome === 'hold') return current;
      if (currentOrigin.code !== 0 || out(currentOrigin) !== out(origin) || current.dirty || current.sha !== sha) return hold('its working folder changed during the pull request check');
      return { ...base, unpushed: 0, outcome: 'clean', why: merged ? `${branch} is merged` : `clean against ${def}` };
    }
    if (prs.some((p) => p.state === 'CLOSED')) return { ...base, ...hold(`its branch ${branch} has a pull request that was closed without merging`) };
  }
  if (ahead === null) return hold(`origin/${def} is not known in its working folder`);
  return { ...base, ...hold(`${[dirty && 'uncommitted changes', unpushed > 0 && `${unpushed} unpushed commit(s)`, !dirty && unpushed === 0 && 'a pushed branch with no merged pull request'].filter(Boolean).join(' and ')} on ${branch}: land it, then retire`) };
}

// The gate in front of every archive: only a session whose work is on main goes. Returns null to go ahead, or the entry that
// says why it stays.
export async function landedGate(row, d) {
  let found;
  try { found = await (d.checkLanded ? d.checkLanded(row, d) : checkLanded(row, d)); } catch (e) { found = { outcome: 'hold', why: `its work could not be checked (${e.message})` }; }
  if (found?.outcome === 'clean') return null;
  if (!found?.why) found = hold('its work could not be verified');
  return { what: 'hold', id: row.id, name: row.name, reason: 'unlanded', done: false, why: found.why, pr: found.pr, ...(found.onDefault ? { onDefault: true } : {}) };
}
