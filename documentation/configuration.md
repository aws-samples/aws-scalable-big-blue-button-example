# Configuration

One JSON file per stage, `config/<stage>.json` at the repository root, configures both forms. The CDK app reads it
with `-c config=<stage>`, the Terraform form with `-var config=<stage>`. The file name is the stage name: lower-case
letters, digits and hyphens, starting with a letter, at most 20 characters.
[config/schema.json](../config/schema.json) (JSON Schema draft 2020-12) describes every field, and
[config/example.json](../config/example.json) holds documentation values only. Your own stage files are git-ignored.
To start one, from the repository root:

```
cp config/example.json config/<stage>.json
```

Fill in at least `account`, `domain`, `hostedZoneId`, `adminEmail`, `alertEmail`, `allowedIngressCidrs` and
`tags.owner`. Both forms check the file against the schema and against the [rules beyond the schema](#rules-beyond-the-schema)
before they create anything, and list every problem at once.

## Who may connect: allowedIngressCidrs

`allowedIngressCidrs` lists the IPv4 networks that may reach the ports open to the internet: the ALB on 80 and 443,
the media ports of the BigBlueButton hosts, and TURN. `["0.0.0.0/0"]` opens the conference to everyone. A service for
external users needs that, because participants join from any network.

> **Warning.** Do not deploy a test stage with `0.0.0.0/0`. Accounts with automated security monitoring report a
> load balancer or port open to the whole internet, and an unfinished test stage is an open target. For a test, list
> only the addresses your own machines leave from, each as a `/32`, and tear the stage down right after its checks.
> Check every address: from some networks, such as a company's outbound proxy, the address that reaches the load
> balancers is not the one `checkip.amazonaws.com` shows. Participants outside the list cannot join.

With such a short list, the hosts' own public addresses are not on it. The scaler keeps them in the prefix list
`bbb-<stage>-own-hosts`, and TURN relays to the BigBlueButton hosts through it
([turn.md, The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)). The hosts' calls to Greenlight and
their default presentation take the internal load balancer and do not depend on the list
([architecture.md, Internal load balancer and private names](architecture.md#internal-load-balancer-and-private-names)).

## Before you deploy

These items apply to both forms, once per account and region. Every command here only reads.

- **Credentials** for the account of the configuration, allowed to create every resource of the stage. The region is
  eu-central-1; the configuration accepts no other.
- **A public Route 53 hosted zone** for `domain`, delegated from its parent zone. The deployment adds records for
  `conference.`, `scalelite.`, `*.bbb.`, `<turn.label>.` and the certificate and SES validation records.
- **The Amazon ECS service-linked role** `AWSServiceRoleForECS` ([deploy-cdk.md](deploy-cdk.md) shows how to read and
  create it). The stage key's policy names it, and KMS refuses a key policy that names a role which does not exist.
- **Lambda concurrency.** The account limit must be at least 115, or 122 with `recording.offHost`
  ([cdk/README.md, Lambda concurrency](../cdk/README.md#lambda-concurrency) gives the sum):
  `aws lambda get-account-settings --region eu-central-1`.
- **EC2 vCPU quota** for On-Demand standard instances. With c6a.2xlarge BigBlueButton hosts (8 vCPU) and t3a.small
  TURN hosts (2 vCPU), count `(bbb.maxHosts + 1 + bbb.warmPool) × 8 + 2 × (turn.hosts + 1)` vCPUs. One more host runs
  during a version change, and one more TURN host while the TURN hosts are replaced. When a new generation is
  deployed, its warm pool instances boot while the old generation still serves. Read the quota:
  `aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A --region eu-central-1`.
- **Security group rules.** A rule that names a prefix list counts with the list's size against the quota of 60
  inbound and 60 outbound rules per security group. With TURN hosts and a narrowed `allowedIngressCidrs` this can pass
  60, and then the deploy fails. [turn.md, The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts) counts
  the rules per group. Request a higher quota (L-0EA8095F, "Inbound or outbound rules per security group") first:
  `aws service-quotas get-service-quota --service-code vpc --quota-code L-0EA8095F --region eu-central-1`.
- **Amazon SES.** A new account is in the SES sandbox and delivers mail only to verified addresses. Verify the
  addresses you test with, and [request production access](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
  before users register.
- **The alert address.** SNS mails a confirmation link to `alertEmail`. No alarm arrives before it is confirmed.
- **VPC Block Public Access.** When the account blocks internet gateway traffic, the stage needs exclusions for its
  public subnets (`vpcBlockPublicAccessExclusion`, [deploy-cdk.md](deploy-cdk.md)).
- **Optional: a Docker Hub access token** ([Docker Hub credentials](#docker-hub-credentials-you-create-them-once-per-account)).
  Without it, the tasks pull the Docker Hub images anonymously, which is enough for a trial but not for operation.

## Rules beyond the schema

The CDK loader (`cdk/lib/config.ts`) and the Terraform module `terraform/modules/config` apply the same further
rules:

- CIDRs without host bits, and a VPC range that does not contain 10.7.7.0/24, the address range built into the
  BigBlueButton images;
- x86_64 instance types for the BigBlueButton and TURN hosts;
- `aurora.maxCapacity` at least `aurora.minCapacity`, `bbb.maxHosts` at least `bbb.minHosts`, `bbb.warmPool` at most
  `bbb.maxHosts`, and `turn.relayPorts.to` at least `turn.relayPorts.from`;
- a `turn.label` other than `conference`, `scalelite`, `bbb` and `collabora`;
- a time zone the runtime knows (aliases such as `Europe/Kyiv` included), and schedule and maintenance windows whose
  `toHour` is above `fromHour` (a window over midnight is two windows);
- every generation, also in `bbb.retiring`, listed in `generations.lock.json`, and no retiring generation equal to
  `bbb.generation`;
- `recording.worker.memoryMiB` from 2 to 8 times `recording.worker.cpu`;
- a Docker Hub secret in the stage's account and region;
- the `eks` block exactly when `platform` is `eks`, with the further rules of
  [platform-eks.md](platform-eks.md).

`node tools/config-parity.mjs` checks that both refuse the same files with the same problems
([testing.md](testing.md)).

## All fields

| Field | Meaning |
| --- | --- |
| `account`, `region` | the 12-digit account id; the region is `eu-central-1`, the only one accepted |
| `domain`, `hostedZoneId` | the public hosted zone and its name; Greenlight answers at `conference.<domain>`, Scalelite at `scalelite.<domain>`, the hosts at `gN-k.bbb.<domain>` |
| `adminEmail` | the Greenlight administrator |
| `alertEmail` | where the alarms and the long-meeting notices go |
| `retainData` | `true` keeps the data stores and protects them from deletion; `false` (test stages) deletes them with the stacks |
| `allowedIngressCidrs` | the IPv4 networks that may reach the ports open to the internet ([Who may connect](#who-may-connect-allowedingresscidrs)) |
| `vpcCidr` | the VPC range, /16 to /22 |
| `vpcBlockPublicAccessExclusion` (optional) | `true`: the Network stack creates one VPC Block Public Access exclusion in mode allow-bidirectional for each of the two public subnets, never for the data subnets or the whole VPC. A CDK teardown deleted both exclusions (2 to 0); a Terraform destroy with the field has not run yet. Needed when the account's Block Public Access setting is block-ingress or block-bidirectional. The account's owner decides it. Absent or `false`: no exclusion |
| `aurora.minCapacity`, `aurora.maxCapacity` | Aurora capacity units per instance (one writer, one reader) |
| `aurora.passwordRotation` | count it up to give the database users new passwords ([Database users](operations.md#database-users)) |
| `cacheNodeType`, `cacheAzMode` | the Valkey node type, in one zone or two |
| `backupRetentionDays` | days Aurora and Valkey keep their automatic backups |
| `bbb.generation`, `bbb.retiring` | the active generation and the one that drains during a version change |
| `bbb.instanceType` | the host type, x86_64 only |
| `bbb.minHosts`, `bbb.maxHosts`, `bbb.warmPool` | fewest hosts, most hosts (at most 8), slots with a stopped instance kept ready |
| `bbb.recording`, `bbb.recordingRetentionDays`, `bbb.recordingRetentionMaxPerRun`, `bbb.recordingsDeleted` | recording and its retention ([Recording retention](recordings.md#recording-retention)) |
| `turn.instanceType`, `turn.hosts`, `turn.label`, `turn.relayPorts` | TURN ([TURN](turn.md)); `hosts` 0 means no TURN |
| `turn.ownHostsMaxEntries` | size of the prefix list `bbb-<stage>-own-hosts` (1 to 59; absent: 32), which counts against the security group rule quota ([The prefix list of own hosts](turn.md#the-prefix-list-of-own-hosts)) |
| `controller` | `lambda`, the only choice |
| `scaler.*` | the scaler's thresholds and schedule ([Scaler](operations.md#scaler)) |
| `maintenance.timeZone`, `maintenance.windows`, `maintenance.hostMaxAgeHours` (optional block) | when and after how many hours since its first start the scaler replaces a host of `bbb.generation`: 1 to 7 windows, 1 to 720 hours. No meeting is ended for it ([Maintenance windows in the scaler](operations.md#maintenance-windows-in-the-scaler)). Absent: no host is replaced for its age, and the alarm `scaler-host-too-old` does not exist |
| `maintenance.chatMessage` (optional) | plain text, 1 to 400 characters without `<`, `>`, `@`, `/` or a backslash, that the scaler posts once into the public chat of each meeting on a host it closes for its age. Absent: no message |
| `greenlight.registration`, `greenlight.recordingDefault` | who may create an account, and the visibility of a new recording |
| `greenlight.brandingImage` (optional) | the logo Greenlight shows: an `https://` URL or a `data:image/` URI, at most 7,000 characters, so that the setup's site settings fit in one ECS `RunTask` override (8,192 characters). Absent: the demo logo `assets/greenlight/demo-logo.svg` |
| `waf` | AWS WAF on the public ALB |
| `albAccessLogs` | the public ALB's access logs in an S3 bucket of the stage, kept `logRetentionDays` days. They hold each request's client address and full URL with its query, so they hold join URLs that can be replayed |
| `debugAccess` | ECS Exec into every Greenlight, Scalelite, BigBlueButton and coturn container, and Session Manager on every BigBlueButton and TURN host ([Operations](operations.md#runbook)) |
| `hostMetrics` (optional) | `true`: the CloudWatch agent on every BigBlueButton and TURN host, with host memory and the ENA allowance counters in `BBB/Host` ([Observability and alarms](../cdk/README.md#observability-and-alarms)). Absent or `false`: none |
| `recording.offHost` (optional) | `true`: the hosts hand each archived recording to EFS, and one Fargate task per recording, the recording worker, processes and publishes it and hands it to Scalelite ([Processing recordings off the hosts](recordings.md#processing-recordings-off-the-hosts)). Not with platform eks. Absent or `false`: each host processes and publishes its recordings itself |
| `recording.handoffHoldMin` (optional) | only with `recording.offHost`: the most minutes, 10 to 720, that the scaler waits for the hand-off of a recordable meeting, counted from its end. It keeps a drained host whose recordable meetings are not all handed off at most that long after the host became empty. Absent: 60, an estimate not measured on a running stage |
| `recording.worker` (optional) | the size of one recording worker task: `cpu` 1024, 2048 or 4096, `memoryMiB` 2 to 8 times `cpu` (Fargate), `storageGiB` 21 to 200 for the raw and the processed recording. Absent: 2048, 4096 and 50, an estimate not measured on a running stage |
| `collabora.enabled` (optional block) | `true`: Collabora Online converts office files (pptx, docx and the like) that a presenter uploads, as an internal Fargate service reachable only from the BigBlueButton hosts ([Office files](architecture.md#office-files)). A host that converts needs a new generation or replaced hosts. Absent or `false`: office uploads fail, PDF uploads work |
| `collabora.desiredCount` (optional) | only with `collabora.enabled`: the Collabora tasks that run, 1 to 4. Absent: 1 |
| `logRetentionDays` | retention of every log group of the stage |
| `dockerHubCredentialArn` | optional: the Docker Hub token's secret |
| `tags.owner` | the `owner` tag |
| `platform`, `eks.*` (optional) | `ecs` (absent) or `eks`. Platform `eks` is built only as a preview: see [platform-eks.md](platform-eks.md) |

## Docker Hub credentials (you create them once per account)

The Registry stack pulls the upstream images through an Amazon ECR pull-through cache. Docker Hub needs credentials
for that; ECR Public (postgres, alpine) needs none. The deployment never creates this secret and never reads its
value. It only passes the secret's ARN to the cache rule.

Create a Docker Hub access token; read-only access to public repositories is enough. Write it into a local file
outside the repository, and store it in Secrets Manager under a name that starts with `ecr-pullthroughcache/` (ECR
requires the prefix), with the default key `aws/secretsmanager`:

```
# dockerhub.json, outside the repository: {"username": "<docker hub user>", "accessToken": "<token>"}
aws secretsmanager create-secret --region eu-central-1 --name ecr-pullthroughcache/docker-hub \
  --secret-string file://dockerhub.json
```

Put the `ARN` it prints into `dockerHubCredentialArn` of your configuration, then delete the local file.

Without a token, leave `dockerHubCredentialArn` out or set it to `""`. ECR cannot create a pull-through cache rule
for Docker Hub without credentials, so the Registry stack then makes no Docker Hub rule and no Docker Hub
repositories. Every task then pulls its Docker Hub image anonymously and directly from Docker Hub
(`docker.io/<name>:<tag>@sha256:<digest>`, the digest from `images.lock.json`). The task execution roles get no ECR
rights for those images. Synth prints a warning in this mode.

Anonymous pulls are limited to 100 per 6 hours per IPv4 address or IPv6 /64 subnet
([Docker Hub usage and limits](https://docs.docker.com/docker-hub/usage/), read on 2026-11-12), and every task start
pulls again. That is enough for a trial. For operation with external users, use a token.
