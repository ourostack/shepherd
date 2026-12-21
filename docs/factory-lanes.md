# Desired lanes across enrolled hosts

Proposed work-side contract. This is not a running fleet controller.

## Jobs and boundaries

| Job | One owner |
| --- | --- |
| Keep the declared work running when its host disappears | Shepherd reconciles desired lanes on enrolled hosts |
| Decide whether an app is alive and whether its host was released or fenced | Housesitter supplies fresh process, memory and release evidence |
| Give one worker exclusive authority to continue a job | Desk's existing Git lease authority |
| Admit another runtime without a startup burst | Shepherd's existing host admission gate |
| Stop the factory everywhere | One shared enabled/stopped control revision |
| Add capacity deliberately | Explicit host enrollment in the desired state |

Keep native session automations paused during this rollout. Do not add a separate resume loop, a second capacity counter or a new timer per lane. Remove a rescue path only after the replacement passes the offline-host drill for that path.

## Desired state and work identity

One operator-owned Git registry declares the control revision, enrolled host identities and desired lanes. A lane has a stable ID, its job/card, allowed host capabilities, repository and work ref, a complete checkpoint, and its required credential roles. Its session ID and current host are observations, not the identity of the job.

Enrollment grants only the declared capability set. A host becomes eligible after its local runner, admission probes, shared-state access and required credential roles pass their checks. An arbitrary discovered machine never becomes a destination. Secrets stay in each host's established secret store; Git contains role names and readiness evidence, never secret values. A job that cannot obtain a required role remains held.

Checkpoints must be available from the destination. A source-host path alone is insufficient. Preserve partial work in the declared work ref and record pending external operations before allowing automatic takeover. Unpublished source-only work remains explicitly missing; starting elsewhere must not silently discard it.

## Reconciliation

Each enrolled host's resident reconciler reads the authoritative registry and current Desk lease before acting. A failed or stale read authorizes no start, renewal or external write. Reconciliation is independent of the app's sessions and must survive the loss of any one worker.

1. Apply shared stop and enrollment revocations before considering work.
2. Read Housesitter's fresh host/app generation and process-memory evidence. A saved resume flag proves nothing about liveness.
3. Keep a healthy current holder. Treat stale evidence as a reason to investigate or elect a recovery candidate.
4. Serialize ownership changes through Desk's existing compare-and-swap lease transition. Two contenders from the same observed lease cannot both win.
5. Before write continuation, require positive release or destination-enforced fencing of the predecessor and reconcile its recorded external effects.
6. On the elected destination, use its existing `deps({ copilotHome })` with `create`, `deliver` or `sendTo`. A direct socket path calls `reserveStart` once. A capacity hold preserves eligibility and spends no recovery attempt.
7. Journal the continuation intent before dispatch. Confirmed admission is not execution. An unknown result remains held until reconciled against the destination's history; elapsed startup capacity never authorizes replay.

Shepherd already has [Desk lease and checkpoint verification](https://github.com/ourostack/shepherd/blob/a0c404ec46fe4f7bf24315952d873556bac72b59/src/abrupt-recovery.mjs). Its [host admission gate](https://github.com/ourostack/shepherd/blob/a0c404ec46fe4f7bf24315952d873556bac72b59/src/admission.mjs) spaces cold starts by 60 seconds and keeps a conservative startup charge for 120 seconds. Reuse those boundaries.

### A stale lease alone cannot release a writer

A disconnected or frozen host may return with its old worker and child processes intact. Expiring its heartbeat and starting another unrestricted writer would duplicate work. Automatic write takeover therefore requires source release evidence or fencing enforced at every destination that can accept an external effect. Unknown fencing remains a hold. Election may proceed while writes are held.

The existing release verifier checks local writer generations and descendants; a remote source cannot be declared released by inspecting the destination's process table. Housesitter's external host-fencing evidence needs an agreed, verified bridge into the existing authority transition. Do not relabel an offline heartbeat as a local process-release receipt.

## Shared stop

One control change stops starts and renewals on every host. It also triggers interruption of existing owned runtimes and their child processes. Each write-capable worker is bound to the current control/ownership generation; stale generations must be rejected at write destinations.

A host that loses the authority connection must stop its owned writer before its authority expires. Polling a stop flag only before launch cannot stop already-running work or fence a returning partitioned host. Until interruption and destination fencing are verified, describe the switch as stopping new starts, not as stopping the factory everywhere.

## Failure drills and rollout gate

| Drill | Required observation |
| --- | --- |
| Source host disappears, including while at FileVault | Another enrolled host continues the same durable job after verified release/fencing, without waiting for source login |
| Both destinations see the same stale holder | One ownership winner and one continuation |
| Source returns after takeover | Its old generation cannot resume writes |
| Boot backlog arrives together | Peak live plus pending runtimes stays under admission capacity; cold starts remain staggered |
| Sender dies after dispatch, before recording the reply | No replay; destination history reconciles the recorded intent |
| Shared stop races with a queued or running lane | No new admitted generation; running writers and children stop or are fenced |
| Registry, health or capacity reads fail | Work remains queued and no second writer starts |
| A new machine enrolls | It carries only permitted lanes after all readiness checks; missing secrets remain a hold |

The end-to-end rollout gate is the offline-host drill with a real enrolled destination. Measure detection, fencing, admission and first useful continuation separately. The recovery bound is their measured sum; no minutes-level claim precedes that result. Keep the existing paused schedules and recovery protections in place until the gate passes.
