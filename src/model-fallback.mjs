import fs from 'node:fs';
import path from 'node:path';
import { ask, createFile } from './operate.mjs';
import { sendError } from './socket.mjs';
import { readJson, writeJson } from './store.mjs';

const live = `SELECT DISTINCT s.id, s.model, s.reasoning_effort, s.context_tier
  FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
  WHERE s.archived_at IS NULL AND w.archived_at IS NULL AND s.model IS NOT NULL`;
const sessionQuery = (id) => `${live} AND s.id = '${id.replaceAll("'", "''")}'`;

function fallbackModel(file) {
  let config = {};
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`cannot read ${file}: ${e.message}`);
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${file} must contain a JSON object`);
  return Object.hasOwn(config, 'model_fallback') ? config.model_fallback : 'gpt-6.3-astra';
}

async function request(d, message, success) {
  const result = await ask(d, message, (r, id) => {
    if (r.request_id && r.request_id !== id) return 'ignore';
    if (message.type === 'probe_session_liveness' && r.request_id !== id) return 'ignore';
    if (message.session_id && r.session_id !== message.session_id && (r.session_id || !r.request_id)) return 'ignore';
    if (!success.includes(r.type)) return 'ignore';
    if (r.type === 'session_model_change_rejected') return 'ok';
    return r.error || r.ok === false || r.success === false ? 'fail' : 'ok';
  }, 10000);
  if (!result.ok) {
    const error = new Error(`${message.type}: ${sendError(result.frame) || result.error}`);
    // No reply in time, or a socket that failed: the session's state is unknown, not refused.
    error.unanswered = !result.frame || result.frame.type === 'socket_error';
    throw error;
  }
  return result.frame;
}

async function catalogue(d) {
  const reply = await request(d, { type: 'list_models' }, ['models', 'model_list', 'models_list', 'list_models_result', 'models_result']);
  const ids = Array.isArray(reply.models) && reply.models.map((m) => typeof m === 'string' ? m : m?.id);
  if (!ids?.length || ids.some((id) => typeof id !== 'string' || !id.trim()) || reply.partial || reply.has_more || reply.next_cursor) {
    throw new Error('list_models returned an empty or incomplete model list');
  }
  return new Map(ids.map((id) => [id.trim().toLowerCase(), id]));
}

const selectedModel = (row) => row?.model?.trim().toLowerCase();

function missing(row, available) {
  const selected = selectedModel(row);
  return selected && selected !== 'auto' && !available.has(selected);
}

async function move(d, row, available, log) {
  const session_id = row.id;
  const model = fallbackModel(d.createConfigFile ?? createFile());
  if (typeof model !== 'string' || available.get(model.toLowerCase()) !== model || /^auto$|sonnet/i.test(model)) {
    throw new Error(`model_fallback "${model}" is blocked or unavailable; choose an available non-Auto, non-Sonnet model in create.json`);
  }
  const query = sessionQuery(session_id);
  for (const retry of [false, true]) {
    const [current] = await d.sql(query);
    if (!current) throw new Error('session is no longer active');
    if (!missing(current, available)) return;
    if (current.model !== row.model) throw new Error('model changed during fallback; check the session before retrying');
    const context_tier = retry ? 'long_context' : current.context_tier;
    const reply = await request(d, {
      type: 'set_session_model', session_id, model, reasoning_effort: current.reasoning_effort, context_tier,
    }, ['session_model_result', 'remote_session_model_result', 'session_model_change_rejected']);
    if (reply.type !== 'session_model_change_rejected') {
      if (reply.model !== model) throw new Error(`app reported ${reply.model || 'no model'} instead of ${model}`);
      log(`model fallback: ${session_id} moved from ${row.model} to ${model}${context_tier ? ` (${context_tier})` : ''}`);
      return;
    }
    const reason = reply.warning?.message || reply.warning || sendError(reply) || 'model change rejected';
    if (context_tier === 'long_context' || !/context (window|limit|length)|long_context|too (large|long)|exceed.*token|larger than/i.test(reason)) throw new Error(reason);
  }
}

// A send is the last chance to repair a session deferred by the watch. A failed
// lookup is not evidence of retirement; only a known missing model gates delivery.
export async function prepareSend(d, id) {
  if (!d.sql) return null;
  const log = d.log ?? console.error;
  let row, available;
  try {
    [row] = await d.sql(sessionQuery(id));
    const selected = selectedModel(row);
    if (row?.id !== id || !selected || selected === 'auto') return null;
    available = await catalogue(d);
  } catch (e) {
    if (e.code !== 'no-database') log(`model fallback check skipped for ${id}: ${e.message}`);
    return null;
  }
  if (!missing(row, available)) return null;
  try {
    await move(d, row, available, log);
    return null;
  } catch (e) {
    return `not sent: model fallback for ${id}: ${e.message} (check: shepherd session ${id})`;
  }
}

export async function recoverModels(d, log, quiet) {
  const file = path.join(d.state, 'model-fallback.json');
  const failures = [];
  const deferred = [];
  const unanswered = [];
  try {
    const available = await catalogue(d);
    for (const row of await d.sql(live)) {
      if (!missing(row, available)) continue;
      try {
        const probe = await request(d, { type: 'probe_session_liveness', session_id: row.id }, ['session_liveness_result']);
        if (probe.status === 'idle_without_runtime' || probe.status === 'unavailable') {
          deferred.push(row.id);
          continue;
        }
        if (probe.status !== 'responsive') throw new Error(`runtime is not responsive: ${probe.status ?? 'unknown'}`);
        await move(d, row, available, log);
      } catch (e) {
        if (e.unanswered) {
          deferred.push(row.id);
          unanswered.push(row.id);
          continue;
        }
        failures.push({ id: row.id, model: row.model, reason: e.message });
        log(`model fallback: ${row.id} (${row.model}): ${e.message}`);
      }
    }
  } catch (e) {
    if (!quiet) log(`model fallback skipped: ${e.message}`);
    // An unavailable catalogue doesn't prove previously broken sessions recovered.
    writeJson(file, { failures: [], ...readJson(file, {}), error: e.message }, { strict: true });
    return;
  }
  writeJson(file, { failures, deferred, unanswered }, { strict: true });
}
