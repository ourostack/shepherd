// Offline maintainer tool. Accept only the four reviewed metadata fields on stdin.
import fs from 'node:fs';

const pr = ['created', 'source'].flatMap((kind) => ['number', 'id', 'html_url', 'state', 'merged_at'].map((field) => `${kind}_pr_${field}`));
const prHints = 'source_pr_title source_pr_author_login source_pr_author_avatar_url source_pr_base_ref source_pr_head_ref';
const wanted = {
  sessions: 'id title session_type is_running was_interrupted execution_location updated_at archived_at lifecycle_generation',
  chat_parent_links: 'session_id parent_session_id coordinating_creator_session_id coordination_generation',
  session_side_chats: 'session_id parent_session_id',
  workspaces: `id project_id worktree_id workspace_type branch name host_id updated_at creator_session_id coordinating_creator_session_id agent_merge_enabled session_id archived_at lifecycle_generation coordination_generation ${pr.join(' ')} ${prHints} created_pr_repo_full_name created_pr_head_sha source_pr_repo_full_name provider_pr_badge_title`,
  workspace_parent_links: 'child_workspace_id parent_workspace_id creator_session_id',
  workspace_session_aliases: 'session_id workspace_id created_at',
  workspace_repo_contexts: `workspace_id repo_full_name ${pr.join(' ')} ${prHints}`,
  worktrees: 'id path',
  session_automations: 'id session_id prompt interval every_minutes schedule_hour schedule_day last_run_at next_run_at updated_at name owner_session_id paused_at execution schedule_minute cron_expression',
};

const rows = JSON.parse(fs.readFileSync(0, 'utf8'));
const tables = new Map();
for (const item of rows) {
  const { table_name: table, column_name: column, declared_type: type, key_position: key } = item;
  if (Object.keys(item).sort().join() !== 'column_name,declared_type,key_position,table_name') throw new Error('expected only schema metadata');
  if (!Object.hasOwn(wanted, table)) continue;
  if (!tables.has(table)) tables.set(table, new Map());
  const fields = tables.get(table);
  if (fields.has(column) || !Number.isInteger(key) || key < 0) throw new Error(`invalid metadata for ${table}`);
  if (!wanted[table].split(' ').includes(column)) {
    if (key || table === 'session_automations' || /_pr_/.test(column)) throw new Error(`review changed ${table} schema before refreshing`);
    continue;
  }
  if (!['TEXT', 'INTEGER'].includes(type)) throw new Error(`review changed type for ${table}.${column}`);
  fields.set(column, [column, type, key]);
}
const fixture = Object.entries(wanted).map(([name, columns]) => {
  const fields = columns.split(' ').map((column) => {
    const field = tables.get(name)?.get(column);
    if (!field) throw new Error(`missing metadata for ${name}.${column}`);
    return JSON.stringify(field);
  });
  return `  "${name}": [\n    ${fields.join(',\n    ')}\n  ]`;
});
process.stdout.write(`{\n${fixture.join(',\n')}\n}\n`);
