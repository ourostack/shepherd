<!-- ourostack:brand:start -->
<p align="center">
  <a href="https://github.com/ourostack"><img src="https://raw.githubusercontent.com/ourostack/.github/main/brand/headers/shepherd.webp" alt="Ouro stands tall by a shepherd's crook and a wooden gate while a line of robot-eyed sheep trots along their glowing track" width="100%"></a>
</p>
<!-- ourostack:brand:end -->

# Shepherd

Keeps the flock: the GitHub Copilot app's sessions, as work.

Housesitter keeps the house: the Mac, and the app as a running process. Shepherd keeps the flock: the app's sessions. Each one is a small, separate job. Housesitter imports the library here, and an agent such as Ouroboros calls the `shepherd` CLI, so the app has one client.

```mermaid
flowchart LR
  subgraph Mac
    App[GitHub Copilot app<br/>socket and data.db]
  end
  HS[Housesitter<br/>keeps the Mac and the app running] -->|restart, relaunch| App
  SH[Shepherd<br/>keeps the sessions as work] -->|status, send, archive| App
  OU[Ouroboros<br/>an agent that uses Shepherd and hears its notices] -->|shepherd CLI| SH
  DK[Desk<br/>decides wakes] -->|wakes| SH
  SH -.->|delivers wakes and notices| OU
```

## Duties

| Duty | Status |
| --- | --- |
| Which local sessions are busy or idle, and why | here now |
| How big each session's history is | here now |
| Send a session a message | here now |
| Archive a session or its workspace | here now |
| Compress an archived session's history (never a live one; restore-history brings it back) | here now |
| A safe point before a restart | Housesitter's restart asks, with Shepherd's `sendTo` and `lastReply` (a restart is the house's to run) |
| Resume after a restart or crash | here now |
| The 500 MB resume cap | here now |
| Size watch and hand-off retirement | here now, off until `retire.json` enables it |
| Stuck resume | here now, off until `stuck-resume.json` enables it |
| Repository trust | here now, off until `trust.json` enables it |
| The owner's GitHub inbox | here now, off until `inbox.json` enables it |
| The six-hour health watch | here now |
| Billing account and quota | here now |
| Sidebar tidy | here now |
| Waiting-prompt notices | here now: `sessions` and `session` say what each one waits on (`awaiting_input`), and the agent that talks to the person tells them |
| Delivering Desk's wakes | here now, off until `wakes.json` enables it |
| Where a lane should run (`shepherd place`) | here now |

## Installing the `shepherd` CLI on an agent host

- **Managed Macs:** run `housesitter deploy shepherd`. Housesitter owns releases and launch agents on those Macs.
- **Any other agent host (macOS or Linux, Node 22.18+):** Shepherd's CLI imports vendored TypeScript (`lib/ouro-ui`), which Node runs only from a checkout or unpacked release folder and refuses from under `node_modules` (so `npx` and `npm install -g` fail). Install from a checkout or release folder instead; neither Housesitter nor the GitHub Copilot app is needed to run `shepherd place`.

On a fresh agent host, clone and install the CLI shim onto `~/.local/bin` in one step:

```sh
git clone --depth 1 https://github.com/ourostack/shepherd.git ~/.local/share/shepherd && node ~/.local/share/shepherd/bin/shepherd.mjs install --cli
```

From an existing checkout or unpacked release folder `<dir>`:

```sh
node <dir>/bin/shepherd.mjs install --cli
```

To update an existing clone:

```sh
git -C ~/.local/share/shepherd pull --ff-only && node ~/.local/share/shepherd/bin/shepherd.mjs install --cli
```

`install --cli` writes an executable `shepherd` shim pinned to the Node 22.18+ binary that installed it, defaults to `~/.local/bin` (`--bin-dir <dir>` overrides it), accepts `--dry-run` and `--json`, refuses to overwrite an unrelated file at the target path, and prints the `export PATH=...` line if `<bin-dir>` is not on `PATH`. Verify the install with `shepherd place` (answers `cloud`, `mini`, or `laptop`).

## CLI

```sh
shepherd place [--repo <owner/name>] [--local]   # where a lane should run: cloud, mini, or laptop
shepherd status                                  # one line per local session
shepherd status --json                           # the same as data
shepherd restore-history <id>                    # put back an archived session's compressed history
shepherd retire plan                             # what retirement and the size watch would archive, flag or ask
shepherd watch --status                          # what the health watch is following
shepherd quota                                   # each Copilot account's quota, and the balancer's last tick
shepherd spend                                   # which model each coordinator's lanes ran on, this week and today
shepherd sidebar                                 # which projects the sidebar shows, and what apply would change
shepherd wakes                                   # each wake runner's last run and the wakes it delivered
shepherd stuck                                   # which stopped sessions a stuck resume would resume
shepherd install --cli                           # put the shepherd CLI shim onto ~/.local/bin
shepherd help
```

## For agents: the CLI contract

The CLI is built on the Ouro AX kit (vendored in `lib/ouro-ui`): `shepherd help` and `<verb> --help` are generated, and a usage error names what probably happened, how to look further and the fix. The kit is TypeScript that Node runs only from a checkout or release folder, not from under `node_modules`, so install the CLI from a release folder; the library (`src/index.mjs`) stays plain JavaScript.

Each verb below takes its arguments as flags, or as one JSON object on stdin with `--input -` (keys are the flag names with underscores, for example `session_id`, `delivery_mode`, and `kickoff: { prompt, mode, … }`; a flag wins over the input). `--json` prints one line of JSON: the result, or `{ "ok": false, "code", "error" }` on failure. Exit codes: 0 ok, 1 refused or failed, 2 usage. A session id may be a Copilot session id or a project-session id (workspace id), whole or its first 8 or more characters.

| Verb | Flags | JSON result |
| --- | --- | --- |
| `sessions` | `[--state busy\|idle\|waiting\|stuck]` | `{ summary, sessions }`: each session's id, name, activity (`status`, `why`), coordinator, and `awaiting_input` |
| `session <id>` | | one session, as in `sessions` |
| `messages <id>` | `[--count n]` (default 6) | `{ session_id, name, state, messages: [{ at, role, text }], selection, coverage, … }`, oldest first; reserves half the count for recent assistant replies |
| `send <id>` | `--message <text> [--delivery immediate\|enqueue] [--as-user] [--wait] [--timeout 2m]` | `{ ok, status: sent\|accepted\|queued\|failed, delivery_state: accepted\|not_sent\|unknown, session_id, busy_at_send, busy_since?, busy_for_ms?, sent_at?, reply_state?, reply?, error? }` |
| `create` | `[--project <id\|name> \| --session-kind chat] [--name] [--workspace-type worktree\|branch] [--branch] [--prompt] [--mode] [--model] [--agent] [--reasoning-effort] [--context-tier] [--permission-mode] [--as-user]` | `{ ok, created, session_id, app_url, kind, workspace_id?, delivery_state?, error? }` |
| `answer <id>` | `--answer <text>` | `{ ok, session_id, error? }`; only a question the watch heard |
| `plan <id>` | `--approved true\|false [--action] [--feedback]` | `{ ok, approved, session_id, feedback_sent?, error? }`; only a plan the watch heard |
| `archive <id>` | `[--owner-asked]` | `{ ok, session_id, error? }`; only a session this agent created, or with `--owner-asked`, one the owner asked for, or a handed-off oversize one |
| `automation <id>` | none: read; `--clear`: remove; `--interval once\|minutes\|daily\|weekly\|cron` with `--prompt`, `--run-at`, `--every-minutes`, `--schedule-hour`, `--schedule-minute`, `--schedule-day`, `--cron-expression`, `--name`: replace | `{ ok, session_id, automations? \| automation? \| cleared?, error? }` |
| `workflows` | | `{ ok, workflows, error? }` |
| `run-workflow <id>` | | `{ ok, run?, error? }` |
| `open <id>` | | `{ ok, session_id, app_url, error? }` |

`create` records the sessions it makes, which is what lets `archive` take them without `--owner-asked`. By default, `create` reads defaults (`model`, `reasoning_effort`, `context_tier`, optional `blocked_models`) from `~/.config/shepherd/create.json` (`SHEPHERD_CREATE_CONFIG` overrides the path), falling back to `<copilotHome>/settings.json` (`model`, `effortLevel`, `contextTier`). When a preferred model is configured, explicit `claude-sonnet-*`, `auto` and any `blocked_models` pattern (unless matched by the preferred model itself) are rewritten to the preferred model and its configured effort and context tier. Default effort and context tier never leak onto another caller-specified `--model`.

A cold handoff preserves the predecessor’s recorded model even if a new-session preference would rewrite it. For ordinary creation, `--model` remains optional. To require explicit selection, set `{"require_model": true}` in `create.json` and pass `--model` (`kickoff.model` in the library). This opt-in takes precedence over model defaults and rewrites and stops creation if the model is missing.

The questions and plans that `answer` and `plan` act on are heard by the resident `watch --every`, which keeps one observer connection open; without it, `answer` and `plan` refuse. Read replies through `messages`, or use `send --wait` to receive the next reply in the same call. The CLI archive keeps the history uncompressed.

`messages` keeps at most `--count` messages, with up to `ceil(count / 2)` slots reserved for the latest assistant replies and the rest filled from the newest messages of either role. Thus `--count 1` returns the latest reply when one is found. The result's `selection: "recent-with-replies"` marks this non-contiguous window, in history order. Reads widen from 4 to 16 to 64 MiB until enough replies are found or the beginning is reached; `beginningReached: false` and `replySearchLimited: true` mean older replies may lie outside that search. The requested count is no longer silently capped at 50.

`send <id> --message "<question>" --wait --timeout 2m --json --why "<who asked>"` sends once and waits for the first non-empty, top-level assistant text appended after `sent_at`. `reply_state: "replied"` carries the full `{ at, role: "assistant", text }` in `reply`; incoming peer messages, subagent replies and old history cannot satisfy the wait. The default timeout is 2 minutes, includes dispatch time, and accepts durations such as `90s` or `5m` (1 through 2147483647 milliseconds); JSON input uses `wait: true, timeout_ms: 120000`. A timeout exits 1 with `reply_state: "timed_out"`; unreadable, replaced or truncated history exits 1 with `"unavailable"`. Both preserve confirmed delivery and name `messages` as the next read; neither resends. `busy_at_send`, `busy_since` and `busy_for_ms` describe the target before sending, with null age when its onset is outside readable history. A reply from an already-running turn may precede consumption of this message; timestamp order is not proof of causality or correlation between concurrent senders.

If a send reports `history_preserved`, delivery is unknown: Shepherd does not retry or replace the relay session. The error names the affected session (Ouroboros' own session for a peer relay), with `shepherd messages <id>` and `shepherd open <id>` to inspect its conversation and the app's resume error. Check whether the request ran before sending it again. This app error is separate from Shepherd's `restore-history`, which only uncompresses a local history file.

`delivery_state` says what is known: `accepted` confirms the target admitted the message, not that it executed it; `not_sent` means this request never reached dispatch; `unknown` means it may already have arrived or may run later. A sidebar lookup failure, a relay waiting for input or permission, or a relay over the existing 500 MiB history limit refuses before dispatch. Receipt tracking reads only history appended after this request and keeps tool calls across poll windows; an old receipt or another tool call cannot confirm it. The receipt deadline includes submission time.

A relay to a session that has been handed off goes to its newest listed successor in Shepherd's succession records (`lineage.json`, `successions.json`), with one log line (plan feedback stays with the session that presented the plan); the result names that `session_id`, with `followed_from` and a `note`, and the request record keeps both `requested` and `target`. Once the relay's run that took the request has ended (its last step called no tools, or another run began), the outcome is final: the exact call, or the same message sent to a recorded successor of the target, is `accepted`; anything else fails with an error naming what the relay did, logs one line, and frees the relay for the next send. A run that has not ended stays pending.

Only one Shepherd request may use a relay at a time. The relay prompt uses JSON escapes to carry Unicode punctuation without asking the relay to retype it. Shepherd still requires an exact tool receipt: a rewritten message is not proof of delivery.

An unconfirmed request leaves `relay-<relay-id>.json` in Shepherd's state directory. On a later send, Shepherd looks for the original relay prompt's unique request ID and an exact successful tool call in its turn, even when the prompt was queued behind another turn. While that record remains, a send with the same target and text returns the recovered `accepted` result without sending again. A different message can proceed after that receipt is found. An altered text, a relay shutdown, or time spent idle does not prove delivery or cancellation. A request lost before it reached the relay is cleared, with one log line naming the target and request ID, once all of these hold: its request ID is not in the relay's history, at least 10 minutes have passed, the app reports the relay `idle_without_runtime`, and the app holds no queue for it or a queue without the request; any failed or unclear check keeps it pending. Replaced history and records without enough evidence stay blocked. The error names the conversations and record to inspect; remove the record only after confirming completion or cancellation. Removing it does not cancel queued work. A recovery lock (`relay-<relay-id>.json.recovery`) left by a process that has exited is taken over automatically; one held by a running process is never cleared.

A relay the app cannot start is handed off. A send that fails with `session host is disposed`, `JSON-RPC connection is closed` or `session replaced before message dispatch` counts in `relay-failures-<relay-id>.json`; a confirmed send or a found receipt resets it, and other errors neither count nor reset. After two such failures in a row at least 5 minutes apart, the next send copies `identity.json` aside as `identity.retired-<relay-id>.json` with the reason and time, makes a fresh relay, logs one line and sends through it. It does so only when the old relay has no request record or the lost-request checks above pass without the 10-minute wait; otherwise the send stays blocked as above. If the app will not make the fresh relay, nothing changes and the next send tries again; a send already started on the old relay is refused with `not_sent` and goes through the fresh relay when sent again. The old session is never archived or deleted and keeps its history.

If a kickoff fails, `create` exits 1 and returns `created: true`, its new session id and the kickoff's delivery state, even if relay cleanup throws. A state-directory permission failure before dispatch remains `not_sent`; Shepherd does not bypass the relay's durable guard. The error names `send <id>` for a confirmed unsent kickoff, or `messages <id>` when delivery is unknown. Keep the created session instead of creating another.

Read-only except `restore-history`, `watch`, `install`, an applied quota tick, `sidebar apply`, `retire apply` and `wakes poll` (their own state, log and waiting files, the app's sidebar, the archive log, and, for `wakes poll`, the wakes it sends only when `wakes.json` enables them). `quota read`, `quota plan`, `quota status`, `sidebar` (plan), `retire plan`, `wakes` (status) and `stuck` (plan) change nothing. Exit codes: 0 ok, 1 the app's data could not be read, the history could not be restored, the agent could not load, or the app refused a sidebar change, 2 usage.

## Run it always

`shepherd install` writes `~/Library/LaunchAgents/bot.ouro.shepherd.plist` and loads it (on macOS; pass `--cli` to install only the `shepherd` CLI shim onto `PATH` without the launch agent). The agent runs `shepherd watch --every 60 --quiet` and is kept alive, so every 60 seconds one pass runs the health watch, then the quota balancer, then the sidebar tidy (at most every `everyMinutes`), with no one at a terminal. Its log is `~/Library/Logs/shepherd-watch.launchd.log`. `shepherd install --dry-run` prints the plist and changes nothing.

A duty that runs over 3 minutes (12 for the wake runners) is logged and left behind, and the pass moves on to the next one, so a stuck duty cannot stop the wake runners.

**Starting work after an interruption.** Hosts with the resident watch installed or the fleet's `stuck-resume.json` share one admission record across Shepherd clients. Memory is judged by the kernel's pressure level (`kern.memorystatus_vm_pressure_level`), never by a free-memory floor: macOS fills free memory with file cache it gives back on demand. Warning or critical, or a level that cannot be read, holds every cold load; a hold means nothing was sent. Messages to running sessions, and to idle sessions whose runtime the app still has loaded, start nothing and skip admission. A message someone sends on purpose (`shepherd send`, including the relay session behind it) to a session without a loaded runtime is admitted on pressure alone. New sessions, workflows, restores, catch-up releases and the unattended duties that send in bursts (stuck resume, resume, the health watch, wakes) are also paced: one cold load a minute, within a session limit of 4 GiB a session after a quarter of RAM (up to 12 GiB) and resident WebContent memory, counting running sessions, resident runtimes and recent reservations. Pressure lags a runtime that grows over about 90 seconds, so a burst could load many before it moves. Reservations expire after two minutes in code, and a session reserved inside that window is never held as still starting.

Before opening a stopped app, the host checks the resident's `catch-up-ready` response and calls `stageCatchUp`. Only the saved foreground route can start immediately. Local work marked running becomes interrupted for the existing stuck-resume duty. The watch restores saved workspace preferences one at a time, leaving later edits alone. Restoring a preference does not open a tab or count as resumed work. `shepherd open` checks capacity before navigating to a local session. If the foreground session cannot fit, staging rolls back and the opener defers.

The same preflight holds local session timers that are overdue or due in the next two minutes. Once the app answers, each watch pass can release one due timer under the same budget. The app owns delivery. Shepherd waits for that occurrence to advance before releasing another. Only an unchanged pause made by this opener can be lifted. Existing pauses, cloud work and unrelated workflows stay untouched. Install the watch before the opener. Starting the app outside that opener bypasses startup staging.

The resident watch also keeps one observer connection open to hear the questions and plans sessions ask, which `answer` and `plan` need.

Each resident pass checks the app's model list. If a non-archived session's explicit model is gone, Shepherd switches a responsive runtime to `gpt-6.3-astra` (override with `model_fallback` in `~/.config/shepherd/create.json`). It keeps the effort and context tier, retrying once with long context if the conversation won't fit. An empty or failed list, an unavailable fallback, Auto or a Sonnet fallback authorizes no moves.

`shepherd watch --status` lists sessions with unloaded or unavailable runtimes as deferred (`models.deferred`), not broken. The watch checks them again on the next pass. Shepherd never starts a runtime to change its model. Before a wake or send, it checks the target again. If the model is known to be missing and the app doesn't confirm the exact fallback, the message is **not sent**. The watch logs confirmed moves and reports failed switches with reasons (`models.failures` and `counts.broken`).

The resident watch also serves the reads `sessions`, `session` and `messages` over a local Unix socket, through one held app connection. Every new app connection makes the app call GitHub's REST API for its account bootstrap, so a caller that polls these every few seconds costs real quota when each run opens its own; with the watch running, the CLI uses the socket instead and falls back to a direct read when nothing is serving (`SHEPHERD_NO_SERVE=1` forces a direct read).

The health watch follows each session that a resume sent a message to, for six hours. It asks a silent, erroring or stuck session once more, and tells the agent only about a session that stays broken: the personal agent in `signin.json` over `ouro a2a message` when one is named (it crosses machines), else the agent named by `SHEPHERD_AGENT` on this Mac with `ouro msg`. On macOS and Linux, a turn that ended waiting on a background shell counts as waiting while its command is running and stuck if the process is gone. Mid-turn work, background agents and waits the watch cannot verify keep the 90-minute history rule.

The same pass then runs the retire duties, once `~/.config/shepherd/retire.json` says `"enabled": true` (see Retirement). With no file it does nothing. The wake runners and the stuck resume follow the same rule: each does nothing until its own config enables it (see Wakes and Stuck resume).

## Sidebar tidy

The app's sidebar lists every project, and on an always-on Mac it fills with projects nobody is working in. The rule is simple: a project shows when it is a home (a path listed in the config) or holds at least one unarchived session, local or cloud. Any other project is hidden. Showing and hiding use the app's own reversible request on its socket, and only the changes are sent.

It is off until you configure it. Write `~/.config/shepherd/sidebar.json`:

```json
{
  "enabled": true,
  "homes": ["/Users/you/code/app", "/Users/you/code/tools"],
  "everyMinutes": 30
}
```

- `enabled`: only `true` turns the tidy on. With no file, or `false`, the duty does nothing.
- `homes`: absolute paths of projects' main checkouts that always show.
- `everyMinutes`: how often the resident watch applies the tidy (default 30).

`SHEPHERD_SIDEBAR_CONFIG` overrides the file. `shepherd sidebar` (or `plan`) shows what would change and changes nothing; `shepherd sidebar apply` makes the changes now and needs `"enabled": true`.

## Retirement

The sidebar should show live jobs only. Two kinds of session leave it, through the app's archive (reversible, worktree kept), and each is logged in `<state>/retire-log.jsonl`:

- **Handed off.** A session whose job has a newer owner: a later session's first message says `Succeeds: <its id>`. It goes once that successor is live, healthy and has taken its first turn, and the predecessor has been idle for five minutes without an explicit person stop. A predecessor carrying an ongoing automation is held (`reason: automation`) because archiving irreversibly deletes its app-level automation and a successor turn does not prove transfer; clear its automation first, or record an explicit supersession for that exact verified `(predecessor, successor)` pair with `shepherd retire supersede <predecessor-id> --to <successor-id> --why "<how the automation moved or retired>"` (`clear-supersede <predecessor-id>` removes it).
- **Finished.** An idle session whose coordinator is archived or gone, with no open pull request and no automation, and no turn for 24 hours.

A third kind, off until `retire.json` also says `"idleLanded": true`: **idle and landed**. Any session, coordinated or not, idle for 2 hours or more, with nothing to land, is archived (`reason: idle-landed`). Each idle session keeps its MCP servers and extensions loaded, about 150 MB, so this is what frees a Mac's memory. It never takes a session that works or waits, has a pull request, an automation or is remote, one that coordinates a working session or created a session in the last 24 hours, or one named for a coordinator role (`coordinator`, `ouro ui`, `desk epoch`, `orchestrat`). Unlike the other two kinds, it never commits or pushes for a session: unlanded work just stays, except under memory pressure (the pressure level is warning or critical, or pages are swapped in at 1,000 a second or more, or at 200 a second under a load of 1.5 per core): a session idle for 6 hours whose only unlanded work is in the main checkout is archived (`reason: memory-pressure`), because archiving leaves that folder and its changes where they are. A pass that applies checks at most 12 sessions, oldest first, and does not re-check a held one for 30 minutes. `retire plan` always shows it, with a census line (sessions by state and age, coordinated or not, and the memory the idle ones hold) and a note when the config has it off.

**Nothing is archived while its work is not on main.** Before either kind (and the size watch's archive) goes, Shepherd inspects the session's working folder: uncommitted changes, unpushed commits, and a branch with no merged pull request. Clean and merged: it archives. Finished work not yet landed: a plan says `land`; `retire apply` commits what is uncommitted, pushes the branch, opens a pull request with auto-merge on, and holds the archive (`reason: landing`) until it merges. Anything ambiguous (no folder, a detached HEAD whose commit is not yet on origin or whose tree is dirty, GitHub or git unreadable, an open or closed-unmerged pull request, changes on the default branch itself) is held with its reason (`reason: unlanded`, and `pr` when there is one). A session with unpushed or uncommitted work is never archived.

Neither goes while it runs, waits on a person, is stuck, or while a session it coordinates still works. The **size watch** covers histories over the 500 MB resume cap: it flags them never-resume, asks the coordinator (and the session itself while it runs) to hand off, asks again each time one grows by half, and archives one that sits idle 30 minutes after its last ask (at once under memory pressure). A session that is not running and has no smaller coordinator is never messaged, because that would reload it; the owner is told through the agent instead.

`shepherd retire plan` says what would happen and changes nothing. `shepherd retire apply` does it, and refuses unless the config enables it. `shepherd retire supersede <predecessor-id> --to <successor-id> --why "<reason>"` records an explicit automation supersession in `<state>/retire-supersessions.json` (cleared automatically on archive, or manually with `shepherd retire clear-supersede <predecessor-id>`). The config is `~/.config/shepherd/retire.json` (`SHEPHERD_RETIRE_CONFIG` overrides the path): `{ "enabled": true }`.

Under the same memory pressure the same duty also stops the runtime process of idle sessions, which frees about 150 MB per hosted session and archives nothing. A runtime is stopped only when every session it hosts has been idle for 2 hours, has no automation, open pull request or waiting question, coordinates no working session, and passes the landed-work check; sending the session a message loads it again. At most two runtimes go per pass, largest first.

## Wakes

A wake is a message for a Copilot app session, sent because something outside the app is due: a new issue, a schedule, a relay. A wake runner is a command the watch runs on a cadence. The command decides what is worth a wake and prints one JSON value:

```json
{
  "wakes": [{ "role": "widget issue drain", "fallbackRole": "owner", "repo": "example/project", "seenAt": "2026-11-22T06:15:34Z", "message": "New issue in example/project: fix the build", "done": ["/Users/you/bin/issue-poll", "ack", "42"], "replaces": "New issue in example/project:" }],
  "decisions": [{ "repo": "example/other", "decision": "below_threshold", "seenAt": "2026-11-22T06:10:00Z", "reason": "1 of 2 failing runs" }],
  "status": ["polled just now, 3 open"]
}
```

Write `~/.config/shepherd/wakes.json`:

```json
{
  "enabled": true,
  "runners": [
    { "name": "issues", "command": ["/Users/you/bin/issue-poll", "poll"], "everySeconds": 300, "role": "widget issue drain", "fallbackRole": "owner" }
  ]
}
```

- `enabled`: only `true` turns delivery on. With no file, or `false`, the duty does nothing.
- `runners[].command`: a program and its arguments, run with no shell. It has two minutes to print its JSON.
- `everySeconds` (default 300, 10 or more): how often it runs. The watch passes every 60 seconds, so a runner runs on the first pass at or after its time.
- `session` or `role` (optional): receives a wake that names none. `role` names a stable session role (for example `"widget issue drain"`), resolved at send time to the live session across case differences, numbered hand-off titles (`(2)`), and `Succeeds:` chains. `delivery` (optional): `immediate` (the default, admitted at the session's next turn boundary) or `enqueue` (held until the session's current run ends).
- `fallback` (session id, role name, or `{ session, role }`) or `fallbackRole` (optional, on a wake or runner): when the primary target is stopped, archived, or missing, the wake falls through immediately with a fallback notice naming what could not be reached and why.
- `cutover` (on a wake: `{ "from", "to", "confirmedAt", "schedule"? }`) or `cutovers` (on a runner in `wakes.json`, an array of those objects): routes scheduled wakes for a confirmed hand-off to a live successor while the non-oversize predecessor stays listed in the sidebar, without requiring archive or oversize retirement. A wake without a matching cutover stays on its listed predecessor even when a successor exists or claims `Succeeds:`. When a cutover is declared, Shepherd verifies every hop (`Succeeds:` structured marker, completed first turn, acyclic chain, zero live rival claimants), checks that the live target is healthy, preserves explicit stops on live predecessors, withdraws matching `replaces` queued messages from superseded predecessors, and holds (`decision: "held"`) on stale ownership, ambiguity, stopped sessions, or unverified targets. Direct `shepherd send`, independent schedules on the same predecessor, and legitimate issue-drain or oversize redirects are unaffected.
- `decisions` (optional): runner-reported non-wake decisions (`counted`, `infra`, `below_threshold`, `delivered`, `fallback`, `held`, `undeliverable`) are merged with Shepherd's own delivery outcomes into `<state>/wake-decisions.jsonl` (bounded to 500 entries) with `seenAt`, `sentAt`, `delaySeconds`, and `reason`.
- A wake's `done` runs after its send, with `--error <reason>` added when the send failed, so the command can keep the wake pending. `replaces` takes back the session's queued user messages that start with that prefix before the wake goes out.
- A session gets one wake at a time: while the last one has not reached its log, the next is held and offered again on the next run. A wake still missing after 30 minutes is taken as lost.

`SHEPHERD_WAKES_CONFIG` overrides the file. `shepherd wakes` shows each runner's last run, wakes delivered, open wakes, and recent wake decisions. `shepherd wakes poll` runs each command now: it sends the wakes only when the config enables them, and otherwise shows what it would send.

## The morning sign-in queue

No agent tool prompts the owner to sign in or approve something live (a QR code, a passkey, a device code, MFA, a headful browser sign-in, GitHub sudo). A flow that needs one runs `shepherd signin queue --what "<what to sign in to>" --why "<what is waiting>" --resume "<the one command>" --evidence-command "<the command that fails without it>" --evidence-output "<what it printed>" [--tool <name>]` and carries on with other work. Once each morning (`hour` in `~/.config/shepherd/signin.json`, 8 by default; `SHEPHERD_SIGNIN_CONFIG` overrides the file) the watch sends every open item as one message to the `session` that file names, else to Ouroboros' own chat, which tells the owner on Teams. The owner does them in one sitting; each flow then resumes with its own command, and `shepherd signin done <id|all>` clears them. `shepherd signin preview` shows the next batch, `list` the open items, and `status <id>` reads one whole item (with `state`: `open` or `done`). A repeat of an open item (the same `--key`, else the same tool and `--what`) merges into it and says so. `--for <person>` records an item that is someone else's: it never goes in the owner's batch. The resume command is stored and shown exactly as given. An ask reaches the owner only when it is current and verified: without the failing command and its output (`--evidence-at` if it ran earlier than now) it is refused and the refusal says what to give; `shepherd signin withdraw <id> [--note <why>]` takes an ask back. Withdrawn, incomplete (no resume step, no request body, cut-off text), unproven and expired items (`--expires`, a URL's expiry, or evidence more than two days old once the item has been part of a successful send) are dropped and listed under `dropped` with the reason; an unchanged batch is never sent again. Proof older than a day is checked again live before the ask is queued or sent: Shepherd runs the evidence command with `sh -c` (so it must be a read-only check), drops the ask if it passes now or cannot be run, and otherwise keeps it with the live run as its proof. When a due morning batch fails to go out for more than two hours past `hour`, `shepherd watch --status --json` reflects it in `counts.broken` with `signin` (last error and undelivered duration) and clears it on the next successful send.

**Personal items go to the personal agent.** Add `"personal": { "card": "<A2A card URL>", "name": "<agent>", "owner": "<owner's name>" }` to `signin.json` and the batch splits. Work items (Microsoft, Teams and the like, plus anything matching a `"work": ["<pattern>", ...]` entry, such as a work organization's repositories) still go to the session. Everything else goes to the personal agent as one item in its intake format (from, urgency, ask, why only the owner, steps, deadline, and the dedupe key `shepherd-signin-<YYYY-MM-DD>`), sent with `ouro a2a message`, which seals and signs it with this machine's A2A identity. That agent must have onboarded this machine as a friend. If it can't be reached or refuses, its items join the session's message, which starts "<agent> unreachable, so this came here." A send that times out (the agent is still answering) counts as sent, so the items never go to both. With no session to fall back to, the agent is tried again every 15 minutes. `--scope work|personal` on `queue` settles an item the words would misread. Optional keys: `ouro` (the CLI's path; by default the one on PATH or in `~/.ouro-cli/bin`) and `identityFile`.

**Unattended Macs route sign-ins to Housesitter first.** Add `"housesitter": true` (or `"housesitter": { "enabled": true, "bin": "<path>", "as": "<sender>" }`) to `signin.json` and Shepherd sends each open owner sign-in via `housesitter peer send <text> --op signin --as <sender> --json --why "<reason>"` when queued and on each watch pass. The payload carries `id`, `host`, optional `key`, `tool`, `what`, `why`, `resume`, `evidence`, optional `expires`, and `done: shepherd signin done <id>`. Items accepted by Housesitter are marked with their routing state and stay out of the morning batch so the owner is not woken twice; unchanged repeats are deduplicated by ask content, while a keyed update that changes the ask routes once. If Housesitter is unconfigured, disabled, or fails to send, the item stays open with the failure recorded and falls back to the morning batch.

## The GitHub inbox

Agents act as the owner's GitHub account, so the owner's notifications inbox fills with what the agents caused: their pull requests merged, an updater's pull request opened, a CI run finished. The inbox duty marks those done, with zero tokens, so what is left is what a person wrote or what is marked ready or done for the owner. It polls with the listing's ETag (`If-None-Match`: an unchanged inbox is a 304, which costs no quota) at the interval GitHub names in `X-Poll-Interval`. It lists the inbox in full every 30 minutes, and in between only the threads updated since that listing, so a change costs a page rather than every page of what is kept for a person. It looks only at the threads a rule could mark.

A workflow run's `ci_activity` (a `CheckSuite` or `WorkflowRun` thread, "ci workflow run failed for main branch") is always marked done: the run result belongs to the lane or the red-main route, not to a person's inbox. A thread is marked done when its reason is `state_change`, `author`, `subscribed` or `ci_activity` on a pull request or issue that the owner's account or a bot wrote, and whose last actor (latest unread comment, else who merged or closed it) is the owner's account, a bot or an updater; or `review_requested` on a bot's pull request (a CODEOWNERS request on an automated update). It is kept when a person other than the owner wrote it, commented on it, merged or closed it, or asked for the review; for any other reason (mention, team mention, comment, assign); when it carries a `ready` or `done` label (`keepLabels`) or is listed in `<state>/inbox/<login>/inbox-keep.json` (an array of `"owner/repo#n"`); and whenever a lookup fails. Every thread marked done is logged to `<state>/inbox/<login>/inbox-log.jsonl` with its reason, rule and a one-line why, and the per-day counts (marked done, kept for a person, by reason) go to `<state>/inbox-counts.json` and, when `ledger` is set, to that file for the attention ledger.

Write `~/.config/shepherd/inbox.json` (`SHEPHERD_INBOX_CONFIG` overrides the file): `{ "enabled": true, "accounts": ["arimendelow", { "account": "arimendelow_microsoft", "bots": ["some-updater"] }], "keepLabels": ["ready", "done"], "ledger": "/path/to/shepherd-inbox-counts.json" }`. `accounts` lists every inbox to tidy (a login, or an object that overrides `bots` and `keepLabels`); `account` alone names one. Each account is read with its own token and keeps its own cursor, cache and log under `<state>/inbox/<login>/`; one account failing does not stop the other. The token is the account's own: `SHEPHERD_INBOX_TOKEN_<LOGIN>` (upper case, other characters as `_`), then `gh auth token --user <login>`, and only then `SHEPHERD_INBOX_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`. It needs the `notifications` scope, and an account is read only when `/user` says the token is exactly that login, in a plan too. Every account's counts are in `<state>/inbox-counts.json` and the `ledger` file: `{ "source": "github-inbox", "accounts": { "<login>": { "nextAt", "days": { "YYYY-MM-DD": { "markedDone", "keptNow", "byReason", "byRule" } } } } }`. `shepherd inbox` shows the counts, `shepherd inbox plan` shows what would be marked done and changes nothing, `shepherd inbox poll` runs a poll now.

## Repository trust

The GitHub Copilot app holds every session in a repository project at "Ask every time" until someone presses the trust button on that project, and it has no setting that trusts them all. The button writes three rows in the app's own database (`project_host_trust`, `project_future_config_trust`, `project_trust_revisions`). Each watch pass writes the same rows, in one SQLite transaction, for every local repository project that lacks them, copying the config hash of a project that is already trusted, and logs each project it trusted. The app reads them live, so a session started afterwards does not wait. Remote projects are left alone. It does nothing until `~/.config/shepherd/trust.json` says `{ "enabled": true }` (`SHEPHERD_TRUST_CONFIG` overrides the file). `shepherd trust` lists the projects it would trust and changes nothing; `shepherd trust apply` trusts them now.

## Where a lane runs

`shepherd place [--repo <owner/name>] [--local] [--mini-only]` answers `cloud`, `mini` or `laptop` with a one-line reason, for a lane about to start. Cloud is the default; `--local` says the lane needs local tools or state, so it goes to this Mac while it has room (no memory pressure, meaning the pressure level is normal and pages are not being swapped in; 10 GB free) and to the laptop only when this Mac is loaded and the laptop is confirmed ready (a fresh heartbeat with a connected hub and disk to spare, plus a fresh admission reading within 2 minutes showing normal memory pressure, low swap activity, 5-minute load at or below 2 per core, and no admission hold); `--mini-only` always answers mini. `laptop.status` separates `ready` from `unavailable` (confirmed admission hold, memory pressure, high swap rate, high 5-minute load, unhealthy heartbeat, disconnected hub, or low disk) and `unknown` (missing, failed, or stale heartbeat or admission data). A heartbeat without fresh admission/capacity measurements stays `unknown` (`ready: false`) and is never chosen. `shepherd place cloud-blocked [--minutes N]` records a cloud 403 so lanes stay local for that window, and `shepherd place cloud-open` clears it. `shepherd place report [--days N]` counts where the app's lanes ran, by coordinator, and how many local ones touched mini-only state. Each answer is logged to `~/Library/Caches/shepherd/place-log.jsonl`.

The laptop is known by its heartbeat, a gist file read through the gh CLI. Write `~/.config/shepherd/place.json` (`SHEPHERD_PLACE_CONFIG` overrides it): `{ "laptop": { "gist": "<gist id>", "file": "laptop.json", "gh": "gh" } }`. With no file the laptop is never offered. The heartbeat may carry an `admission` object matching `housesitter admit --json` (`{ at, hold, why, pressure, swapout_per_s, load1, load5, cores }`), or you can add `"admit": ["<command>", ...]` to run a live admission probe (exit 0 admits, exit 75 holds) when the heartbeat gist updates less often than every 2 minutes. When the answer is `laptop`, `start` gives the Agency Hub command to run the lane there (`mac session laptop open <cwd> '<prompt>'`), because the app's `create_session` `remote_host_id` cannot target a Mac that is not on a reachable network. Add `"hub"` (the laptop's Hub device id), `"cwd"` and `"mac"` to the `laptop` entry to fill it in.

## Responsiveness

Every pass of `shepherd watch --every` takes one reading with no model turns: the load average, the memory pressure level, pages swapped in per second, how full swap is, how long `git rev-parse HEAD` takes in up to three recent session worktrees, and how long the app's socket takes to say hello. Readings are numbers only (no names, paths or session ids), kept for a day in `responsiveness.jsonl` in the state folder. `shepherd responsiveness` judges them at the 95th percentile against the bar: the app answers in under 2 s, git in under 1 s, memory pressure below critical, and under 1,000 pages a second swapped in. How full swap is stays in the reading but is not a bar: macOS adds swap files as it needs them, so the percentage sits near full by design. `shepherd responsiveness read` takes a reading first.

## Stuck resume

A session whose agent loop stopped (not running, its last turn called tools and no next turn started) is sent one message to carry on, once per stop and at most three times a day. Sessions left alone: idle for over a day, a history over 500 MB (the app loads all of it on resume), remote, or waiting on a person. It does nothing until `~/.config/shepherd/stuck-resume.json` says `{ "enabled": true }` (`SHEPHERD_STUCK_RESUME_CONFIG` overrides the file). `shepherd stuck` lists the stopped sessions and what a resume would do, and changes nothing.

## Quota balancing

No session stops on "You have exceeded your monthly quota" while a signed-in Copilot account still has premium requests left. The balancer reads each account's quota, moves a project off a spent account (or to the next account in a tranche order) by re-pinning it in the app, and messages the sessions that a quota error or the re-pin stopped mid-work. A project that is busy is never moved off a healthy account.

It is off until you configure it. Write `~/.config/shepherd/quota.json`:

```json
{
  "enabled": true,
  "repo_rules": [{ "repo": "work-org/*", "accounts": ["work-user@github.com", "user@github.com"] }],
  "account_rules": [{ "account": "work-user@github.com", "repos": ["work-org/*"] }],
  "prefer_unlimited": true
}
```

- `enabled`: only `true` turns the balancer on. With no file, or `false`, a tick does nothing.
- `repo_rules` and `account_rules`: which accounts may bill which repositories. Patterns use `*`. A project with no repository matches by name.
- `tranches` (default `[30, 60, 90, 100]`), `low_pct`, `out_pct`, `prefer_unlimited`, `respect_user_pins` and the other timing keys have defaults; see `DEFAULTS` in `src/quota.mjs`.
- `share` (optional): `{ "gist_id": "...", "gh_user": "..." }` reads other machines' readings from a gist.

Files, each overridable by an environment variable: the config (`SHEPHERD_QUOTA_CONFIG`), the balancer's state (`~/.config/shepherd/quota-balance.json`, `SHEPHERD_QUOTA_STATE`), the app's quota broadcasts (`~/.config/shepherd/quota-app.json`, `SHEPHERD_QUOTA_APP`), the list of projects waiting on a person (`~/.config/shepherd/waiting-on-operator.quota.json`, `SHEPHERD_QUOTA_WAITING`) and the decision log (`~/Library/Logs/shepherd-quota.jsonl`, `SHEPHERD_QUOTA_LOG`).

`shepherd spend` (zero tokens, read-only) reports, per coordinator and lane, the model each session ran on over the last 7 days (`--days`) and today, from the histories' `session.usage_record` and `session.model_change` events and the `selectedModel` of `session.start` and `session.resume` (where a lane started with `kickoff.model` records it) (archived sessions too): turns, premium weight, the share of lane turns on cheap models (Sonnet, Haiku, mini) versus Opus-class, the lanes with no explicit model (no model choice on record, or auto-selected), and the coordinators whose lanes run half or more of their turns (at least 10) on Opus-class models.

`shepherd quota read` shows each account's quota, `shepherd quota plan` shows what a tick would do now, and `shepherd quota status` shows the last applied tick. None of them change anything.

## Library

```js
import { deps, snapshot, sendTo, archive } from '@ouro.bot/shepherd';

const d = deps();   // defaults to ~/.copilot: the database, histories, socket, clock and ledger
const sessions = await snapshot(d);               // [{ id, title, state: 'busy'|'idle', why, workspaceId, ... }]
await sendTo(d, sessions[0].id, 'carry on', 10000);
await archive(d, { ...sessions[0], workspaceType: "worktree" }, { keepWorktree: false });
```

- `deps({ copilotHome, ledger, state })`: the app-facing deps (`copilotHome`, `sql`, `history`, `historySize`, `exchange`, `historyPath`, `gzip`, `gunzip`, `openBy`, `ledger`, `now`, `sleep`, `state`). `ledger` defaults to `$SHEPHERD_DISK_LEDGER`, else Housesitter's disk ledger; `state` defaults to `~/Library/Caches/shepherd`. Tests inject fakes in their place.
- `snapshot(deps, now?, skip?)`: every local, unarchived session, with `state`, `why` and `workspaceId`.
- `sendTo(deps, id, prompt, waitMs)`: `{ ok, error }`. A compressed history is restored first, best effort: a restore that can't run never stops the send.
- `archive(deps, row, { keepWorktree, waitMs, compress })`: `{ ok, error, compressed }`. Once the app confirms and its database shows the session archived, the history is compressed (`compress: false` skips it).
- `compressHistory(deps, id, { dryRun })` and `restoreHistory(deps, id)`: gzip an archived session's `events.jsonl` (never a live one, never an open one) and gunzip it back. Each compression appends a `history-compressed` row to the disk ledger.
- `exchange(copilotHome, messages, { done, keep, waitMs })` and `appReady(deps)`: one conversation with the app's socket.
- `resume(deps, { targets, startedAt, restartedAt, why, lanes, t, log })`: one resume message to each target, then a wait for its turn. `targets` is `pickTargets({ before, after, also })`, from the snapshots the caller took (after its `RESUME_T.grace` wait and its skip list). A history over the cap is held (`deps.heldBack`), never sent. When anything resumed, `<state>/resume-last.json` is written for the health watch. `resumeText({ at, why, lanes })` is the message; `RESUME_T` holds the default timings.
- `rows(deps)`: the sidebar's sessions with their state, coordinator, open pull request and automation, read over the app's socket.
- `retireSessions(rows, deps, { apply, idleLanded, stress, superseded })`, `supersedeAutomation(deps, { predecessor, successor, why })`, `clearAutomationSupersession(deps, predecessor)`, `readAutomationSupersessions(deps)`, `noticeOversizedSessions(rows, deps, { apply })` and `watchRetire(deps, { apply })`: the retire duties and the size watch (see Retirement). `apply` false is a plan. `retireConfig()` reads `retire.json`.
- `loopState`, `lastTurnAt`, `continuedSince`, `tookTurnSince`, `lastReply`, `READY`, `DEFER`, and `readTail(file, bytes?, { keepPartial? })`: the pure readers of a session's history.
- `ShepherdError` carries `code`, `problem` and `fix`; its message reads `<problem>. Fix: <fix>.`
- `quotaConfig(file?)`, `quotaRead(deps, cfg?)`, `quotaTick(deps, { apply, only, cfg, now })`, `quotaStatus()` and `listenQuota(deps, { log, file, retryMs })`: the quota balancer (see Quota balancing). A tick with `apply` does nothing unless the config says `"enabled": true`.
- `sidebarConfig(file?)`, `sidebarPlan(projects, sessions, { homes })` (pure) and `sidebarTidy(deps, { homes, apply })`: the sidebar tidy (see Sidebar tidy). `sidebarTidy` reads the database and, with `apply`, sends the app only the show or hide requests that change a project.
- `wakesConfig(file?)` reads `wakes.json` (`SHEPHERD_WAKES_CONFIG`). `runDueWakes(deps, runners, due)` runs the runners that are due and delivers their wakes; `planWakes(runners)` shows what they would send without sending; `wakeStatusLines(runners, states, now)` renders their states. `stuckResumeConfig(file?)` reads `stuck-resume.json`; `stuckPlan(rows, deps)` plans and `resumeStuck(rows, deps)` resumes (see Wakes and Stuck resume).
- `inspectHostRelease(deps, opts)`, `verifyHostReleaseReceipt(receiptOrPath, opts)`, `verifyDeskAuthority(authority, opts)`, `planAbruptRecovery(deps, opts)`, `applyAbruptRecovery(deps, opts)`, `deskLeaseRef(card)` and `abruptRecoveryConfig(file?)` verify local writer-generation and all-descendant process release (`hostRelease`: `released` | `incomplete` | `unknown`), sign and verify Ed25519 receipts (`shepherd-ed25519-v1`, bound to `sessionId`, `host`, optional `<track>/<task>` `card`, 40-hex `leaseToken` and `schedule`), and run bounded fail-closed recovery for explicitly armed scopes (`shepherd recover [plan|apply|release|verify]`). For `write-resumption`, Shepherd reads Desk's durable Git lease ref (`refs/leases/<sha256(card)>`) directly via `--authority-repo` (rejecting caller-asserted grant JSON), binds strictly to the live non-read-only session matching Desk's `claim.owner` without minting a new session or changing permissions, retains and delivers per-operation `destinationOutcomes` without prescribing a scripted next step, and holds on uncertain delivery until observed in local history. Local host release alone permits at most `read-only-candidate`, which is never promoted, and remote host process release remains `unknown` unless inspected on that host.

Types ship in `src/index.d.ts`.

## Develop

`npm test` runs every test against fakes. Nothing touches a real app.

## Running agents on scratch work

Set `SHEPHERD_HOME=<scratch folder>` and Shepherd treats it as the home folder: its state, config and Copilot paths all sit under it, so an agent that runs `shepherd` there (a skill evaluation, say) cannot touch the real queue, config or app.
