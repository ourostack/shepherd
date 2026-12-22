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
  execFile(file, argv, { cwd, timeout: 120000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') }));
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

export async function checkLanded(row, d) {
  const raw = d.landDeps ?? landDeps();
  let ld = raw;
  if (row.kind === 'chat') return { outcome: 'clean', why: 'a chat has no working folder' };
  const cwd = folderOf(row);
  if (!cwd) return hold('no working folder is recorded for it, so its work cannot be checked');
  if (!ld.exists(cwd)) return hold(`its working folder ${cwd} is gone, so its work cannot be checked`);
  const inside = await ld.git(cwd, ['rev-parse', '--is-inside-work-tree']);
  if (inside.code !== 0) return hold(`${cwd} is not a git working folder`);
  const account = accountFor(out(await ld.git(cwd, ['remote', 'get-url', 'origin'])));
  ld = { ...raw, git: (c, a) => raw.git(c, a, account), gh: (c, a) => raw.gh(c, a, account) };
  if ((await ld.git(cwd, ['fetch', '-q', 'origin'])).code !== 0) return hold('git could not fetch origin, so what is on main cannot be confirmed');
  const head = await ld.git(cwd, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = out(head);
  const sha = out(await ld.git(cwd, ['rev-parse', 'HEAD']));
  const status = await ld.git(cwd, ['status', '--porcelain']);
  if (status.code !== 0) return hold('git could not check for uncommitted changes');
  const dirty = out(status).length > 0;
  // Stashes are shared by every worktree of a repository; one made on this branch, or on a detached HEAD, may be this work.
  const stashes = await ld.git(cwd, ['stash', 'list', '--format=%gs']);
  if (stashes.code !== 0) return hold('git could not list its stashes');
  const stashedOn = out(stashes).split('\n').filter(Boolean).map((l) => /^(?:WIP on|On) ([^:]+):/.exec(l)?.[1]);
  if (stashedOn.some((b) => b === undefined || b === branch || b === '(no branch)')) return hold(`a stash may hold its work: apply or drop it, then retire`);
  if (!branch) {
    // A detached HEAD loses nothing when the tree is clean and some branch on origin already contains the commit.
    const on = dirty ? '' : out(await ld.git(cwd, ['branch', '-r', '--contains', 'HEAD']));
    if (!dirty && on) return { outcome: 'clean', why: 'its detached HEAD is already on origin' };
    return hold('its working folder is on a detached HEAD');
  }
  const def = out(await ld.git(cwd, ['symbolic-ref', '--short', '-q', 'refs/remotes/origin/HEAD'])).replace(/^origin\//, '') || 'main';
  const count = async (range) => {
    const r = await ld.git(cwd, ['rev-list', '--count', range]);
    return r.code === 0 ? Number(out(r)) : null;
  };
  const ahead = await count(`origin/${def}..HEAD`);
  if (ahead === null) return hold(`origin/${def} is not known in its working folder`);
  const hasRemote = (await ld.git(cwd, ['rev-parse', '--verify', '-q', `origin/${branch}`])).code === 0;
  const unpushed = hasRemote ? await count(`origin/${branch}..HEAD`) : ahead;
  if (unpushed === null) return hold('git could not count its unpushed commits');
  const base = { cwd, branch, sha, def, dirty, unpushed, ahead, account };
  if (branch === def) {
    if (dirty || ahead > 0) return { ...base, ...hold(`it has ${dirty ? 'uncommitted changes' : ''}${dirty && ahead > 0 ? ' and ' : ''}${ahead > 0 ? `${ahead} unpushed commit(s)` : ''} on ${def} itself, which cannot be landed by a pull request`), onDefault: true };
    return { ...base, outcome: 'clean', why: `clean on ${def}` };
  }
  const listed = await ld.gh(cwd, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,state,url,headRefOid']);
  let prs;
  try { prs = JSON.parse(out(listed) || '[]'); } catch { prs = null; }
  if (listed.code !== 0 || !Array.isArray(prs)) return { ...base, ...hold('GitHub did not say whether the branch has a merged pull request') };
  const open = prs.find((p) => p.state === 'OPEN');
  if (!dirty && unpushed === 0) {
    if (ahead === 0) return { ...base, outcome: 'clean', why: `${branch} has nothing beyond ${def}` };
    if (prs.some((p) => p.state === 'MERGED' && p.headRefOid === sha)) return { ...base, outcome: 'clean', why: `${branch} is merged` };
    if (open) return { ...base, ...hold(`pull request #${open.number} is open and has not merged yet (${open.url})`), pr: open.url };
    if (prs.some((p) => p.state === 'CLOSED')) return { ...base, ...hold(`its branch ${branch} has a pull request that was closed without merging`) };
  }
  return { ...base, ...hold(`${[dirty && 'uncommitted changes', unpushed > 0 && `${unpushed} unpushed commit(s)`, !dirty && unpushed === 0 && 'a pushed branch with no merged pull request'].filter(Boolean).join(' and ')} on ${branch}: land it, then retire`), pr: open?.url };
}

// The gate in front of every archive: only a session whose work is on main goes. Returns null to go ahead, or the entry that
// says why it stays.
export async function landedGate(row, d) {
  let found;
  try { found = await (d.checkLanded ? d.checkLanded(row, d) : checkLanded(row, d)); } catch (e) { found = { outcome: 'hold', why: `its work could not be checked (${e.message})` }; }
  if (found.outcome === 'clean') return null;
  return { what: 'hold', id: row.id, name: row.name, reason: 'unlanded', done: false, why: found.why, pr: found.pr, ...(found.onDefault ? { onDefault: true } : {}) };
}
