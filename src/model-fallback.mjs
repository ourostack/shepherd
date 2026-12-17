import fs from 'node:fs';
import path from 'node:path';
import { ask, createFile } from './operate.mjs';
import { MAX_HISTORY_BYTES } from './sessions.mjs';
import { sendError } from './socket.mjs';
import { readJson, writeJson } from './store.mjs';

const live = `SELECT DISTINCT s.id, s.model, s.reasoning_effort, s.context_tier
  FROM sessions s LEFT JOIN workspaces w ON w.session_id = s.id
  WHERE s.archived_at IS NULL AND w.archived_at IS NULL AND s.model IS NOT NULL`;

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
    if (message.session_id && r.session_id !== message.session_id && (r.session_id || !r.request_id)) return 'ignore';
    if (!success.includes(r.type)) return 'ignore';
    if (r.type === 'session_model_change_rejected') return 'ok';
    return r.error || r.ok === false || r.success === false ? 'fail' : 'ok';
  }, message.type === 'ensure_session_warmup' ? 60000 : 10000);
  if (!result.ok) throw new Error(sendError(result.frame) || result.error);
  return result.frame;
}

async function move(d, row, model, log) {
  const session_id = row.id;
  // Both the queue ahead of this session and its cold load can take minutes.
  const query = `${live} AND s.id = '${session_id.replaceAll("'", "''")}'`;
  if ((await d.sql(query))[0]?.model !== row.model) return;
  if (d.historySize(session_id) > MAX_HISTORY_BYTES) throw new Error('history exceeds the resume cap; hand off to a fresh session');
  await request(d, { type: 'ensure_session_warmup', session_id }, ['session_runtime_bound']);
  for (const retry of [false, true]) {
    const [current] = await d.sql(query);
    if (current?.model !== row.model) return;
    const context_tier = retry ? 'long_context' : current.context_tier;
    const reply = await request(d, {
      type: 'set_session_model', session_id, model, reasoning_effort: current.reasoning_effort, context_tier,
    }, ['session_model_result', 'remote_session_model_result', 'session_model_change_rejected']);
    if (reply.type !== 'session_model_change_rejected') {
      if (typeof reply.model === 'string' && reply.model !== model) throw new Error(`app reported ${reply.model} instead of ${model}`);
      log(`model fallback: ${session_id} moved from ${row.model} to ${model}${context_tier ? ` (${context_tier})` : ''}`);
      return;
    }
    const reason = reply.warning?.message || reply.warning || sendError(reply) || 'model change rejected';
    if (context_tier === 'long_context' || !/context (window|limit|length)|long_context|too (large|long)|exceed.*token|larger than/i.test(reason)) throw new Error(reason);
  }
}

export async function recoverModels(d, log, quiet) {
  const file = path.join(d.state, 'model-fallback.json');
  const failures = [];
  try {
    const reply = await request(d, { type: 'list_models' }, ['models', 'model_list', 'models_list', 'list_models_result', 'models_result']);
    const ids = Array.isArray(reply.models) && reply.models.map((m) => typeof m === 'string' ? m : m?.id);
    if (!ids?.length || ids.some((id) => typeof id !== 'string' || !id.trim()) || reply.partial || reply.has_more || reply.next_cursor) {
      throw new Error('list_models returned an empty or incomplete model list');
    }
    const available = new Set(ids.map((id) => id.trim().toLowerCase()));
    const model = fallbackModel(d.createConfigFile ?? createFile());
    const allowed = ids.includes(model) && !/^auto$|sonnet/i.test(model.trim());
    for (const row of await d.sql(live)) {
      const selected = row.model?.trim().toLowerCase();
      if (!selected || selected === 'auto' || available.has(selected)) continue;
      try {
        if (!allowed) throw new Error(`model_fallback "${model}" is blocked or unavailable; choose an available non-Auto, non-Sonnet model in create.json`);
        await move(d, row, model, log);
      } catch (e) {
        failures.push({ id: row.id, model: row.model, reason: e.message });
        log(`model fallback: ${row.id} (${row.model}): ${e.message}`);
      }
    }
  } catch (e) {
    if (!quiet) log(`model fallback skipped: ${e.message}`);
    // An unavailable catalogue doesn't prove previously broken sessions recovered.
    writeJson(file, { failures: readJson(file, {}).failures ?? [], error: e.message }, { strict: true });
    return;
  }
  writeJson(file, { failures }, { strict: true });
}
