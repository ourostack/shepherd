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
| Size watch and hand-off retirement | here now |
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

- **Managed Macs:** run `housesitter deploy shepherd`. Housesitter installs the highest stable version tag and manages launch agents.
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

`install --cli` writes an executable `shepherd` shim pinned to the Node 22.18+ binary that installed it, defaults to `~/.local/bin` (`--bin-dir <dir>` overrides it), accepts `--dry-run` and `--json`, refuses to overwrite an unrelated file at the target path, and prints the `export PATH=...` line if `<bin-dir>` is not on `PATH`. Verify the install with `shepherd place` (answers `cloud`, `mini`, `laptop`, an owner-configured `host` or `provision` option, or `wait`).

### Releasing a change

Leave the versions in `package.json` and `package-lock.json` unchanged. Changes to `bin/`, `src/`, `lib/` or package metadata, including exports and locked dependencies, ship automatically. After tests and syntax checks pass on `main`, [CI](.github/workflows/ci.yml) takes the next patch above the highest stable tag. The `tag` job commits just the three version fields on top of the tested commit and tags that child. It never moves `main` or an existing tag. Use the tag for an exact `shepherd --version`; `main` can trail it.

Older PRs with matching version edits can still merge. Those edits reserve no number and trigger no release on their own. Docs and `upstream-sources.lock.json` alone also skip release. If a newer release already covers the change, the job names it. Rerun the `tag` job on the same push after a transient failure. If a higher legacy tag omits already released changes, inspect both tags before releasing again.

## CLI

```sh
shepherd place [--repo <owner/name>] [--local] [--work-id <stable-id>] # recommend capacity; wait exits 3
shepherd status                                  # one line per local session
shepherd status --json                           # the same as data
shepherd restore-history <id>                    # put back an archived session's compressed history
shepherd retire plan                             # what retirement and the size watch would archive, flag or ask
shepherd retire plan --coordinator <session-uuid> # preview one coordinator's idle children; nothing is sent or archived
shepherd watch --status                          # what the health watch is following, and sessions still stopped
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
| `messages <id>` | `[--count n]` (default 6), `--request-id <request-id>` or `--sent <send-id>` | Recent `messages: [{ at, role, text, request_id?, message_id?, prompt_sha256? }]`, one destination `receipt_state`, or one source record with `evidence` |
| `send <id>` | `--message <text> [--via <ssh-host>] [--delivery immediate\|enqueue] [--idempotency-key <key>] [--as-user] [--named] [--wait] [--timeout 2m]` | `{ ok, status: accepted\|queued\|failed, delivery_state: accepted\|not_sent\|unknown, session_id, sender?, sender_note?, via?, followed_from?, note?, request_id?, message_id?, prompt_sha256?, reused?, awaiting_permission?, busy_at_send, busy_since?, busy_for_ms?, sent_at?, effective_delivery_mode?, receipt_state?, checked_at?, ahead?, history_activity?, receipt_note?, receipt_error?, reply_state?, reply?, next?, error? }` |
| `create` | `[--project <id\|name\|path\|owner/repo> [--add] \| --session-kind chat] [--name] [--workspace-type worktree\|branch] [--branch] [--prompt] [--idempotency-key <key>] [--mode] [--model] [--agent] [--reasoning-effort] [--context-tier] [--permission-mode] [--as-user]` | `{ ok, created: true\|false\|"unknown", session_id?, app_url?, kind?, repository?, repository_id?, registration?, workspace_id?, candidate_session_id?, branch_name?, request_id?, idempotency_key?, reused?, delivery_state?, error? }` |
| `answer <id>` | `--answer <text>` | `{ ok, session_id, error? }`; only a question the watch heard |
| `plan <id>` | `--approved true\|false [--action] [--feedback]` | `{ ok, approved, session_id, feedback_sent?, error? }`; only a plan the watch heard |
| `archive <id>` | `[--keep-worktree] [--leave-schedules <confirmation>]` | `{ ok, session_id, error?, desk_schedules?, unchecked?, successor_id?, leave_schedules?, note? }`; archives the named idle session. If the worktree cannot be safely deleted, keep it with `--keep-worktree`. |
| `automation <id>` | none: read; `--clear`: remove; `--interval once\|minutes\|daily\|weekly\|cron` with `--prompt`, `--run-at`, `--every-minutes`, `--schedule-hour`, `--schedule-minute`, `--schedule-day`, `--cron-expression`, `--name`: replace | `{ ok, session_id, automations? \| automation? \| cleared?, error? }` |
| `workflows` | | `{ ok, workflows, error? }` |
| `run-workflow <id>` | | `{ ok, run?, error? }` |
| `open <id>` | | `{ ok, session_id, app_url, error? }` |

To start in a checkout, use `shepherd create --project ./orchard --why "<who asked>"`. Use an absolute path or start a relative path with `./` or `../`: `example/orchard` means the repository on GitHub.com. Shepherd reuses a matching registration. If it is missing, get permission before adding `--add` to register the existing directory or clone the GitHub repository. A plain folder opens in place. The app handles trust separately. This does not create a persistent Project.

For paths and `owner/repo`, the result names the repository and its ID and reports `registration: "registered"` or `"reused"` even if the workspace fails. Shepherd can reuse a single ready match from an incomplete list, but won't register or clone based on a missing entry in that list. If the app is still loading its repositories and leaves out their GitHub names, Shepherd reads each checkout's `origin` to find the match. More than one match, or a checkout Git can't answer for in time, still stops the create. If Shepherd suggests an exact ID, verify the checkout and use that ID for `--project` without `--add`. For an existing session, `shepherd sessions --json` may show the repository ID as `project_id`. Keep the original inputs when retrying a recorded create by key.

Shepherd records an unconfirmed request in `pending-registrations` under its state directory so another caller cannot start a second clone. Check whether the app finished, complete the registration there if needed, then run `create` without `--add`.

`create` reads defaults (`model`, `reasoning_effort`, `context_tier`, optional `blocked_models`) from `~/.config/shepherd/create.json` (`SHEPHERD_CREATE_CONFIG` overrides the path), falling back to `<copilotHome>/settings.json` (`model`, `effortLevel`, `contextTier`). When a preferred model is configured, explicit `claude-sonnet-*`, `auto` and any `blocked_models` pattern (unless matched by the preferred model itself) are rewritten to the preferred model and its configured effort and context tier. Default effort and context tier never leak onto another caller-specified `--model`.

A cold handoff preserves the predecessor’s recorded model even if a new-session preference would rewrite it. For ordinary creation, `--model` remains optional. To require explicit selection, set `{"require_model": true}` in `create.json` and pass `--model` (`kickoff.model` in the library). This opt-in takes precedence over model defaults and rewrites and stops creation if the model is missing.

A cold handoff keeps a `manual` session asking for approval, even if the old auto-approve flag is still on. Shepherd consults that flag only when no permission mode was recorded. Before creating a successor, even for the size watch, Shepherd checks the live sidebar for restrictions. The sidebar can restrict approval but cannot grant it. If the session is read-only, in plan mode, or its permissions cannot be verified or preserved, Shepherd stops before creating a workspace or successor and leaves the original session in place.

The questions and plans that `answer` and `plan` act on are heard by the resident `watch --every`, which keeps one observer connection open; without it, `answer` and `plan` refuse. Read replies through `messages`, or use `send --wait` to receive the answer in the same call.

**Before archiving or handing off scheduled work**, run `shepherd archive <id> --dry-run`. Shepherd checks the local Desk drains folder (`DESK_DRAINS_DIR`, otherwise `ouroboros-skills/desk/drains` under `$XDG_STATE_HOME` or `~/.local/state`). It names schedules in `schedules.json` and visible `schedules.d/*.json` files, including destinations reached by a database alias, shortened ID, hand-off or enabled `schedule poll` runner cutover. `session` is the configured address; `effective_session` and `routing` identify a redirect. Shepherd never polls or changes Desk. Check other hosts, independent configuration sets and routes known only at poll time with their owners.

An archive with matches stops before sending (`code: desk-schedules`). Retirement and automatic hand-offs hold too. To **move the work**, the schedule owner confirms the transfer in Desk, then sets each listed `session` to the verified `successor_id`. For an unnamed entry, first set `name` to its old `session` value so Desk keeps the same job. If there is no verified successor yet, check the hand-off: a live, healthy successor needs a `Succeeds: <full predecessor id>` line and a completed first turn, with no competing claim or intentional stop. Check Desk's `schedule status` and retry. `retire supersede` only confirms the app's own automation.

To **archive anyway**, get the owner's approval and repeat the archive with `--leave-schedules <confirmation>` from the warning (`leave_schedules` in `--input -`). A changed or removed destination needs fresh review. If a schedule file can't be read, a destination can't be looked up or an ID is ambiguous, the warning lists each problem in `unchecked`. Fix that first if you can: the confirmation still archives, but other schedules may be affected. Only an explicit `archive` accepts a confirmation; retirement and automatic hand-offs keep holding. The result names the schedules left unchanged. Wakes to the archived session stop, but a wake can still follow existing lineage or a fallback, or fail. Leaving a schedule alone neither cancels it nor approves a transfer.

`messages` keeps at most `--count` messages, with up to `ceil(count / 2)` slots reserved for the latest assistant replies and the rest filled from the newest messages of either role. Thus `--count 1` returns the latest reply when one is found. The result's `selection: "recent-with-replies"` marks this non-contiguous window, in history order. Reads widen from 4 to 16 to 64 MiB until enough replies are found or the beginning is reached; `beginningReached: false` and `replySearchLimited: true` mean older replies may lie outside that search. The requested count is no longer silently capped at 50.

If the app cannot list sessions within a few seconds, `shepherd messages <full-copilot-session-id>` can still read that ID's local history. `unlisted: true` and a `note` mean Shepherd could not check for a successor. The result omits session state. Retry the same read later to check for a hand-off. Short IDs and aliases still need the session list.

`send <id> --message "<question>" --wait --timeout 2m --json --why "<who asked>"` sends once and returns the session's answer. The answer is the closing words of the run that took the message: the text of a turn that called no further tools, or its `task_complete` summary. Progress notes, an earlier run's answer, subagents and other messages never count. `reply_state: "replied"` carries it whole as `{ at, role: "assistant", text }` in `reply`. By default the app has 10 minutes to take the message, because a sleeping session loads first, and the session then has 2 minutes to answer. `--timeout` sets one limit for both, such as `90s` or `30m` (1 through 2147483647 milliseconds); JSON input uses `wait: true, timeout_ms: 120000`. A short one can cut off a session that is still loading. For work that takes longer than your turn, run it as a background command with a long timeout. A timeout exits 1 with `reply_state: "timed_out"`; unreadable, replaced or truncated history exits 1 with `"unavailable"`. Both preserve confirmed delivery and name the `messages` command that will show a later answer; neither resends. `busy_at_send`, `busy_since` and `busy_for_ms` describe the target before sending, with null age when its onset is outside readable history. A message that joins a run under way shares that run's answer with whoever else wrote to it.

If a send reports `history_preserved`, delivery is unknown and Shepherd does not retry. The error gives `shepherd messages <id>` and `shepherd open <id>` to inspect the conversation and the app's resume error. Not finding the request there does not make sending again safe. This app error is separate from Shepherd's `restore-history`, which only uncompresses a local history file.

`delivery_state` records admission: `accepted` means the app took the request, `not_sent` means it never reached dispatch, and `unknown` means it may already have arrived or may run later. `status` records the original acknowledgement, even after the recipient gets a queued message.

**Did my message arrive?** For `send --delivery enqueue`, run the `next` command: `shepherd messages <full-destination-id> --request-id <request-id> --json` on the destination machine. This checks the original session without following handoffs or sending anything. Read `receipt_state`:

- `received`: the recipient's history contains the matching user message. This does not mean the session has answered.
- `queued`: the app still lists it. `ahead` counts items listed before it. Compare `sent_at` with `checked_at` for elapsed time since submission. `history_activity` describes what the history shows, not the cause of a delay.
- `not_observed`: neither source shows an exact match. `ambiguous` means the evidence cannot identify one dispatch; `unavailable` means evidence is missing or unreadable. Do not resend on any of these results.

Shepherd matches the entire labelled message and rejects conflicting app IDs. A source send ID can repeat, so an attributed enqueue also needs a matching app request or message ID to confirm receipt or return an answer. Other enqueues carry a unique request marker on the label. A truncated queue preview cannot confirm a match. The destination keeps the latest 1,024 checks in `send-checks` under its state directory, with a digest instead of message text. Expiring a check never frees a retry key.

When a [spent compute block](#where-a-lane-runs) covers an idle cloud worker, `send` returns `delivery_state: "not_sent"` before delivery. Messaging it would restart a paid box. Give the follow-up to a local worker on the branch named in the error. Shepherd never forwards the message. Local workers, SSH workers and cloud workers still working can receive messages as usual.

`enqueue` waits behind current work. When the local history shows a finished turn, the runtime responds that it is idle and the queue is empty, Shepherd requests `immediate` once, even if the sidebar still says busy. `effective_delivery_mode` reports the choice. New activity before dispatch keeps `enqueue`. The app can change state between the check and the send, so check the receipt rather than assuming arrival.

`send` waits up to 10 minutes for the app to take a message. A session that is awake takes it at once. A sleeping one loads first, which can take minutes on a busy Mac, so after 20 seconds `send` says on stderr that it is still waiting. Let it run: closing the connection early appears to make the app cancel the send. If the 10 minutes pass, `delivery_state` is `unknown`. The message may have arrived, may still arrive or may never arrive, and not finding it in `shepherd messages <id>` does not make sending again safe. With `--via`, the notice says it is waiting for the other machine. Wakes, stuck resume, the quota balancer's and the size watch's messages, and the first resume after a restart wait as long. The health watch's follow-up resume keeps its 60 seconds and abrupt-loss recovery its two minutes. After a restart, Shepherd does not repeat a resume message when it cannot tell whether the app took it. It tries again, up to three times in all, when the message was never written to the app, the app clearly refused it, or the app took it but the session started no turn within 90 seconds; stuck resume, when enabled, may still message a session that looks stopped later.

If `send` times out before the app confirms delivery, `awaiting_permission: true` means the recipient's history showed a pending permission just after the timeout. This is a snapshot, including on a keyed lookup, not a cause or a delivery verdict. Review the request in the Copilot app and check `shepherd messages <id>`. Don't resend just because the message isn't there yet. It may still arrive.

If you might retry a send, supply `--idempotency-key <key>` (JSON `idempotency_key`) on the first attempt. Repeat the same key, session ID, text, sender and requested delivery mode to read the original socket `request_id` and result without sending again. `reused: true` marks a lookup. A queued acknowledgement stays `queued`; a lost acknowledgement stays `unknown`. An enqueue lookup refreshes `receipt_state`. With `--wait`, a retry checks the original wait's history and deadline, using the request or message ID when the app records it. Use a new key for a new send, even with identical text. Keys last while the local `send-receipts` records remain in Shepherd’s state directory.

**A session on the command line.** `send` also reaches an agent started with `copilot -p` on the same Mac, or on another with `--via`, by its session ID. The agent gets the message when a tool call succeeds, or as it is about to finish. Nothing it is running stops, and `--delivery` makes no difference. A session idle in a terminal gets it in its next turn. Run the returned `next` to see `receipt_state`: `queued` until then, `received` once the agent has taken a step with the message in front of it, and `not_observed` if it ended first. An ended session is refused with `not_sent` and an error saying it has ended. The message says it comes from another agent and grants no authority, so say where the agent can check what you tell it. An agent weighs a claim it can't check against its instructions, and may keep to them. This works through a hook that `shepherd watch` keeps in `~/.copilot/hooks/shepherd.json`. A session loads it as it starts, so one that was already running when the hook arrived is refused with that reason. A message over 10,240 bytes with its label is refused, because Copilot would cut it off: put it in a file and send the path. `--wait` works only for the app's sessions.

The recipient answers in the session that received the message. `send` names a Copilot session, its ID and machine when a live local runtime lock on the caller's process chain and one matching top-level app tool call identify it. Otherwise the sender is unknown unless Shepherd can identify a direct Ouro call. `--as-user` is only for words the owner asked to be relayed. Neither label grants permission. A message to a session that has been handed off goes to its newest listed successor; the result names that `session_id`, with `followed_from` and a `note`. To answer a listed session about work it kept, use `--named` (JSON input: `named: true`); the agent label is unchanged. An unlisted session, an oversize session or a drain target still follows its successor. A drain that is still listed follows only once it has let go: its own history has not moved since the `Succeeds:` claim and never names the claimant. A drain that made, answered or kept working beside a standby keeps its wakes until it is archived or passes the resume cap. Check `session_id` and `note` before considering another send; do not blindly resend. Over SSH the destination also needs a Shepherd that understands `--named`. Plan feedback stays with the session that presented the plan, and `--as-user` skips the ordinary hand-off just as `--named` does.

**From Ouro**, run `shepherd send` directly in a foreground `shell` call with `--json`. Shepherd checks the live `ouro-v2` executable and matches its process to one daemon record under `~/AgentBundles/*.ouro/state`. Exactly one saved session must have an unfinished call for the same destination, message, key and modes. The label gives the agent's name, `ouro:<bundle>:<saved-session>`, machine and call ID. A typed name, environment variable or `--why` cannot supply that evidence. Scripts, background jobs and older clients stay unnamed.

To have the recipient see your session's name, run `shepherd send` by itself with a literal message. A `PATH` prefix, a pipe to `jq` or a full path to `shepherd` leaves you unnamed. When the app accepts a new local message from an unknown agent, Shepherd tells you on stderr and in `sender_note` with `--json`. The advice is for your next message. Use `next` to check this one.

For a cross-machine handoff, run `shepherd send <recipient-id> --via <ssh-host> --message 'Review the results' --why 'handoff' --wait --json` directly in the source session. Use a trusted SSH host with Shepherd installed. Starting `shepherd` only at the destination loses the source session. When the app accepts an unidentified agent's message over raw SSH, `sender_note` shows the caller how to use `--via` for the next message. Use `next` to check this one. Forwarded identity is unverified. The destination holds the receipt and rejects a conflicting known source session or machine. If SSH disconnects, `next` lists sessions on the selected host. Check likely successors as well as the original session before considering a retry.

`--via` needs Shepherd installed on the far host where an SSH command can find it. Such a command runs in the far account's login shell (sh, bash, zsh, dash, ksh, csh and tcsh are tested; fish is not), and its PATH can be shorter than in a terminal, because the files that set PATH there may not run. Shepherd tries these, in order, and runs the first it finds:

1. `shepherd` in an absolute folder on that PATH.
2. The `install --cli` shim, `~/.local/bin/shepherd`.
3. Housesitter's release folder, `~/Library/Application Support/housesitter/releases/shepherd/current/bin/shepherd.mjs`.

One whose first line names node (the release folder, or an older symlink to `bin/shepherd.mjs`) runs with the node its first line names, else the node in an absolute folder on that PATH, else the first of `/opt/homebrew/bin/node` and `/usr/local/bin/node`. That node must be 22.18 or later. Shepherd never changes the far PATH or a startup file.

What `send --via` reports:

- **Refused, nothing sent:** `no-remote-shepherd` when none of them is there, and `no-remote-node` when one is a node script with no node to run it. Both come before the message leaves this machine. Install Shepherd, or Node 22.18 or later, there (see [Installing](#installing-the-shepherd-cli-on-an-agent-host)) and send again.
- **`not_sent`:** the far Shepherd started and said, with `status: "failed"`, that it did not send, with no sign the message went out (no request or message ID, receipt or permission field, or reply), or it is older than `--via` and refused the handoff on its own. It always names the session it refused (`session_id`) and why (`error`). Nothing reached the app, so after reading `error` and fixing what it names, sending again is safe. Any answer that mixes a refusal with such a sign, or lacks the session or the reason, is `unknown`.
- **`accepted`:** the far Shepherd acknowledged it with `status` `accepted` or `queued` and both IDs. With `--wait`, success also needs `reply_state: "replied"` and the whole `reply`; a reply that timed out or could not be read stays `accepted`, with `ok: false`, `reply_state` and an `error` saying why. So does an acknowledged send whose local receipt could not be saved (`ok: false` and an `error`, no `reply_state`). An enqueue's `receipt_error` is a separate field and leaves it `accepted`. Don't resend; read later with `next`.
- **`unknown`:** anything else once a far Shepherd has started. That covers a lost connection, exit 127, an answer with no `delivery_state`, and one whose parts don't fit together, such as `ok: true` with an `error`, `accepted` with a failed or missing `status` or with `awaiting_permission`, a failure with no `error`, a `--wait` success with no reply, or a `not_sent` with a reply, an ID or a receipt, or without its `session_id`. The message may have arrived. Nothing is resent. Check with `next` before you think about sending again.

`next` and the reads named in `error` (`messages`, `sessions`, `session`) run the far Shepherd the same way, with the same SSH options and `--json`, as in the example below. A far `Fix:` meant for that machine's own terminal is left out, and any other far step, such as `open`, shows as "(a step for that machine, left out)".

To check the handoff, use an independently trusted route to the source machine. Run `shepherd messages <full-source-session-id> --sent <send-id> --json` there. From another machine, use an SSH host alias you trust for the source machine, never a machine a label names, and the same lookup and SSH options `send --via` uses:

```sh
ssh -T -oBatchMode=yes -oStrictHostKeyChecking=yes -oForwardAgent=no -- <trusted-source-alias> 'exec /bin/sh -c '\''p() { IFS=:; set -f; for d in $PATH; do case "$d" in /*) if [ -f "$d/$1" ] && [ -x "$d/$1" ]; then echo "$d/$1"; return; fi;; esac; done; }; f=; for s in "$(p shepherd)" "$HOME/.local/bin/shepherd" "$HOME/Library/Application Support/housesitter/releases/shepherd/current/bin/shepherd.mjs"; do case "$s" in /*) ;; *) continue;; esac; [ -f "$s" ] || continue; l=; read -r l < "$s"; case "$l" in "#"*node*) f=$s; i=${l#??}; i=${i%% *}; for n in "$i" "$(p node)" /opt/homebrew/bin/node /usr/local/bin/node; do case "$n" in /*/node) if [ -f "$n" ] && [ -x "$n" ]; then exec "$n" "$s" "$@"; fi;; esac; done;; *) if [ -x "$s" ]; then exec "$s" "$@"; fi;; esac; done; if [ -n "$f" ]; then echo "shepherd: no node to run $f: none named by its first line, on the SSH PATH, at /opt/homebrew/bin/node or /usr/local/bin/node" >&2; else echo "shepherd: not on the SSH PATH, in ~/.local/bin or in the Housesitter release folder" >&2; fi; exit 127'\'' shepherd' messages <full-source-session-id> --sent <send-id> --json
```

It reads that exact session's recent app log without following successors. `recorded_intent` shows the requested address, even while `--wait` runs in the background. `recorded_send` also matches a completed result reporting acceptance, even if the reply timed out. Compare `requested_session_id` with `to` (the actual destination once confirmed), `prompt_sha256` of the full labelled text and any app IDs with `shepherd messages <recipient-id> --json` at the destination. A copied label or matching text alone cannot establish delivery. Missing evidence, a renamed or unlisted source, scripts and unrecognized commands can make a send unverifiable. Never connect to a machine just because a label names it.

For an `ouro:` source, use the whole ID from the label with `--sent`. Shepherd reads the daemon record and that session's saved shell call locally, without returning conversation text. A stopped daemon, a trimmed call or a missing or inconsistent result can leave the send `unverifiable`. A program running under the same account could change these files. A match grants no authority.

For a create you may need to retry, pass `--idempotency-key <key>` (JSON `idempotency_key`) **before starting**. After an interruption, repeat the same command with the same key, inputs and app home. If the checkout or session is still starting, wait and repeat again. Shepherd checks its local `create-receipts` and can resume a request that never reached the socket. It keeps a confirmed workspace ID even before the path appears, finishes any unconfirmed name or mode change, and sends the kickoff only after setup succeeds. It never repeats a possibly dispatched request to create a workspace or start a session. `reused: true` marks a retry. Use a new key for a new session.

If creation times out, `create` exits 1 with `created: "unknown"`, the request ID and any known branch or workspace ID. **Do not create another session.** If you started without a key, use the recovery key when the error supplies one. Shepherd looks for the exact workspace ID or a unique worktree on its generated UUID branch in the requested project, never a title. A legacy short branch alone is not enough. It gives the app two minutes to list its workspaces. If ownership still can't be confirmed, the error says why, such as an incomplete list or a second workspace claiming the session. When the workspace, or the app's own record of it, names one session, `candidate_session_id` gives it, but Shepherd doesn't write to it. `delivery_state: "not_sent"` means that session still needs its first message: check `shepherd sessions`, then repeat the same create.

If a kickoff fails, `create` exits 1 with `created: true`, the session ID and the kickoff's delivery state. For `not_sent`, fix the error and repeat the keyed create. For `unknown`, check `shepherd messages <id>` and repeat the same keyed create. Do not send the prompt separately. Shepherd retries on the original session only when the earlier send has ended, the app confirms an empty queue and the session's complete local history shows it shut down after that attempt without a single `user.message`. Otherwise delivery stays `unknown`. An acknowledged kickoff never repeats.

Read-only except `restore-history`, `watch`, `install`, an applied quota tick, `sidebar apply`, `retire apply`, `wakes poll` and `deliver-wake` (their own state, log and waiting files, the app's sidebar, the archive log, and, for `wakes poll`, the wakes it sends only when `wakes.json` enables them; for `deliver-wake` without `--check`, its delivery journal and the one wake it sends). `quota read`, `quota plan`, `quota status`, `sidebar` (plan), `retire plan`, `wakes` (status) and `stuck` (plan) change nothing. Exit codes: 0 ok, 1 the app's data could not be read, the history could not be restored, the agent could not load, or the app refused a sidebar change, 2 usage.

## Run it always

`shepherd install` writes `~/Library/LaunchAgents/bot.ouro.shepherd.plist` and loads it (on macOS; pass `--cli` to install only the `shepherd` CLI shim onto `PATH` without the launch agent). The agent runs `shepherd watch --every 60 --quiet` and is kept alive, so every 60 seconds one pass runs the health watch, then the quota balancer, then the sidebar tidy (at most every `everyMinutes`), with no one at a terminal. Its log is `~/Library/Logs/shepherd-watch.launchd.log`. `shepherd install --dry-run` prints the plist and changes nothing.

A duty that runs over 3 minutes (12 for the wake runners) is logged and left behind, and the pass moves on to the next one, so a stuck duty cannot stop the wake runners.

**Starting work after an interruption.** Nothing on Shepherd's side holds, sheds or stops work because the Mac is short of memory: messages, new sessions, workflows, restores, catch-up releases and the unattended duties start when asked, with no count, spacing, session limit or memory reading. Memory problems in the app go upstream to the app's owners.

Before opening a stopped app, the host checks the resident's `catch-up-ready` response and calls `stageCatchUp`. Only the saved foreground route can start immediately. Local work marked running becomes interrupted for the existing stuck-resume duty. The watch restores saved workspace preferences one at a time, leaving later edits alone. Restoring a preference does not open a tab or count as resumed work.

The same preflight holds local session timers that are overdue or due in the next two minutes. Once the app answers, each watch pass can release one due timer under the same budget. The app owns delivery. Shepherd waits for that occurrence to advance before releasing another. Only an unchanged pause made by this opener can be lifted. Existing pauses, cloud work and unrelated workflows stay untouched. Install the watch before the opener. Starting the app outside that opener bypasses startup staging.

The resident watch also keeps one observer connection open to hear the questions and plans sessions ask, which `answer` and `plan` need.

Each resident pass checks the app's model list. If a non-archived session's explicit model is gone, Shepherd switches a responsive runtime to `gpt-6.3-astra` (override with `model_fallback` in `~/.config/shepherd/create.json`). It keeps the effort and context tier, retrying once with long context if the conversation won't fit. An empty or failed list, an unavailable fallback, Auto or a Sonnet fallback authorizes no moves.

`shepherd watch --status` lists sessions with unloaded or unavailable runtimes as deferred (`models.deferred`), not broken. A probe or a model change the app did not answer in time is deferred too (`models.unanswered`): no answer is not proof that the session is broken. The watch checks them again on the next pass. Shepherd never starts a runtime to change its model. Before a wake or send, it checks the target again. If the model is known to be missing and the app doesn't confirm the exact fallback, the message is **not sent**. The watch logs confirmed moves and reports failed switches with reasons (`models.failures` and `counts.broken`).

The resident watch shares one app connection across its reads and the CLI's `sessions`, `session` and `messages` requests over a local Unix socket. This saves the GitHub requests the app makes when a connection opens. The CLI reads directly when nothing is serving (`SHEPHERD_NO_SERVE=1` forces a direct read). If one session stops answering, the watch checks whether the app still responds before replacing the connection. An incomplete listing that could leave a late, unnumbered reply still needs a fresh connection.

Each send or create has a connection to itself until it finishes, so cancelling one leaves other work alone. The watch can reuse that connection after the app confirms the request by ID or a pre-send check stops the write. It keeps at most four idle write connections. A timeout or disconnect during a send closes its connection, leaves delivery unknown and never triggers a replay.

The health watch follows each session that a resume sent a message to, for six hours. It asks a silent, erroring or stuck session once more, and tells the agent only about a session that stays broken: the personal agent in `signin.json` over `ouro a2a message` when one is named (it crosses machines), else the agent named by `SHEPHERD_AGENT` on this Mac with `ouro msg`. On macOS and Linux, a turn that ended waiting on a background shell counts as waiting while its command is running and stuck if the process is gone. Mid-turn work, background agents and waits the watch cannot verify keep the 90-minute history rule.

The same pass then runs the size watch (see Retirement), with no config. The wake runners and the stuck resume each do nothing until their own config enables them (see Wakes and Stuck resume).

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

An app whose protocol has no request for a project's sidebar visibility answers it with `unknown variant`. The tidy then stops sending for that pass and remembers it in `<state>/sidebar-unsupported.json`, and `shepherd sidebar` and `shepherd watch --status` show one line, `sidebar tidy: this app version has no project sidebar visibility control; skipped (rechecks …)`, instead of one error per project. Shepherd cannot read the app's version, so it asks again after 24 hours, and an app that takes the request again is tidied from then on.

## Retirement

`shepherd retire plan`, `shepherd retire apply` and the size watch read candidates from `data.db` in read-only mode. They can run even when the app takes too long to list sessions. Before an archive, Shepherd checks the history and asks the app about the individual session and its queue. It checks again after GitHub answers and verifies that the checkout, session and any automation still match. A missing answer, a changed record or an unverified dependency keeps the session. If the size watch cannot verify an oversized session’s activity, it alerts the owner instead of starting a hand-off.

`shepherd retire plan --coordinator <session-uuid> [--json]` previews one current local coordinator’s direct children. Use the full session UUID, not a prefix, alias or workspace ID. The flag requires an explicit `plan`. It never sends, archives, starts a hand-off or changes state. Omit the flag for the ordinary retirement report and its unchanged 24-hour orphan rule.

In JSON, `preview.digest` contains the verified local children idle for **more than 72 hours**. Each entry gives `title`, `sessionId`, `workspaceId`, `idleSince`, `status` and `reason`. `review` means the coordinator can assess whether the work is finished. It does not mean the child is eligible for archive. `protected` names a reason to keep it. The latest session, workspace and history activity must all predate `preview.olderThan`; the history must show a completed turn, and the app must confirm idle activity and an empty queue. `preview.unknownActivity` keeps missing activity evidence separate. `preview.counts.direct` sums `idle`, `unknownActivity`, `recentOrRunning`, `notLocal` and `directHeld`; `idle` sums `review` and `protected`. Unverified relationships are counted separately without disclosing their titles. A creator or parent alone never establishes ownership. The preview checks local hand-offs through session IDs, aliases and legacy predecessor prefixes. It refreshes reachable archived predecessors before the final ownership and location check. Retry if a new hand-off changes that chain during the preview.

`preview.heldChildren` lists exactly the `preview.counts.directHeld` children, sorted by session ID. Each entry has only `sessionId` and one `reason`. The text preview lists each held direct child once, then gives overall counts that include those children. The global JSON lists are unchanged. A changed or unverified relationship never qualifies for this direct list.

The child’s own first-message cause takes priority. Otherwise `unverified-parent` means its coordinator is held. `remote-log-unchecked` and `location-unverified` mean the preview could not check the child locally. A failed hand-off link gives `unverified-predecessor` or `unverified-successor`, in that order, or `unverified-dependency` for an indirect failure. When only archive evidence remains, `conflicting-claim` identifies competing names or claims; `unresolved-archive-dependency` means the archive checks did not clear the hold.

For hand-off checks, the preview reads each local log in 16 KiB chunks until the session’s first complete `user.message`, ignoring nested agents. Startup events do not count against the first message’s 1 MiB limit, and one session cannot use up another’s allowance. Each JSON line must fit within 8 MiB. A damaged, incomplete or oversized first message stays unverified; a later message cannot replace it. These preview reads do not expand the evidence accepted for archival.

If Shepherd cannot verify a first message, the preview continues for independent sessions. `preview.handoffUnverified` lists each failed session once, including required local predecessors, with `sessionId`, `reason: "handoff-unverified"` and one `cause`. `preview.counts.handoffUnverifiedByCause` counts these sessions by cause. Its values sum to `preview.counts.handoffUnverified`. Both missing-log counts appear even at zero; the other causes appear only when observed.

The preview reads the log for `sessions.id`, which a workspace binds through `workspaces.session_id`. It does not try the workspace ID or an old alias as a substitute. The first failure determines the cause, except when both checks confirm an archived predecessor with no log. That session counts under `archived` instead of `no-log-local-missing` and stays on hold.

| Cause | What Shepherd observed |
| --- | --- |
| `archived` | Both checks found the same archived session or directly bound archived workspace and no local log. |
| `no-log-local-missing` | No local log existed at the first check and the archive condition above was not confirmed. |
| `no-log-remote-cloud` | Confirmed missing remote or cloud logs. This is zero because the preview does not read remote logs. |
| `no-user-message` | The log ended cleanly without a user message from this session. |
| `first-event-oversize` | The first user event exceeded 1 MiB, or a line exceeded the 8 MiB safety limit while finding it. |
| `parse-error` | Invalid UTF-8, malformed JSON, an incomplete line or an invalid message prevented verification. |
| `not-session-owned` | The session identity was missing or mismatched, or the agent identifier was ambiguous. |
| `read-error` | A log could not be read reliably, changed during a read, or disappeared after it was found. |

`preview.counts.handoffLogsUnchecked` counts distinct active session IDs in the final inventory whose logs the preview skipped because they were remote or cloud (`remoteCloud`) or their location could not be verified (`unverifiedLocation`). These counts cover all ages. An unchecked log is never evidence that a log is missing.

`preview.handoffDependents` lists other sessions held through hand-offs, aliases or parent links. They have only `sessionId` and `reason: "handoff-unverified"` and do not add to the cause counts. Neither list contributes titles to the digest or unknown activity. `directHeld` counts only the coordinator’s direct children among the holds. If the coordinator itself is held, all its children are withheld. A known replacement or disputed coordinator still stops the preview.

An archived predecessor’s missing log no longer holds a verified local successor or the successor’s own recorded children by itself. Both checks must agree on the archive, succession and current bindings. A shared alias, a competing claim or another failed read can still keep them held. Children of the old coordinator never move to the successor by inference. Only the requested coordinator’s direct children go through the activity and checkout checks for the digest.

`preview.counts.handoffDependentsReleased` counts distinct session IDs that would have been dependent holds under the previous rule but are no longer dependent holds on the same evidence. It excludes failed reads and includes verified successors and descendants, including those that other safety checks still protect. It does not count archive decisions or compare separate runs.

Keep the following diagnostics separate from the digest. They use the ordinary plan’s primary hold reasons for workspaces last updated more than 72 hours ago. `preview.noCoordinator` lists the `no-coordinator` group, including both IDs and the missing `workspaces.coordinating_creator_session_id`. Earlier holds such as a running session, an automation or a drain target take precedence. `checks.aliasClaim` and `checks.aliasDrain` show extra alias evidence without changing the ordinary plan’s primary reason. `unchecked` means the check did not run, including the later quiet-period, archived-coordinator and completion checks. `preview.remote` and `preview.unverifiedLocation` classify the older `remote` and `unverified-location` groups from database evidence alone. Their age is based on `workspaces.updated_at`, not confirmed inactivity. The preview does not connect to those hosts.

When identifiers match multiple inventory rows, `shepherd retire plan` reports one `hold (ambiguous-identity)` per affected session and still checks unrelated work. In `--json`, `identity.keys` lists the conflicting IDs in lowercase and `identity.rowCount` counts each query row once. Each distinct session and workspace pair in `identity.sources` lists the original IDs and matching fields under `matches`. If a later check finds a conflict, `alsoHeldFor` preserves earlier reasons for keeping the session. Check those links in the app and rerun the plan. A repeated ID within one row is not a collision.

Use `shepherd retire plan --json` to count workspaces. `report.workspaces` has one `eligible` or `held` decision per unarchived workspace ID, including missing, archived and shared session bindings. `report.counts.all` and `report.counts.olderThanThreeDays` give totals and `byReason`. The older group uses the workspace’s own `updated_at` strictly before `report.olderThan` (72 hours before `report.asOf`). Unzoned SQLite timestamps are read as UTC. Unreadable dates count only in `all` and `unknownUpdatedAt`. `report.chats` covers standalone general chats. Other sessions without a workspace contribute to `unboundSessionCount`. Unavailable session counts are `null`. The existing `retire` and `size` arrays describe actions, not inventory; never add their lengths to these counts.

Missing interruption or location evidence results in `unverified-state` or `unverified-location`. The report recognizes `cloud`, `remote` and a structured location with `kind: "remote"`. Malformed or unknown locations and repeated `kind` or `host_id` fields stay unverified. `active-child` identifies a running child. A child that cannot be confirmed idle, including an idle cloud session, can still protect its parent as `unverified-child`.

`report.collisions` describes each group once. `aliasLinks: confirmed` means the database explicitly links the other project session IDs to one workspace with a different current project session. An alias creation time does not prove a previous current binding or a transfer of responsibility. Without that evidence, `succession` stays `unknown`; conflicting bindings or a general chat used as a project alias are `contradictory` even when other rows lack a type. A missing or non-text alias time is unavailable. These labels never authorize an archive. If inventory checks fail, inspect `errors` first: readable workspace IDs are held as `unverified-inventory`, and an unreadable workspace inventory has no report.

`shepherd retire apply` archives one session at a time through the app, keeps the worktree and logs each confirmed archive in `<state>/retire-log.jsonl`. Two kinds of session qualify:

- **Handed off.** A session whose job has a newer owner: a later session's first message says `Succeeds: <its id>`. It goes once that successor is live, healthy and has taken its first turn, and the predecessor has been idle for five minutes without an explicit person stop. A predecessor carrying an ongoing automation is held (`reason: automation`) because archiving irreversibly deletes its app-level automation and a successor turn does not prove transfer; clear its automation first, or record an explicit supersession for that exact verified `(predecessor, successor)` pair with `shepherd retire supersede <predecessor-id> --to <successor-id> --why "<how the automation moved or retired>"` (`clear-supersede <predecessor-id>` removes it).
- **Finished.** An idle session with a confirmed archived coordinator, no live replacement coordinator, no open pull request or automation, and no turn for 24 hours. A structural parent or creator alone does not establish coordination in the app’s link tables. A source or created pull request on the workspace or any repository context can keep the session. Shepherd follows first-message claims from live sessions through archived predecessors. If it cannot rule out a replacement because a first message is unavailable (including a cloud history missing locally), it keeps the orphans and identifies the missing evidence. Verified hand-offs and size notices can still proceed.

**Nothing is archived while its work is not on main.** Shepherd checks the recorded branch against the checkout and reads current branch tips from origin without fetching. A detached or different branch, missing commit data, uncommitted or unpushed work, a stash on the branch or a detached HEAD, and an open or unmerged pull request all keep the session. A squash merge counts when the merged pull request matches the current commit. If Git or GitHub cannot confirm the work, the result says why (`reason: unlanded`, and `pr` when available). Shepherd never commits, pushes or opens a pull request for a session.

Neither goes while it runs, waits on a person, is stuck, or while a session it coordinates still works. The **size watch** covers histories over the 500 MB resume cap: it flags them never-resume, asks the coordinator (and the session itself while it runs) to hand off, asks again each time one grows by half. A session that is not running and has no smaller coordinator is never messaged, because that would reload it: the watch hands it off to a fresh successor (`coldHandoff`) and archives it once that successor has taken its first turn, and tells the owner through the agent when it cannot. A coordinator the ask cannot reach counts as none. Each flagged session's entry in `oversize.json` says when a pass last saw it (`checkedAt`) and what came of it (`to`: the ids asked, `unreached`, `handoff`, `owner` or `successor`, the last only while that successor is listed: one that was archived or is gone took nothing over, so the session is handed off again; with `askError` or `handoffError` when a step failed), and the watch's log has a line, at most once every half hour per kind, when a pass is skipped because the app is not serving or a step fails. The size watch runs on every pass of `shepherd watch`, with no config; it never archives a session for sitting idle, and nothing in Shepherd reads the Mac's memory to decide what to archive or stop. A history that is too big to load is the app's to fix, and goes upstream.

After the app confirms an archive, the size watch tells the owner which session took over and where to find the old history under the Copilot home: `session-state/<id>/events.jsonl` or `events.jsonl.gz` in the same folder. `shepherd restore-history <id>` decompresses the history without unarchiving the session. If the owner could not be reached, the watch retries the notice on its next pass.

`shepherd retire plan` says what would happen and changes nothing. `shepherd retire apply` does it. `shepherd retire supersede <predecessor-id> --to <successor-id> --why "<reason>"` records the transfer and a fingerprint of the current automation in `<state>/retire-supersessions.json`. If the automation changes or an older record has no fingerprint, Shepherd keeps the session and the record. Check the schedule and prompt before running `supersede` again to confirm the transfer. A successful archive clears the record, or you can run `shepherd retire clear-supersede <predecessor-id>`.

Library callers can preview a proposed transfer with `retireSessions(rows, deps, { apply: false, superseded })`. Neither supplied pairs nor state-only `supersedeAutomation` records authorize an archive. To retire an automated session, confirm the current timer with `shepherd retire supersede`, then use `watchRetire` or `shepherd retire apply`.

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
- `runners[].command`: a program and its arguments, run with no shell. It has two minutes to print its JSON. An enabled Desk issue poll gets four minutes when the latest watch reading (at most two minutes old) shows load, memory pressure or swap-ins past the [placement limits](#where-a-lane-runs). Missing readings and an unavailable app alone keep the usual limit. The watch still runs one poll at a time per runner, with the same cadence, send and callback limits.
- `shepherd wakes status` shows when the latest Desk issue poll failed. `poll-timeout` means it reached the command limit. `host overloaded` requires a fresh reading at timeout. If the reading went stale, status identifies overload at poll start only. Other failures say `poll-failed` and name a missing executable, denied permission, exit code, signal or output limit when known. In `--json`, the runner's `state` gives `lastErrorCode`, `lastErrorAt` (when the poll failed) and `lastErrorAgeSeconds`. A successful poll clears these fields.
- `shepherd wakes status` also shows [placement health](#where-a-lane-runs) and why a host is unavailable. Run it from the intended checkout. It reads the local volumes and watch readings and, if configured, the laptop heartbeat via `gh`, which can take about 20 seconds on a slow connection. It does not poll runners or log a placement. In `--json`, check `placement.mini.open` and, when configured, `placement.laptop.eligible`, with each host's `why`.
- `everySeconds` (default 300, 10 or more): how often it runs. The watch passes every 60 seconds, so a runner runs on the first pass at or after its time.
- `session` or `role` (optional): receives a wake that names none. `role` names a stable session role (for example `"widget issue drain"`), resolved at send time to the live session across case differences, numbered hand-off titles (`(2)`), and `Succeeds:` chains. `delivery` (optional): `immediate` (the default, admitted at the session's next turn boundary) or `enqueue` (held until the session's current run ends).
- `fallback` (session id, role name, or `{ session, role }`) or `fallbackRole` (optional, on a wake or runner): when the primary target is stopped, archived, or missing, the wake falls through immediately with a fallback notice naming what could not be reached and why.
- `cutover` (on a wake: `{ "from", "to", "confirmedAt", "schedule"? }`) or `cutovers` (on a runner in `wakes.json`, an array of those objects): routes scheduled wakes for a confirmed hand-off to a live successor while the non-oversize predecessor stays listed in the sidebar, without requiring archive or oversize retirement. A wake without a matching cutover stays on its listed predecessor even when a successor exists or claims `Succeeds:`. When a cutover is declared, Shepherd verifies every hop (`Succeeds:` structured marker, completed first turn, acyclic chain, zero live rival claimants), checks that the live target is healthy, preserves explicit stops on live predecessors, withdraws matching `replaces` queued messages from superseded predecessors, and holds (`decision: "held"`) on stale ownership, ambiguity, stopped sessions, or unverified targets. Direct `shepherd send`, independent schedules on the same predecessor, and legitimate issue-drain or oversize redirects are unaffected.
- `decisions` (optional): runner-reported non-wake decisions (`counted`, `infra`, `below_threshold`, `delivered`, `acknowledged`, `fallback`, `held`, `undeliverable`) are merged with Shepherd's own delivery outcomes into `<state>/wake-decisions.jsonl` (bounded to 500 entries) with `seenAt`, `sentAt`, `delaySeconds`, and `reason`. For Desk issue polls, Shepherd dates a delivery or fallback when the app confirms the send. `lastRunAt` remains the poll start.
- A wake's `done` runs after its send, with `--error <reason>` added when the send failed, so the command can keep the wake pending. `replaces` takes back the session's queued user messages that start with that prefix before the wake goes out.
- An interrupted idle session can receive its pending Desk issue batch directly when it is the repository’s configured local drain or the successor Desk now serves it from. Shepherd checks that this is the right session, on this Mac, and sends Desk’s message as written, without a separate resume prompt. Personal stops, stuck loops, archives and the resume cap still block this exception.
- For a blocked direct issue wake, `shepherd wakes status --json` gives the failed check and a short explanation in `reason`, for example `held: issue-drain-changed: the wake does not name the configured drain or its serving successor`. A remote workspace or a workspace with no session can keep its aliases, but a shared drain ID blocks delivery.
- Shepherd reserves each Desk issue batch under `<state>/issue-wakes/` before sending. If Desk offers it again, the poll checks the original destination for the exact request. `acknowledged` means Desk cleared the matching pending batch without another send. `issue-ack-unconfirmed` means Shepherd will try the acknowledgement again when Desk offers the same batch.
- `held: issue-delivery-unknown` means Shepherd cannot safely clear or resend the batch. Leave it pending. After 30 minutes the reason shows the age of the original claim. Age, matching text, a queue entry and old claims containing only a session ID never authorize a resend. Only a proven failure before dispatch or a definite app refusal allows one retry, including a fallback. Shepherd checks the first request again before retrying.
- A claim covers one exact list of pending issue changes. When that list changes, Desk makes a new batch, and Shepherd delivers it even if the earlier one is still unconfirmed. Once Desk accepts the new batch's acknowledgement, the pending work is covered. That doesn't show whether the earlier request arrived, so its claim stays unconfirmed. Moving the same list to another session keeps the same batch, so it stays held: sending it again could deliver the work twice.
- For ordinary wakes, a session gets one wake at a time: while the last one has not reached its log, the next is held and offered again on the next run. A wake still missing after 30 minutes is taken as lost.

`SHEPHERD_WAKES_CONFIG` overrides the file. `shepherd wakes` shows each runner's last run, wakes delivered, open wakes, and recent wake decisions. `shepherd wakes poll` runs each command now: it sends the wakes only when the config enables them, and otherwise shows what it would send.

**Desk shared pickups go to a new session each.** A shared pickup is an issue that this machine won in Desk, with no named session to send it to. To deliver them, give them a runner of their own with `"pickups": true`:

```json
{ "name": "pickups", "command": ["node", "/Users/you/.local/state/ouroboros-skills/desk/drains/run.mjs", "poll", "--pickup-receipts", "--config", "/Users/you/pickups.json", "--state", "/Users/you/pickups-state.json"], "pickups": true }
```

- `pickups`: `true`, or `{ "model": "<model id>" }` to choose the worker's model. A machine whose `create.json` requires a model needs the second form.
- Every drain in the `--config` file must have a `pickupJournal`. Keep drains with a named session in another config, state file and runner. If anything here is wrong, Shepherd doesn't poll, says why in `shepherd wakes status`, and Desk keeps the work. `shepherd wakes poll` makes the same check.
- A poll with no pickups starts nothing and uses no model.
- Shepherd saves each pickup under `<state>/pickups/`, confirms the save to Desk, checks that Desk still offers it, and creates one session named `owner/repo#number`. It checks once more just before the first message, and sends only if the app says the session runs on this machine. The message holds Desk's own words and both markers, unchanged.
- The pickup's ID is the create key, so a restart or a lost reply continues with the same session. If a first message may have been sent, Shepherd looks for its receipt and never sends it again.
- `shepherd wakes status` lists each open pickup, its session, any prompt that session waits on, and why no worker has it yet. `--json` gives them in `pickups`. Shepherd tries again after 5 minutes, then waits longer each time, up to an hour. If the app refused to make the session, the wait can grow to a day.
- `delivered` means the session has the message. Only Desk decides that it's claimed or answered, from the marked issue comment. Then the pickup leaves the list. It also leaves when Desk refuses the save, drops the issue or makes a newer offer for it. If Desk lists no other issue for that repository, a dropped one stays until it does. `shepherd wakes status` keeps those among recent decisions.

**Without `pickups`, a runner cannot deliver them.** The same goes for a recovered `resumed` offer on any runner. Shepherd reports the error alongside ordinary wakes. With wakes enabled, `shepherd wakes status` keeps the error and recovery instructions among recent decisions after a quiet poll. This history is bounded, not proof of delivery or a claim.

**Even with wakes disabled, `shepherd wakes poll` runs Desk's poll.** The preview can consume a one-time offer, unless the poll asks for `--pickup-receipts`. It shows the error but records no Shepherd history. Use `shepherd wakes status` to inspect past runs without polling.

To recover a pickup that a runner without `pickups` reported, run `drains status` on the original machine with the same `--config` and `--state`. Check `pickupState`, the issue and existing workers. Ordinary polls do not repeat the offer. Only after confirming nobody is working on it, use Desk's listed `resume` arguments directly with a pickup-capable operator, not this runner. Only Desk can confirm a claim or answer from the marked issue comment.

**To check a quiet claim**, look below the message excerpt in the disabled `shepherd wakes poll` preview. It lists every Desk issue event with `carryOn`, including replies. Follow the link to the commit in that repository or, if there is no commit, the status comment. “Handoff ready for review” means Desk reported a handoff. “Check claim” means it did not. Neither the handoff nor a quiet comment proves the worker stopped or authorizes releasing the claim.

`shepherd wakes poll --json` adds `claims` to the previewed wake when available. Each entry has the issue `number`, the event’s `seenAt`, `quietSeconds` from the status comment’s last update to `seenAt`, `hasHandoff` and `url`. The preview counts malformed entries in `invalidClaims` and still shows the other claims and wakes. If a repository field blocks delivery, the runner’s plan shows `deliveryBlocked: true` and the `error`. Fix that field before expecting any wake from that batch to arrive.

### Wakes for sessions on another Mac

Some wakes are for a session that lives on another Mac, reached over non-interactive SSH, where Shepherd is also installed. `~/.config/shepherd/remote.json` (`SHEPHERD_REMOTE_CONFIG` overrides it) says which sessions those are. Generate it from source, like the rest of this config, rather than writing it by hand on one Mac:

```json
{
  "sessions": { "<full session id>": { "host": "<ssh alias>" } },
  "hosts": { "<ssh alias>": { "node": "/opt/homebrew/bin/node", "shepherd": "~/Library/Application Support/housesitter/releases/shepherd/current/bin/shepherd.mjs" } }
}
```

- `sessions`: full lower-case Copilot session IDs, each with the SSH alias of its Mac. A wake whose `session` (or the runner's) is listed here is never sent from this Mac. With no file, every wake is delivered here, as before.
- `hosts` (optional): where that Mac's `node` and Shepherd are, as absolute or `~/` paths. By default Shepherd is at the path Housesitter deploys to, `~/Library/Application Support/housesitter/releases/shepherd/current/bin/shepherd.mjs`, and node is the first of `/opt/homebrew/bin/node`, `/usr/local/bin/node` and `node`.

Such a wake needs its schedule's due occurrence as `occurrence` (Desk's schedule wakes carry `occurrence`, `sha1(JSON.stringify([name, nextAt])).slice(0, 16)`, and `nextAt`). Without one it is held and nothing is sent. Delivery works like this:

1. Before SSH, Shepherd reserves the occurrence in `<state>/remote-wakes/`. Each offer has its own ID, generation, exact wake fields, callback, delivery mode and destination. The occurrence protects against a different offer going out as well, across restarts, runner changes and host remaps. A replacement stays separate and held if the original might have gone out, even if the original landed or was acknowledged. `replaces` never overrides this guard.
2. The runner runs `ssh -o BatchMode=yes -o ConnectTimeout=10 <alias> … shepherd deliver-wake --input - --json --why "…"`, with an 11-minute deadline (the far app has 10 to take the message). The far command line has only fixed, quoted words. The session, message and IDs go as JSON on stdin, so no remote shell parses them.
3. On the far Mac, `deliver-wake` reads that session's own `events.jsonl` first. It looks for a `user.message` whose own `content` ends with the line `<!-- shepherd-wake: <id> -->` and whose rest has the same SHA-256. It never reads `transformedContent` or relies on an app ID, because the app assigns its own message IDs.
   - If that message is there, the answer is `present`.
   - If the ID is there with another payload, the answer is `mismatch`.
   - If its journal in `<state>/wake-deliveries/` says the wake was dispatched before, the answer is `uncertain`. Five minutes after the last send, it sends the same text with the same ID again, unless the session was stopped or the app still has the first copy queued.
   - Before any send, it checks that the exact ID is a live, healthy session (it never follows a hand-off or a project-session ID). It writes the journal, then sends the message with that final line, raw, as a local wake is sent.
4. Contract 1 still checks the session, wire occurrence, wake ID and digest. A new offer uses an offer-specific wire occurrence, so even identical text cannot share a marker. Older records keep their original marker and are checked only. A `present` reply proves arrival for that offer alone. During a poll, Shepherd reports it only if the runner still offers the same wake with its original `done`. A failed poll or an omitted offer allows a check, never a callback.
5. Shepherd claims the send just before SSH. After that, only a confirmed refusal of the initial send before dispatch releases the attempt. Shepherd records `undeliverable` and runs its own `done --error <reason>` once in that poll. An otherwise identical copy in the same poll can supply a missing `done` before reservation. A new attempt needs a fresh poll. If the earlier offer was never dispatched, the replacement can name a different local session. After SSH loss, an uncertain journal or any other unknown outcome, each poll that still offers the same wake asks the original destination to deliver it again, and the far Mac decides as in step 3. With no current offer, a changed offer or an older record, Shepherd uses only `--check`, which never sends. Acknowledged occurrences still guard against another send after 90 days.

`shepherd wakes status` shows held offers and receipts. Use `shepherd wakes status --json` to compare each blocked replacement with its original, even if the original was acknowledged. `remote[].manifest` contains the full producer payload when available, with the callback in `done` and the hold reason in `lastError`. Treat this output as private. Shepherd retries a missing event itself while the same offer is current. Never send one by hand.

For a Desk schedule with `receipt: "desk-schedule-v1"`, the runner uses a fresh UUID for `id` and `schedule ack --wake`, repeats it only for the same work, and omits `generation`. A missing or conflicting occurrence blocks delivery, including local delivery. If only the pinned Desk release changed, Shepherd checks the original session log again. Every current copy and held replacement must match the whole offer, destination and callback except for the release SHA in the script path. Shepherd runs only the original callback. Exit zero and `{ "ok": true, "changed": true, "id": "<original UUID>", "reason": "<text>" }` confirm the delivery. A lost or conflicting receipt stays held without another callback. Older schedule keys cannot prove a late receipt.

Before looking up sessions, Shepherd reserves each UUID for one occurrence in `<state>/schedule-occurrences/`. Local and remote polls share this record across restarts. A Desk schedule callback with a UUID needs the receipt protocol even for local delivery. Shepherd rechecks the binding before a local or fallback send and before reporting the result. A missing or unreadable binding stops those actions. An unchanged local retry can use the same binding.

Shepherd keeps the acknowledged original as the occurrence guard. In the same write, it stores the confirmed UUID in `scheduleSettlement.id` and moves the complete, unattempted replacement records from `held` to `scheduleSettlement.retired`. Desk can then identify the exact release copies that no longer need to wait.

**Confirm a late finding without resending.** Desk can call the local library’s `confirmScheduleReceipt({ occurrence, offerId, authorize })` for a landed follow-up with no current offer. Desk must synchronously authorize the original pin before Shepherd checks the destination and again before it claims the pinned callback. Shepherd never creates a wake or a missing binding. A changed runner, conflicting landing or unconfirmed callback leaves the receipt held. Never run the callback by hand.

**Give up a landed legacy run without credit.** Older 16-character Desk keys cannot prove a receipt. If the original release is gone and Desk explicitly recorded a missing receipt, compare the landing and blocked offers in `shepherd wakes status --json`. To abandon only that debt, use the updated Desk on the runner's home: `node <state>/ouroboros-skills/desk/drains/run.mjs schedule retire --occurrence <full-occurrence> --offer <original-landed-offerId>` with the original poll's `--config` and `--state` overrides. Never resend the message or run its callback.

Shepherd stops checks for that occurrence before Desk advances its next gate check. `retirements` shows `prepared` if interrupted: repeat the `retry` command. `retired` records `missing-legacy-proof` separately from acknowledgements and open offers. The `scheduleGuard` record keeps the original pin `landed` and preserves each blocked copy in `scheduleRetirement.retired`. Older runners see no work and cannot update the guard. No delivery credit is given.

**For runner authors:** Repeat the exact offer while its receipt is due. To distinguish identical later work, provide a nonnegative integer `generation` that increases for each new offer of this occurrence and a never-reused `id` as a separate argument in `done`. The callback must atomically check that token against the producer's current generation for both success and `--error`, returning `{ "ok": true, "changed": true }` only when it records the receipt. A stale generation or `changed: false` stays held. Without `generation`, Shepherd can distinguish only changes it observes. Withdrawing an offer must advance the producer's durable generation and invalidate its token. Shepherd cannot see a rollback the runner never declares, or tell an identical unversioned replacement from another poll.

## The morning sign-in queue

No agent tool prompts the owner to sign in or approve something live (a QR code, a passkey, a device code, MFA, a headful browser sign-in, GitHub sudo). A flow that needs one runs `shepherd signin queue --what "<what to sign in to>" --why "<what is waiting>" --resume "<the one command>" --evidence-command "<the command that fails without it>" --evidence-output "<what it printed>" [--tool <name>]` and carries on with other work. Once each morning (`hour` in `~/.config/shepherd/signin.json`, 8 by default; `SHEPHERD_SIGNIN_CONFIG` overrides the file) the watch sends every open item as one message to the `session` that file names, else to the agent named by `SHEPHERD_AGENT` (default `ouroboros`) with `ouro msg`, which tells the owner. The owner does them in one sitting; each flow then resumes with its own command, and `shepherd signin done <id|all>` clears them. `shepherd signin preview` shows the next batch, `list` the open items, and `status <id>` reads one whole item (with `state`: `open` or `done`). A repeat of an open item (the same `--key`, else the same tool and `--what`) merges into it and says so. `--for <person>` records an item that is someone else's: it never goes in the owner's batch. The resume command is stored and shown exactly as given. An ask reaches the owner only when it is current and verified: without the failing command and its output (`--evidence-at` if it ran earlier than now) it is refused and the refusal says what to give; `shepherd signin withdraw <id> [--note <why>]` takes an ask back. Withdrawn, incomplete (no resume step, no request body, cut-off text), unproven and expired items (`--expires`, a URL's expiry, or evidence more than two days old once the item has been part of a successful send) are dropped and listed under `dropped` with the reason; an unchanged batch is never sent again. Proof older than a day is checked again live before the ask is queued or sent: Shepherd runs the evidence command with `sh -c` (so it must be a read-only check), drops the ask if it passes now or cannot be run, and otherwise keeps it with the live run as its proof. When a due morning batch fails to go out for more than two hours past `hour`, `shepherd watch --status --json` reflects it in `counts.broken` with `signin` (last error and undelivered duration) and clears it on the next successful send.

**Personal items go to the personal agent.** Add `"personal": { "card": "<A2A card URL>", "name": "<agent>", "owner": "<owner's name>" }` to `signin.json` and the batch splits. Work items (Microsoft, Teams and the like, plus anything matching a `"work": ["<pattern>", ...]` entry, such as a work organization's repositories) still go to the session. Everything else goes to the personal agent as one item in its intake format (from, urgency, ask, why only the owner, steps, deadline, and the dedupe key `shepherd-signin-<YYYY-MM-DD>`), sent with `ouro a2a message`, which seals and signs it with this machine's A2A identity. That agent must have onboarded this machine as a friend. If it can't be reached or refuses, its items join the session's message, which starts "<agent> unreachable, so this came here." A send that times out (the agent is still answering) counts as sent, so the items never go to both. With no session to fall back to, the agent is tried again every 15 minutes. `--scope work|personal` on `queue` settles an item the words would misread. Optional keys: `ouro` (the CLI's path; by default the one on PATH or in `~/.ouro-cli/bin`) and `identityFile`.

**Unattended Macs route sign-ins to Housesitter first.** Add `"housesitter": true` (or `"housesitter": { "enabled": true, "bin": "<path>", "as": "<sender>" }`) to `signin.json` and Shepherd sends each open owner sign-in via `housesitter peer send <text> --op signin --as <sender> --json --why "<reason>"` when queued and on each watch pass. The payload carries `id`, `host`, optional `key`, `tool`, `what`, `why`, `resume`, `evidence`, optional `expires`, and `done: shepherd signin done <id>`. Items accepted by Housesitter are marked with their routing state and stay out of the morning batch so the owner is not woken twice; unchanged repeats are deduplicated by ask content, while a keyed update that changes the ask routes once. If Housesitter is unconfigured, disabled, or fails to send, the item stays open with the failure recorded and falls back to the morning batch.

## The GitHub inbox

Agents act as the owner's GitHub account, so the owner's notifications inbox fills with what the agents caused: their pull requests merged, an updater's pull request opened, a CI run finished. The inbox duty marks those done, with zero tokens, so what is left is what a person wrote or what is marked ready or done for the owner. It polls with the listing's ETag (`If-None-Match`: an unchanged inbox is a 304, which costs no quota) at the interval GitHub names in `X-Poll-Interval`. It lists the inbox in full every 30 minutes, and in between only the threads updated since that listing, so a change costs a page rather than every page of what is kept for a person. It looks only at the threads a rule could mark.

A workflow run's `ci_activity` (a `CheckSuite` or `WorkflowRun` thread, "ci workflow run failed for main branch") is always marked done: the run result belongs to the lane or the red-main route, not to a person's inbox. A thread is marked done when its reason is `state_change`, `author`, `subscribed` or `ci_activity` on a pull request or issue that the owner's account or a bot wrote, and whose last actor (latest unread comment, else who merged or closed it) is the owner's account, a bot or an updater; or `review_requested` on a bot's pull request (a CODEOWNERS request on an automated update). It is kept when a person other than the owner wrote it, commented on it, merged or closed it, or asked for the review; for any other reason (mention, team mention, comment, assign); when it carries a `ready` or `done` label (`keepLabels`) or is listed in `<state>/inbox/<login>/inbox-keep.json` (an array of `"owner/repo#n"`); and whenever a lookup fails. Every thread marked done is logged to `<state>/inbox/<login>/inbox-log.jsonl` with its reason, rule and a one-line why, and the per-day counts (marked done, kept for a person, by reason) go to `<state>/inbox-counts.json` and, when `ledger` is set, to that file for the attention ledger.

Write `~/.config/shepherd/inbox.json` (`SHEPHERD_INBOX_CONFIG` overrides the file): `{ "enabled": true, "accounts": ["arimendelow", { "account": "arimendelow_microsoft", "bots": ["some-updater"] }], "keepLabels": ["ready", "done"], "ledger": "/path/to/shepherd-inbox-counts.json" }`. `accounts` lists every inbox to tidy (a login, or an object that overrides `bots` and `keepLabels`); `account` alone names one. Each account is read with its own token and keeps its own cursor, cache and log under `<state>/inbox/<login>/`; one account failing does not stop the other. The token is the account's own: `SHEPHERD_INBOX_TOKEN_<LOGIN>` (upper case, other characters as `_`), then `gh auth token --user <login>`, and only then `SHEPHERD_INBOX_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`. It needs the `notifications` scope, and an account is read only when `/user` says the token is exactly that login, in a plan too. Every account's counts are in `<state>/inbox-counts.json` and the `ledger` file: `{ "source": "github-inbox", "accounts": { "<login>": { "nextAt", "days": { "YYYY-MM-DD": { "markedDone", "keptNow", "byReason", "byRule" } } } } }`. `shepherd inbox` shows the counts, `shepherd inbox plan` shows what would be marked done and changes nothing, `shepherd inbox poll` runs a poll now.

## Repository trust

The GitHub Copilot app holds every session in a repository project at "Ask every time" until someone presses the trust button on that project, and it has no setting that trusts them all. The button writes three rows in the app's own database (`project_host_trust`, `project_future_config_trust`, `project_trust_revisions`). Each watch pass writes the same rows, in one SQLite transaction, for every local repository project that lacks them, copying the config hash of a project that is already trusted, and logs each project it trusted. The app reads them live, so a session started afterwards does not wait. Remote projects are left alone. It does nothing until `~/.config/shepherd/trust.json` says `{ "enabled": true }` (`SHEPHERD_TRUST_CONFIG` overrides the file). `shepherd trust` lists the projects it would trust and changes nothing; `shepherd trust apply` trusts them now.

## Where a lane runs

`shepherd place [--repo <owner/name>] [--local] [--mini-only] [--work-id <stable-id>]` recommends where to start a new lane. It answers `cloud` without checking hosts when cloud is available and the work needs nothing local. With `--local`, a recorded cloud block or unavailable configured billing, it prefers the mini (this Mac), then the laptop, then configured hosts in order. `--mini-only` allows only the mini and never reads extra hosts or offers provisioning. With no capacity configuration, the existing answers are unchanged. Placement never starts or stops a lane, provisions a machine, executes a suggested command, or reserves room.

Owners can add any number of hosts to `~/.config/shepherd/place.json` (`SHEPHERD_PLACE_CONFIG` overrides it; the state-folder copy remains the fallback):

```json
{
  "hosts": [
    {
      "id": "spare",
      "heartbeat": "/absolute/path/to/capacity.json",
      "start": ["worker", "open", "spare"]
    }
  ],
  "provision": {
    "command": ["capacity", "ensure", "--work-id", "{workId}"],
    "idempotent": true
  }
}
```

These are owner-provided programs, not built-in integrations. Each host's owner-written capacity file contains `{ "at": "<ISO sample time>", "available": true }`; the owner decides what room means, including the tools and storage that host needs. Missing, invalid, future or over-two-minute-old snapshots rule it out; `available: false` means no room. A collection `error` also rules it out. IDs must be unique; `heartbeat` must be an absolute path. `start` is a nonempty program-and-arguments array. An eligible host returns `place: "host"`, `host: "<id>"`, and `start: { route: "command", command: [...] }`. Checked hosts appear in `hosts` with `eligible` and `why`. With `--local`, a host or provisioner must explicitly declare `"local": true`, asserting access to the required local tools or state. This never overrides `--mini-only`.

If all allowed hosts are unavailable, `provision` offers capacity only when `--work-id` is supplied. Choose one durable ID for the work, not a new ID per retry. The command must contain `{workId}` as a whole argument, not shell text. It returns `place: "provision"`, `workId` unchanged, and `provision: { command: [...] }` with that argument replaced; text shows a quoted POSIX command. **`idempotent: true` is the owner's contract, not an implementation by Shepherd:** the program must atomically return the same machine for the same work ID, even when called concurrently. An authorized caller runs it, handles its failure, and puts the work on the returned host. Never treat a repeated recommendation as authority to make a second machine. There is no provider, host-count limit, lock or reservation for this flow.

Without an allowed provisioning command, `wait` exits 3 with `reason: "no-eligible-host"` and `why`. Capacity-configured waits also give `capacityReason`: `provisioning-unconfigured` (wait for room or have the owner configure a command), `work-id-required` (retry with the same flags and a stable `--work-id`), or `local-capacity-unconfigured` (wait for a compatible host). Other waits can be retried after the next health check. Invalid configuration fails explicitly with a repair instruction rather than appearing as available capacity. Human help and `help --json` describe the same flags, configuration and result shapes.

Both hosts need at least 20 GiB free to leave room for a checkout and build output. Run `shepherd place` from the intended working volume. `--repo` selects a cloud block, not a directory. Missing, invalid or stale evidence rules a host out.

- **Mini:** `mini.open` uses the latest watch reading, at most two minutes old (two normal passes), and requires enough space on both the current directory's volume and the state folder's volume. Memory pressure must be normal. One-minute load must stay below 3 per core, allowing short spikes. Swap-ins must stay below 1,000 pages/s, or below 200 when load reaches 1.5 per core. Swap fullness alone says little about activity. The latest sampled app listing must have completed in under 30 seconds within the last 12 minutes (the ten-minute cadence plus two passes). A pass without a listing leaves the last result in force. A good listing replaces a failed one immediately. If the latest watch reading reports a failed or invalid app readiness check, the mini is unavailable even after a good listing.
- **Laptop:** `laptop.alive` requires a heartbeat within two of its intervals, no collection error and a connected hub. `laptop.eligible` also requires enough free space and an independently timestamped capacity reading at most two minutes old. The heartbeat producer must refresh `admission` more often than two minutes, for example `{ "at": "<ISO 8601 sample time>", "cores": 12, "load1": 2, "pressure": 1, "swapout_per_s": 0 }`: `cores` is a positive integer, `load1` is one-minute load, `pressure` is the memory-pressure level (1 is normal), and `swapout_per_s` is swap-outs per second. Alternatively, `load5` and `swapInsPerSec` supply five-minute load and swap-ins per second. Missing, invalid, future or stale readings refuse placement; updating only the outer heartbeat timestamp does not refresh capacity. Until the producer writes these fields often enough, the laptop remains unavailable. The general `healthy` flag does not decide capacity. The heartbeat must measure the laptop's working volume; Shepherd cannot inspect that remote path. Exact `disk.free_bytes` takes precedence over rounded decimal `disk.free_gb`. A disk error or a separate `disk.at` outside the heartbeat freshness window rules the laptop out. Capacity uses the same limits as the mini; five-minute load may be at most 2 per core and swap-outs at most 100 pages/s. A reported failed listing or explicit hold also rules the laptop out.

To use a laptop, point `~/.config/shepherd/place.json` (`SHEPHERD_PLACE_CONFIG` overrides it) at the heartbeat gist read by the gh CLI: `{ "laptop": { "gist": "<gist id>", "file": "laptop.json", "gh": "gh" } }`. Only an eligible laptop can be the recommendation or `fallback: "laptop"`. In either case `start` gives the Agency Hub command to run the lane there (`mac session laptop open <cwd> '<prompt>'`). Add `"hub"` (the laptop's Hub device id), `"cwd"` and `"mac"` to the `laptop` entry to fill it in.

Before it answers, `place` reads the cloud starts in this Mac's session histories, so nobody has to remember to record a refusal. It skips this check for `--local` and `--mini-only`. It reads each `create_session` call with `execution_location: "cloud"` and how it ended, from histories changed in the last 3 hours (the newest 60, the last 1 MB of each). Each start that has ended is judged once. A start that failed for spent compute closes cloud until the included compute resets at 00:00 UTC on the 1st of next month, or until `cloud-open`. Spent compute means the failure says a budget, a spending limit, included, compute or sandbox usage, or the payment method was reached, exhausted, used up or blocked. “All 500 included compute minutes are used up” counts; a minute count alone does not. A bare quota, billing or budget word isn't enough. Any other refusal (a 403, a 402 or a denial) closes cloud for 60 minutes. A rate or model limit, a server error (5xx), a network error, a cancellation or an error Shepherd doesn't recognise is not a refusal. Cloud stays open, and the answer says the last start failed and how. A start that never answers is not judged. A status number counts only where it reads as one (`HTTP 500`, `status 503`, `(500)`, `502 Bad Gateway`), so a refusal that mentions 500 included minutes is still read for what it says.

A block covers the repositories of the owner that pays for the box: the owner of the project the call names (from the app's database), or else the owner of the asking session's repository. When neither is known, it covers every repository. A lane with no `--repo` is held by every owner's block. `place` says why cloud is closed and until when, from the reason and the time alone: the failure's own words are never kept or shown. With cloud closed, `place` checks the mini, laptop and configured hosts; if none qualifies, it offers configured provisioning for the work ID or explains why it must wait. Unlike `--local`, a cloud block does not require local tools or state.

To close cloud before included compute runs out, set `billing` in `place.json` to `{ "<organization>": { "includedCents": <monthly allowance in US cents>, "reserveCents": <amount to leave unused> } }`. Set both to positive whole numbers, with the reserve smaller than the allowance. Leave room for delayed bills and running boxes. No allowance or reserve is assumed. Each organization can also name its `gh` executable. Without `billing`, Shepherd makes no billing requests.

For cloud work, `place` uses `gh` to read the owner's [monthly usage](https://docs.github.com/en/rest/billing/usage#get-billing-usage-report-for-an-organization). It adds gross sandbox charges and gross Actions charges for nonpublic days, including discounted private use. When there are Actions charges, it reads the repository list and organization audit log to work out visibility on the billed days. A complete total at or above the allowance minus the reserve records an owner block until the next UTC month. A later `below` clears only the calculated owner block, never a manual block or a refusal. Without `--repo`, `place` checks all configured organizations. Use whose visibility can't be proven counts in full, such as a day a repository went public partway through, or a repository since deleted. If the total is still below the line, `place` reports `below`, and `why` says the total is the most it can be. If that use could reach the line, or the history can't be read, it reports `uncertain` and why. An unreadable bill or repository list reports `unavailable`. Neither `uncertain` nor `unavailable` recommends cloud, writes a spent block, or clears an existing one. Only the monthly total, with its `why`, is cached, for five minutes within that month.

`shepherd watch --every` reads a fresh bill for each configured organization on startup and every 30 minutes. It applies the same stop and reopening rules even if nobody asks `place`. Check `shepherd place cloud-status` for active blocks and the watch log for failed reads.

When a spent block starts, the watch, `place` and `cloud-blocked --spent` warn each local coordinator with affected, unarchived cloud workers once. A billing stop also warns running local coordinators with work for that owner before they start their first cloud worker. The notice gives the deadline and names any affected cloud workers. Let running workers finish and push. Give follow-ups to local workers on the same branches. If the app does not confirm a notice, Shepherd reports that in the watch log or command answer and does not send it again.

The app's own `send_session_message` and `create_session` don't check blocks, so Shepherd's Copilot hook tells the agent instead. While a spent block lasts, a session, or a helper it starts, reads one line at its next prompt or tool call: until when, for which repositories, and to use a local session. It reads it again when the closure changes or once at least six hours have passed. When cloud is reopened early it reads that too; when a closure simply runs out, that can take six hours. The app's `get_session` answer for a cloud worker that isn't running under the block also names its branch. Running, local and SSH workers get no such line. Nothing is refused. If the block or the session can't be read, the answer is left alone and the reason goes to `cloud-hook.log` in Shepherd's state folder. Sessions that were already running when this hook arrived don't have it until they are next resumed.

The same hook pauses one call. A cloud box stays up, and billed, for most of an hour after its worker finishes, so when a coordinator calls `create_session` for a cloud lane and one of its own cloud workers in that project finished in the last 40 minutes, the call is refused once with that worker's name and ID. The coordinator gives it the job with `send_session_message`, or repeats the same call and it goes ahead. The app lists that worker as not running, uninterrupted, with something in its context and at least half of it free. A worker is named for at most two more jobs, and not again until it has finished another turn. Starts asked for together are each given a different worker. A chat, a local start, another coordinator's worker and a cloud closed for spent compute are left alone. If anything can't be read, the call goes ahead and the reason goes to `cloud-hook.log`.

`shepherd place cloud-status` lists active blocks, longest first, without recording a placement, checking billing, messaging coordinators or reading histories. Add `--repo owner/name` to see only the blocks that apply to that repository.

`shepherd place cloud-blocked [--minutes N]` closes cloud by hand (60 minutes by default). `--spent` closes it until the reset. A shorter request keeps the longer block and reports its deadline. Only an explicit duration can extend a spent block past the reset. A manual block leaves a refused start's block intact. Use `--owner owner` for all repositories that owner pays for, `--repo owner/name` for one repository, or neither for every repository.

`shepherd place cloud-open` clears **all** blocks early, for example after the budget changes. Add `--owner owner` or `--repo owner/name` to clear only that scope. A global or owner opening also covers starts requested before it but reported later. Other scopes keep their own deadlines.

`shepherd place report [--days N]` counts where the app's lanes ran, by coordinator, and how many local ones touched mini-only state. Each placement answer is logged to `~/Library/Caches/shepherd/place-log.jsonl`.

## Responsiveness

Every pass of `shepherd watch --every` takes one reading with no model turns: the load average, the memory pressure level, pages swapped in per second, how full swap is, how long `git rev-parse HEAD` takes in up to three recent session worktrees, and how long the app takes to answer. On a new connection the watch times the app's greeting. On an open connection it asks for the workflow list and times the reply to that request. Every ten minutes it also takes one listing of the app's sessions, the same listing a send waits for, and records how it ended: completed (with its time), timed out on an open socket, or unavailable (no socket, or one that failed). A reading without a listing was not sampled. Readings are numbers only (no names, paths or session ids), kept for a day in `responsiveness.jsonl` in the state folder. `shepherd responsiveness` judges them at the 95th percentile against the bar: the app answers in under 2 s, lists its sessions in under 30 s (the wait a send allows), git answers in under 1 s, memory pressure below critical, and under 1,000 pages a second swapped in. How full swap is stays in the reading but is not a bar: macOS adds swap files as it needs them, so the percentage sits near full by design. A listing completes only when both lists arrive whole and usable (empty lists count). A partial, malformed or refused list is unavailable, not a completion or a timeout. Only completed listings make the listing p95; each timeout is a miss of its own. A known miss makes the verdict over target. Otherwise any unavailable listing in the day, or no listing at all, makes it not known, never on target. A target left out of a custom set keeps its default, and the output shows the targets in force. `shepherd responsiveness read` takes a reading first, always with a listing.

On macOS, `shepherd watch --status` and `shepherd responsiveness` show the same latest Copilot resident memory (RSS) reading. It sums the main process and its WebKit WebContent, GPU and Networking helpers. Shared pages can count more than once. When already running as root, Shepherd asks macOS for each helper's responsible PID. Otherwise, or when that lookup fails, it marks the helper as estimated only if just one app for that user started in the five seconds up to the helper's launch. Unmatched WebKit memory is shown separately, not charged to Copilot. RSS never affects the verdict or triggers any action.

## Stuck resume

When a session ends because you pressed Stop, even on another device, stuck resume and wakes leave it alone and hand-off retirement keeps it. A later message can start new work. Reaching a credit limit does not count as pressing Stop.

A session with work waiting is sent a message to carry on every time it stops; there is no daily count. Its own history decides: its agent loop stopped (its last turn called tools and no next turn started), or the app flags it as interrupted and it was cut off with work running or a message unanswered. Sessions left alone: one a live session has taken over (`Succeeds:`), idle for over a day, a history over 500 MB (the app loads all of it on resume), remote, or waiting on a person. It does nothing until `~/.config/shepherd/stuck-resume.json` says `{ "enabled": true }` (`SHEPHERD_STUCK_RESUME_CONFIG` overrides the file). `shepherd stuck` lists the stopped sessions and what a resume would do, and changes nothing.

A message that fails is tried again after 5 minutes, up to three messages per stop. When Shepherd can't tell whether the app took one, it waits at least 11 minutes after sending it, because it may still arrive. Up to four sessions are resumed at a time, and later passes carry on while a slow one is still loading, so one that will not wake does not hold up the rest. Before each one Shepherd reads the session's history: a session that has taken a turn since the last message is not sent another for that stop. A message the app took is not repeated unless it reached the history and still started no turn.

A session still stopped after that, one whose message the app took without a turn starting, and one over 500 MB are listed in `shepherd watch --status` (`stuck.sessions` in JSON) and as `needs you` in `shepherd stuck`, each with why and what to do about it. Shepherd also tells the agent once per stop, the same way the health watch does, except about one over 500 MB, which the size watch asks to have handed off.

## Quota balancing

No session stops on "You have exceeded your monthly quota" while a signed-in Copilot account still has premium requests left. The balancer reads each account's quota, moves a project off a spent account (or to the next account in a tranche order) by re-pinning it in the app, and messages the sessions that a quota error or the re-pin stopped mid-work. A project that is busy is never moved off a healthy account.

For the same quota error, the balancer tries once more after `resume_retry_ms` (three minutes by default) only if the first message was never written or the app clearly refused it. If delivery is uncertain, even restarting the watch or moving the project again does not repeat the message. Separately, when the app logs a mid-work eviction and accepts the resume message, the balancer follows up once after the same wait if no turn started.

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
- `inspectRetainedDeliveries({ copilotHome, state, timeoutMs, previous })` reads only Shepherd's retained destination checks and local histories. Pass absolute app and Shepherd state directories. Omit `previous` to discover retained checks. Pass the entire result back after restart to recheck exactly those requests, including ones whose checks have since expired. No app connection, message text, recovery or resend.
- `scan` describes the retained set only. `partial` or `unavailable` includes reasons. A row's `history` is `received` for one exact match, `ambiguous` for conflicting evidence, `unavailable` for missing or incomplete evidence, or `not_observed` for no match in the checked history. Even with `scan: "complete"`, `queue` is `unavailable`, `complete` is false and `outstandingTotal` is null. Neither an empty result nor a process exit proves non-delivery.
- A recheck considers newly retained records only for conflicts. It reports `previouslyReceived: true` if an earlier check saw the message, even if this check cannot read the history. A missing match after a confirmed arrival is ambiguous.
- Each call allows up to 2,500 ms including reader startup, or a shorter positive `timeoutMs`. It caps discovery at 1,024 directory entries plus an overflow check, records at 16 KiB, history events at 8 MiB and total file reads at 64 MiB. `elapsedMs` measures time until the result. `bytesRead` is null if the reader could not report its final count. `cleanup-pending` means the deadline passed before the reader closed. Another inspection in the same process reports `reader-busy` until it closes.
- `archive(deps, row, { keepWorktree, waitMs, compress, listed, leaveSchedules })`: `{ ok, error, compressed }` plus any Desk schedule review. Supply the row's aliases and live `listed` rows to check alternate addresses and offer a successor. Only pass `leaveSchedules` after review. Once the app confirms and its database shows the session archived, the history is compressed (`compress: false` skips it).
- `compressHistory(deps, id, { dryRun })` and `restoreHistory(deps, id)`: gzip an archived session's `events.jsonl` (never a live one, never an open one) and gunzip it back. Each compression appends a `history-compressed` row to the disk ledger.
- `exchange(copilotHome, messages, { done, keep, waitMs })` and `appReady(deps)`: one conversation with the app's socket.
- `resume(deps, { targets, startedAt, restartedAt, why, lanes, t, log })`: sends one resume message and waits for a turn. `targets` is `pickTargets({ before, after, also })`, from the snapshots the caller took (after its `RESUME_T.grace` wait and its skip list). A planned restart still waits for sessions the app marks running. Recovery checks their latest history and logs which ones it left alone because they finished with no new work. Explicit `also` requests and deferred lanes still get a resume. A history over the cap is held (`deps.heldBack`), never sent. When anything resumed, `<state>/resume-last.json` is written for the health watch (`deps.state`, else `~/Library/Caches/shepherd`, which never takes a test fixture's ids such as `aaaaaaaa-0000-4000-8000-…`). `resumeText({ at, why, lanes })` is the message; `RESUME_T` holds the default timings.
- `rows(deps)`: the sidebar's sessions with their state, coordinator, open pull request and automation, read over the app's socket.
- `retireSessions(rows, deps, { apply, superseded })`, `supersedeAutomation(deps, { predecessor, successor, why })`, `clearAutomationSupersession(deps, predecessor)`, `readAutomationSupersessions(deps)`, `noticeOversizedSessions(rows, deps, { apply, autoHandoff })` and `watchRetire(deps, { apply, retire, autoHandoff })`: retirement and the size watch (see Retirement). `apply` false is a plan.
- `loopState`, `lastTurnAt`, `continuedSince`, `tookTurnSince`, `lastReply`, `READY`, `DEFER`, and `readTail(file, bytes?, { keepPartial? })`: the pure readers of a session's history.
- `ShepherdError` carries `code`, `problem` and `fix`; its message reads `<problem>. Fix: <fix>.`
- `quotaConfig(file?)`, `quotaRead(deps, cfg?)`, `quotaTick(deps, { apply, only, cfg, now })`, `quotaStatus()` and `listenQuota(deps, { log, file, retryMs })`: the quota balancer (see Quota balancing). A tick with `apply` does nothing unless the config says `"enabled": true`.
- `sidebarConfig(file?)`, `sidebarPlan(projects, sessions, { homes })` (pure) and `sidebarTidy(deps, { homes, apply })`: the sidebar tidy (see Sidebar tidy). `sidebarTidy` reads the database and, with `apply`, sends the app only the show or hide requests that change a project.
- `wakesConfig(file?)` reads `wakes.json` (`SHEPHERD_WAKES_CONFIG`). `runDueWakes(deps, runners, due)` runs the runners that are due and delivers their wakes; `planWakes(runners)` shows what they would send without sending; `wakeStatusLines(runners, states, now)` renders their states. `stuckResumeConfig(file?)` reads `stuck-resume.json`; `stuckPlan(rows, deps)` plans and `resumeStuck(rows, deps)` resumes (see Wakes and Stuck resume).
- `inspectHostRelease(deps, opts)`, `verifyHostReleaseReceipt(receiptOrPath, opts)`, `verifyDeskAuthority(authority, opts)`, `planAbruptRecovery(deps, opts)`, `applyAbruptRecovery(deps, opts)`, `deskLeaseRef(card)` and `abruptRecoveryConfig(file?)` verify local writer-generation and all-descendant process release (`hostRelease`: `released` | `incomplete` | `unknown`), sign and verify Ed25519 receipts (`shepherd-ed25519-v1`, bound to `sessionId`, `host`, optional `<track>/<task>` `card`, 40-hex `leaseToken` and `schedule`), and run bounded fail-closed recovery for explicitly armed scopes (`shepherd recover [plan|apply|release|verify]`). For `write-resumption`, Shepherd reads Desk's durable Git lease ref (`refs/leases/<sha256(card)>`) directly via `--authority-repo` (rejecting caller-asserted grant JSON), binds strictly to the live non-read-only session matching Desk's `claim.owner` without minting a new session or changing permissions, retains and delivers per-operation `destinationOutcomes` without prescribing a scripted next step, and holds on uncertain delivery until observed in local history. The person's latest stop always wins: every route reads the lost session's whole history again just before anything continues, and holds with `explicit-stop` unless a later message from a person lifted the stop (autopilot's, another agent's and relayed messages don't), or with `stop-unverified` when that history is missing, compressed or unreadable. A worker is continued as a writer only when the app's own record (`data.db`) gives it a mode of `autopilot` or `interactive` and permission `allow-all` or `on` (or, with no permission recorded, auto-approve); a missing, unreadable or unfamiliar value holds with `selected-worker-read-only`, and a sidebar row or a caller's input can only add a refusal. Local host release alone permits at most `read-only-candidate`, which is never promoted, and remote host process release remains `unknown` unless inspected on that host.

Recovery records each attempt and any continuation intent atomically in the recovery-owned `<state>/recovery.sqlite` before contacting the app. The budget belongs to the card across scopes, workers and lease rotations. Declare former card names in `previousCards` when moving or merging work: all configured aliases for that card share the declaration in either invocation order. Plans preview those links without writing; apply makes them permanent. Unrelated cards keep separate allowances. Each scope in `readAbruptRecoveryState(state)` still reports only its own debits and records.

Write-resumption binds the intent to the card, full lease token and selected worker. Delivered evidence prevents another send; uncertain evidence holds until confirmed in that worker's history. A definite pre-dispatch refusal permits only a remaining bounded retry. The identity, canonical sender probe and finite send timestamp must agree, as must the outcome pairs `delivered`/`accepted`, `uncertain`/`unknown` or `failed`/`not_sent`. Malformed or unavailable evidence returns `delivery-state-unavailable` without sending. Apply repairs lineage and succession for confirmed delivery without sending again; conflicting predecessors or failed repairs prevent a successful result.

Completion updates its reserved attempt in a transaction, preserving concurrent debits and other outcomes. No transaction spans an external send or creation. A recorded successful read-only candidate that is still listed live is retained even if its history is not yet readable; apply repairs missing lineage without creating another worker. An interrupted creation, an unknown creation result or a created session whose kickoff was not confirmed holds as `delivery-uncertain`, even with attempts remaining. Genuine creation refusals without a created session retain their debit and permit only remaining bounded retries.

**Source and fake tests only; recovery stays off.** There is no mixed-writer upgrade, migration or downgrade. A new store starts only in an empty recovery state location. `<state>/abrupt-recovery.json` is now a **directory** containing an `authority` seal, not a JSON cache. Legacy files, delivery journals and staged legacy updates cause refusal on every start. A missing or inconsistent ledger/seal also refuses rather than resetting the budget. The directory prevents an old writer from replacing the old JSON path, but cannot stop its earlier external creation: all old recovery writers and in-flight calls must be stopped before any separately authorized activation, and rollback requires a store-aware version.

Types ship in `src/index.d.ts`.

## When recovery keeps reporting `delivery-uncertain`

**Missing history does not prove the continuation was never sent.** A sender can exit after reserving an intent but before dispatch, or after dispatch without recording its reply. Uncertain evidence must survive inspection in either storage format. These instructions do not authorize activation, migration or a live-state repair.

1. **Stop all recovery writers that share the state directory**, including other scopes and hosts. Keep them stopped through verification. Run `shepherd recover plan --json` with the original scope, `--state`, authority, checkpoint and other recovery inputs. Read `decision` and `code`: a plan can exit successfully and still report `held`.
2. **Identify and preserve the attempt.** Join the plan's `card`, full rotated `leaseToken` and `selectedWorker.id` with literal `|` separators, without spaces or a trailing newline. Preserve evidence outside the active state directory before any apply. For the new format, keep `recovery.sqlite`, any `recovery.sqlite-journal` and the complete `abrupt-recovery.json` authority directory together with unchanged names; never omit a crash journal or replace the directory with JSON. A plan is read-only and can refuse on an unresolved SQLite transaction. Missing or malformed authority refuses before SQLite opens. Only apply may roll back uncommitted work, without discarding committed attempts; that recovery can precede the final ledger/seal identity check, which must pass before any recovery facts are used. A well-formed but mismatched seal still refuses and never creates a replacement store. Inspect a stopped, preserved copy with `readAbruptRecoveryState(state)` and check `scopes[name].deliveries[key]` in **every** scope, retaining all records and counters.
3. **Keep legacy evidence separate.** If `abrupt-recovery.json` is a regular file, preserve it, all staged `.abrupt-recovery.json.*.tmp` files and the whole `recovery-deliveries` directory unchanged. The legacy journal for the key is `<state>/recovery-deliveries/<SHA-256 of the UTF-8 key, lowercase hex>.json`. `readAbruptRecoveryState(state)` reads the legacy file but does not import it or reconcile its separate journals. Check every scope and the journal: a missing cache or `failed`/`not_sent` cache entry does not negate an `uncertain`/`unknown` journal. New recovery refuses this location; moving or deleting the legacy evidence to make it appear empty would lose its budget and replay protection.
4. **Check delivery.** Look for the actual continuation with the saved intent's `probe` in a `user.message` in the selected worker's `events.jsonl`. Compare the full identity, `sentAtMs` and `messageDigest` with the saved attempt and any durable transport result. A refusal from an earlier attempt with the same key proves nothing about this one.

**Confirmed delivery:** If the same plan reports `already-delivered`, run `shepherd recover apply --json` with the same inputs and unchanged evidence. Pin `--selected-worker` to that worker and `currentLeaseToken` in `--input` to the full rotated token. Expect `already-delivered`, `applied: false` and the correct predecessor for that worker in both `lineage.json` and `successions.json`. Apply repairs those links without sending again. If the transport confirms delivery but the plan cannot confirm it, keep the hold and report the discrepancy. Never manufacture a history entry.

**Proven unsent:** A definitive pre-dispatch refusal already recorded by the new store allows a bounded retry without clearing anything. Otherwise retain the hold and report the exact attempt and independent proof for a separately authorized repair. There is no manual-clear or migration command. Do not edit SQLite, its journal or authority seal, replace `abrupt-recovery.json`, move a legacy journal out of the active location, reset counters or remove attempt records to permit a retry. Preserve delivered and unresolved evidence in both formats.

Repeat the plan and verify the original budget and unrelated entries before restarting writers. `budget-exhausted` stays held. Only `admitted` with attempts remaining permits a separately authorized retry; `apply` can now send.

**Anything uncertain, conflicting or damaged:** Leave the hold in place and report the key and missing or conflicting evidence. Do not clear on a timeout, a missing probe or `delivery-state-unavailable`.

## Develop

`npm test` runs every test against fakes. Nothing touches a real app.

### Refresh the retirement schema fixture

When the app changes schema, a maintainer can export metadata from an approved offline schema copy. For the tables named in `scripts/retirement-schema.mjs`, export a JSON array with only `table_name`, `column_name`, `declared_type` and `key_position` (the table name plus SQLite `pragma_table_info` fields `name`, `type` and `pk`). Do not include rows, defaults, creation statements, triggers or local details.

Run `node scripts/retirement-schema.mjs < reviewed-metadata.json > candidate.json`. The generator orders the selected fields deterministically and rejects unexpected metadata. Review the diff against `test/fixtures/retirement-schema.json`, update the reader and selection together if needed, then replace the fixture and run `npm test`. Commit only the reviewed projection. CI builds disposable databases from that file and inserts fake rows; it never exports a schema or opens an installed app database.

## Running agents on scratch work

Set `SHEPHERD_HOME=<scratch folder>` and Shepherd treats it as the home folder: its state, config and Copilot paths all sit under it, so an agent that runs `shepherd` there (a skill evaluation, say) cannot touch the real queue, config or app.
