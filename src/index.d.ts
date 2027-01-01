export class ShepherdError extends Error {
  code: string;
  problem: string;
  fix: string;
  constructor(detail: { code: string; problem: string; fix: string });
}

export const READY: 'READY-TO-RESTART';
export const DEFER: 'DEFER';
export const TAIL_BYTES: number;
export const MAX_HISTORY_BYTES: number;
export const STALE_MS: number;
export const LOOKBACK_MS: number;
export const ARCHIVE_WAIT_MS: number;
export const ROWS: string;

export interface ResumeTiming {
  /** The wait the caller takes after the app is back, before its snapshot. */
  grace: number;
  delivery: number;
  retry: number;
  tries: number;
  concurrency: number;
  backoff: number[];
}
export const RESUME_T: ResumeTiming;

export interface ResumeTarget {
  id: string;
  why: string;
  known: boolean;
  title: string | null;
  /** Recheck a previously busy session for a finished turn unless explicitly named. */
  checkFinished?: boolean;
  /** The history's bytes when it is over the resume cap; the target is held, not sent. */
  oversize: number | null;
  sizeWhy: string | null;
}

export interface ResumeResult {
  id: string;
  title: string | null;
  why: string;
  outcome: string;
  tries?: number;
  last?: string;
  successor_id?: string;
  note?: string;
}

export interface ResumeRecord {
  at: string;
  why: string | null;
  since: string;
  /** Ids that resumed, or were already continued by another resumer. */
  resumed: string[];
  results: ResumeResult[];
}

export interface SessionRow {
  id: string;
  title: string | null;
  mode: string | null;
  running: 0 | 1 | boolean;
  interrupted: 0 | 1 | boolean;
  loc: string | null;
  workspace_id: string | null;
}

export interface History {
  lines: string[];
  mtime: number;
}

export interface LoopState {
  working: boolean;
  why: string;
}

export interface Snapshot {
  id: string;
  title: string | null;
  mode: string | null;
  state: 'busy' | 'idle';
  why: string;
  running: boolean;
  interrupted: boolean;
  workspaceId: string | null;
  oversize?: number;
  stale?: boolean;
}

export interface Reply {
  kind: 'ready' | 'defer';
  at: number;
  lanes?: number;
  minutes?: number | null;
}

export interface Deps {
  /** Enrolled clients keep the automation catch-up queue here, whatever state folder the calling duty uses. */
  admissionDir?: string;
  /** The GitHub Copilot app's home folder (data.db, session-state, run/, logs/). */
  copilotHome: string;
  /** Shepherd's own records (the last resume, the health watch): ~/Library/Caches/shepherd by default. */
  state: string;
  now(): number;
  sleep(ms: number): Promise<void>;
  sql(query: string): Promise<SessionRow[]>;
  history(id: string): History;
  historySize(id: string): number;
  exchange(messages: object[], opts?: { done?: (j: any, got: any[]) => boolean; keep?: (j: any) => boolean; waitMs?: number }): Promise<any[]>;
  historyPath(id: string): string;
  /** Compresses the file to file + '.gz' and removes the original. */
  gzip(file: string): Promise<void>;
  /** Decompresses a .gz file back beside itself and removes the .gz. */
  gunzip(gz: string): Promise<void>;
  /** The pids that have the file open; rejects when lsof cannot say. */
  openBy(file: string): Promise<string[]>;
  ledger(row: LedgerRow): Promise<void> | void;
}

export interface LedgerRow {
  at: string;
  kind: 'history-compressed';
  by: 'shepherd';
  session: string;
  before: number;
  after: number;
}

export interface CompressResult {
  id: string;
  ok: boolean;
  before: number | null;
  after: number | null;
  why: string | null;
}

export interface RestoreResult {
  id: string;
  ok: boolean;
  restored: boolean;
  why: string | null;
}

export interface ArchiveRow {
  id: string;
  workspaceId?: string | null;
  projectSessionId?: string | null;
  aliases?: string[];
  /** Only "worktree" deletes the worktree; left unset, archive keeps it. */
  workspaceType?: string | null;
}

export interface DeskScheduleDestination {
  name: string;
  session: string;
  source: string;
  unnamed?: true;
  routing?: 'cutover' | 'handoff';
  effective_session?: string;
}

export interface ScheduleReview {
  desk_schedules?: DeskScheduleDestination[];
  /** Pass back only after the owner agrees to leave these destinations unchanged. */
  leave_schedules?: string;
  /** What could not be checked. When present, desk_schedules may be incomplete. */
  unchecked?: string[];
  successor_id?: string | null;
  note?: string;
}

export function readTail(file: string, bytes?: number, opts?: { keepPartial?: boolean }): string[];
export function lastTurnAt(lines: string[]): number | null;
export function loopState(lines: string[]): LoopState;
export function continuedSince(lines: string[], since: number): boolean;
export function tookTurnSince(lines: string[], since: number): boolean;
export function deadWork(lines: string[]): { subagents: { name: string; what: string | null }[]; shells: { name: string; what: string | null }[] };
export function lastReply(lines: string[], since: number): Reply | null;

export function deps(options?: { copilotHome?: string; ledger?: string; state?: string }): Deps;
export function stageCatchUp(deps: Deps, options?: { ready: boolean; resume?: boolean }): { held: number; restoring?: number; interrupted?: number; deferred?: number };
export function releaseDue(deps: Deps): { released: number; workspaceRestored?: boolean; restored?: number };
export function stateDir(home?: string): string;
export function historyFile(copilotHome: string, id: string): string;
export function snapshot(deps: Deps, now?: number, skip?: string[]): Promise<Snapshot[]>;

/** beforeSend runs once the socket opens; false or a timeout closes without writing. */
export function exchange(copilotHome: string, messages: object[], opts?: { done?: (j: any, got: any[]) => boolean; keep?: (j: any) => boolean; waitMs?: number; beforeSend?: () => boolean | Promise<boolean> }): Promise<any[]>;
export function appReady(deps: Deps): Promise<boolean>;
export function sendTo(deps: Deps, id: string, prompt: string, waitMs?: number, delivery?: 'immediate' | 'enqueue', options?: { deliveryEvidence?: boolean }): Promise<{ ok: boolean; reply: string; error: string | null; held?: boolean; notSent?: boolean; said?: string | null }>;
/** Once the app confirms, compresses the session's history (unless compress is false); compressed is null otherwise. */
export function archive(deps: Deps, row: ArchiveRow, opts?: { keepWorktree?: boolean; waitMs?: number; compress?: boolean; listed?: AppSessionRow[]; leaveSchedules?: string }): Promise<ScheduleReview & { ok: boolean; session_id: string; code?: string; error: string | null; compressed: CompressResult | null }>;
export function compressHistory(deps: Deps, id: string, opts?: { dryRun?: boolean }): Promise<CompressResult>;
export function restoreHistory(deps: Deps, id: string): Promise<RestoreResult>;

/** The balancer's settings, from quota.json (off unless "enabled": true; every other key defaults as shown in src/quota.mjs). */
export interface QuotaConfig {
  enabled: boolean;
  low_pct: number;
  out_pct: number;
  tranches: number[];
  max_moves: number;
  stall_window_h: number;
  stale_h: number;
  listen_ms: number;
  resume_retry_ms: number;
  warn_h: number;
  burn_window_h: number;
  prefer_unlimited: boolean;
  respect_user_pins: boolean;
  resume_window_min: number;
  exclude: string[];
  repo_rules: { repo: string | string[]; accounts: string | string[] }[];
  account_rules: { account: string | string[]; repos: string | string[] }[];
  share: { gist_id: string; gh_user: string | null } | null;
  me: string;
}

export interface QuotaReading {
  unlimited: boolean;
  entitlement: number | null;
  remaining: number | null;
  /** Percent of included requests left. */
  pct: number | null;
  has_quota: boolean | null;
  overage_permitted: boolean | null;
  reset: string | null;
  spent: number | null;
  source: string;
  at: string;
}

/** The balancer's config, read from quota.json (SHEPHERD_QUOTA_CONFIG overrides the path). Throws when the file is not JSON. */
export function quotaConfig(file?: string): QuotaConfig;
/** Every signed-in account's reading, from every source (apply is never set here). */
export function quotaRead(deps: Deps, cfg?: QuotaConfig): Promise<{ readings: Record<string, QuotaReading>; errors: Record<string, string> }>;
/** One tick. apply false plans and changes nothing; apply true moves projects and messages sessions, and does nothing when the config is off. */
export function quotaTick(deps: Deps, opts?: { apply?: boolean; only?: string | null; cfg?: QuotaConfig; now?: number }): Promise<Record<string, any>>;
/** The last applied tick's result, or null. */
export function quotaStatus(): Record<string, any> | null;
/** Keeps the app's per-account quota broadcasts in a file; reconnects while the app is down. */
export function listenQuota(deps: Deps, opts?: { log?: (line: string) => void; file?: string; retryMs?: number }): { stop(): void };

export function pickTargets(o: { before: Snapshot[]; after: Snapshot[]; also?: string[] }): ResumeTarget[];
export function resumeText(o: { at: number; why?: string | null; lanes?: { lanes?: number; minutes?: number | null } | null }): string;
/** Logs and skips finished turns, then sends one resume message to each remaining target and waits for a turn. Writes <state>/resume-last.json when anything resumed (deps.state, else the default state folder, which never takes a test fixture's ids). */
export function resume(
  deps: Deps & {
    heldBack?: (held: { id: string; title: string | null; bytes: number }[]) => void;
    handoff?: (target: ResumeTarget) => Promise<{ ok: boolean; successor_id?: string | null; name?: string | null; error?: string }>;
  },
  o: {
    targets: ResumeTarget[];
    startedAt: number;
    restartedAt: number;
    why?: string | null;
    lanes?: Map<string, { lanes?: number; minutes?: number | null }>;
    t?: Partial<ResumeTiming>;
    log?: (line: string) => void;
    handoff?: (target: ResumeTarget) => Promise<{ ok: boolean; successor_id?: string | null; name?: string | null; error?: string }>;
  },
): Promise<ResumeResult[]>;

export const SOFT_ROTATE_BYTES: number;
export function nextSessionName(name: string): string;
export function coldHandoff(
  deps: Deps,
  id: string,
  opts?: { row?: AppSessionRow | null; why?: string | null; name?: string | null; bytes?: number | null; archive?: boolean; listed?: AppSessionRow[] | null },
): Promise<ScheduleReview & { ok: boolean; code?: string; alreadyHandedOff?: boolean; predecessor_id?: string; name?: string | null; archived?: boolean; error?: string }>;

/** The sidebar tidy's settings, from sidebar.json (off unless "enabled": true). */
export interface SidebarConfig {
  enabled: boolean;
  /** Absolute paths of the projects' main checkouts that always show. */
  homes: string[];
  everyMinutes: number;
}

export interface SidebarEntry {
  id: string;
  name: string | null;
  home: boolean;
  sessions: number;
  show: boolean;
  why: string;
  was: boolean;
  changes: boolean;
}

/** The sidebar tidy's config, read from sidebar.json (SHEPHERD_SIDEBAR_CONFIG overrides the path). Throws when the file is not valid. */
export function sidebarConfig(file?: string): SidebarConfig;
export function sidebarFile(env?: Record<string, string | undefined>, home?: string): string;
/** Pure: whether each project should show, and why. A project shows when it is a home or holds an unarchived session, local or cloud. */
export function sidebarPlan(projects: { id: string; name?: string | null; main_repo_path?: string | null; show_in_sidebar?: unknown }[], sessions: { id: string; project_id?: string | null }[], opts?: { homes?: string[] }): SidebarEntry[];
/** Remembered when the app answers `unknown variant` for the sidebar request: apply sends nothing until recheckAt (24 hours on). `fresh` marks the pass that learned it. */
export interface SidebarUnsupported { since: string; checkedAt: string; recheckAt: string; error: string; fresh?: true }
/** Plans the sidebar from the app's database; apply sends the app a show or hide request for each change only. Never writes the database. */
export function sidebarTidy(deps: Deps, opts?: { homes?: string[]; apply?: boolean; waitMs?: number }): Promise<{ ok: boolean; applied: boolean; plan: SidebarEntry[]; done: { id: string; name: string | null; show: boolean; ok: boolean; error: string | null }[]; unsupported?: SidebarUnsupported }>;
export function renderSidebar(out: { plan: SidebarEntry[]; done: { id: string; name: string | null; ok: boolean; error: string | null }[]; unsupported?: SidebarUnsupported }, opts?: { enabled?: boolean; file?: string; now?: number }): string;
/** One app session as the sidebar lists it, with what its own history says it is doing (src/rows.mjs). */
export interface AppSessionRow {
  id: string;
  name: string;
  kind: 'workspace' | 'chat';
  workspaceId: string | null;
  projectSessionId?: string;
  aliases?: string[];
  workspaceType: string | null;
  projectRepo: string | null;
  branch: string | null;
  parentSessionId: string | null;
  coordinatingCreatorSessionId: string | null;
  state: 'working' | 'waiting' | 'stuck' | 'idle';
  detail: string;
  isRunning: boolean;
  remote: boolean;
  updatedAt: string | null;
  lastActivity: string | null;
  awaiting?: 'input' | 'plan' | 'permission';
  /** Sidebar restrictions only; absence does not imply automatic approval. */
  permissionMode?: string;
  readOnly?: boolean;
  openPullRequest?: string;
  automation?: true;
}

/** Explicit authorization to retire a handed-off automated predecessor in favor of one exact live successor. */
export interface AutomationSupersession {
  predecessor: string;
  successor: string;
  why: string;
  at?: string;
  timerFingerprint?: string;
}

/** One decision of the retire duties or the size watch. done is false in a plan. */
export interface RetireAction {
  what: 'archive' | 'hold' | 'flag' | 'ask' | 'soft-ask' | 'handoff' | 'owner';
  id: string;
  name?: string;
  reason?: 'handed-off' | 'finished' | 'oversize-handoff' | 'drain-target' | 'desk-schedules' | 'unlanded' | 'automation' | 'stopped' | 'successor-stopped' | 'unverified' | 'ambiguous-identity';
  desk_schedules?: DeskScheduleDestination[];
  unchecked?: string[];
  successorId?: string;
  /** Conflicting identifier, SQL row count and distinct matches, without session content. */
  identity?: { keys: string[]; rowCount: number; sources: Array<{ kind: 'chat' | 'workspace'; sessionId: string; workspaceId: string | null; matches: Record<string, string[]> }> };
  /** Earlier safety decisions retained when a later check discovers an identity conflict. */
  alsoHeldFor?: NonNullable<RetireAction['reason']>[];
  done: boolean;
  why: string;
  to?: string[];
  /** Why an applied step did not happen: an ask nobody received, a hand-off, owner notice or archive that failed. */
  error?: string;
}

export interface RetireCounts {
  total: number;
  eligible: number;
  held: number;
  byReason: Record<string, number>;
}

export interface RetireDecision {
  sessionId: string | null;
  decision: 'eligible' | 'held';
  reason: string;
}

export interface RetirementReport {
  asOf: string;
  olderThan: string;
  workspaces: Array<RetireDecision & { workspaceId: string; olderThanThreeDays: boolean | null }>;
  chats: RetireDecision[] | null;
  unboundSessionCount: number | null;
  counts: { all: RetireCounts; olderThanThreeDays: RetireCounts; unknownUpdatedAt: number; chats: RetireCounts | null };
  collisions: Array<{
    keys: string[];
    rowCount: number;
    workspaceIds: string[];
    aliasLinks: 'confirmed' | 'unknown' | 'contradictory';
    succession: 'unknown' | 'contradictory';
    reason: string;
  }>;
}

export interface RetireResult {
  retire: RetireAction[];
  size: RetireAction[];
  errors: string[];
  /** Read-only retirement plans only, when workspace IDs were available. */
  report?: RetirementReport;
}

/** The app's sidebar sessions with their state (throws ShepherdError when the app is not serving). */
export function rows(deps: Deps, now?: number): Promise<AppSessionRow[]>;
export function rowIds(row: Pick<AppSessionRow, 'id' | 'workspaceId' | 'projectSessionId' | 'aliases'>): string[];
export function rowMatchesId(row: Pick<AppSessionRow, 'id' | 'workspaceId' | 'projectSessionId' | 'aliases'>, value: string, opts?: { prefixMin?: number; exactOnly?: boolean }): boolean;
export function rowsWithArchivedMeta(deps: Deps, now?: number): Promise<{ live: AppSessionRow[]; archived: Array<Pick<AppSessionRow, 'id' | 'name' | 'kind' | 'workspaceId' | 'projectSessionId' | 'aliases'> & { archived: true }> }>;
export function lookupSessionIds(deps: Deps, value: string, opts?: { prefixMin?: number; exactOnly?: boolean; strict?: boolean }): Promise<Array<{ sessionId: string; projectSessionId: string | null; aliasId?: string | null; name: string | null; archived: boolean; matchedBy: 'project-session' | 'alias' | 'session'; exact: boolean }>>;
export function retireSupersessionsFile(deps: Pick<Deps, 'state'>): string;
export function readAutomationSupersessions(deps: Pick<Deps, 'state'>): Record<string, AutomationSupersession>;
/** State-only compatibility record. It cannot authorize an archive; confirm the current timer with `shepherd retire supersede`. */
export function supersedeAutomation(deps: Pick<Deps, 'state'> & Partial<Pick<Deps, 'now'>>, opts: { predecessor: string; successor: string; why: string }): AutomationSupersession & { at: string };
export function clearAutomationSupersession(deps: Pick<Deps, 'state'>, predecessor: string): { predecessor: string; cleared: boolean };
export function retireDeps(opts?: { copilotHome?: string; base?: Deps }): Deps & { tell(text: string, why?: string): Promise<{ ok: boolean; error: string | null }> };
/** Caller-supplied superseded pairs are for read-only previews. Automated sessions require a timer-bound confirmation and watchRetire to archive. */
export function retireSessions(listed: AppSessionRow[], deps: Deps, opts?: { apply?: boolean; superseded?: AutomationSupersession[] | Record<string, AutomationSupersession> | null }): Promise<RetireAction[]>;
/** One pass of the size watch and, with retire, hand-off and orphan retirement. apply false is a plan. */
export function watchRetire(deps: Deps, opts?: { apply?: boolean; retire?: boolean; autoHandoff?: boolean }): Promise<RetireResult>;
/** Flags over-limit histories and asks for hand-offs. With autoHandoff, hands off a stopped giant nobody can ask and tells the owner where to find its history after a confirmed archive. */
export function noticeOversizedSessions(listed: AppSessionRow[], deps: Deps, opts?: { apply?: boolean; autoHandoff?: boolean }): Promise<{ nudged: number; archived: number; handedOff: number; actions: RetireAction[] }>;
export function whereItLeftOff(row: { id: string; branch?: string | null; projectRepo?: string | null }, deps: Deps): string;

export type WakeFallback = string | { session?: string; role?: string };
export type WakeDecisionKind = 'counted' | 'infra' | 'below_threshold' | 'delivered' | 'acknowledged' | 'fallback' | 'held' | 'undeliverable';

export interface WakeCutover {
  from: string;
  to: string;
  confirmedAt: string;
  schedule?: string;
}

export interface WakeDecision {
  at: string;
  runner: string;
  decision: WakeDecisionKind;
  repo?: string;
  target?: string;
  targetKind?: 'role' | 'session';
  resolvedSession?: string;
  resolvedName?: string;
  fallbackFrom?: string;
  seenAt?: string;
  sentAt?: string;
  delaySeconds?: number;
  reason?: string;
}

/** One wake runner from wakes.json: its command runs every everySeconds, and its wakes go to session or role (or to the one the wake names). */
export interface WakeRunner {
  name: string;
  command: string[];
  everySeconds: number;
  delivery: 'immediate' | 'enqueue';
  session?: string;
  role?: string;
  fallback?: WakeFallback;
  fallbackRole?: string;
  cutovers?: WakeCutover[];
  /** Set when this runner's command is a Desk poll for shared pickups. Each goes to a new session, with this model if given. */
  pickups?: { model?: string };
}

/** One of Desk's shared pickups that is still open here. `delivered` is not a claim: only Desk decides that. */
export interface SharedPickup {
  repo?: string;
  number?: number;
  pickup_id?: string;
  /** saved: Desk has not confirmed the save. acked: no worker yet. sent: the first message has no receipt. */
  state: 'saved' | 'acked' | 'sent' | 'delivered' | 'unreadable';
  saved_at?: string;
  session_id?: string;
  /** What the session waits on, such as `permission`. */
  awaiting?: string;
  retry_at?: string;
  /** The session that was given an earlier version of the same issue. */
  earlier_session_id?: string;
  detail: string;
}
/** The open shared pickups, oldest first, without Desk's message or markers. */
export function readPickups(stateDir: string): SharedPickup[];

export interface WakeState {
  lastRunAt?: string;
  lastWakes?: number;
  lastDelivered?: number;
  /** Shared pickups delivered on the last run. Only a runner with `pickups` has it. */
  lastPickupsDelivered?: number;
  lastError?: string;
  lastErrorCode?: 'poll-timeout' | 'poll-failed';
  /** When the issue poll command failed. The CLI calculates the age when showing status. */
  lastErrorAt?: string;
  lastErrorAgeSeconds?: number;
  status?: string[];
  /** By session: the last wake sent that has not reached the session yet. */
  open?: Record<string, { at: string; message: string }>;
}

export type RoleResolution =
  | { ok: true; row: AppSessionRow; from?: string; note?: string }
  | { ok: false; code: 'no-role' | 'ambiguous-role' | 'archived-role'; reason: string };

export type WakeTargetResolution =
  | { ok: true; row: AppSessionRow; session: string; name: string; target: string; targetKind: 'role' | 'session'; from?: string; note?: string; cutover?: true; hops?: string[]; withdrawFrom?: string[] }
  | { ok: false; hold?: true; code: string; row?: AppSessionRow; session?: string; name?: string; target?: string; targetKind?: 'role' | 'session'; reason: string };

export const MAX_WAKE_DECISIONS: number;
export const WAKE_DECISIONS: WakeDecisionKind[];

/** Verifies a confirmed succession chain from predecessor to successor (structured Succeeds:, completed first turn, acyclic, no live rival claimants). */
export function verifySuccessionChain(
  from: string,
  to: string,
  successions: Record<string, { predecessor?: string | null; marker?: string; turned?: boolean; at?: string }>,
  opts?: { liveIds?: Iterable<string>; deps?: Deps | null },
): { ok: true; chain: string[] } | { ok: false; code: string; reason: string };
/** Resolves a stable role name to a live, non-archived session, following hand-off chains and numbered successor titles. */
export function resolveRoleSession(deps: Deps | null, listed: AppSessionRow[], role: string, opts?: { write?: boolean }): RoleResolution;
/** Resolves a wake target spec against listed sidebar sessions, validating confirmed scoped cutovers when declared and flagging archived or stopped sessions. */
export function resolveWakeTarget(deps: Deps | null, listed: AppSessionRow[], spec: { role?: string; session?: string; stringTarget?: string; name?: string; cutover?: WakeCutover; cutovers?: WakeCutover[] }, opts?: { write?: boolean; now?: number }): WakeTargetResolution;
/** Returns why a listed session was explicitly stopped by a person (or is in an ambiguous stopped state), or null. */
export function explicitStopReason(row: AppSessionRow | null | undefined, deps?: Partial<Deps> | null): string | null;
/** Returns why a listed session cannot accept a wake right now (stopped, archived, loop stopped, interrupted, oversize), or null. */
export function stoppedReason(deps: Deps | null, row: AppSessionRow | null | undefined): string | null;
export function formatFallbackMessage(primaryReason: string, message: string): string;
export function formatWakeDecision(entry: WakeDecision): string;
export function wakeDecisionsFile(stateDir: string): string;
export function recordWakeDecisions(stateDir: string, entries: WakeDecision[], max?: number): void;
export function readWakeDecisions(stateDir: string, opts?: { runner?: string | null; repo?: string | null; limit?: number | null }): WakeDecision[];

/** The wake runners from wakes.json (SHEPHERD_WAKES_CONFIG overrides the path). No file: { enabled: false, runners: [] }. */
export function wakesConfig(file?: string): { enabled: boolean; runners: WakeRunner[] };
/** The sessions that live on another Mac, from remote.json (SHEPHERD_REMOTE_CONFIG): full session id -> ssh alias, and optional per-host node and Shepherd paths. */
export function remoteConfig(file?: string): { sessions: Map<string, { host: string }>; hosts: Record<string, { node?: string; shepherd?: string }> };
export function remoteFile(env?: Record<string, string | undefined>, home?: string): string;
export const REMOTE_CONTRACT: 1;
/** The far side of a remote wake: reads the exact session's log and the delivery journal, and sends when the log lacks it and any earlier send is over five minutes old (never with check). */
export function deliverWake(deps: Deps, input: { session_id: string; message: string; delivery_mode: 'immediate' | 'enqueue'; occurrence: string; wake_id: string; payload_digest: string }, opts?: { check?: boolean; landWaitMs?: number }): Promise<{ contract: 1; state: 'present' | 'absent' | 'uncertain' | 'mismatch' | 'refused'; session_id: string | null; occurrence: string | null; wake_id: string | null; payload_digest: string | null; dispatched?: boolean; error?: string }>;
/** Remote offers, oldest first. Older pins have no offer ID or generation. A blocked replacement has never been sent. */
export function readRemoteWakes(stateDir: string, now?: number): Array<{
  occurrence: string; runner: string; name?: string; offerId?: string; generation?: number; manifest?: Record<string, unknown>;
  wakeId: string; digest: string; phase: 'pending' | 'landed' | 'acked'; dispatched?: boolean; firstAt: string; lastError?: string;
} & ({ blocked?: false; host: string | null; session: string } | { blocked: true; host: string | null; session: string | null })>;
export function remoteWakeLines(records: ReturnType<typeof readRemoteWakes>, now: number): string[];
/** Check a late Desk finding without sending. Rejects unless Desk authorizes the same landing twice, synchronously. */
export function confirmScheduleReceipt(input: {
  occurrence: string;
  offerId: string;
  authorize: (pin: {
    occurrence: string; offerId: string; generation: number; runner: string; name: string; session: string;
    host: string; delivery: 'immediate' | 'enqueue'; phase: 'landed'; message: string; done: string[];
    manifest: Record<string, unknown> & { id: string; receipt: 'desk-schedule-v1' };
  }) => boolean;
}): Promise<{ ok: true; changed: true; id: string; offerId: string; occurrence: string }>;
export function wakesFile(env?: Record<string, string | undefined>, home?: string): string;
export function runWakeRunners(stateDir: string, runners: WakeRunner[], runnerDeps: object, only?: Set<string>): Promise<Record<string, WakeState>>;
export function runnerDeps(deps: Deps, now: number): object;
/** Runs the runners that are due (each at its own everySeconds); due remembers the next run between passes. Returns the states of those that ran. */
export function runDueWakes(deps: Deps, runners: WakeRunner[], due: Map<string, number>, now?: number): Promise<Record<string, WakeState>>;
/** Age of the status comment when Desk saw the event. Neither age nor a handoff establishes that a worker stopped. */
export interface WakeClaimPreview {
  number: number;
  seenAt: string;
  quietSeconds: number;
  hasHandoff: boolean;
  url: string;
}
/** Runs each producer, which can consume a one-time offer. Sends no wakes and runs no delivery callbacks. */
export function planWakes(runners: WakeRunner[]): Promise<{ name: string; error: string | null; deliveryBlocked?: true; status: string[]; decisions?: Omit<WakeDecision, 'at' | 'runner'>[]; wakes: { session: string | null; name?: string; role?: string; fallback?: WakeFallback; fallbackRole?: string; cutover?: WakeCutover; cutovers?: WakeCutover[]; repo?: string; seenAt?: string; claims?: WakeClaimPreview[]; invalidClaims?: number; message: string; replaces: string | null }[]; pickups?: { repo: string | null; number: number | null }[] }[]>;
export function readWakeStates(stateDir: string): Record<string, WakeState>;
export function wakeStatusLines(runners: WakeRunner[], states: Record<string, WakeState>, now: number, decisions?: WakeDecision[], pickups?: SharedPickup[]): string[];

export function stuckResumeFile(env?: Record<string, string | undefined>, home?: string): string;
/** The stuck-resume config from stuck-resume.json (SHEPHERD_STUCK_RESUME_CONFIG overrides the path). No file: { enabled: false }. */
export function stuckResumeConfig(file?: string): { enabled: boolean };
/** Every stuck session with what a resume would do now; needs_somebody marks one the stuck resume could not get going. Changes nothing. */
export function stuckPlan(listed: AppSessionRow[], deps: Deps, now?: number): { id: string; name: string; resume: boolean; why: string; needs_somebody?: true; fix?: string }[];
/** The stopped sessions the last pass could not get going, or null when there are none or no pass has looked for an hour. `since` is each one's last activity. */
export function stuckLeft(state: string, now?: number): { checked: string; sessions: { id: string; name: string; why: string; since: string; fix: string }[] } | null;
/** Sends a resume message to each stuck session, up to three times per stop when one fails, and tells the agent once (deps.tell) about any still stopped. Returns how many the app took. */
export function resumeStuck(listed: AppSessionRow[], deps: Deps, now?: number, opts?: { send?: (id: string, text: string) => Promise<{ ok: boolean; error?: string | null; reply?: string; notSent?: boolean; said?: string | null }> }): Promise<number>;

export interface RetainedDeliveries {
  scope: 'retained-only';
  complete: false;
  outstandingTotal: null;
  queue: 'unavailable';
  /** Coverage of the retained records and their local history windows only. */
  scan: 'complete' | 'partial' | 'unavailable';
  reasons: string[];
  setStamp: string;
  elapsedMs: number;
  /** Null when the reader could not return a final count. */
  bytesRead: number | null;
  rows: Array<{
    session_id: string;
    request_id: string;
    stamp: string;
    sent_at?: string;
    status?: 'accepted' | 'queued' | 'failed';
    delivery_state?: 'accepted' | 'unknown';
    history: 'received' | 'not_observed' | 'ambiguous' | 'unavailable';
    previouslyReceived?: true;
    reason?: string;
  }>;
}
/** Read the retained destination checks or recheck only a previous result. Neither observation authorizes a resend. */
export function inspectRetainedDeliveries(options: {
  copilotHome: string;
  state: string;
  timeoutMs?: number;
  previous?: RetainedDeliveries;
}): Promise<RetainedDeliveries>;

// Agent operations over the app's socket (src/operate.mjs). Each resolves to a plain result object, or rejects with ShepherdError.
export interface AgentOperation {
  ok?: boolean;
  error?: string | null;
  repository?: string;
  repository_id?: string;
  registration?: 'registered' | 'reused';
  /** Unknown means creation may still complete. Do not create another session. */
  created?: boolean | 'unknown';
  session_id?: string;
  workspace_id?: string;
  /** The session the workspace names when create could not confirm ownership. Shepherd has not written to it. */
  candidate_session_id?: string;
  branch_name?: string;
  /** Recovery key returned for an unkeyed create when the workspace can be identified. */
  idempotency_key?: string;
  /** accepted confirms admission to the target, not execution; unknown must not be retried blindly. */
  delivery_state?: 'accepted' | 'not_sent' | 'unknown';
  /** The original socket acknowledgement. A later receipt check never changes it. */
  status?: string;
  effective_delivery_mode?: 'immediate' | 'enqueue';
  /** A point-in-time observation of a requested enqueue, separate from admission and reply. */
  receipt_state?: 'received' | 'queued' | 'not_observed' | 'unavailable' | 'ambiguous';
  checked_at?: string;
  /** Number of items listed before this message in the observed queue. */
  ahead?: number;
  history_activity?: 'turn_ended' | 'work_in_progress' | 'waiting_for_input' | 'waiting_for_plan' | 'waiting_for_permission' | 'unknown';
  receipt_note?: string;
  receipt_error?: string;
  next?: string;
  /** The socket request ID. A repeated idempotency key checks the original request without dispatching again. */
  request_id?: string;
  message_id?: string;
  /** Attribution only. A forwarded session is an unverified claim. */
  sender?: { session_id: string; name: string; machine: string; send_id: string; unverified?: true };
  /** Guidance for the next message when the app accepts a new unnamed agent send locally or over raw SSH. */
  sender_note?: string;
  /** When a short ID or alias resolves, these identify the original address before any handoff. */
  requested_session_id?: string;
  resolved_session_id?: string;
  followed_from?: string;
  via?: string;
  prompt_sha256?: string;
  reused?: boolean;
  /** Permission wait observed after dispatch timed out, not proof of non-delivery or a live status on reuse. */
  awaiting_permission?: true;
  busy_at_send?: boolean;
  /** Unknown onset is null; incoming peer messages do not reset this clock. */
  busy_since?: string | null;
  busy_for_ms?: number | null;
  sent_at?: string;
  reply_state?: 'replied' | 'timed_out' | 'unavailable';
  /** The closing words of the run that took the message, or its task_complete summary; whole, without the messages command's truncation. */
  reply?: { at: string; role: 'assistant'; text: string };
  [key: string]: unknown;
}
export function findSession(listed: AppSessionRow[], value: string): AppSessionRow;
export function followSession(deps: Deps | null, listed: AppSessionRow[], value: string, opts?: { archived?: Array<Pick<AppSessionRow, 'id' | 'name' | 'kind' | 'workspaceId' | 'projectSessionId' | 'aliases'>>; write?: boolean }): { row: AppSessionRow; from?: string; note?: string };
export function resolveSession(deps: Deps, value: string, opts?: { follow?: boolean }): Promise<{ row: AppSessionRow; listed: AppSessionRow[]; from?: string; note?: string }>;
export function sessions(deps: Deps, opts?: { state?: 'busy' | 'idle' | 'waiting' | 'stuck' }): Promise<{ summary: Record<string, number>; sessions: Record<string, unknown>[] }>;
export function session(deps: Deps, id: string): Promise<Record<string, unknown>>;
export function messages(deps: Deps, id: string, count?: number): Promise<Record<string, unknown>>;
/** With wait, timeout_ms covers everything, dispatch included. Without it the app has 10 minutes to take the message and the session then has 2 minutes to answer. A timeout preserves delivery_state and never resends. */
export function send(deps: Deps, args: { session_id: string; message: string; via?: string; delivery_mode?: 'immediate' | 'enqueue'; idempotency_key?: string; as_user?: boolean; named?: boolean; wait?: boolean; timeout_ms?: number }): Promise<AgentOperation>;
export function createFile(env?: Record<string, string | undefined>, home?: string): string;
export function createConfig(deps?: Partial<Deps> & { home?: string; createConfigFile?: string }, opts?: { env?: Record<string, string | undefined>; home?: string }): { require_model?: boolean; model: string | null; reasoning_effort: string | null; context_tier: string | null; blocked_models: string[] };
/** project_id is an id, name, local path or GitHub owner/repo. Only add: true authorizes registration or cloning when missing. */
export function create(deps: Deps, args: { name?: string; project_id?: string; add?: boolean; session_kind?: 'chat' | 'project'; workspace_type?: 'worktree' | 'branch'; branch_name?: string; idempotency_key?: string; as_user?: boolean; allow_blocked_model?: boolean; kickoff?: { prompt?: string; mode?: 'interactive' | 'plan' | 'autopilot'; model?: string; agent?: string; reasoning_effort?: string; context_tier?: string; permission_mode?: 'allow-all' | 'manual' }; }): Promise<AgentOperation>;
export function answer(deps: Deps, args: { session_id: string; answer: string }): Promise<AgentOperation>;
export function plan(deps: Deps, args: { session_id: string; approved: boolean; selected_action?: string; feedback?: string }): Promise<AgentOperation>;
export function archiveSession(deps: Deps, args: { session_id: string; keep_worktree?: boolean; why?: string; leave_schedules?: string }): Promise<AgentOperation & ScheduleReview>;
export function show(deps: Deps, id: string): Promise<AgentOperation>;
export function automation(deps: Deps, args: { session_id: string; clear?: boolean; prompt?: string; interval?: string; run_at?: string; every_minutes?: number; schedule_hour?: number; schedule_minute?: number; schedule_day?: number; cron_expression?: string; name?: string }): Promise<AgentOperation>;
export function automationOf(deps: Deps, id: string): Promise<AgentOperation>;
export function workflows(deps: Deps): Promise<AgentOperation>;
export function runWorkflow(deps: Deps, id: string): Promise<AgentOperation>;
/** Listens for the questions and plans the app's sessions ask, and records them for answer and plan. */
export function listenPrompts(deps: Deps, opts?: { retryMs?: number; now?: () => number }): { stop(): void };
export function applyFrame(pending: Record<string, unknown>, frame: Record<string, unknown>, at: string): boolean;

export function trustFile(env?: Record<string, string | undefined>, home?: string): string;
/** The trust config from trust.json (SHEPHERD_TRUST_CONFIG overrides the path). No file: { enabled: false }. */
export function trustConfig(file?: string): { enabled: boolean };
/** The local repository projects the app has not trusted. Changes nothing. */
export function untrusted(deps: Deps): Promise<{ id: string; name: string }[]>;
/** Writes the app's trust rows for every untrusted local repository project, in one transaction. Idempotent. */
export function trustAll(deps: Deps, now?: number): Promise<{ trusted: { id: string; name: string }[]; skipped: string | null }>;

export const RESPONSIVENESS_TARGETS: { appMs: number; listMs: number; gitMs: number; pressure: number; swapInsPerSec: number };
/** Summed resident KiB. rssKiB includes webKitKiB, of which estimatedKiB was matched by launch time. unmatchedKiB is excluded. */
export interface AppMemory { rssKiB: number; webKitKiB: number; estimatedKiB: number; unmatchedKiB: number }
export interface ResponsivenessReading { at: number; load1: number; cores: number; swapPct: number | null; pressure: number | null; swapIns: number | null; swapInsPerSec: number | null; gitMs: number[]; appMs: number | null; list?: 'completed' | 'timed_out' | 'unavailable'; listMs?: number; appMemory?: AppMemory | null }
export interface ResponsivenessVerdict { samples: number; targets: { appMs: number; listMs: number; gitMs: number; pressure: number; swapInsPerSec: number }; appP95Ms: number | null; listP95Ms: number | null; listsLate: number; lists: { completed: number; timedOut: number; unavailable: number; sampled: number }; gitP95Ms: number | null; loadP95: number | null; pressureP95: number | null; swapInsP95PerSec: number | null; swapP95Pct: number | null; ok: boolean; misses: string[]; unknowns: string[]; appMemory?: (AppMemory & { at: number }) | null }
export function sampleResponsiveness(deps: Deps): Promise<ResponsivenessReading>;
export function readResponsiveness(deps: Deps, now?: number): ResponsivenessReading[];
export function judgeResponsiveness(readings: ResponsivenessReading[], targets?: { appMs?: number; listMs?: number; gitMs?: number; pressure?: number; swapInsPerSec?: number }): ResponsivenessVerdict;
export function renderResponsiveness(verdict: ResponsivenessVerdict): string;
export function percentile(values: Array<number | null>, p: number): number | null;

export interface InboxAccount { account: string; bots: string[]; keepLabels: string[] }
export interface InboxConfig { enabled: boolean; accounts: InboxAccount[]; ledger: string | null }
export interface InboxItem { id: string; repo?: string; title?: string; reason: string; type?: string; rule: string; why: string }
/** The inbox config from inbox.json (SHEPHERD_INBOX_CONFIG overrides the path). No file: { enabled: false, accounts: [], ledger: null }. `accounts` lists the inboxes, each read with its own token. */
export function inboxConfig(file?: string): InboxConfig;
export function inboxFile(env?: Record<string, string | undefined>, home?: string): string;
/** The reasons a thread may be marked done: state_change, author, subscribed, ci_activity, review_requested. */
export const INBOX_REASONS: string[];
export function classifyInboxActor(user: { login?: string; type?: string } | null | undefined, cfg: Pick<InboxAccount, 'account' | 'bots'>): 'owner' | 'bot' | 'human' | 'unknown';
/** Decides one notification from the facts fetched for it. Pure: { done, rule, why }. */
export function judgeInbox(n: object, facts: object | null, cfg: InboxAccount, keep?: string[]): { done: boolean; rule: string; why: string };
/** One poll of one account's GitHub notifications; apply: false judges and marks nothing. `d.state` is that account's folder. */
export function pollInbox(deps: Deps, acct: InboxAccount, opts?: { apply?: boolean; force?: boolean; api?: object }): Promise<{ skipped: true; nextAt: number } | { notModified: true; nextAt: number } | { account: string; listed: number; done: InboxItem[]; kept: InboxItem[] }>;
/** Polls every configured account with its own token, each in its own state folder; one account failing does not stop the rest. Writes the counts of all accounts to inbox-counts.json and the ledger. */
export function pollInboxes(deps: Deps, cfg: InboxConfig, opts?: { apply?: boolean; force?: boolean; apis?: Record<string, object> }): Promise<({ account: string; error: string } | { account: string; skipped?: true; notModified?: true; listed?: number; done?: InboxItem[]; kept?: InboxItem[] })[]>;
export function inboxStatus(deps: Deps, cfg: InboxConfig): { source: 'github-inbox'; accounts: Record<string, { nextAt?: number; days: Record<string, { markedDone: number; keptNow: number; byReason: Record<string, number>; byRule: Record<string, number>; updatedAt: string }> }> };
export function renderInbox(results: object[]): string;

export function spend(deps: Deps, opts?: { days?: number; now?: number }): Promise<Record<string, any>>;
export function renderSpend(report: Record<string, any>): string;
export function tierOf(model: string): 'cheap' | 'expensive' | 'other';

export const PLACE_LIMITS: {
  staleIntervals: number; defaultIntervalSec: number; blockMinutes: number;
  readingMs: number; minFreeGiB: number; load1PerCore: number; load5PerCore: number;
  busySwapIns: number; busyLoadPerCore: number; swapOutsPerSec: number;
};
export interface MiniState { open: boolean; why: string }
/** A connected laptop can still be ineligible for a new lane. */
export interface LaptopState { alive: boolean; eligible: boolean; why: string; ageMin?: number }
/** Owner-reported capacity from an absolute-path JSON snapshot, fresh within two minutes. Not a reservation. */
export interface PlacementHostState { id: string; local: boolean; eligible: boolean; why: string }
/** Owner guarantees atomic reuse of one machine per work ID, including concurrent invocations. Never run by placement. */
export interface PlacementProvisionConfig { command: string[]; idempotent: true; local?: boolean }
/** Why cloud is closed: by hand, a start it refused, or spent included compute (until the 1st, UTC). */
export type CloudBlockReason = 'manual' | 'refused' | 'spent';
/** A cloud block: repo null and no owner holds every repository; owner holds that owner's repositories (and lanes that name none). */
export interface CloudBlock { until: number; repo: string | null; owner?: string; reason?: CloudBlockReason; at?: number; start?: string; usage?: true; notified?: boolean }
export type CloudUsage = { owner: string; status: 'below' | 'reached'; usedCents: number; stopCents: number; /** Set when some use could not be proven free: usedCents is the most it can be, and this says why. */ why?: string }
  | { owner: string; status: 'unavailable' } | { owner: string; status: 'uncertain'; why: string };
/** `note` reports a recent failed start, unreadable usage, or the cost of waking a finished cloud worker. */
export interface CloudState { blocked: boolean; until?: number; minutesLeft?: number; reason?: CloudBlockReason; why?: string; at?: number; owner?: string; note?: string; usage?: CloudUsage[] }
export type PlaceDecision =
  | { place: 'cloud' | 'laptop'; why: string; reason?: never; fallback?: never }
  | { place: 'mini'; why: string; reason?: never; fallback?: 'laptop' }
  | { place: 'host'; host: string; why: string; reason?: never; fallback?: never }
  | { place: 'provision'; workId: string; provision: { command: string[] }; why: string; reason?: never; fallback?: never }
  | { place: 'wait'; why: string; reason: 'no-eligible-host'; capacityReason?: 'provisioning-unconfigured' | 'work-id-required' | 'local-capacity-unconfigured'; fallback?: never }
  | { place: 'wait'; why: string; reason: 'billing-unavailable'; capacityReason?: never; fallback?: never };
export type PlaceResult = PlaceDecision & { repo: string | null; local: boolean; miniOnly: boolean; mini?: MiniState; laptop: LaptopState; cloud: CloudState; hosts?: PlacementHostState[]; start?: { route: 'hub'; hub: string | null; command: string } | { route: 'command'; command: string[] } };
export function laptopState(beat: Record<string, any> | null | undefined, now: number): LaptopState;
export function decidePlace(input: { local?: boolean; miniOnly?: boolean; mini?: MiniState; laptop?: LaptopState; cloud: CloudState; cloudUnavailable?: string | null; hosts?: PlacementHostState[]; provision?: PlacementProvisionConfig; workId?: string; configured?: boolean }): PlaceDecision;
export function cloudBlocks(deps: Pick<Deps, 'state' | 'now'>, now?: number): CloudBlock[];
export type CloudScope = { repo?: string | null; owner?: never } | { repo?: null; owner: string };
export function blockCloud(deps: Pick<Deps, 'state' | 'now'>, opts?: CloudScope & { minutes?: number; spent?: boolean }): CloudBlock & { kept?: true; effective?: CloudBlock };
export function clearCloud(deps: Pick<Deps, 'state' | 'now'>, opts?: CloudScope): CloudBlock[];
/** Before it answers, records a block for each cloud start (`probes.starts`, by default the app's create_session calls in this Mac's recent histories) that was refused or found the included compute spent. A start that never answers is not judged. Starts are read only for a lane that may go to the cloud. */
export function place(deps: Pick<Deps, 'state' | 'now'> & Partial<Pick<Deps, 'copilotHome' | 'sql' | 'exchange'>>, opts?: { repo?: string | null; local?: boolean; miniOnly?: boolean; workId?: string }, probes?: { mini?: () => MiniState | Promise<MiniState>; laptop?: () => Promise<Record<string, any> | null>; starts?: () => Promise<Record<string, any>[]> | Record<string, any>[]; usage?: (owner: string, now: number, gh?: string) => Promise<{ usedCents: number; complete: boolean; uncertain?: string } | { uncertain: string } | { timedOut: 'billing usage' | 'repository list' | 'repository visibility history' } | null> }): Promise<PlaceResult>;
export function placeReport(deps: Pick<Deps, 'sql' | 'historyPath' | 'state' | 'now'>, opts?: { days?: number }): Promise<Record<string, any>>;

export type HostReleaseState = 'released' | 'incomplete' | 'unknown';
export type LossClassification = 'verified' | 'alive' | 'explicit-stop' | 'stopped' | 'missing-heartbeat' | 'unknown';
export type RecoveryAuthorityMode = 'write-resumption' | 'read-only-candidate';
export type ReceiptKind = 'abrupt' | 'planned';
export type DestinationOutcomeDisposition = 'already_applied_do_not_replay' | 'confirmed_absent_safe_to_apply';

export interface DestinationOutcome {
  key: string;
  destination: string;
  fencing: 'fenced';
  state: 'applied' | 'absent';
  ref?: string;
  disposition: DestinationOutcomeDisposition;
}

export const RECEIPT_SCHEMA_VERSION: 1;
export const PROVENANCE_SCHEME: 'shepherd-ed25519-v1';
export const LEASE_REF_PREFIX: 'refs/leases/';
export const HOST_RELEASE_VALUES: HostReleaseState[];
export const LOSS_STATES: LossClassification[];
export const AUTHORITY_MODES: RecoveryAuthorityMode[];
export const RECEIPT_KINDS: ReceiptKind[];
export const DEFAULT_MAX_RECOVERY_ATTEMPTS: number;

export interface ReceiptProvenance {
  scheme: 'shepherd-ed25519-v1';
  keyId: string;
  digest: string;
  signature: string;
}

export interface HostReleaseReceipt {
  schemaVersion: 1;
  kind: ReceiptKind;
  sessionId: string;
  host: string;
  pid: number | null;
  processGroup: number | null;
  processStartedAt: string | null;
  processStartRaw?: string;
  descendantsChecked: boolean;
  descendantsGone: boolean;
  livePids: number[];
  hostRelease: HostReleaseState;
  loss: LossClassification;
  observedAt: string;
  reasonCode: string;
  reason: string;
  card?: string;
  leaseToken?: string;
  schedule?: string;
  provenance?: ReceiptProvenance;
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  stat: string;
  zombie: boolean;
  processStartedAt: string | null;
  processStartRaw: string;
  startMs: number | null;
  command: string;
}

export interface WriterIdentity {
  pid?: number | null;
  processGroup?: number | null;
  pgid?: number | null;
  processStartedAt?: string | null;
  processStartRaw?: string | null;
  host?: string | null;
  remote?: boolean;
  exitCode?: number | null;
  exitSignal?: string | null;
  descendants?: Array<{ pid: number; processStartedAt?: string; processGroup?: number; pgid?: number }>;
  descendantPids?: number[];
  marker?: string;
}

export interface RecoveryScopeConfig {
  name: string;
  armed: boolean;
  disarmed: boolean;
  maxAttempts: number;
  session?: string;
  card?: string;
  /** Former card names whose recovery attempts share this card's budget permanently on apply. */
  previousCards?: string[];
  leaseToken?: string;
  schedule?: string;
  authorityMode?: RecoveryAuthorityMode;
  authorityRepo?: string;
  selectedWorkerId?: string;
}

export function deskLeaseRef(card: string): string;
export function abruptRecoveryFile(env?: Record<string, string | undefined>, home?: string): string;
export function abruptRecoveryConfig(file?: string): { enabled: boolean; scopes: Record<string, RecoveryScopeConfig> };
export function abruptRecoveryStateFile(stateDir: string): string;
export function recoveryIdentityDir(stateDir: string): string;
export function recoveryReceiptsDir(stateDir: string): string;
export function readAbruptRecoveryState(stateDir: string): { scopes: Record<string, any> };
export function canonicalJson(value: unknown): string;
export function parseProcessStart(value: string): { ms: number | null; iso: string | null; raw: string | null };
export function ensureRecoveryIdentity(stateDir: string): { dir: string; privateKeyPath: string; publicKeyPath: string; privateKeyPem: string; publicKeyPem: string; keyId: string; created: boolean };
export function loadRecoveryPublicKey(stateDir: string): { publicKeyPath: string; publicKeyPem: string; keyId: string } | null;
export function parseProcessTable(stdout: string): ProcessEntry[];
export function listHostProcesses(opts?: { psPath?: string; timeoutMs?: number; commands?: boolean }): Promise<ProcessEntry[]>;
export function inspectProcess(pid: number, opts?: { listProcesses?: () => Promise<ProcessEntry[]> }): Promise<(Omit<ProcessEntry, 'zombie'> & { processGroup: number | null }) | null>;
export function captureWriterIdentity(pid: number, opts?: { host?: string | null; sessionId?: string | null; marker?: string | null; listProcesses?: () => Promise<ProcessEntry[]>; hostname?: () => string }): Promise<{ pid: number; processGroup: number | null; processStartedAt: string | null; processStartRaw?: string; host: string; sessionId?: string; marker?: string } | null>;
export function inspectHostRelease(deps: Partial<Deps> | null, opts?: Record<string, any>): Promise<HostReleaseReceipt & { ok: true; receipt: HostReleaseReceipt; receiptPath: string | null; diagnostics: Record<string, any> }>;
export function verifyHostReleaseReceipt(receiptOrPath: HostReleaseReceipt | string, opts?: { stateDir?: string | null; state?: string | null; publicKeyPem?: string | null; now?: number; expectedKind?: ReceiptKind; expectedSessionId?: string | null; expectedHost?: string | null; expectedPid?: number | null; expectedProcessStartedAt?: string | null; expectedCard?: string | null; expectedLeaseToken?: string | null; expectedSchedule?: string | null; strictBindings?: boolean; requireAdmissible?: boolean }): { ok: true; valid: true; code: 'receipt-valid'; receipt: HostReleaseReceipt; receiptPath?: string } | { ok: false; valid: false; code: 'receipt-invalid' | 'receipt-untrusted' | 'receipt-tampered' | 'receipt-mismatch' | 'receipt-not-admissible'; error: string; receiptPath?: string };
export function verifyDurableCheckpoint(checkpoint: unknown, opts?: { sessionId?: string | null; verifyFiles?: boolean }): { ok: true; path: string | null; generation: number | null; nextStep: string | null; partialWork: string; artifacts: string[]; effects?: unknown; outstandingEvent: Record<string, any> | null } | { ok: false; code: 'incomplete-checkpoint'; reason: string };
export function verifyEffectsReconciled(effects: unknown, opts?: { requireFenced?: boolean; requireDisposition?: boolean; strictDeskShape?: boolean }): { ok: true; count: number; reconciled: true; outcomes: DestinationOutcome[] } | { ok: false; code: 'unresolved-effects'; reason: string; unresolved: any[] };
export function verifyDeskAuthority(authority: unknown, opts?: { authorityMode?: RecoveryAuthorityMode; authorityRepo?: string | null; sessionId?: string | null; card?: string | null; leaseToken?: string | null; fromToken?: string | null; currentLeaseToken?: string | null; selectedWorkerId?: string | null; schedule?: string | null; stateDir?: string | null; publicKeyPem?: string | null; now?: number; git?: (repoDir: string, args: string[]) => { status: number; stdout?: string; stderr?: string; error?: Error | null }; env?: Record<string, string | undefined> }): { ok: true; writeAuthorized: boolean; authorityMode: RecoveryAuthorityMode; authority: Record<string, any> | null; ref?: string; card?: string; leaseToken?: string; fromToken?: string; recoveryToken?: string; fromOwner?: string; fromHost?: string; supersededOwners?: string[]; selectedOwner?: string; selectedHost?: string; initiatedAt?: string; recoveredAt?: string; claimedAt?: string; receipt?: HostReleaseReceipt; destinationOutcomes?: DestinationOutcome[]; fencingCoverage?: Record<string, any> } | { ok: false; code: 'authority-missing' | 'authority-unverified' | 'stale-authority' | 'authority-conflict' | 'selected-worker-mismatch' | 'unresolved-effects' | 'receipt-invalid' | 'receipt-untrusted' | 'receipt-tampered' | 'receipt-mismatch' | 'receipt-not-admissible'; reason: string; writeAuthorized: false; unresolvedEffects?: any[] };
export function abruptRecoveryPrompt(opts: { predecessorId: string; selectedWorkerId?: string | null; name?: string | null; nextName?: string | null; card?: string | null; leaseToken?: string | null; fromToken?: string | null; checkpoint: { path?: string | null; generation?: number | null; nextStep?: string | null; partialWork: string; artifacts?: string[] }; destinationOutcomes?: DestinationOutcome[]; authorityMode?: RecoveryAuthorityMode; outstandingEvent?: Record<string, any> | null; cutover?: Record<string, any> | null; where?: string | null; deliveryProbe?: string | null }): string;
export function planAbruptRecovery(deps: Partial<Deps>, opts?: Record<string, any>): Promise<Record<string, any>>;
export function applyAbruptRecovery(deps: Partial<Deps>, opts?: Record<string, any>): Promise<Record<string, any>>;
export function renderAbruptRecovery(result: Record<string, any>): string;
