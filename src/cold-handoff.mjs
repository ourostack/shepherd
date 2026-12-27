// Cold hand-off for an over-cap session: reads only its metadata, active automations, latest checkpoint, and recent history tail
// (never loading the full oversize events.jsonl), creates a fresh successor whose first message includes `Succeeds: <id>`,
// records lineage, and reversibly archives the predecessor so its old schedules stop reloading the giant log.
import fs from 'node:fs';
import path from 'node:path';
import { allSuccessions, liveSuccessorOf, readLineage, readSuccessions } from './handoff.mjs';
import { scheduleWarning } from './desk-schedules.mjs';
import { readTail } from './history.mjs';
import { holdNotice } from './hold.mjs';
import { mb, plain } from './notice.mjs';
import { create } from './operate.mjs';
import { permissionLimits, permissionRow, rowMatchesId, rowsWithArchivedMeta } from './rows.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { archiveRow, sessionsRoot, statePath, writeJson } from './store.mjs';
import { whereItLeftOff } from './size-watch.mjs';

const SAFE_ID = /^[A-Za-z0-9-]+$/;
const TAIL_SUMMARY_BYTES = 4 * 1024 * 1024;
const MAX_SNIPPETS = 6;
const MAX_SNIPPET_CHARS = 400;
const MAX_AUTOMATION_PROMPT_CHARS = 4000;

const str = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);

// "Coordinator (4)" -> "Coordinator (5)", "Coordinator" -> "Coordinator (2)".
export function nextSessionName(name) {
  const base = plain(name || 'Session', 80).trim() || 'Session';
  const match = /^(.*?)\s*\((\d+)\)$/.exec(base);
  if (match) return `${match[1].trim()} (${Number(match[2]) + 1})`;
  return `${base} (2)`;
}

// Newest markdown checkpoint in <copilotHome>/session-state/<id>/checkpoints/ (ignoring index.md).
export function latestCheckpoint(copilotHome, id) {
  if (!copilotHome || !SAFE_ID.test(String(id || ''))) return null;
  const dir = path.join(copilotHome, 'session-state', id, 'checkpoints');
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const files = names
    .filter((n) => n.endsWith('.md') && n !== 'index.md')
    .map((n) => {
      const full = path.join(dir, n);
      try { return { full, n, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
    })
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime || b.n.localeCompare(a.n));
  return files[0]?.full ?? null;
}

// Last few user/assistant messages from the tail of events.jsonl without reading the whole file.
export function tailSummary(historyPath, maxMessages = MAX_SNIPPETS) {
  if (!historyPath) return [];
  const lines = readTail(historyPath, TAIL_SUMMARY_BYTES);
  const out = [];
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || e.agentId !== undefined) continue;
    if (e.type !== 'user.message' && e.type !== 'assistant.message') continue;
    const content = str(e.data?.content);
    if (!content) continue;
    out.push({
      at: str(e.timestamp) ?? '',
      role: e.type === 'user.message' ? 'user' : 'assistant',
      text: content.replace(/\s+/g, ' ').slice(0, MAX_SNIPPET_CHARS),
    });
  }
  return out.slice(-maxMessages);
}

function predecessorPermission(sess) {
  if (sess.permission_mode != null) return sess.permission_mode === 'on' ? 'allow-all' : str(sess.permission_mode);
  if (sess.auto_approve === 1 || sess.auto_approve === true) return 'allow-all';
  if (sess.auto_approve === 0 || sess.auto_approve === false || sess.auto_approve === '0') return 'manual';
  return null;
}

// Read-only session, workspace, and active automation metadata from data.db, falling back to `row` when unavailable.
export async function predecessorMeta(d, id, row = null) {
  const fallback = {
    id,
    name: row?.name ?? row?.title ?? null,
    sessionType: row?.kind === 'chat' ? 'general_chat' : 'project',
    mode: row?.mode ?? 'autopilot',
    model: null,
    reasoningEffort: null,
    contextTier: null,
    agent: null,
    permissionMode: null,
    projectId: row?.projectId ?? null,
    workspaceType: row?.kind === 'chat' ? null : 'branch',
    branch: row?.branch ?? null,
    path: row?.path ?? null,
    projectRepo: row?.projectRepo ?? null,
    workspaceId: row?.workspaceId ?? null,
    automations: [],
  };
  if (!d?.sql || !SAFE_ID.test(String(id || ''))) return fallback;
  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  let sess = null;
  try {
    const res = await d.sql(
      `SELECT s.id, s.title, s.session_type, s.mode, s.model, s.reasoning_effort, s.context_tier, s.agent, s.permission_mode, s.auto_approve,
              w.id AS workspace_id, w.project_id, w.workspace_type, w.branch, w.name AS workspace_name
       FROM sessions s
       LEFT JOIN workspace_session_aliases a ON a.session_id = s.id
       LEFT JOIN workspaces w ON w.id = COALESCE(a.workspace_id, (SELECT id FROM workspaces WHERE session_id = s.id LIMIT 1))
       WHERE s.id = ${q(id)} LIMIT 1`
    );
    if (Array.isArray(res) && res[0]) sess = res[0];
  } catch { /* test fake or older schema: use fallback */ }
  let automations = [];
  try {
    const res = await d.sql(
      `SELECT id, name, prompt, interval, every_minutes, cron_expression, schedule_hour, schedule_minute, schedule_day
       FROM session_automations
       WHERE session_id = ${q(id)} AND paused_at IS NULL`
    );
    if (Array.isArray(res)) {
      automations = res
        .filter((a) => str(a?.prompt))
        .map((a) => ({
          name: str(a.name),
          prompt: String(a.prompt).slice(0, MAX_AUTOMATION_PROMPT_CHARS),
          interval: str(a.interval),
          everyMinutes: Number.isFinite(Number(a.every_minutes)) ? Number(a.every_minutes) : null,
          cronExpression: str(a.cron_expression),
        }));
    }
  } catch { /* no automations table or fake sql */ }
  if (!sess) return { ...fallback, automations };
  return {
    id,
    name: str(sess.title) ?? str(sess.workspace_name) ?? fallback.name,
    sessionType: str(sess.session_type) ?? fallback.sessionType,
    mode: str(sess.mode) ?? fallback.mode,
    model: str(sess.model),
    reasoningEffort: str(sess.reasoning_effort),
    contextTier: str(sess.context_tier),
    agent: str(sess.agent),
    permissionMode: predecessorPermission(sess),
    projectId: str(sess.project_id) ?? fallback.projectId,
    workspaceType: str(sess.workspace_type) ?? fallback.workspaceType,
    branch: str(sess.branch) ?? fallback.branch,
    path: fallback.path,
    projectRepo: fallback.projectRepo,
    workspaceId: str(sess.workspace_id) ?? fallback.workspaceId,
    automations,
  };
}

function formatSchedule(a) {
  if (a.cronExpression) return `cron \`${a.cronExpression}\``;
  if (a.interval === 'minutes' && a.everyMinutes) return `every ${a.everyMinutes} minutes`;
  if (a.interval) return `interval \`${a.interval}\`${a.everyMinutes ? ` (${a.everyMinutes} min)` : ''}`;
  return 'scheduled';
}

export function coldHandoffPrompt({ id, name, nextName, bytes, where, checkpointPath, recent = [], automations = [], why = null, previousPath = null, hold = null }) {
  const lines = [
    `${hold ? holdNotice(hold, { automatic: true }) : ''}Succeeds: ${id}`,
    '',
    `You are "${nextName}", the automatic successor to "${plain(name || id, 80)}" (\`${id}\`).`,
    `Its history reached ${mb(bytes || MAX_HISTORY_BYTES)} (over the ${mb(MAX_HISTORY_BYTES)} resume cap)${why ? ` during ${why}` : ''}, so Shepherd rotated it to this fresh session without reloading the oversize log.`,
    '',
  ];
  if (hold) {
    if (where && where !== 'unknown') lines.push(`- Status: ${where}`);
    lines.push('Carry on from the card, issue or pull request, not the old session, its checkpoint folder or its log. If you need more context, ask the owner.',
      'The `Succeeds:` line routes messages and wakes to you. The hold does not stop Shepherd from archiving the old session after your first turn if retirement checks pass.');
    if (automations.length) {
      lines.push('', 'The hand-off does not move these automations. Check with the owner before scheduling them here so they do not run twice:');
      for (const a of automations) lines.push(`- ${plain(a.name || 'Automation', 80)} (${formatSchedule(a)})`);
    }
    return lines.join('\n');
  }
  lines.push('### Where it left off (do NOT read the full oversize events.jsonl)', `- Status: ${where}`);
  if (previousPath) lines.push(`- Previous workspace path: \`${previousPath}\``);
  if (checkpointPath) lines.push(`- Read its latest checkpoint first: \`${checkpointPath}\``);
  if (recent.length) {
    lines.push('', '### Recent tail activity');
    for (const item of recent) lines.push(`- ${item.at ? `[${item.at}] ` : ''}${item.role}: ${item.text}`);
  }
  if (automations.length) {
    lines.push('', '### Recreate active session automations');
    lines.push('The old session is being archived so its schedules do not reload the oversize log. Recreate these with `save_session_automation` (updating any self session-id references to your own id while honoring references to the predecessor during transition):');
    for (const a of automations) {
      lines.push(`- **${a.name || 'Automation'}** (${formatSchedule(a)}):`);
      lines.push(a.prompt.split('\n').map((l) => `  > ${l}`).join('\n'));
    }
  }
  lines.push('', 'Pick up the open work cleanly from the checkpoint and recent tail above. The `Succeeds:` line alone does not transfer Desk schedules.');
  return lines.join('\n');
}

function recordHandoffLineage(d, predecessorId, successorId) {
  if (!d?.state) return;
  const at = new Date(d.now()).toISOString();
  const lineage = readLineage(d);
  lineage[successorId] = { predecessor: predecessorId, at };
  writeJson(statePath(d, 'lineage'), { sessions: lineage });
  const successions = readSuccessions(d);
  successions[successorId] = { predecessor: predecessorId, marker: 'structured', offset: 0, at };
  writeJson(statePath(d, 'successions'), { sessions: successions });
}

// Hands off an oversize session to a fresh `Succeeds:` successor without loading its full log.
// Idempotent: if a live successor already exists, returns it without creating a duplicate.
export async function coldHandoff(d, id, { row = null, why = null, name = null, bytes = null, archive = true, listed = null, hold = null, createSession = create, archivePredecessor = archiveRow } = {}) {
  if (!SAFE_ID.test(String(id || ''))) return { ok: false, error: `invalid session id: ${id}` };
  // The size watch's inventory is not evidence of current sidebar permissions.
  let roster;
  try { roster = await rowsWithArchivedMeta(d); } catch (e) {
    return { ok: false, predecessor_id: id, error: `Cannot check the session's sidebar restrictions: ${e.message}` };
  }
  const current = permissionRow(roster.live, id);
  const liveRows = listed ?? roster.live;
  const candidates = listed?.filter((r) => rowMatchesId(r, id) || rowMatchesId(r, current?.id, { exactOnly: true })) ?? [];
  const targetRow = row ?? candidates[0] ?? current;
  if (!current || targetRow.id !== current.id || candidates.length > 1 || candidates.some((r) => r.id !== current.id)) {
    return { ok: false, predecessor_id: id, error: 'Cannot verify one matching session in a complete sidebar. Check the original session before handing it off.' };
  }
  const sessionId = current.id;
  const destinations = [...roster.live, ...roster.archived];
  const checkSchedules = () => scheduleWarning(d, targetRow, destinations);
  const warning = await checkSchedules();
  if (warning) return { ok: false, predecessor_id: sessionId, archived: false, ...warning };
  // Guard against creating a second successor when one is already live.
  if (liveRows) {
    const liveIds = liveRows.map((r) => r.id);
    const successions = allSuccessions(d, liveIds, { write: false });
    const existing = liveSuccessorOf(sessionId, liveIds, successions);
    if (existing) {
      const heir = liveRows.find((r) => r.id === existing);
      return { ok: true, alreadyHandedOff: true, predecessor_id: sessionId, successor_id: existing, name: heir?.name ?? null, archived: false };
    }
  }

  const meta = await predecessorMeta(d, sessionId, targetRow);
  const limits = permissionLimits(meta, current, candidates[0], row);
  const permissionMode = limits.permissionMode ?? meta.permissionMode;
  if (!meta.permissionMode || limits.readOnly || !['manual', 'allow-all'].includes(permissionMode)) {
    const reason = limits.readOnly || permissionMode === 'read-only' ? 'the session is read-only or has a restricted mode'
      : !meta.permissionMode ? 'the saved permission is unavailable' : 'the permission mode is not supported';
    return { ok: false, predecessor_id: sessionId, error: `Cannot preserve permissions in a successor: ${reason}. Check the original session before handing it off.` };
  }
  const oldName = name ?? meta.name ?? sessionId;
  const nextName = nextSessionName(oldName);
  const sizeBytes = bytes ?? d.historySize?.(sessionId) ?? 0;
  const checkpointPath = hold ? null : latestCheckpoint(d.copilotHome, sessionId);
  const recent = !hold && d.historyPath ? tailSummary(d.historyPath(sessionId)) : [];
  const where = !hold && d.historyPath ? whereItLeftOff({ id: sessionId, branch: meta.branch, projectRepo: meta.projectRepo }, d) : (meta.branch ? `branch ${meta.branch}` : 'unknown');
  const prompt = coldHandoffPrompt({
    id: sessionId,
    name: oldName,
    nextName,
    bytes: sizeBytes,
    where,
    checkpointPath,
    recent,
    automations: meta.automations,
    why,
    hold,
    previousPath: meta.workspaceType === 'worktree' ? meta.path : null,
  });

  const isChat = meta.sessionType === 'general_chat' || !meta.projectId;
  const createArgs = {
    ...(isChat ? { session_kind: 'chat' } : {
      project_id: meta.projectId,
      workspace_type: meta.workspaceType === 'branch' ? 'branch' : 'worktree',
      ...(meta.workspaceType === 'branch' && meta.branch ? { branch_name: meta.branch } : {}),
    }),
    name: nextName,
    as_user: true,
    // Continuing an existing job must not rewrite its model to a new-session preference.
    allow_blocked_model: Boolean(meta.model),
    kickoff: {
      prompt,
      mode: meta.mode || 'autopilot',
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.agent ? { agent: meta.agent } : {}),
      ...(meta.reasoningEffort ? { reasoning_effort: meta.reasoningEffort } : {}),
      ...(meta.contextTier ? { context_tier: meta.contextTier } : {}),
      permission_mode: permissionMode,
    },
  };

  let created, blocked;
  const pending = await checkSchedules();
  if (pending) return { ok: false, predecessor_id: sessionId, archived: false, ...pending };
  // Creating a workspace, configuring a session and sending its kickoff are separate writes.
  // An owner can add a schedule while any of those sockets is opening.
  const watched = { ...d, exchange: async (frames, { beforeSend: allow, ...options } = {}) => {
    const beforeSend = async () => {
      blocked ??= await checkSchedules();
      if (blocked) return false;
      return allow?.() ?? true;
    };
    if (d.exchange.supportsBeforeSend) return d.exchange(frames, { ...options, beforeSend });
    return await beforeSend() ? d.exchange(frames, options) : [];
  } };
  watched.exchange.supportsBeforeSend = true;
  try {
    created = await createSession(watched, createArgs);
  } catch (e) {
    created = { ok: false, error: e?.message || String(e) };
  }
  if (blocked) {
    const partial = created?.session_id ?? created?.workspace_id;
    const note = partial ? ` The app already created ${partial}. Check shepherd sessions before retrying; do not create a duplicate.` : '';
    return { ok: false, predecessor_id: sessionId, archived: false, ...blocked, error: blocked.error + note };
  }
  if (!created?.ok || !created?.session_id) {
    return { ok: false, predecessor_id: sessionId, successor_id: created?.session_id ?? null, error: created?.error || 'could not create successor session' };
  }

  recordHandoffLineage(d, sessionId, created.session_id);

  let archived = false;
  let added = await checkSchedules();
  if (archive && !added) {
    const archiveTarget = targetRow ?? {
      id: sessionId,
      name: oldName,
      kind: isChat ? 'chat' : 'session',
      workspaceId: meta.workspaceId,
      remote: false,
    };
    const note = `handed off to "${nextName}" (${created.session_id.slice(0, 8)}); ${mb(sizeBytes)}; ${where}`;
    try {
      archived = (await archivePredecessor(d, archiveTarget, 'oversize-handoff', note, null, null, warning => { added = warning; })) === true;
    } catch {
      archived = false;
    }
  }

  return {
    ok: true,
    alreadyHandedOff: false,
    predecessor_id: sessionId,
    successor_id: created.session_id,
    name: nextName,
    archived,
    ...(added ? { desk_schedules: added.desk_schedules, ...(added.unchecked ? { unchecked: added.unchecked } : {}), note: added.error } : {}),
    checkpoint: checkpointPath,
    automations: meta.automations.length,
  };
}

// Re-export sessionsRoot check helper for callers inspecting oversize directories.
export const hasSessionState = (d, id) => Boolean(d?.copilotHome && SAFE_ID.test(String(id || '')) && fs.existsSync(path.join(sessionsRoot(d), id)));
