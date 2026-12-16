# Operations

This file covers how a running stage behaves and what an operator does. It describes the scaler and its signals, the
warm pool, maintenance windows, the generations of BigBlueButton hosts and the guard that protects them, a version
change and the database passwords. The runbook at the end covers the situations an alarm points to.

Recordings have their own file ([recordings.md](recordings.md)), and so has TURN ([turn.md](turn.md)). The alarms and
the dashboard are listed in [cdk/README.md, Observability and alarms](../cdk/README.md#observability-and-alarms). They
are the same in both forms. This file describes platform ecs. On platform eks see
[platform-eks.md](platform-eks.md).

![Scaling and generations](diagrams/scaling-and-generations.svg)

The diagram's draw.io file is [diagrams/scaling-and-generations.drawio](diagrams/scaling-and-generations.drawio).

## Scaler

Only the scaler changes the number of BigBlueButton hosts, and it never drops a participant. A host leaves only when
all of these hold:

- Scalelite gives it no new meetings (`cordon`).
- Its own API has reported no meeting and no recording in processing for `scaler.quietMin` minutes.
- Scalelite has it `disabled`.

Only then does the scaler set its desired capacity to 0 and end its termination hook with `CONTINUE`. A meeting that
runs longer than `scaler.drainNotifyHours` on a draining host is reported to the topic, never ended.

The termination hook protects recordings in processing, not meetings. Auto Scaling takes an instance out of its target
groups before the hook runs. A desired capacity of 0 set by hand on a host with meetings therefore drops its
participants ([Take one host out](#take-one-host-out)).

### The two functions

Both come from the automation zip (`src/handlers/`).

- **`scaler`** runs outside the VPC. EventBridge Scheduler starts it every minute. It also runs once more when a slot
  host enters a lifecycle hook (`bbb-drain`, or `bbb-warm-up` of a warm slot), and when any EC2 instance of the account
  and region starts or stops. It runs one at a time (reserved concurrency 1) with no retry: the next run is the retry.
- Each run reads the slot groups (tags `project`, `stage`, `bbb:slot`), their warm pools, target health and the hosts'
  CPU. It also reads Scalelite's `getServers` and each host's `getMeetings` and `getRecordings`. Then it asks
  `decide()` (`automation/src/decide.ts`) and carries out the steps.
- Its marks are tags `bbb:scaler:*` on the slot groups. It may write no other tag.
- After `decide()` and before the steps, it brings the prefix list `bbb-<stage>-own-hosts` to the public IPv4 addresses
  of the running BigBlueButton and TURN hosts. That is the only prefix list it may change
  ([The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)).
- **`probe`** runs in the isolated subnets with no AWS API in reach. It fetches only signed Scalelite and BigBlueButton
  calls from an allowlist (`automation/src/probe.ts`), through the internal ALB.
- The one exception is a host in `Terminating:Wait`: the probe reaches it at its private address on port 8443. That is
  the only rule from the probe group to the hosts.
- The probe's one write to a host is `sendChatMessage` with the text of `maintenance.chatMessage`
  ([Maintenance windows in the scaler](#maintenance-windows-in-the-scaler)).
- The scaler asks two hosts at once, each with its two calls. So at most 4 calls are in flight against the probe's
  reserved concurrency of 5.
- A host's call waits at most 4 s and a Scalelite call 8 s. A run with 9 silent hosts still ends in about 30 s of the
  scaler's 50 s timeout. A host that does not answer in time is unknown for that run: held, never released.

Both functions take their whole configuration from the environment. `automation/dist/environment.json` lists each
variable with its meaning, and synth stops when the stack and that list differ.

### What one run decides

The rules of `automation/src/decide.ts`, in this order:

| Order | Rule |
| --- | --- |
| 1 | Complete a lifecycle action that holds nobody at once: the warm-up hook of an instance leaving the warm pool, the termination hook of a warm pool instance. |
| 2 | Mark a slot `BROKEN` when its host has not become healthy within `scaler.startTimeoutMin`, or when a serving host is gone for `scaler.offlineBrokenMin`. Gone means its API is silent, its target is unhealthy in every target group, Scalelite does not report it online, and its CPU (when known) is below `scaler.cpuTargetPercent`. One gone host at a time: the one gone longest, and the next only `scaler.offlineBrokenMin` after the last mark. None while two or more and more than half of the serving hosts look gone at once: that is a shared fault, and the run logs it. A broken slot is disabled in Scalelite, set to 0 and skipped for `scaler.brokenCooldownMin`. |
| 3 | Per slot: a healthy new host is added to Scalelite and enabled. A host in its termination hook is cordoned and gets a heartbeat every `scaler.heartbeatIntervalMin`. It is released once idle for `scaler.quietMin`, when EC2 reports the instance stopped or terminated, or after 6 hours without an answer from its API. |
| 4 | Scale-out. The minimum is `bbb.minHosts`, raised by each `scaler.minHostsSchedule` window that covers the local weekday and hour. When free seats are below `scaler.reserveSeats` in two runs in a row, the run wants as many hosts as the missing seats need: `ceil((reserveSeats - free seats) / seatsPerHost)`. While no host is starting, it wants one host when the least loaded host carries more camera streams than `scaler.videosPerHostTarget` or more CPU than `scaler.cpuTargetPercent`. A cordoned host takes meetings again before a new one starts. |
| 5 | Release one drained host (cordoned and idle for `scaler.quietMin`) when no other host is on its way out. With `recording.offHost` the host must also have no record key pending, or `recording.handoffHoldMin` must be over. The same hold applies to a host in its termination hook (rule 3). |
| 6 | Start hosts of the active generation, up to `bbb.maxHosts`. The order of choice: a zone without a broken slot; for load, a slot with a ready warm pool instance; the emptier zone; a slot without a warm pool. |
| 7 | Scale-in. When one host less still leaves more than `scaler.reserveSeats` free seats and the minimum, for `scaler.scaleInHoldMin`, cordon one host: of an old generation first, then the one with the fewest participants. Not while another host drains, except one that has drained longer than `scaler.drainNotifyHours` (alarm `scaler-drain-too-long`). That host stays until it is idle, but it no longer holds back a scale-in or a generation change. |
| 8 | Write the metrics of what it saw ([Observability and alarms](../cdk/README.md#observability-and-alarms)). |

At most one host leaves per run, and none while another is still being released. When Scalelite cannot be reached,
the scaler releases nothing and starts a host only for the minimum or the CPU signal. The rules of a generation change
follow in [Generation change in the scaler](#generation-change-in-the-scaler).

### Free seats

Free seats are `scaler.seatsPerHost` minus Scalelite's load, summed over the active hosts, plus `seatsPerHost` for each
host still starting. A host above `seatsPerHost` counts against the sum. Scalelite never moves a meeting, but seats
taken beyond `seatsPerHost` show that arrivals outran the hosts.

This has two consequences for the configuration:

- `scaler.reserveSeats` has to cover the participants who arrive while one host starts, which takes 4 to 8 minutes.
  With the example's 60, a burst of more than 60 within those minutes lands on the hosts already running.
- `scaler.seatsPerHost` caps the size of one meeting, because Scalelite puts a whole meeting on one host. A meeting of
  300 overloads its host, and the hosts started for it stay empty until it ends.

### Where the example's thresholds come from

The `scaler.seatsPerHost` of `config/example.json`, 100 on `c6a.2xlarge`, comes from a load test on that instance type.
The assumed limit was 50 % of one vCPU per process. The first bottleneck was the host's PostgreSQL CPU, not media.

- A lecture of 50 participants passed, and one of 100 went over the PostgreSQL limit.
- Small meetings with 105 and 150 participants in total held PostgreSQL near the limit, at about 50 %.
- The media check of the 150 run in groups could not be evaluated.
- By a linear estimate, 70 keeps a lecture under that limit.

Measure again for another instance type. The other thresholds are proposals that no load test has measured.

## Warm pool and CPU signal

**Warm pool.** The first `bbb.warmPool` slots of the generation (`gN-1` to `gN-W`) have a warm pool. While such a slot
is off, one instance waits there stopped (pool state `Stopped`, minimum 0, `MaxGroupPreparedCapacity` 1). With
`warmPool` 2 each zone has one.

A slot holds one host, so a warm slot that runs has an empty pool. The scaler therefore keeps the warm slots for load:

- A start that fills the minimum takes a slot without a warm pool.
- Only a start for seats beyond the minimum takes a slot with a ready pool instance first.
- On a scale-in with equal participants the warm slot is cordoned first, so that its pool fills again.

A start from the pool skips the launch and the system boot, not the image pull. The ECS agent registers only when the
instance enters service (`ECS_WARM_POOLS_CHECK=true` in `/etc/ecs/ecs.config`). Only then do the daemon services place
their tasks. Amazon ECS does not allow instance reuse on scale-in. A host that held meetings always leaves through the
termination hook, and a fresh instance boots into the pool.

- The warm-up hook `bbb-warm-up` (launch, 60 s, default `CONTINUE`) exists on the warm slots only. Auto Scaling stops
  an instance entering the pool as soon as it has launched, without waiting for cloud-init. Its per-instance modules
  (`write_files`) would not run again, so the hook keeps the instance running for 60 s first.
- On c6a.2xlarge, cloud-init was measured done 12 s after launch. A slower instance type is not measured.
- When the instance leaves the pool, it waits in the same hook (`Pending:Wait`). The hook event starts a scaler run,
  which completes the hook at once.
- A pool instance that is terminated waits in `bbb-drain` as `Warmed:Terminating:Wait`. It never joined the cluster
  and holds no meeting, so the scaler completes that hook at once. A pool instance never counts as capacity.
- The public IPv4 changes at each start, and nothing on the host keeps the old one. cloud-init writes only files.
  LiveKit reads the public address from the instance metadata each time it starts.
- bbb-web, Caddy and Scalelite know the host by its name `gN-k.bbb.<domain>`. The ALB and the probe use the instance
  id and the private address, which a stop and start keep.
- On a teardown, the generation guard deletes the termination hook first, and the pool instances terminate at once.

**CPU signal.** The scaler's third signal (`scaler.cpuTargetPercent`) is the 1-minute average of `AWS/EC2`
`CPUUtilization` of each host in service. The scaler reads the newest value of the last 5 minutes, with one
`cloudwatch:GetMetricData` call per run. The launch templates turn on detailed monitoring for this.

- A host without a value is unknown, never 0. A failed read leaves every CPU unknown, and the run goes on.
- The video and CPU signals read the least loaded host, where Scalelite puts the next meeting. The lowest known value
  counts, so one busy host beside idle ones starts nothing. With no known value the signal is off.
- A host at or above `scaler.cpuTargetPercent` whose API and health checks do not answer is overloaded, not gone. It
  is never marked `BROKEN` for that.

## Maintenance windows in the scaler

With a `maintenance` block in the configuration, the scaler replaces old hosts so that each one runs a recent operating
system image. Without the block it never replaces a host for its age.

```json
"maintenance": {
  "timeZone": "Europe/Berlin",
  "windows": [{ "days": ["mon", "tue", "wed", "thu", "fri", "sat", "sun"], "fromHour": 2, "toHour": 5 }],
  "hostMaxAgeHours": 168,
  "chatMessage": "Wartungshinweis: ... - Maintenance notice: ..."
}
```

A host is old when its instance first started `hostMaxAgeHours` ago or earlier. The scaler counts from the attach time
of its root volume, so a host that waited stopped in the warm pool counts from its first start. Windows use the local
weekday and hour of `timeZone`. There are 1 to 7 windows, and a window over midnight is two windows.

Only inside a window, and like a generation change, the scaler replaces one host at a time:

1. Everything serving is `ACTIVE`, nothing starts or drains, and no other generation serves. When one host less would
   leave no surplus and seats are not short, one host starts in a free slot of the active generation. It never starts
   beyond `bbb.maxHosts`. With a surplus, no host starts.
2. A host that is not old is `ACTIVE` beside the old one, and one host less still leaves more than
   `scaler.reserveSeats` free seats. Then the scaler cordons the old host with the fewest participants, without
   `scaler.scaleInHoldMin`.
3. Scalelite gives the cordoned host no new meeting, and its meetings run on. It leaves like any drained host, after
   its last meeting, its recordings and `scaler.quietMin`, also after the window has closed.
4. When seats are short, a free slot starts before a cordoned old host takes meetings again.

**The chat notice.** With `chatMessage`, the run that cordons an old host posts that text once into the public chat of
each meeting on it. It uses BigBlueButton's `sendChatMessage`, oldest meetings first, at most 28.

- The text should say that the meeting runs on. It should also say that a moderator who ends the meeting and starts it
  again gets a new server: a participant who joins again lands on the old host as long as the meeting runs there.
- It is plain text of at most 400 characters without `<`, `>`, `@`, `/` or a backslash. So it carries no address, link
  or markup. It is no secret.
- The scaler's probe allows `sendChatMessage` only to a host by its name and only with exactly this text (its
  environment `PROBE_CHAT_MESSAGE`). The retention run's probe never allows it.
- A meeting that ended in between is only logged.

Nobody is removed from a meeting. A meeting that outlasts the window keeps its host cordoned until it ends.
`scaler-drain-too-long` mails after `scaler.drainNotifyHours`.

**When no host can be replaced.** With `bbb.maxHosts` 1, or every slot on and no surplus, no host can be replaced. The
metric `OverdueHosts` counts the hosts older than `hostMaxAgeHours` plus the longest gap between two windows plus 24
hours. With the example that is 168 + 21 + 24 = 213 hours. Above 0, the alarm `scaler-host-too-old` mails
([A host is too old](#a-host-is-too-old)). `HostAgeHours` is the age of the oldest serving host.

A host started for the replacement boots the newest ECS AMI
([BigBlueButton hosts](architecture.md#bigbluebutton-hosts)). A warm pool instance keeps the AMI of its first start
until it is used. After that it counts as old in the next window.

A change of `maintenance` changes the environment of the scaler and its probe. Adding or removing the block also adds
or removes the alarm `scaler-host-too-old`. The deploy replaces no host.

**Shown on a running stage** (CDK app, `hostMaxAgeHours` 1, a window open, the example's `chatMessage`, one meeting on
the old host):

- The scaler started one replacement host, enabled it, then cordoned the old host and posted the notice in the same run.
- The probe made one `sendChatMessage` call (HTTP 200). The participant's page showed the text once, also after 11 more
  scaler runs.
- At most two hosts served, no second replacement started, and no meeting was ended.
- When the meeting ended, the scaler set the old host to 0 after `scaler.quietMin`, and the slot was empty 2 minutes later.
- The replacement took a cold slot. The warm pool instance had first started days earlier, so it was old as well.

## Generation guard

A BigBlueButton host holds its meetings until they end. If a deploy deleted the Auto Scaling group or the ECS daemon
services of a slot that still runs, the host would vanish in the middle of a meeting. The deploy helper
`generation-guard` (`automation/src/generation-guard.ts`) stops such a deploy.

**The rule.** A deploy may not remove a slot (`gN-k`) whose Auto Scaling group has a desired capacity above 0, or an
instance that is not `Terminated`. That covers a whole generation leaving the configuration and a single slot leaving
it (a smaller `bbb.maxHosts`).

- The Media stack has one custom resource, `Custom::GenerationGuard`, that lists every slot.
- When a deploy drops a slot that still runs, the guard's update fails. Its message names the generation, the slots and
  their counts. CloudFormation rolls the Media stack back before it deletes anything.
- The guard reads the groups by their tags (`bbb:slot`, `project`, `stage`). Its only write is the teardown step below.

**The teardown.** Deleting the whole Media stack (`cdk destroy`) is your explicit decision to tear the deployment down.
The guard reads the stack's own status. In `DELETE_IN_PROGRESS` it lets the delete through even while slots run, and
their meetings end with it.

- In that teardown it also deletes the termination hook `bbb-drain` from every slot group of this project and stage,
  before CloudFormation deletes the groups.
- Without that, each host and warm pool instance would wait the hook's 3,600 s, because the Scaler stack that completes
  the hook is deleted first.
- A hook it cannot delete is logged in `/bbb/<stage>/generation-guard-helper`, and the teardown goes on. That group
  then waits for the hook's timeout.
- The Terraform form has no stack status to read. There, the guard lets a teardown through only with a time-bound
  `TeardownUntil` written by an apply before the destroy ([terraform/README.md, Teardown](../terraform/README.md#teardown)).

**To remove a generation or slots on purpose:**

1. Cordon the hosts of those slots in Scalelite ([Take one host out](#take-one-host-out)). The scaler releases each
   one once its last meeting, its recordings in processing and `scaler.quietMin` are over.
2. Do this in a quiet hour. The scaler starts slots only of the active generation (`bbb.generation`), but it does start
   one of them again when load or the schedule's minimum asks for it.
3. Let the meetings end. A cordoned host still counts as running for the guard.
4. When every group of those slots shows 0 instances, change `bbb.generation` or `bbb.maxHosts` in
   `config/<stage>.json` and deploy.

Do not set the desired capacity of a slot with meetings to 0 instead: its participants lose their connection
([Take one host out](#take-one-host-out)).

These steps remove a generation or slots outright. A version change without an outage runs both generations side by
side instead ([Changing the BigBlueButton version](#changing-the-bigbluebutton-version)). Its last deploy removes the
drained generation through the same guard.

If the deploy fails at the guard, nothing was removed. Read the slots it names, wait, and deploy again.

## Generation change in the scaler

Hosts start only in the active generation, `bbb.generation` of the configuration. The highest number has no meaning,
so a change can go back. While a host of another generation still serves, the scaler replaces the old hosts one after
the other, with at most one host more than `bbb.maxHosts`:

1. Everything serving is `ACTIVE`, nothing starts and nothing drains. One host of the active generation starts, also
   beyond `bbb.maxHosts` (at most `bbb.maxHosts` + 1).
2. That host is `ACTIVE`, and one host less still leaves more than `scaler.reserveSeats` free seats. The old host with
   the fewest participants is cordoned, without `scaler.scaleInHoldMin`. It leaves like any drained host, after its last
   meeting, its recordings and `scaler.quietMin`. Then the next one follows.
3. An old host in its termination hook gets desired capacity 0 first, so that Auto Scaling starts no old host in its
   place.
4. When seats are short and no slot of the active generation can start (all `BROKEN`, or `bbb.maxHosts` on), a
   cordoned old host takes meetings again.

Scalelite is not changed. The old hosts keep taking new meetings until they are cordoned. The new, empty host gets the
next ones, because Scalelite picks the least loaded server.

- The metric `RetiringHosts` counts the slots of other generations that still run.
- The alarm `scaler-generation-empty` mails when it has been 0 for 3 minutes. The old generation is then empty and can
  leave the configuration.
- `scaler-start-failed` mails when a slot goes `BROKEN`. When the new generation never starts, the old one serves on,
  and going back is a configuration change.

## Changing the BigBlueButton version

A host's tasks never change while it runs: a new task definition restarts them and ends every meeting on the host. So
each of these is a new generation:

- a new BigBlueButton version,
- a new host configuration,
- switching `bbb.recording`.

During the change the Media stack holds two generations: the active one, `bbb.generation`, and at most one that
drains, `bbb.retiring`. The draining generation stays exactly as it was deployed, warm pools included.

```json
"bbb": {
  "generation": "g2",
  "retiring": [{ "generation": "g1", "recording": true }],
  "maxHosts": 3, "warmPool": 1, "recording": true, ...
}
```

`retiring[0].recording` is the `bbb.recording` the old generation was deployed with. It reaches that generation's task
definitions, so recording can be switched on or off with a generation change and without an outage. Both generations
must be in `generations.lock.json`, and the one in `bbb.retiring` must not be `bbb.generation`. Synth refuses anything
else.

The recording parts outside the hosts stay while the active or the retiring generation records. These are Scalelite's
recording API, the retention run and the recording files function. After that they stay until `bbb.recordingsDeleted`
is true ([Turning recording off](recordings.md#turning-recording-off)). So a change that turns recording off still
imports the old hosts' recordings. Every stored recording stays visible in Greenlight until its retention period ends.

**The steps:**

1. A release brings a new host image set and a new generation that runs it:
   - `images.lock.json` gets a new entry under `hostImageSets`, named after the version (for example `"bbb-v4.0.3"`).
     It has every key of the set before (`HOST_IMAGE_KEYS` in `cdk/lib/upstream-image.ts`), each digest read from the
     registry.
   - Its `upstream` names the compose state of `bigbluebutton/docker` the images come from. That state must be pinned
     in `UPSTREAM` of `tools/licence-check.mjs`, or `node --test 'tools/test/*.test.mjs'` fails.
   - `generations.lock.json` gets the new generation, for example
     `"g3": { "images": "bbb-v4.0.3", "sha256": ..., "deployed": false, ... }`. The freeze test
     (`cdk/test/generation-freeze.test.ts`) prints the `sha256` to set. The older generations keep their sets, so
     their hashes and tasks stay as they are.
   - Images outside the hosts (`images` in `images.lock.json`: coturn, Greenlight, Scalelite, Collabora) are shared
     by every generation and change in place.
   - A set may leave `images.lock.json` only with the last generation that points at it. Synth refuses a set no
     generation points at, a generation that names no set or an unknown one, and a set with a key missing or too many.
   - A new generation that only changes the host configuration or `bbb.recording` points at the set of the one before.
2. The lock already has `g2` with the same set as `g1`, for a change of generation without a new version. So the next
   BigBlueButton version comes as `g3`. The steps below use `g2` and `g1` as the example.
3. You change `config/<stage>.json`: `"generation": "g2"` and
   `"retiring": [{ "generation": "g1", "recording": <the old bbb.recording> }]`. Then you deploy.
4. The Media stack adds the slots of `g2`, all off, with warm pools for the first `bbb.warmPool`. `g1` is not touched,
   and the generation guard sees no slot leave. Then the Scaler stack gets `generation: g2`.
5. The scaler starts `g2-1` beyond `bbb.maxHosts`. Once it is `ACTIVE`, the scaler cordons the `g1` host with the
   fewest participants and releases it after its last meeting. Then the next one follows. New hosts for more load
   start only in `g2`.
6. Follow it: `RetiringHosts` in `BBB/Cluster` goes down, and `scaler-generation-empty` mails when it has been 0 for 3
   minutes. Long meetings on a cordoned host are reported after `scaler.drainNotifyHours`.
7. After that mail, remove `retiring` and deploy. The generation guard checks that no `g1` slot runs, and
   CloudFormation deletes `g1`. A deploy made too early fails at the guard and rolls back before anything is deleted.

**The way back**, when `g2` does not get healthy: its slots turn `BROKEN` after `scaler.startTimeoutMin`, and
`scaler-start-failed` mails. The `g1` hosts keep serving, because none is cordoned before a `g2` host is `ACTIVE`.

- Swap the two (`"generation": "g1"`, `"retiring": [{ "generation": "g2", "recording": ... }]`) and deploy.
- `g1` was never changed, so this is exactly the old state.
- If `g1` has been removed already, the way back is a new generation with what `g1` ran.

**Limits and costs of a change:**

- At most 8 hosts per generation (`bbb.maxHosts`, schema maximum). Two generations of 8 slots, each slot with a warm
  pool, must fit one Media template. CloudFormation takes at most 1 MB and 500 resources per template, and
  `cdk/test/media.test.ts` checks that case. More hosts would need a nested stack per generation, which is not built.
- At most one generation drains. A new change during a running one means finishing it, or going back, first.
- The overlap costs one host beyond `bbb.maxHosts` while the old hosts are replaced one at a time. An estimate,
  assuming 2 hours for the longest meeting and 15 minutes per start: about 6.75 host hours with `bbb.maxHosts` 3, and
  about 18 with 8.
- A warm pool of the draining generation costs its stopped root volume. The prices of a host hour and of that volume
  are in [costs.md, Prices per item](costs.md#prices-per-item).
- No generation change has been shown on a running stage.

## Database users

Greenlight and Scalelite do not log in as Aurora's admin user. RDS rotates that user's secret every 7 days, and both
applications read `PGPASSWORD` only when a task starts. After a rotation their new connections would fail until the
tasks restart.

Each application has its own PostgreSQL login role instead, with its own secret in the Data stack
(`DatabaseUser-greenlight...`, `DatabaseUser-scalelite...`, JSON `username`, `password`). Each owns its own database
(`greenlight`, `scalelite`). Nothing rotates these passwords on a timer.

The deploy helper `db-users` (`automation/src/db-users.ts`) makes them on every deploy, before any service that uses
the database starts. It runs outside the VPC and talks SQL through the RDS Data API with the admin secret. Only this
helper may read that secret. Per application it does the following:

- It creates the role when missing: LOGIN, with no SUPERUSER, CREATEROLE, REPLICATION or BYPASSRLS.
- It sets the role's password from the secret.
- It creates the database owned by the role, or hands an existing one to it.
- It revokes all rights of `PUBLIC` on that database.

Scalelite's role has CREATEDB. Scalelite's start runs `db:create` and loads the schema afresh unless PostgreSQL
answers "already exists", and PostgreSQL gives that answer only to a role with CREATEDB. Greenlight's role has none,
because its start goes on after a failed `db:create`.

The helper sends the database a SCRAM-SHA-256 verifier, never the password, because PostgreSQL logs the text of a
failed statement. Deleting the stack keeps roles, databases and data. With `retainData: false` the cluster goes with
the Data stack anyway.

**To rotate the two passwords on purpose:**

1. Set `aurora.passwordRotation` in `config/<stage>.json` to a new value. Count up. Absent means 0.
2. Deploy. The helper writes a new random password into each secret and applies it. The services restart, because the
   secret's version id is part of their task definitions (`DATABASE_CREDENTIALS_VERSION`).

Between the password change and the replacement of a running task, that task's open connections keep working and its
new connections fail. The rolling deployment replaces the tasks within minutes, so rotate in a quiet hour. A failed
deploy leaves secret and database in step again on the next run, because the helper always applies the secret's
current password.

## Runbook

The alarm descriptions point here by the situation names below.

### Scale by hand

The scaler owns the number of hosts. To keep more hosts running, raise `bbb.minHosts` or add a window to
`scaler.minHostsSchedule` and deploy. To allow more hosts, raise `bbb.maxHosts` (at most 8) and deploy. Lowering
`bbb.maxHosts` removes slots, and the generation guard stops it while those slots run
([Generation guard](#generation-guard)).

### Take one host out

Cordon the host in Scalelite and let the scaler release it. In the `scalelite-api` container
([A shell in a container](#a-shell-in-a-container-ecs-exec), only with `debugAccess: true`):

- `bin/rake servers` lists the servers with their ids.
- `bin/rake servers:cordon[<id>]` cordons one.

Scalelite gives the host no new meeting. The scaler marks it draining and reports meetings longer than
`scaler.drainNotifyHours`. Once its last meeting, its recordings in processing and `scaler.quietMin` are over, the
scaler disables it, sets its slot to 0 and completes its termination hook. The scaler may start the slot again later
when load or the minimum asks for it.

Do not set the desired capacity of a slot with meetings to 0 (`aws autoscaling set-desired-capacity`). Auto Scaling
takes the instance out of its target groups before the termination hook runs. Its participants lose their connection
within the 30 s deregistration delay, and Scalelite ends their meetings when its polls fail. The hook then holds only
the recordings in processing.

### Use cordon, not disable

The scaler enables a server of a running slot that is disabled in Scalelite and not draining. So
`bin/rake servers:disable[<id>]` holds for less than a minute. Cordon is the only state the scaler keeps.

### A host is too old

Alarm `scaler-host-too-old`. The scaler could not replace the host in a maintenance window. Either no slot was free
(`bbb.maxHosts` 1, or every slot on), the seats needed the host, or Scalelite did not answer.

- Raise `bbb.maxHosts` or widen a window in `maintenance`, and deploy.
- Or take the host out by hand at a quiet time ([Take one host out](#take-one-host-out)).
- The next window tries again by itself.

### A host drains too long

Alarm `scaler-drain-too-long`. The host no longer holds back a scale-in or a generation change, but it leaves only when
idle.

- If it still holds meetings, they are in the long-meeting mails.
- If it holds none, a recording is stuck in processing. On the instance (Session Manager, only with
  `debugAccess: true`), ask the host's own API for `getRecordings` with `state=processing`.
- Re-process or delete that recording with BigBlueButton's recording tools in the host's `recordings` container. The
  scaler releases the host `scaler.quietMin` after the last one is gone.

### A host terminated by hand

An instance terminated directly in EC2 (console or `TerminateInstances`) ends the meetings on it at once, and their
participants are dropped. The scaler sees the host gone after `scaler.offlineBrokenMin` minutes. It marks the slot
`BROKEN` (alarm `scaler-start-failed`), disables it in Scalelite and sets it to 0. The next start for missing seats goes
to another slot. Do not terminate hosts by hand while they hold meetings.

### The scaler does not run

Alarms `scaler-errors` and `scaler-heartbeat-missing`. Nobody changes the prefix list of own hosts meanwhile, so it
keeps the addresses of the last run:

- A host started since then is missing from the list. With a narrowed `allowedIngressCidrs`, no relayed media reaches
  that host in either direction (fail closed).
- With `0.0.0.0/0`, that host still gets relayed media as answers. LiveKit sends to the relay port first, the TURN
  hosts' inbound rule for `0.0.0.0/0` admits it, and coturn's packets back belong to that flow.
- The address of a host that ended since then stays in the list. When EC2 gives that address to an instance of another
  account, TURN may send UDP 16384-32768 to it until the scaler runs again.

`scaler-own-hosts-drift` does not mail in this case. Without a run there is no `OwnHostsDrift` data point, and the
alarm counts missing data as fine. The two alarms above already report the scaler that does not run.

Start the scaler again first: check the schedule `bbb-<stage>-scaler`, the function's throttles and its log. Its next
run brings the list back.

### The prefix list of own hosts is off

Alarm `scaler-own-hosts-drift`. Read the scaler's log `/bbb/<stage>/scaler` for lines that start with `own hosts:`.

- "do not fit into": more hosts than `turn.ownHostsMaxEntries`. Raise it and deploy. Up to 59 needs only the field.
  Above that, the rule quota and the schema maximum come first
  ([The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)).
- "ModifyManagedPrefixList ... failed", or a refused read: the scaler role lacks a right, or someone else changes the
  list.

Never edit the list by hand. The next run removes every entry that is not a running host of the stage.

### Replace the hosts after a change of the host files

cloud-init writes the host files only at an instance's first start. A change in `assets/bbb-host/` of a generation
that changes in place (`"deployed": false`) therefore reaches only new instances. The way that keeps meetings is a new
generation ([Changing the BigBlueButton version](#changing-the-bigbluebutton-version)): the scaler starts new hosts and
drains the old ones.

On a test stage, while no meeting runs, an instance refresh of each slot group replaces its instance and then its warm
pool instance, without a shell:

```
aws autoscaling describe-auto-scaling-groups --filters Name=tag:stage,Values=<stage> Name=tag-key,Values=bbb:slot --query 'AutoScalingGroups[].AutoScalingGroupName' --output text --region eu-central-1
aws autoscaling start-instance-refresh --auto-scaling-group-name <group> --preferences '{"MinHealthyPercentage":0,"SkipMatching":true}' --region eu-central-1
```

- The old instance waits in the slot's termination hook until the scaler completes it on an idle host.
- The scaler may set the slot to 0 meanwhile and start it again when the minimum or the load asks for it (state
  `TERMINATING` in `automation/src/decide.ts`). The new instance then comes from the refreshed launch template.
- On a running stage, both refreshes ended `Successful`, and no old warm pool instance was left.
- The slot that held the host was enabled again after the scaler completed the old instance's hook, `scaler.quietMin`
  later. No host took new meetings for 4 minutes, so do it only while no meeting is wanted.

Check afterwards that every slot the scaler wants is in service and enabled in Scalelite. Also check that no old warm
pool instance is left (`aws autoscaling describe-warm-pool`).

### TURN hosts after a change of their cloud-config

A TURN host reads `assets/turn/cloud-config.yaml` from its launch template version, which it keeps from its first
start. A running host gets a change only when it is replaced. The deploy replaces the TURN hosts itself, one at a time,
by an instance refresh ([TURN, Hosts, replacement and scale](turn.md#hosts-replacement-and-scale)). A call still
relayed by an old host after its 300 s drain loses its relay.

Deploy such a change outside meeting hours. CloudFormation waits for the refresh. After a Terraform `apply`, follow it
with `aws autoscaling describe-instance-refreshes`.

### Change the BigBlueButton version

For the version or the host configuration, follow
[Changing the BigBlueButton version](#changing-the-bigbluebutton-version). To remove a retiring generation, wait for
the `scaler-generation-empty` mail, then remove `bbb.retiring` and deploy (step 7 there).

### A shell in a container (ECS Exec)

Only with `debugAccess: true` in the configuration. Leave it off for every stage that serves users.

- The switch turns on ECS Exec in every Greenlight and Scalelite service and in every BigBlueButton and coturn
  container.
- It attaches `AmazonSSMManagedInstanceCore` to the instance role of every BigBlueButton and TURN host. That policy
  gives a root shell on the host through Session Manager.
- It also lets every process on those hosts, the host-network containers included, read every SSM parameter of the
  account ([Controls](security.md#controls)).
- ECS Exec needs the Session Manager plugin of the AWS CLI.

```
aws ecs list-tasks --cluster bbb-<stage> --family bbb-<stage>-scalelite-api --region eu-central-1
aws ecs execute-command --cluster bbb-<stage> --task <task id> --container scalelite-api --interactive --command /bin/sh --region eu-central-1
```

### Greenlight maintenance (resync)

Greenlight lists a recording once the importer's recording-ready callback reached it. For recordings it missed, such as
while Greenlight was down, an administrator resyncs one room in Greenlight: Admin Panel, Server Rooms, the room's menu,
Resync recordings. The recording's visibility then comes from Scalelite (published or protected), not from
`greenlight.recordingDefault`.

For all rooms at once, run Greenlight's own task `server_recordings_sync` in a one-off task of the setup task
definition, without ECS Exec. It first deletes Greenlight's list of recordings (not the recordings in Scalelite), then
lists them again from Scalelite. The only override is the Ruby that `bin/rails runner` runs:

```
CLUSTER=bbb-<stage>
SERVICE=$(aws ecs list-services --cluster $CLUSTER --query "serviceArns[?contains(@, 'greenlight')]|[0]" --output text --region eu-central-1)
NETWORK=$(aws ecs describe-services --cluster $CLUSTER --services $SERVICE --query 'services[0].networkConfiguration' --output json --region eu-central-1)
aws ecs run-task --cluster $CLUSTER --task-definition bbb-<stage>-greenlight-setup --capacity-provider-strategy capacityProvider=FARGATE,weight=1 --platform-version 1.4.0 --network-configuration "$NETWORK" --overrides '{"containerOverrides":[{"name":"greenlight-setup","command":["Rails.application.load_tasks; Rake::Task[%q(server_recordings_sync)].invoke"]}]}' --region eu-central-1
```

Its log is `/bbb/<stage>/greenlight-setup`. The setup task definition carries Scalelite's endpoint and secret, so the
task's calls go to Scalelite.

### Servers Scalelite still lists

The scaler never deletes a server from Scalelite. The old `scalelite_mgmt.sh -m delete` and `-m prune` have no
replacement. The servers of removed slots stay registered as `disabled` and get no meetings.

To remove one, open a shell in the `scalelite-api` container ([A shell in a container](#a-shell-in-a-container-ecs-exec))
and run Scalelite's own tasks:

- `bin/rake servers` lists the servers with their ids. It also prints each server's secret to your terminal.
- `bin/rake servers:remove[<id>]` removes one.

### Recording hand-off

Only with `recording.offHost`. How the hand-off, the scaler's hold and the recording worker work is in
[recordings.md, Processing recordings off the hosts](recordings.md#processing-recordings-off-the-hosts). This part
lists what to do when one of their alarms mails.

Turning the flag on changes the host files and the base task definitions of the active generation. Deploy it with a
new generation, or replace the hosts on a test stage
([Replace the hosts after a change of the host files](#replace-the-hosts-after-a-change-of-the-host-files)).

- **`scaler-recording-handoff-failed`**: a host could not hand a recording off, and the raw recording is only on that
  host. Read the line `recordingHandoff` in `/bbb/<stage>/bbb-base-<generation>` for the record ID and the reason.
  Fix the cause, then run `rap-enqueue.rb sanity <id>` in that host's `recordings` container. Do it before the scaler
  releases the host, `recording.handoffHoldMin` after the meeting ended.
- **`scaler-recording-handoff-slow`**: a record key is not in the hand-off 10 minutes or more after its meeting
  ended. Find the line `HandoffSlow: <slot> <key>` in `/bbb/<stage>/scaler`, then read the `recordings` container's
  log of that host. The usual causes are a dead `recording_norecord` program, or a hand-off that hangs or fails. An
  archive that itself runs longer than 10 minutes mails too.
- **`scaler-recording-hold-expired`**: a hold ran out on a host with a key pending. The recording may be lost, the
  tag was full, or `recording_norecord` is dead. Find the line `HandoffHoldExpired: <slots>` in `/bbb/<stage>/scaler`,
  then read the `recordings` container's log of that host. A dead `recording_norecord` shows earlier in
  `scaler-recording-handoff-slow`.

### Recording worker

Only with `recording.offHost`. The worker, its queues and its cleanup are described in
[recordings.md, The recording worker](recordings.md#the-recording-worker).

- **`scaler-recording-dead-letters`**: a recording's worker task failed 3 times or could not start. Read the task's
  log in `/bbb/<stage>/recording-worker` and fix the cause. Then send the message back: in the SQS console, "Start
  DLQ redrive" of `bbb-<stage>-recording-dead-letters.fifo` to its source queue. A second import of the same
  recording replaces the first in Scalelite.
- **`scaler-recording-queued-stale`**: a raw copy has waited more than 2 days in `queued/`. Send its message back
  from the dead-letter queue, or copy the recording out. 14 days after its last attempt the hand-off files function
  removes it.
- **`scaler-recording-scan-missing`**: no hand-off scan finished in 5 minutes. Read `/bbb/<stage>/recording-handoff`,
  and check the scan's schedule rule and the hand-off files function's throttles.
- **`scaler-recording-queue-age`**: the oldest message of `bbb-<stage>-recordings.fifo` has waited more than 15
  minutes. A message is normally taken within seconds, so the starts fail or are throttled. Read
  `/bbb/<stage>/recording-start`.
