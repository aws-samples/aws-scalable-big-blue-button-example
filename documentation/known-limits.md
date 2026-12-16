# Known limits

What the deployment does not do, or has not shown on a running stage. The accepted security risks are in
[security.md, Residual risks](security.md#residual-risks).

### Scale and capacity

- One region, eu-central-1, and two Availability Zones, eu-central-1a and eu-central-1b.
- At most 8 hosts per generation ([Changing the BigBlueButton version](operations.md#changing-the-bigbluebutton-version)).
- `bbb.minHosts` is at least 1. One BigBlueButton host and its volume run, and cost, also while nobody meets
  ([costs.md](costs.md)).
- A host is online in Scalelite 2 to 4 minutes after the scaler raised its desired capacity, measured on c6a.2xlarge
  for newly launched hosts and hosts from the warm pool. Most of the time goes to ECS creating the two tasks and pulling
  the images. The warm pool keeps the host's disk, but no image is pulled before the first start, and no pre-pull is
  built.
- The warm-up hold of 60 s is measured on c6a.2xlarge only. On a slower instance type, check the console of a new pool
  instance first ([Warm pool and CPU signal](operations.md#warm-pool-and-cpu-signal)).
- The front end runs one Fargate task per service (Greenlight, Scalelite API, nginx, poller, importer), with no auto
  scaling. When the task's zone fails or ECS replaces the task, sign-ins and joins stop for minutes, until the new
  task is healthy.
- Upper bounds of the configuration:

  | Field | At most | Why |
  |---|---|---|
  | `allowedIngressCidrs` | 30 networks | two rules per network in the ALB and TURN load balancer groups, quota 60 |
  | `scaler.minHostsSchedule.windows` | 20 | the scaler's environment; Lambda allows 4 KB, synth and plan stop above 3,072 bytes of `SCALER_PARAMS` |
  | `turn.hosts` | 8 | the maximum in `config/schema.json` |
  | `scaler.seatsPerHost` | 500 | the maximum in `config/schema.json` |

- With `bbb.recording` on, the base task holds 10 containers, the ECS limit for one task definition (`MAX_CONTAINERS`
  in `cdk/lib/bbb-slot-generation.ts`; synth refuses an 11th). A further host container, such as a log router, needs
  a third task kind, and that is a new generation.
- The nightly retention run lists about 120,000 recordings at most. Beyond that the listing may not finish in one
  night, and then `RecordingsStored` is not written ([recordings.md](recordings.md#recording-retention)).

### Network and TURN

- The example's TURN host type, `t3a.small`, is burstable, and its baseline bandwidth carries about 64 relayed
  participants (an estimate; [turn.md, Size of a TURN host](turn.md#size-of-a-turn-host)).
- After a TURN host fails, a participant behind TURN gets audio back by itself but has to switch the camera off and on
  again ([turn.md, Hosts, replacement and scale](turn.md#hosts-replacement-and-scale)).
- With a narrowed `allowedIngressCidrs`, the relay between TURN and the hosts passes through the prefix list of own
  hosts. That needs a higher security group rule quota
  ([turn.md, The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)). A new host then gets relayed media
  only once the scaler listed it, within a minute of its start and before it is online in Scalelite.
- The BigBlueButton version is visible to anyone who can reach a host name: `GET /bigbluebutton/api` on
  `gN-k.bbb.<domain>` answers with `bbbVersion`. The HTML5 client reads that path for its GraphQL addresses, so the
  public ALB must forward it. `allowRevealOfBBBVersion` stays on in `assets/bbb-host/bbb-web.custom.properties`,
  because Scalelite reads the version. AWS WAF inspects only requests, so it cannot remove the field from the answer.
- On platform eks with TURN, the policy of the Secrets Manager endpoint admits every principal of this account to
  this account's secrets in the region. Each still needs its own IAM grant ([platform-eks.md](platform-eks.md)).

### Logging and privacy

What each service logs, and which setting keeps a token out, is in
[security.md, What the services log](security.md#what-the-services-log). The limits that follow from those settings:

- graphql-middleware runs at `fatal`, because every line of a browser connection carries the participant's session
  token. So it writes no warning or error line: its failures show only in the client and in the logs of bbb-web,
  Hasura and apps-akka. One crash line can still carry a token.
- apps-akka's database batch writer logs nothing, because its error line printed the failed statement with a session
  token. Its write errors to PostgreSQL go with it, but PostgreSQL's own `ERROR` line stays. The mounted
  `assets/bbb-host/apps-akka-logback.xml` replaces the image's whole `conf/logback.xml`. A later image that changes its
  own file keeps ours until the asset follows.
- PostgreSQL of a slot writes no `DETAIL`, `HINT`, `QUERY` or `CONTEXT` line (`log_error_verbosity` `terse`). A
  diagnosis of a failed statement has only its `ERROR` line.
- export-annotations' `Received job` line keeps each export job's fields but the upload token: meeting, presentation
  and job ids, the presentation's path and file name.
- Raising a log level for a diagnosis writes tokens again. Then keep read access to `/bbb/<stage>/bbb-meet-<gN>` as
  narrow as access to the hosts. A log setting is a host file, so on ECS it reaches only new instances
  ([operations.md, Runbook](operations.md#runbook), "Replace the hosts after a change of the host files").

### Operations

- The Scaler stack's alarms and dashboard import the full names of the ALBs, their target groups and the TURN NLB,
  the Fargate services' names and the Valkey replication group. A deploy that replaces one of those resources, or
  sets `turn.hosts` to 0, fails on the export the Scaler stack holds. The way out is to remove the Scaler stack first:
  `npx cdk destroy -c config=<stage> Bbb-<stage>-Scaler`. Meanwhile the running hosts keep their meetings, and no host
  is started or released. The alert address must confirm a new subscription afterwards. With `retainData: true` the
  log groups `/bbb/<stage>/scaler*` stay and must be deleted before the next deploy creates them again. The Terraform
  form has no such export.
- The alarm thresholds (5 % 5xx from 50 requests, 90 % Aurora CPU, 80 % Valkey CPU and memory, 15 minutes) were chosen
  without traffic on a real stage.
- The scaler's thresholds other than `scaler.seatsPerHost` are proposals, not derived from a load test.
- A meeting longer than `scaler.drainNotifyHours` on a draining host is only reported, never ended. The termination
  hook holds a host for at most 48 hours, Auto Scaling's limit for a lifecycle hook with heartbeats. Then the host is
  terminated with whatever still runs on it. So `scaler.drainNotifyHours` (at most 48) sends its notice in time only
  when it is below 48.
- The scaler keeps its waiting times (a shortage seen in two runs, a surplus held for `scaleInHoldMin`) as tags on the
  first slot group of the stage. When that generation is removed, the marks start again on the next group, so the
  scaler waits one more hold period before it acts.
- A database password rotation (`aurora.passwordRotation`, [Database users](operations.md#database-users)) cuts new
  connections of Greenlight and Scalelite until their new task definitions are rolled out, which takes minutes. Rotate
  in a quiet hour.
- The files of a recording deleted in Greenlight stay on EFS for at least one more day
  ([Files of deleted recordings on EFS](recordings.md#files-of-deleted-recordings-on-efs)).
- The ECS-optimized AMI is not pinned per generation. CloudFormation resolves its SSM parameter at each deploy, a
  Terraform launch template at each launch. So hosts of one generation may boot different ECS agent and Docker
  versions, and a CDK and a Terraform stage may differ (`tools/parity-check.mjs`, known difference `AMI`).

### Not shown on a running stage

- With the CDK app: that coturn refuses a peer in a denied range, and that a scale-in keeps a host that holds a
  participant. Both are shown with Terraform ([terraform/PROOF-RUN.md](../terraform/PROOF-RUN.md), item 9).
- When the meet task's start wait (`wait-for-base`) ends on a newly launched host: the container writes nothing on
  success, and ECS reports no container times. It checks that redis and postgres accept a TCP connection, not that
  postgres has finished starting.
- A newer ECS-optimized AMI on a running generation.
- The relay range 49152-65535 and the prefix list of own hosts with a narrowed `allowedIngressCidrs`
  ([turn.md, What reaches TURN from inside the VPC](turn.md#what-reaches-turn-from-inside-the-vpc)).
- An upgrade of a running stage from one release to the next.
