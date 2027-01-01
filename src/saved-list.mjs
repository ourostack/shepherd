// The app's sidebar list, read from its database. The app answers list_workspaces from the same rows (it marks the answer
// persisted_only), but only once on each connection: it then spends up to five minutes refreshing pull requests and Git state and
// answers no second list there. Every new connection also makes it run Git in every session folder. So a watch that asked for each
// list held callers for 30 seconds, then opened connection after connection. This gives the same two frames with neither cost.
// One statement, so the whole list is one moment. A field the app would leave out is left out here too.
const SQL = `SELECT json_object(
  'workspaces', (SELECT json_group_array(json_object(
    'id', k.id, 'name', k.name, 'branch', k.branch, 'workspaceType', k.workspace_type, 'hostId', k.host_id,
    'createdAt', k.created_at, 'updatedAt', k.updated_at, 'archivedAt', k.archived_at, 'agentMergeEnabled', k.agent_merge_enabled,
    'creatorSessionId', k.creator_session_id, 'coordinatingCreatorSessionId', k.coordinating_creator_session_id,
    'displayPath', COALESCE(t.path, (SELECT b.checkout_path FROM workspace_checkout_bindings b WHERE b.workspace_id = k.id ORDER BY b.rowid LIMIT 1), k.source_path, CASE WHEN k.host_id = 'local' THEN p.main_repo_path END),
    'checkoutBindings', json((SELECT json_group_array(json_object('repoFullName', b.repo_full_name)) FROM workspace_checkout_bindings b WHERE b.workspace_id = k.id)),
    'repoContexts', json((SELECT json_group_array(json_object('createdPullRequest', json_object('number', c.created_pr_number, 'htmlUrl', c.created_pr_html_url, 'state', c.created_pr_state)))
      FROM workspace_repo_contexts c WHERE c.workspace_id = k.id AND c.created_pr_number IS NOT NULL)),
    'sessionAliases', json((SELECT json_group_array(a.session_id) FROM workspace_session_aliases a WHERE a.workspace_id = k.id)),
    'session', CASE WHEN s.id IS NULL THEN NULL ELSE json_object('sessionId', s.id, 'title', s.title, 'isRunning', s.is_running, 'wasInterrupted', s.was_interrupted,
      'updatedAt', s.updated_at, 'executionLocation', s.execution_location, 'sessionAutomation', EXISTS (SELECT 1 FROM session_automations m WHERE m.session_id = s.id)) END))
    FROM workspaces k LEFT JOIN sessions s ON s.id = k.session_id LEFT JOIN worktrees t ON t.id = k.worktree_id LEFT JOIN projects p ON p.id = k.project_id
    WHERE k.archived_at IS NULL),
  'sessions', (SELECT json_group_array(json_object('id', s.id, 'title', s.title, 'isRunning', s.is_running, 'wasInterrupted', s.was_interrupted,
    'createdAt', s.created_at, 'updatedAt', s.updated_at, 'archivedAt', s.archived_at, 'executionLocation', s.execution_location,
    'parentSessionId', l.parent_session_id, 'coordinatingCreatorSessionId', l.coordinating_creator_session_id, 'sessionAutomation', EXISTS (SELECT 1 FROM session_automations m WHERE m.session_id = s.id)))
    FROM sessions s LEFT JOIN chat_parent_links l ON l.session_id = s.id WHERE s.archived_at IS NULL AND s.session_type = 'general_chat')) AS list`;

// 'local', or the app's {"kind":"remote","host_id":…} as it sends it: {"remote":{"host_id":…}}.
function place(saved) {
  if (saved === null || saved === 'local') return saved ?? undefined;
  const at = JSON.parse(saved);
  if (at?.kind !== 'remote') throw new Error('an execution location this list does not know');
  return { remote: { host_id: at.host_id } };
}

function session(s) {
  if (![0, 1].includes(s.isRunning) || ![0, 1].includes(s.wasInterrupted)) throw new Error('a session without its running state');
  const { sessionAutomation, executionLocation, ...rest } = s;
  const at = place(executionLocation);
  return { ...rest, isRunning: s.isRunning === 1, wasInterrupted: s.wasInterrupted === 1, ...(at === undefined ? {} : { executionLocation: at }), ...(sessionAutomation ? { sessionAutomation: true } : {}) };
}

// The two frames the app would send, or null when its database can't give them (another app version, a locked or missing file):
// the caller then asks the app.
export async function savedList(d) {
  try {
    const [row] = await d.sql(SQL);
    const list = JSON.parse(row.list);
    return [
      { type: 'workspace_list', workspaces: list.workspaces.map((w) => ({ ...w, agentMergeEnabled: w.agentMergeEnabled === 1, session: w.session && session(w.session) })) },
      { type: 'general_chat_sessions_list', sessions: list.sessions.map(session) },
    ];
  } catch { return null; }
}
