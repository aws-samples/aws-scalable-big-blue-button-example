# CDK app

The AWS CDK app (TypeScript) of the deployment, and the reference for the Terraform form in
[../terraform/](../terraform/README.md). One stage is seven CloudFormation stacks `Bbb-<stage>-<layer>`, built from
`config/<stage>.json` ([../documentation/configuration.md](../documentation/configuration.md)). This file holds the
commands of the CDK app, the load generator, and the alarm and concurrency figures that the tests compare with the
synth. The deploy procedure with its checks is in [../documentation/deploy-cdk.md](../documentation/deploy-cdk.md).

## Contents

1. [Deploy and tear down](#deploy-and-tear-down)
2. [Checks (no AWS account needed)](#checks-no-aws-account-needed)
3. [Load test](#load-test)
4. [Lambda concurrency](#lambda-concurrency)
5. [Observability and alarms](#observability-and-alarms)
6. [Where the other sections went](#where-the-other-sections-went)

## Deploy and tear down

Once per account and region, from `cdk/`. [Before you deploy](../documentation/configuration.md#before-you-deploy)
lists what else the account needs.

```
npx cdk bootstrap aws://<account>/eu-central-1
aws iam get-role --role-name AWSServiceRoleForECS || aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com
```

Deploy, from `cdk/`:

```
cd ../automation && npm ci && npm run build && cd ../cdk
npm ci
npx cdk deploy --all -c config=<stage>
```

Tear down, from `cdk/`:

```
npx cdk destroy --all -c config=<stage>
```

Synth only, without an AWS account: `npx cdk synth -c config=<stage> --quiet`. Synth makes no AWS call and no
lookup. The CDK CLI pinned in `cdk/package.json` has no `--all` option for `synth`: it synthesizes every stack and
warns.

## Checks (no AWS account needed)

From the repository root:

```
cd automation && npm ci && npm run typecheck && npm test && npm run build && cd ..
cd cdk
npm ci
npx tsc --noEmit
npx jest --ci
npx cdk synth -c config=example --quiet
npx cdk synth -a "npx tsx bin/loadtest.ts" -o cdk.out.loadtest -c target=example --quiet
cd ..
```

cdk-nag `AwsSolutionsChecks` runs as a validation plugin and stops synth on any rule violation that is not
acknowledged with a reason. The
automation tests need `ruby` on the path, because the Greenlight setup code runs against stand-ins. Synth fetches
`scalelite_post_publish.rb` once from GitHub, checks it against the SHA-256 in `images.lock.json` and caches it in
the git-ignored `.cache/upstream/`.

After the synth, from the repository root:

```
cfn-lint --format parseable cdk/cdk.out/*.template.json cdk/cdk.out.loadtest/*.template.json
checkov -d cdk/cdk.out --framework cloudformation --compact --quiet
checkov -d cdk/cdk.out.loadtest --framework cloudformation --compact --quiet
node tools/licence-check.mjs --require-upstream
node --test 'tools/test/*.test.mjs'
node tools/cloud-config-check.mjs --docker
```

The CI jobs pin the versions of cfn-lint and checkov ([../.gitlab-ci.yml](../.gitlab-ci.yml)). The licence check
fetches the pinned upstream states with git into a temporary directory outside the repository. The cloud-config
check needs Docker and pulls `amazonlinux:2023` from ECR Public. The CI job `cloud-config` runs the same check inside
that image. [../documentation/testing.md](../documentation/testing.md) says what each check holds.

## Load test

The load generator of the acceptance suite ([acceptance/](../acceptance/README.md)) is a separate deployment. It is
an app of its own, [bin/loadtest.ts](bin/loadtest.ts), with one stack per target, `BbbLoadtest-<target>`.
`cdk deploy --all` of the product never contains it, and nothing deploys it automatically.

The target is described in `acceptance/config/<target>.json`: schema version 2
([acceptance/config/schema.json](../acceptance/config/schema.json), example
[acceptance/config/example.json](../acceptance/config/example.json)); a version 1 file is converted. The file names
Greenlight's URL, the BigBlueButton API's URL, the ARNs of the API secret and of a Greenlight administrator secret,
and the security groups that admit the generator. It names no stack of this app, so a stage of the Terraform form or
of another platform is a target as well.

What the stack holds:

- **A VPC of its own** (`10.250.0.0/22`, two public subnets, no NAT gateway, no Elastic IP), so that the bots reach
  the target as the internet does. Inside the stage VPC, the private zones would send `bbb.<domain>` and
  `scalelite.<domain>` to the internal ALB instead.
- **An ECS cluster and the task definition** `bbb-<target>-loadtest`: Fargate, arm64, 8 vCPU, 16 GiB, read-only root
  file system, user 1001, `/tmp` on the task's own storage. The task reads the Greenlight administrator as ECS
  secrets and has no AWS permission.
- **The generator image**, built at deploy time from `acceptance/Dockerfile` (Playwright's image, pinned by digest)
  and pushed to the CDK assets repository. The deploy needs Docker, and on an x86_64 machine QEMU for arm64. Docker
  Desktop has it; on Linux, install the binfmt handlers.
- **A customer-managed prefix list** `bbb-<target>-loadtest` with `load.maxTasks` entries, **empty between runs**.
  Each entry of `network.admit` adds one inbound rule on the target's own security groups, with the prefix list as
  source. For a stage of this app these are the ALB group on TCP 443 and the BigBlueButton host group on UDP
  16384-32768. `allowedIngressCidrs` is not touched.
- **The rule quota.** Each rule counts `maxTasks` against the group's rule quota (L-0EA8095F, 60 by default). The
  orchestrator reads the account's value from Service Quotas. A deploy that would pass the quota fails and rolls back.
- **A guard**: a Step Functions state machine that EventBridge Scheduler starts every 10 minutes. When no generator
  task runs, it removes every entry of the prefix list. The orchestrator empties the list itself at the end of a run,
  so the guard covers an orchestrator that died.

From `cdk/`, after `npm ci`, with Docker running and credentials for the target's account:

```bash
npx cdk deploy  -a "npx tsx bin/loadtest.ts" -o cdk.out.loadtest -c target=<target>
npx cdk destroy -a "npx tsx bin/loadtest.ts" -o cdk.out.loadtest -c target=<target> --force
```

The destroy removes the rules on the target's groups with the stack and changes nothing else on the target. The
generator image stays in the CDK assets repository. [acceptance/README.md](../acceptance/README.md) describes the run
itself.

## Lambda concurrency

With its helpers the app reserves 15 concurrent Lambda executions while a generation records or
`bbb.recordingsDeleted` is false (11 otherwise). The 11 are the scaler (1), its probe (5) and the five deploy helpers
(1 each). The recording parts add the retention run (1), its probe (2) and the recording files function (1). A stage
that never recorded keeps the recording parts until it sets `bbb.recordingsDeleted`
([Turning recording off](../documentation/recordings.md#turning-recording-off)).

`recording.offHost` adds 7 more (the recording hand-off and hand-off files functions, 1 each, and the recording start
function, 5): 22, and an account limit of at least 122.

Lambda keeps 100 of the account's limit unreserved. So an account limit below 115 (111 otherwise) refuses the deploy,
and with `recording.offHost` one below 122; read the limit before the first deploy (the command only reads):

```
aws lambda get-account-settings --region eu-central-1
```

`cdk/test/scaler.test.ts` sums the reserved concurrency of the synthesized functions and fails when these numbers
differ.

## Observability and alarms

**Metrics** in the namespace `BBB/Cluster` with the dimension `Stage`:

- from each scaler run: `ScalerHeartbeat`, `ActiveHosts`, `CordonedHosts`, `StartingHosts`, `ProcessingRecordings`,
  `TotalLoad`, `FreeSeats`, `VideosPerHost`, `DrainHours`, `RegistrationSeconds` (time from a start until the host is
  enabled in Scalelite), `RetiringHosts` (only while slots of another generation exist), `BrokenSlots` and
  `OwnHostsDrift`. With a `maintenance` block also `HostAgeHours` and `OverdueHosts`, and with `recording.offHost`
  also `PendingHandoffs`, `HandoffSlow` and `HandoffHoldExpired`. A value the run could not read is not written.
- from each retention run: `RecordingsExpired`, `RecordingsDeleted`, `RecordingsStored`, `RecordingFilesDeleted`,
  `RecordingFilesLeft`, `RecordingFileErrors` and `RetentionErrors`.
- with `recording.offHost`: `StaleRecordings` from each hand-off scan, and `HandoffFailures` from a metric filter on
  the hosts' log group `/bbb/<stage>/bbb-base-<generation>`.

On platform eks the scaler writes further metrics; see
[../documentation/platform-eks.md](../documentation/platform-eks.md).

**Host metrics**, only with `hostMetrics: true`, are in the namespace `BBB/Host` with the dimension `InstanceId`.
They have no `Stage` dimension, so find a stage's hosts by their tags. The Amazon CloudWatch agent runs on every
BigBlueButton and TURN host (`assets/host-metrics/`), installed at boot from the Amazon Linux 2023 repository. Every
60 seconds it writes:

- `mem_used_percent`;
- per network interface, with the plugin's own dimensions such as `interface`, the ENA counters
  `ethtool_bw_in_allowance_exceeded`, `ethtool_bw_out_allowance_exceeded` and `ethtool_pps_allowance_exceeded`.

The ENA counters count packets queued or dropped since boot because the instance exceeded its bandwidth or
packet-rate allowance. A rising value means the instance type limits the media, so read them as a rate
(`RATE(m1)`). They are custom metrics and cost money per metric and host. A host gets the agent when it starts.
After you turn the field on, running hosts send nothing until they are replaced; the deploy replaces the TURN hosts.
No alarm and no dashboard widget reads these metrics.

**Alarms** are mailed to `alertEmail` through the stage's SNS topic; the column Mail names the state that sends the
mail. The scaler's alarms are named `bbb-<stage>-scaler-<name>`. The alarms of the front end, the data stores and
TURN are named `bbb-<stage>-<name>` (`cdk/lib/operations.ts`). All of them are in the Scaler stack, which owns the
topic. The figures are those of `config/example.json`.

| Alarm | Mails when | What to do | Mail |
| --- | --- | --- | --- |
| `scaler-errors` | a scaler run failed in 5 minutes | read the run's log `/bbb/<stage>/scaler` for the failed step; the next run repeats it | ALARM |
| `scaler-heartbeat-missing` | no scaler run finished in 5 minutes | check the schedule `bbb-<stage>-scaler` and the function's throttles; hosts in their termination hook get no heartbeat meanwhile | INSUFFICIENT_DATA |
| `scaler-probe-errors` | the probe failed 5 times in 5 minutes | check that Scalelite and the hosts answer on the internal ALB (`frontend-scalelite-internal-targets`) | ALARM |
| `scaler-probe-throttles` | the probe was throttled 3 times in 5 minutes | the scaler's fan-out (`PROBE_PARALLEL` × 2 calls) exceeds the probe's reserved concurrency of 5; fix the code, nothing to configure | ALARM |
| `scaler-drain-too-long` | a host has been draining for more than `scaler.drainNotifyHours` | [Operations](../documentation/operations.md#runbook), A host drains too long | ALARM |
| `scaler-start-failed` | a slot was marked `BROKEN`: its start took longer than `scaler.startTimeoutMin`, or its host went offline | the instance's console output and the host's logs; during a generation change go back to the old generation | ALARM |
| `scaler-generation-empty` | `RetiringHosts` was 0 for 3 minutes | remove that generation from `bbb.retiring` and deploy | ALARM |
| `scaler-own-hosts-drift` | the prefix list `bbb-<stage>-own-hosts` differed from the running hosts' addresses for 3 minutes (`OwnHostsDrift`) | [Operations](../documentation/operations.md#runbook), The prefix list of own hosts is off | ALARM |
| `scaler-host-too-old` | a host of the active generation is older than `maintenance.hostMaxAgeHours` plus the longest gap between two maintenance windows plus 24 hours (`OverdueHosts` above 0 in an hour; only with a `maintenance` block) | [Operations](../documentation/operations.md#runbook), A host is too old | ALARM |
| `scaler-retention-errors` | a retention run failed (with the recording parts only) | read `/bbb/<stage>/scaler-retention`; the next night repeats it | ALARM |
| `scaler-retention-missing` | no retention run finished on two days in a row (with the recording parts only) | check the schedule `bbb-<stage>-scaler` (retention) and the function's log | INSUFFICIENT_DATA |
| `scaler-recording-dead-letters` | a recording waits in the dead-letter queue `bbb-<stage>-recording-dead-letters.fifo`: its worker task failed 3 times or could not start (only with `recording.offHost`, like the six rows below) | read `/bbb/<stage>/recording-worker`, fix the cause, send the message back ([Operations](../documentation/operations.md#runbook)) | ALARM |
| `scaler-recording-queue-age` | the oldest message of `bbb-<stage>-recordings.fifo` waited more than 15 minutes | read `/bbb/<stage>/recording-start` (RunTask failing or throttled) | ALARM |
| `scaler-recording-queued-stale` | a raw copy waited more than 2 days in `queued/` (`StaleRecordings`); 14 days after its last attempt it is removed | send its message back from the dead-letter queue, or copy the recording out before then | ALARM |
| `scaler-recording-scan-missing` | no hand-off scan finished in 5 minutes (no `StaleRecordings`) | read `/bbb/<stage>/recording-handoff`; check the scan's schedule rule and the hand-off files function's throttles | INSUFFICIENT_DATA |
| `scaler-recording-handoff-failed` | a host could not hand a recording off: 3 attempts, or none within 30 minutes (`HandoffFailures`) | read its line `recordingHandoff` in `/bbb/<stage>/bbb-base-<generation>`, fix the cause, run `rap-enqueue.rb sanity <id>` in that host's recordings container before `recording.handoffHoldMin` ends | ALARM |
| `scaler-recording-hold-expired` | a host was released, or a record key left its tag, before the recording was handed off (`HandoffHoldExpired`) | the line `HandoffHoldExpired: <slots>` in `/bbb/<stage>/scaler`, then the recordings container's log of that host | ALARM |
| `scaler-recording-handoff-slow` | a record key was not in the hand-off 10 minutes or more after its meeting ended (`HandoffSlow` above 0 in 5 minutes); the hand-off normally takes seconds | the line `HandoffSlow: <slot> <key>` in `/bbb/<stage>/scaler`, then the recordings container's log of that host: is `recording_norecord` running, is there a `recordingHandoff` line | ALARM |
| `frontend-5xx` | more than 5 % of the public ALB's requests got a 5xx (ALB or target) in 2 of 3 periods of 5 minutes, counted from 50 requests in a period | look at the target-group alarms below and the logs of Greenlight and Scalelite | ALARM |
| `frontend-greenlight-targets` | Greenlight had no healthy target on the public ALB for 3 minutes | the service's events and log `/bbb/<stage>/greenlight`; ECS replaces a failed task | ALARM |
| `frontend-scalelite-targets` | Scalelite (nginx) had no healthy target on the public ALB for 3 minutes | as above, `/bbb/<stage>/scalelite-nginx` and `scalelite-api` | ALARM |
| `frontend-scalelite-internal-targets` | Scalelite had no healthy target on the internal ALB for 3 minutes; the poller and the probe cannot reach it | as above | ALARM |
| `frontend-<service>-tasks` | fewer tasks than desired (1) of `greenlight`, `scalelite-api`, `scalelite-nginx`, `scalelite-poller` or `scalelite-recording-importer` ran for 5 minutes (Container Insights `RunningTaskCount`) | the service's events (stopped reason) and its log | ALARM |
| `data-aurora-capacity` | the Aurora writer ran at `aurora.maxCapacity` for 15 minutes | raise `aurora.maxCapacity` and deploy | ALARM |
| `data-aurora-cpu` | the Aurora writer's CPU averaged above 90 % for 15 minutes | with `data-aurora-capacity` raise `aurora.maxCapacity`, otherwise find the query in Performance Insights | ALARM |
| `data-valkey-cpu-<node>` | the Valkey engine on node `001` (and `002` with `cacheAzMode` cross-az) averaged above 80 % CPU for 15 minutes | a larger `cacheNodeType` | ALARM |
| `data-valkey-memory-<node>` | a Valkey node used more than 80 % of its memory for 15 minutes | a larger `cacheNodeType` | ALARM |
| `media-turn-targets` | fewer TURN hosts were healthy behind the NLB than the TURN group's desired capacity for 5 minutes (only with TURN hosts). It counts the lower of the two target groups, TLS 443 and UDP 3478. A minute counts only from the group's 6th minute with desired capacity data, so a new group may run 9 minutes without a healthy host before the alarm breaches | the Auto Scaling group replaces a failed host; `/bbb/<stage>/turn` | ALARM |
| `media-turn-cpu` | a TURN host used more than 80 % CPU for 15 minutes (EC2 `CPUUtilization` of the TURN group, highest host; only with TURN hosts) | a larger `turn.instanceType` or more `turn.hosts` ([TURN](../documentation/turn.md)) | ALARM |

The example stage has 28 alarms: 11 of the scaler, and 17 of the front end, the data stores and TURN. A stage without
a `maintenance` block has 27, because `scaler-host-too-old` exists only with the block. One Valkey node means two
fewer alarms, no TURN hosts two fewer, and with `recording.offHost` seven more (the `scaler-recording-*` rows).

**`media-turn-targets` in detail.** The alarm reads the group metric `GroupDesiredCapacity`, which is enabled on the
TURN group at no charge and rises in the same minute as a deploy that raises `turn.hosts`. Its expression is
`IF(RUNNING_SUM(FILL(desired, 0) > 0) >= 6, FILL(desired, 0) - MIN([FILL(tls, 0), FILL(udp, 0)]), 0)` over 10
periods of one minute, of which 5 must breach. Minutes without desired capacity data count as 0 wanted hosts, so a
new alarm does not mail for the minutes before its group existed. For a group that existed for all 10 minutes only
the last 5 count, so an outage in operation mails after 5 minutes. The first-start rule was simulated on recorded
minute values; it has not been shown on a running stage.

**Metrics that exist only sometimes.** `list-metrics` finds none of these on a new stage, and that is no fault:

- The ALB writes `HTTPCode_ELB_5XX_Count` and `HTTPCode_Target_5XX_Count` only after the first 5xx. `frontend-5xx`
  reads them through metric math that fills zeros.
- The scaler writes `RetiringHosts` only while a second generation exists (`bbb.retiring`), so its dashboard line
  stays empty otherwise.
- `DrainHours` exists only while a host drains.
- `OverdueHosts` and `HostAgeHours` exist only once a run with a `maintenance` block has finished.

After a scale-in, the released host's server stays in Scalelite as `disabled` and offline. The scaler disables
servers and never deletes them ([Operations](../documentation/operations.md#runbook), Servers Scalelite still lists).

Missing data. `scaler-heartbeat-missing`, `scaler-retention-missing` and (with `recording.offHost`)
`scaler-recording-scan-missing` mail as `INSUFFICIENT_DATA`, not `ALARM`. Their metric exists only while runs or
scans finish, so missing data counts as missing. A new alarm stays quiet until the first run instead of mailing at
every deploy. A scaler that ran and stops is mailed once 5 minutes hold no data point. A scaler that never ran at all
is not mailed, but its `scaler-errors` alarm still mails a run that starts and fails.

The other alarms treat missing data in two ways:

- The target-group and task alarms count missing data as breaching. The load balancer and Container Insights write
  the count every minute while the group or service exists, so no data means nothing is reported. The groups and
  services exist before the Scaler stack, so a new alarm has data at once.
- The rate and load alarms (`frontend-5xx`, `data-*`, the scaler's counters) count missing data as fine. No request
  is no error, and a gap never means a full store.
- `scaler-own-hosts-drift` counts missing data as fine too. While the scaler does not run, it writes no
  `OwnHostsDrift`, and `scaler-errors` and `scaler-heartbeat-missing` report that instead
  ([Operations](../documentation/operations.md#runbook), The scaler does not run).

No alarm fires on an idle stage: no traffic, Aurora at its minimum and the scaler's minimum hosts are all normal.

**Dashboard** `bbb-<stage>`, one per stage, with the same widgets in both forms:

- BigBlueButton hosts and seats (`ActiveHosts`, `StartingHosts`, `CordonedHosts`, `RetiringHosts`, `FreeSeats`,
  `TotalLoad`);
- the scaler's and the probe's errors, the probe's throttles and the scaler's duration;
- the public ALB's requests and 5xx, and its response time (p50, p99);
- the Fargate services' running tasks and CPU;
- the Aurora writer's capacity, CPU and connections, and Valkey's engine CPU and memory per node;
- the TURN NLB's healthy hosts and bytes (with TURN hosts);
- the nightly retention run's `RecordingsStored`, `RecordingsDeleted` and `RetentionErrors` (with the recording
  parts);
- with `recording.offHost`, the row "Recording hand-off": the depth of the recording queue and of its dead-letter
  queue, the age of the oldest message, and the scaler's `PendingHandoffs` and `HandoffHoldExpired`.

**Cross-stack references.** The alarms and the dashboard read values that the Frontend, Data and Media stacks
export:

- the full names of the ALBs and their target groups;
- the Fargate services' names and the Valkey replication group;
- with TURN hosts, the full names of the TURN NLB and its target groups.

Nothing of a slot generation is read. CloudFormation refuses to change an export that another stack imports. So a deploy that replaces one of those
resources, or sets `turn.hosts` to 0, fails with "Cannot update export ... as it is in use by Bbb-<stage>-Scaler"
([Known limits](../documentation/known-limits.md)).

**Logs.** Every log group of the stage is `/bbb/<stage>/<name>`, encrypted with the stage key and kept
`logRetentionDays`. There is one per Fargate service, per function, per helper, plus `turn` and `vpc-flow-log`. The
scaler's functions log to `scaler`, `scaler-probe`, `scaler-retention`, `scaler-retention-probe` and
`scaler-recording-files`. With `recording.offHost` there are also `recording-handoff`, `recording-handoff-files`,
`recording-start` and `recording-worker`. The BigBlueButton containers log through the `awslogs` driver, and
Container Insights is on in the cluster. The scaler logs each step it takes as a line `done <step>`. What each service
writes into its log is in
[../documentation/security.md, What the services log](../documentation/security.md#what-the-services-log).

## Where the other sections went

Alarm texts and code comments name sections of this file that now live elsewhere. This table maps each name to its
place.

| Section | Now in |
| --- | --- |
| Stacks and their order | [documentation/architecture.md](../documentation/architecture.md#stacks-and-their-order) |
| Deploy and tear down | [documentation/deploy-cdk.md](../documentation/deploy-cdk.md) |
| After the deploy | [documentation/deploy-cdk.md](../documentation/deploy-cdk.md#checks-after-the-deploy) |
| Configuration | [documentation/configuration.md](../documentation/configuration.md#all-fields) |
| Platform eks preview | [documentation/platform-eks.md](../documentation/platform-eks.md) |
| Docker Hub credentials (you create them once per account) | [documentation/configuration.md](../documentation/configuration.md#docker-hub-credentials-you-create-them-once-per-account) |
| BigBlueButton hosts | [documentation/architecture.md](../documentation/architecture.md#bigbluebutton-hosts) |
| TURN | [documentation/turn.md](../documentation/turn.md) |
| Hosts, replacement and scale | [documentation/turn.md](../documentation/turn.md#hosts-replacement-and-scale) |
| What reaches TURN from inside the VPC | [documentation/turn.md](../documentation/turn.md#what-reaches-turn-from-inside-the-vpc) |
| The prefix list of own hosts | [documentation/turn.md](../documentation/turn.md#the-prefix-list-of-own-hosts) |
| Internal load balancer and private names | [documentation/architecture.md](../documentation/architecture.md#internal-load-balancer-and-private-names) |
| Deploy helpers | [documentation/architecture.md](../documentation/architecture.md#deploy-helpers) |
| The stage's copy of default.pdf | [documentation/architecture.md](../documentation/architecture.md#the-stages-copy-of-defaultpdf) |
| Database users | [documentation/operations.md](../documentation/operations.md#database-users) |
| Generation guard | [documentation/operations.md](../documentation/operations.md#generation-guard) |
| Scaler | [documentation/operations.md](../documentation/operations.md#scaler) |
| Warm pool and CPU signal | [documentation/operations.md](../documentation/operations.md#warm-pool-and-cpu-signal) |
| Maintenance windows in the scaler | [documentation/operations.md](../documentation/operations.md#maintenance-windows-in-the-scaler) |
| Generation change in the scaler | [documentation/operations.md](../documentation/operations.md#generation-change-in-the-scaler) |
| Changing the BigBlueButton version | [documentation/operations.md](../documentation/operations.md#changing-the-bigbluebutton-version) |
| Recording retention | [documentation/recordings.md](../documentation/recordings.md#recording-retention) |
| Files of deleted recordings on EFS | [documentation/recordings.md](../documentation/recordings.md#files-of-deleted-recordings-on-efs) |
| Turning recording off | [documentation/recordings.md](../documentation/recordings.md#turning-recording-off) |
| Office files | [documentation/architecture.md](../documentation/architecture.md#office-files) |
| Operations | [documentation/operations.md](../documentation/operations.md#runbook) |
| Greenlight maintenance (resync) | [documentation/operations.md](../documentation/operations.md#runbook) |
| Known limits | [documentation/known-limits.md](../documentation/known-limits.md) |
| Residual security risks | [documentation/security.md](../documentation/security.md#residual-risks) |
| Troubleshooting | [documentation/troubleshooting.md](../documentation/troubleshooting.md#both-forms-and-the-cdk-app) |
| Costs | [documentation/costs.md](../documentation/costs.md) |
